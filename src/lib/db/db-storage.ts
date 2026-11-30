/**
 * Where the on-device database lives (shared by the database worker and the
 * "erase everything" recovery path).
 */

/** Folder in the app's private file system (OPFS). */
export const DATA_DIR = "baaki";

/** Asks the database worker to close its files (see db-worker.ts), and its reply. */
export const RELEASE_DB = "baaki:release-db";
export const DB_RELEASED = "baaki:db-released";

/** The IndexedDB store early (pre-release) builds used; removed with the rest when erasing. */
export const LEGACY_IDB_NAME = "/pglite/baaki";

/**
 * Delete the database files (and any old IndexedDB copy). Only call once the
 * database is closed — its files are held open while it runs. Throws if they
 * couldn't be deleted (still held open, say), so the app doesn't report a
 * fresh start and reload into the same database.
 */
export async function removeStoredData(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(DATA_DIR, { recursive: true }).catch((err: unknown) => {
    // Nothing there to delete is fine: that's a fresh start already.
    if (err instanceof DOMException && err.name === "NotFoundError") return;
    throw err;
  });
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(LEGACY_IDB_NAME);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}
