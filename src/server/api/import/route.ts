import type { NextRequest } from "@/server/request";
import { z } from "zod";
import { prisma } from "@/lib/db/db";
import { json, NotFoundError, withUser } from "@/lib/request/api";
import { dedupeKey, planImport, validateImportRows, type ColumnMapping, type InvalidImportRow } from "@/lib/io/csv";
import { endOfDayExclusive, fromISODate, startOfDay, toISODate } from "@/lib/dates";
import { suggestCategoryKey } from "@/lib/transactions/categorize";
import { assertSufficientBalance } from "@/lib/transactions/tx-service";

const importSchema = z.object({
  records: z.array(z.record(z.string(), z.string())).max(5000),
  mapping: z.record(z.string(), z.string()),
  commit: z.boolean().default(false),
  defaultAccountId: z.string().optional().nullable(),
  skipDuplicates: z.boolean().default(true),
  dateFormat: z.enum(["auto", "DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"]).default("auto"),
});

/** A validated row resolved to concrete account/category ids, not yet deduped. */
interface Resolved {
  key: string;
  type: string; amount: number; description: string; date: Date;
  categoryId: string | null; accountId: string; transferAccountId: string | null; notes: string | null;
}

type Cat = { id: string; kind: string };

/** Whether a category of this kind can go on this transaction type (as the transaction form allows). */
function kindFits(kind: string, type: string): boolean {
  return kind === "both" || (kind === "income") === (type === "income");
}

/**
 * Dedupe keys for existing rows. Dates are stored from LOCAL calendar
 * components (see fromISODate), so read them back in local time — toISOString()
 * would convert to UTC and shift the day in any non-UTC timezone, making every
 * re-imported row miss its match and re-insert as new.
 */
function keysFrom(
  rows: { date: Date; amount: number; description: string; type: string; accountId: string }[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of rows) {
    const key = dedupeKey({ date: toISODate(t.date), amount: t.amount, description: t.description, type: t.type, accountId: t.accountId });
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export const POST = withUser(async (user, req: NextRequest) => {
  const input = importSchema.parse(await req.json());
  const validation = validateImportRows(input.records, input.mapping as ColumnMapping, input.dateFormat);

  // Resolve category + account names to ids.
  const [categories, accounts] = await Promise.all([
    prisma.category.findMany({ where: { userId: user.id }, select: { id: true, name: true, systemKey: true, kind: true } }),
    prisma.account.findMany({ where: { userId: user.id }, select: { id: true, name: true, isArchived: true } }),
  ]);
  const catByName = new Map(categories.map((c) => [c.name.toLowerCase(), c]));
  const catBySystemKey = new Map(categories.flatMap((c) => (c.systemKey ? [[c.systemKey, c] as const] : [])));
  // Rows never land in an archived account (it no longer counts toward your balance).
  const acctByName = new Map(accounts.filter((a) => !a.isArchived).map((a) => [a.name.toLowerCase(), a.id]));

  // SECURITY: only accept a default account the user actually owns. Account
  // names are resolved from this user's own accounts, so those are safe; the
  // client-supplied id is not and must be verified.
  // Archived accounts don't count: rows never land in one.
  const activeAccountIds = new Set(accounts.filter((a) => !a.isArchived).map((a) => a.id));
  if (input.defaultAccountId && !activeAccountIds.has(input.defaultAccountId)) {
    throw new NotFoundError("Account not found");
  }
  const fallbackAccount = input.defaultAccountId ?? accounts.find((a) => !a.isArchived)?.id ?? null;

  const resolved: Resolved[] = [];
  const unresolvedAccount: InvalidImportRow[] = [];
  for (const row of validation.valid) {
    // A row that names an account must match one (a typo or an archived
    // account is flagged, not quietly booked to the default account); only a
    // row with no account falls back to the default.
    const accountId = row.accountName
      ? acctByName.get(row.accountName.toLowerCase()) ?? null
      : fallbackAccount;
    if (!accountId) {
      unresolvedAccount.push({
        index: row.index,
        raw: input.records[row.index] ?? {},
        errors: row.accountName
          ? [`No account named "${row.accountName}" — create it first or fix the name in the file`]
          : ["No default account set — add an account or pick one as the import default"],
      });
      continue;
    }

    // A transfer moves money into another of the user's accounts, named in
    // the file's To Account column; it must exist, and differ from the source.
    let transferAccountId: string | null = null;
    if (row.type === "transfer") {
      transferAccountId = acctByName.get((row.toAccountName ?? "").toLowerCase()) ?? null;
      const error = !transferAccountId
        ? `No account named "${row.toAccountName}" to transfer to — create it first`
        : transferAccountId === accountId
          ? "A transfer's To Account must differ from the account it comes from"
          : null;
      if (error) {
        unresolvedAccount.push({ index: row.index, raw: input.records[row.index] ?? {}, errors: [error] });
        continue;
      }
    }

    // Transfers aren't spending or income, so they never carry a category.
    let categoryId: string | null = null;
    // A category of the wrong kind (an income category on an expense, or the
    // other way round) is not used; the row stays uncategorized instead.
    if (row.type !== "transfer") {
      const fits = (c: Cat | undefined) => (c && kindFits(c.kind, row.type) ? c.id : null);
      categoryId = row.categoryName ? fits(catByName.get(row.categoryName.toLowerCase())) : null;
      if (!categoryId) {
        const suggested = suggestCategoryKey(row.description);
        if (suggested) categoryId = fits(catBySystemKey.get(suggested));
      }
    }

    resolved.push({
      key: dedupeKey({ date: row.date, amount: row.amount, description: row.description, type: row.type, accountId }),
      type: row.type,
      amount: row.amount,
      description: row.description,
      date: fromISODate(row.date)!,
      categoryId,
      accountId,
      transferAccountId,
      notes: row.notes,
    });
  }
  const invalidRows = [...validation.invalid, ...unresolvedAccount];

  // Only existing rows on the same calendar day as a batch row can ever be a
  // duplicate (dedupeKey is keyed on the day), so scope the existing-rows read
  // to the batch's date window instead of loading the user's entire history.
  let dedupeWhere: { userId: string; deletedAt: null; date?: { gte: Date; lt: Date } } = {
    userId: user.id,
    deletedAt: null,
  };
  if (resolved.length) {
    let min = resolved[0].date.getTime();
    let max = min;
    for (const r of resolved) {
      const t = r.date.getTime();
      if (t < min) min = t;
      if (t > max) max = t;
    }
    dedupeWhere = { ...dedupeWhere, date: { gte: startOfDay(new Date(min)), lt: endOfDayExclusive(new Date(max)) } };
  }

  // Dedupe against a snapshot read: enough for the preview, which writes
  // nothing — the authoritative check happens inside the transaction below.
  const existing = await prisma.transaction.findMany({
    where: dedupeWhere,
    select: { date: true, amount: true, description: true, type: true, accountId: true },
  });
  const { toCreate: planned, duplicates } = planImport(resolved, keysFrom(existing), input.skipDuplicates);

  // Like an entry made by hand, an import can't take an account below ₹0
  // (credit cards excepted). Checked in the preview too, so the user hears
  // about it before importing; nothing is imported if it fails.
  await assertSufficientBalance(
    user.id,
    [],
    planned.map((t) => ({ type: t.type, amount: t.amount, accountId: t.accountId, transferAccountId: t.transferAccountId })),
    { action: "import this file" },
  );

  if (!input.commit) {
    const willImport = planned.length;
    return json({
      preview: true,
      summary: {
        total: validation.total,
        // A row can fail schema validation (validation.invalid) or fail to
        // resolve to an account (unresolvedAccount) — both keep it out of
        // `resolved`/`willImport`, so both must count against `valid` here,
        // or the reported valid count silently disagrees with what's
        // actually importable.
        valid: validation.valid.length - unresolvedAccount.length,
        invalid: invalidRows.length,
        invalidRows: invalidRows.slice(0, 50),
        duplicates,
        willImport,
      },
    });
  }

  // Commit: re-check duplicates and insert in one transaction, so the rows
  // checked are the rows written. Two commits of the same file (a double tap,
  // a retry) can't both insert: write requests run one at a time (see
  // oneWriteAtATime in src/server/local-server.ts), and the database runs each
  // transaction on its own, so the second sees the first one's rows.
  const imported = await prisma.$transaction(async (db) => {
    const existing = await db.transaction.findMany({
      where: dedupeWhere,
      select: { date: true, amount: true, description: true, type: true, accountId: true },
    });
    const { toCreate } = planImport(resolved, keysFrom(existing), input.skipDuplicates);
    if (toCreate.length) {
      await db.transaction.createMany({
        data: toCreate.map((t) => ({
          userId: user.id,
          type: t.type,
          amount: t.amount,
          description: t.description,
          date: t.date,
          categoryId: t.categoryId,
          accountId: t.accountId,
          transferAccountId: t.transferAccountId,
          notes: t.notes,
        })),
      });
    }
    return toCreate.length;
  }, {
    // The default 5s interactive-transaction timeout can be exceeded by a large
    // import on a slow phone, which would fail the whole import; give the
    // read + bulk insert room to finish.
    timeout: 30_000,
    maxWait: 10_000,
  });

  return json({
    preview: false,
    summary: {
      total: validation.total,
      valid: validation.valid.length - unresolvedAccount.length,
      invalid: invalidRows.length,
      invalidRows: invalidRows.slice(0, 50),
      duplicates: resolved.length - imported,
      willImport: imported,
      imported,
    },
  });
});
