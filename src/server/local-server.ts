import { requireUser } from "@/lib/request/auth";
import { ensureDb } from "@/lib/db/local-db";
import { clearQueryCache } from "@/lib/db/queries";
import { pglite, releaseDb } from "@/lib/db/db";
import { removeStoredData } from "@/lib/db/db-storage";
import { localRequest, type NextRequest } from "./request";
import { PAGE_LOADERS, type PageData, type PageName } from "./pages";
import { ROUTES } from "@/generated/api-routes";

/**
 * The app's "server", running inside the app itself. Screens and forms still
 * call `/api/...` URLs (through src/lib/request/http.ts); instead of going over the
 * network, each call is matched here to the same route handler that used to
 * run on the server, which reads and writes the on-device database. Every
 * src/server/api/<path>/route.ts is listed automatically by
 * scripts/api-routes.mjs (`npm run generate`). Loaded
 * lazily (see src/lib/request/local-api.ts), so the database engine only downloads
 * once the app actually needs data.
 */

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
type RouteModule = Partial<Record<Method, Handler>>;

interface CompiledRoute {
  segments: string[];
  module: RouteModule;
  /** Static routes win over parameterised ones (…/bulk-delete before …/:id). */
  params: number;
}

const COMPILED: CompiledRoute[] = ROUTES.map(([pattern, module]) => {
  const segments = pattern.split("/").filter(Boolean);
  return { segments, module: module as unknown as RouteModule, params: segments.filter((s) => s.startsWith(":")).length };
}).sort((a, b) => a.params - b.params);

/** Find the route for a path, with its `:param` values. Exported for tests. */
export function matchRoute(pathname: string): { module: RouteModule; params: Record<string, string> } | null {
  const parts = pathname.split("/").filter(Boolean);
  for (const route of COMPILED) {
    if (route.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const ok = route.segments.every((seg, i) => {
      if (seg.startsWith(":")) {
        params[seg.slice(1)] = decodeURIComponent(parts[i]);
        return true;
      }
      return seg === parts[i];
    });
    if (ok) return { module: route.module, params };
  }
  return null;
}

/** Answer one `/api/...` request, the way the server used to. */
export async function handle(url: string, init: RequestInit = {}): Promise<Response> {
  const target = new URL(url, "http://baaki.local");
  const route = matchRoute(target.pathname);
  if (!route) return Response.json({ error: "Not found" }, { status: 404 });
  const method = (init.method ?? "GET").toUpperCase() as Method;
  const handler = route.module[method];
  if (!handler) return Response.json({ error: "Method not allowed" }, { status: 405 });
  const run = () => handler(localRequest(target, { ...init, method }), { params: Promise.resolve(route.params) });
  if (method === "GET") {
    await ensureDb();
    return run();
  }
  // A write joins the queue as soon as it's asked for, before the database
  // has even opened, so it finishes before a reload that came after it.
  return oneWriteAtATime(async () => {
    await ensureDb();
    // Reads share one short-lived copy of the tables (see queries.ts); anything
    // that writes empties it before and after, so no screen reads stale data.
    clearQueryCache();
    try {
      return await run();
    } finally {
      clearQueryCache();
    }
  });
}

/**
 * Requests that write run one after another. A write checks before it writes
 * (is there enough balance, is the name free, was this already imported), and
 * those checks read outside the write's own transaction: two at once, say the
 * auto-post on app open and a tap on "Post now", could both pass the check and
 * both write. One phone, one person: queueing them costs nothing noticeable.
 * (Route handlers never call back into `handle`, so this can't wait on itself.)
 */
let writeQueue: Promise<unknown> = Promise.resolve();
function oneWriteAtATime<T>(write: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(write, write);
  writeQueue = result.catch(() => undefined);
  return result;
}

/** Load one screen's data (see ./pages). */
export async function loadPage<K extends PageName>(name: K, params: Record<string, string | undefined>): Promise<PageData<K>> {
  await ensureDb();
  const user = await requireUser();
  const loader = PAGE_LOADERS[name] as (u: typeof user, p: typeof params) => Promise<PageData<K>>;
  return loader(user, params);
}

/** Close the database's files before the app reloads (see releaseDb). */
export async function releaseDatabase(): Promise<void> {
  await afterWrites(() => releaseDb());
}

/**
 * Run `close` once the writes already under way have finished, so closing the
 * files can't cut a transaction off between two of its statements (it would
 * be rolled back, and an auto-post or an import silently lost). Holding the
 * write queue also keeps new writes from starting until it's done. A write
 * that never finishes (a stuck database, when erasing) mustn't keep the app
 * from closing: past `waitMs`, close anyway.
 */
async function afterWrites(close: () => Promise<void>, waitMs = 5_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queued = oneWriteAtATime(close);
  const waited = await Promise.race([
    queued.then(() => true),
    new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), waitMs))),
  ]);
  clearTimeout(timer);
  if (!waited) await close();
}

/**
 * Last resort when the database can't be opened: close it and delete its
 * files, so the app starts over with a fresh one (a backup file can then be
 * restored from Settings). The caller reloads the app afterwards. Throws if
 * the files couldn't be deleted.
 */
export async function eraseEverything(): Promise<void> {
  clearQueryCache();
  await afterWrites(() => releaseDb());
  await pglite.close().catch(() => undefined);
  await removeStoredData();
}
