import { getDb } from "./portfolio/db.js";
import { notifyDevices } from "./notify/devices.js";
import { redact } from "./redact.js";
import { currentUserId } from "./users/context.js";

const KEPT = 200;

export interface Alert {
  id: number;
  ts: number;
  text: string;
}

/** Messages are written with *bold* titles, which neither the page nor a notification shows. */
export function plainText(message: string): string {
  return message
    .replace(/(?<!\\)\*/g, "")
    .replace(/\\([_*`[])/g, "$1")
    .trim();
}

/** Alerts that no browser has shown yet, by user and retry key, so that trying again updates the one on the dashboard. */
const undelivered = new Map<string, number>();

/**
 * Tells the current user something: always on their dashboard, and as a notification in the browsers where they
 * turned that on. False if one should have had it and didn't, and trying again may help. A caller that does passes the same `retryKey`
 * each time. The dashboard keeps the time of the first try unless the text has changed.
 */
export async function notifyUser(text: string, retryKey?: string): Promise<boolean> {
  const message = plainText(redact(text));
  const db = getDb();
  const userId = currentUserId();
  const key = `${userId} ${retryKey}`;
  const known = retryKey === undefined ? undefined : undelivered.get(key);
  const updated = known !== undefined && db.prepare(`UPDATE alerts SET ts = CASE WHEN text = @text THEN ts ELSE @now END, text = @text WHERE id = @id`).run({ now: Date.now(), text: message, id: known }).changes === 1;
  const id = updated ? known : Number(db.prepare(`INSERT INTO alerts (user_id, ts, text) VALUES (?, ?, ?)`).run(userId, Date.now(), message).lastInsertRowid);
  db.prepare(`DELETE FROM alerts WHERE user_id = ? AND id <= (SELECT id FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(userId, userId, KEPT);
  const delivered = await notifyDevices(userId, message);
  if (delivered) undelivered.delete(key);
  else if (retryKey !== undefined) undelivered.set(key, id);
  return delivered;
}

/** For a message that is given up on. The next one with this key is then a new entry on the dashboard, with its own time. */
export function forgetAlert(retryKey: string): void {
  undelivered.delete(`${currentUserId()} ${retryKey}`);
}

export function listAlerts(limit = 50): Alert[] {
  return getDb().prepare(`SELECT id, ts, text FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT ?`).all(currentUserId(), limit) as Alert[];
}
