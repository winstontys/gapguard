import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { config } from "./config.js";
import { holdInstanceLock } from "./instanceLock.js";
import { logger } from "./logger.js";
import { dropOldPrices, getDb } from "./portfolio/db.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long copies from upgrades and restores stay when daily backups are off. */
const COPIES_KEPT_DAYS = 14;
const NAME = /^gapguard-[\dTZ-]+\.sqlite$/;

export const backupDir = (): string => config.BACKUP_DIR || join(dirname(config.DATABASE_PATH), "backups");

/** Oldest first: the names sort by time. */
function listBackups(): string[] {
  return existsSync(backupDir()) ? readdirSync(backupDir()).filter((name) => NAME.test(name)).sort() : [];
}

/** Copies the database while it is in use, and drops the oldest copies past BACKUPS_KEPT. */
export async function backUp(now = new Date(), db = getDb()): Promise<string> {
  mkdirSync(backupDir(), { recursive: true, mode: 0o700 });
  const path = join(backupDir(), `gapguard-${now.toISOString().replace(/[:.]/g, "-")}.sqlite`);
  // Written under another name first, so a copy cut off halfway never counts as a backup.
  const partial = `${path}.partial`;
  await db.backup(partial);
  // One self-contained file, which opening it to look inside doesn't add others to.
  const copy = new Database(partial);
  copy.pragma("journal_mode = DELETE");
  copy.close();
  chmodSync(partial, 0o600);
  renameSync(partial, path);
  if (config.BACKUPS_KEPT > 0) for (const old of listBackups().slice(0, -config.BACKUPS_KEPT)) rmSync(join(backupDir(), old));
  return path;
}

/** Copies the database as it is, without upgrading it, because an older version may be running on it. */
export async function backUpAsIs(): Promise<string> {
  const db = new Database(config.DATABASE_PATH, { fileMustExist: true });
  try {
    return await backUp(new Date(), db);
  } finally {
    db.close();
  }
}

function assertRestorable(from: string): void {
  const copy = new Database(from, { readonly: true, fileMustExist: true });
  try {
    if (copy.pragma("integrity_check", { simple: true }) !== "ok") throw new Error(`${from} is damaged`);
    if (!copy.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'holdings'`).get()) throw new Error(`${from} isn't an Afterbell database`);
  } finally {
    copy.close();
  }
}

/** Replaces the database with a backup. Afterbell has to be stopped. Returns where the replaced one was put. */
export function restore(from: string, now = Date.now()): string | null {
  assertRestorable(from);
  holdInstanceLock(0);
  const path = config.DATABASE_PATH;
  let replaced: string | null = null;
  if (existsSync(path)) {
    replaced = `${path}.replaced-${now}`;
    try {
      // Through SQLite, so changes still waiting in the -wal file are included.
      const current = new Database(path);
      try {
        current.prepare(`VACUUM INTO ?`).run(replaced);
      } finally {
        current.close();
      }
    } catch (err) {
      // A damaged database is the main reason to restore one, so it is put aside as it is.
      logger.warn({ err }, "the current database couldn't be read, keeping its files as they are");
      rmSync(replaced, { force: true });
      for (const suffix of ["", "-wal", "-shm"]) if (existsSync(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${replaced}${suffix}`);
    }
    chmodSync(replaced, 0o600);
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  copyFileSync(from, path);
  chmodSync(path, 0o600);
  dropOldSignIns(path);
  return replaced;
}

/** Sign-ins and links that were ended after the backup was made are still in it. Everybody signs in again. */
function dropOldSignIns(path: string): void {
  const db = new Database(path);
  try {
    const has = (table: string) => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined;
    if (has("push_devices")) db.exec(`DELETE FROM push_devices WHERE session_hash IS NOT NULL`);
    if (has("sessions")) db.exec(`DELETE FROM sessions`);
    if (has("one_time_codes")) db.exec(`DELETE FROM one_time_codes WHERE kind IN ('invite', 'reset')`);
  } finally {
    db.close();
  }
}

const queuedRestore = () => `${config.DATABASE_PATH}.restore-next`;

/** For hosts whose shell only works while the app runs: the next start restores this file, once. */
export function restoreOnNextStart(from: string): void {
  assertRestorable(from);
  writeFileSync(queuedRestore(), resolve(from), { mode: 0o600 });
}

/** Has to run before anything opens the database. A restore that fails leaves the database in use as it was. */
export function runQueuedRestore(): void {
  if (!existsSync(queuedRestore())) return;
  const from = readFileSync(queuedRestore(), "utf-8");
  rmSync(queuedRestore());
  try {
    logger.warn({ from, replaced: restore(from) }, "restored the database, as asked");
  } catch (err) {
    logger.error({ err, from }, "couldn't restore the database, carrying on with the current one");
  }
}

/** Copies made around upgrades and restores hold people's data too, so they go when daily backups that old would have. */
export function dropOldCopies(now = Date.now()): void {
  const folder = dirname(config.DATABASE_PATH);
  const start = basename(config.DATABASE_PATH);
  for (const name of readdirSync(folder)) {
    const made = name.startsWith(start) ? /^\.(?:before-upgrade|replaced)-(\d+)(?:-wal|-shm)?$/.exec(name.slice(start.length))?.[1] : undefined;
    if (made && now - Number(made) > (config.BACKUPS_KEPT || COPIES_KEPT_DAYS) * DAY_MS) rmSync(join(folder, name));
  }
}

/** Makes a backup a day while the app runs, starting now if the last one is older than that. BACKUPS_KEPT=0 turns that off. */
export function startBackups(): () => void {
  if (config.DATABASE_PATH === ":memory:") return () => {};
  const run = () => {
    dropOldCopies();
    try {
      dropOldPrices();
    } catch (err) {
      logger.error({ err }, "couldn't delete old prices");
    }
    if (config.BACKUPS_KEPT === 0) return;
    const newest = listBackups().at(-1);
    if (newest && Date.now() - statSync(join(backupDir(), newest)).mtimeMs < DAY_MS) return;
    backUp().then(
      (path) => logger.info({ path }, "database backed up"),
      (err) => logger.error({ err }, "database backup failed")
    );
  };
  run();
  const timer = setInterval(run, 60 * 60_000);
  return () => clearInterval(timer);
}
