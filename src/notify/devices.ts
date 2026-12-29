import { appUrl, config } from "../config.js";
import { logger } from "../logger.js";
import { fetchWithTimeout } from "../market/http.js";
import { health } from "../ops/health.js";
import { getDb } from "../portfolio/db.js";
import { OWNER_ID } from "../users/context.js";
import { getSecret, setSecret } from "../users/secrets.js";
import { AccountError, sessionHash } from "../users/users.js";
import { encryptFor, makeVapidKeys, validKeys, vapidHeader, type PushTarget, type VapidKeys } from "./webPush.js";

/** Chrome and Edge, Firefox, Safari, and Edge on Windows. A browser's own word for its address isn't enough: the server would send requests to it. */
const PUSH_SERVICES = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];
const MOST_DEVICES = 10;
/** A message about tonight is no use tomorrow. */
const KEEP_TRYING_SECONDS = 6 * 3600;
const TEST_COUNTS_MS = 10 * 60_000;
const MAX_TEXT = 900;

let vapid: VapidKeys | null = null;

/** Made once and kept, because every browser that turned notifications on is tied to it. */
function vapidKeys(): VapidKeys {
  if (vapid) return vapid;
  const stored = getSecret(OWNER_ID, "push-key");
  vapid = stored ? (JSON.parse(stored) as VapidKeys) : makeVapidKeys();
  if (!stored) setSecret(OWNER_ID, "push-key", JSON.stringify(vapid));
  return vapid;
}

function checkedTarget(value: unknown): PushTarget {
  const { endpoint, keys } = (value ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const refused = new AccountError("This browser's notifications can't be used. Try another browser.");
  if (typeof endpoint !== "string" || endpoint.length > 1000 || !URL.canParse(endpoint)) throw refused;
  const { protocol, hostname, port, origin, username, password } = new URL(endpoint);
  if (username || password) throw refused;
  const known = protocol === "https:" && port === "" && PUSH_SERVICES.some((service) => service.test(hostname));
  if (!known && !(config.PUSH_STAND_IN && origin === new URL(config.PUSH_STAND_IN).origin)) throw refused;
  if (typeof keys?.p256dh !== "string" || typeof keys.auth !== "string" || !validKeys({ p256dh: keys.p256dh, auth: keys.auth })) throw refused;
  return { endpoint, p256dh: keys.p256dh, auth: keys.auth };
}

const mine = (userId: number, endpoint: unknown) =>
  getDb().prepare(`SELECT endpoint, p256dh, auth, tested_ts AS testedTs FROM push_devices WHERE user_id = ? AND endpoint = ?`).get(userId, String(endpoint)) as
    | (PushTarget & { testedTs: number | null })
    | undefined;

/**
 * Turns notifications on for the browser the user is in. A browser serves one account, the last one to use it. `token` is
 * the sign-in it belongs to: signing out there turns them off, but a sign-in that merely expires doesn't.
 */
export function addDevice(userId: number, subscription: unknown, token: string | null): { tested: boolean } {
  const { endpoint, p256dh, auth } = checkedTarget(subscription);
  const db = getDb();
  db.prepare(
    `INSERT INTO push_devices (endpoint, user_id, session_hash, p256dh, auth, added_ts) VALUES (@endpoint, @userId, @session, @p256dh, @auth, @now)
     ON CONFLICT (endpoint) DO UPDATE SET session_hash = @session, p256dh = @p256dh, auth = @auth,
       tested_ts = CASE WHEN user_id = @userId THEN tested_ts END, user_id = @userId`
  ).run({ endpoint, userId, session: token && sessionHash(token), p256dh, auth, now: Date.now() });
  db.prepare(`DELETE FROM push_devices WHERE user_id = ? AND endpoint NOT IN (SELECT endpoint FROM push_devices WHERE user_id = ? ORDER BY added_ts DESC, rowid DESC LIMIT ?)`).run(userId, userId, MOST_DEVICES);
  return { tested: Boolean(mine(userId, endpoint)?.testedTs) };
}

export function removeDevice(userId: number, endpoint: unknown): void {
  getDb().prepare(`DELETE FROM push_devices WHERE user_id = ? AND endpoint = ?`).run(userId, String(endpoint));
}

/** When each browser was last sent a test message, so that nobody can confirm one that never went out. */
const testSent = new Map<string, number>();

export async function sendTest(userId: number, endpoint: unknown): Promise<void> {
  const device = mine(userId, endpoint);
  if (!device) throw new AccountError("Turn notifications on in this browser first.");
  if ((await send(userId, device, "This is a test\nWarnings about your hedges will look like this.")) !== "sent") {
    throw new AccountError("The notification couldn't be sent. Turn notifications off and on again, then retry.");
  }
  testSent.set(device.endpoint, Date.now());
}

const testsPassed = new Map<number, number>();
/** How many test notifications each user has seen since the app started. */
export const testsSeen = (userId: number): number => testsPassed.get(userId) ?? 0;

/** The user saw the test. A push service accepts messages that a computer's own settings then hide, so only a person can say. */
export function confirmTest(userId: number, endpoint: unknown): void {
  const device = mine(userId, endpoint);
  if (!device || Date.now() - (testSent.get(device.endpoint) ?? -Infinity) > TEST_COUNTS_MS) throw new AccountError("Send a new test first.");
  testSent.delete(device.endpoint);
  getDb().prepare(`UPDATE push_devices SET tested_ts = ? WHERE endpoint = ?`).run(Date.now(), device.endpoint);
  testsPassed.set(userId, testsSeen(userId) + 1);
}

/** Whether a warning can reach this user: they saw a test in a browser that still takes messages. */
export function notificationsWork(userId: number): boolean {
  return getDb().prepare(`SELECT 1 FROM push_devices WHERE user_id = ? AND tested_ts IS NOT NULL`).get(userId) !== undefined;
}

/** For the dashboard. The key is public: the browser needs it to turn notifications on. */
export function notificationsView(userId: number): { key: string; work: boolean } {
  return { key: vapidKeys().publicKey, work: notificationsWork(userId) };
}

/**
 * Push services that didn't answer, and for whom, since one last did. Waiting for them would hold up everybody's checks, so they are
 * left alone for a moment. Several different users have to be affected, so that nobody can silence the others.
 */
const silent = new Map<string, { users: Map<number, number>; at: number }>();
const SILENT_AFTER = 3;
const LEAVE_ALONE_MS = 30_000;

function leftAlone(service: string, userId: number): boolean {
  const quiet = silent.get(service);
  if (!quiet || Date.now() - quiet.at >= LEAVE_ALONE_MS) return false;
  return quiet.users.size >= SILENT_AFTER || (quiet.users.get(userId) ?? 0) >= SILENT_AFTER;
}

function noAnswer(service: string, userId: number): void {
  const users = silent.get(service)?.users ?? new Map<number, number>();
  users.set(userId, (users.get(userId) ?? 0) + 1);
  silent.set(service, { users, at: Date.now() });
}

/** True if the network or the service failed, and not something about this one address. */
function isOutage(err: unknown): boolean {
  const { name, cause } = (err ?? {}) as { name?: string; cause?: { code?: unknown } };
  return name === "TimeoutError" || typeof cause?.code === "string";
}

/** "failed" is worth trying again. "gone" isn't: the browser turned notifications off. */
async function send(userId: number, device: PushTarget, text: string): Promise<"sent" | "failed" | "gone"> {
  const service = new URL(device.endpoint).hostname;
  if (leftAlone(service, userId)) return "failed";
  try {
    const res = await fetchWithTimeout(device.endpoint, {
      method: "POST",
      // Never followed. It counts as this address failing, not the service.
      redirect: "manual",
      headers: {
        Authorization: vapidHeader(device.endpoint, vapidKeys(), appUrl.startsWith("https:") ? appUrl : "https://example.com"),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(KEEP_TRYING_SECONDS),
        Urgency: "high",
      },
      body: new Uint8Array(encryptFor(device, text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text)),
    }).catch((err: unknown) => {
      if (isOutage(err)) {
        noAnswer(service, userId);
        health.failed("notifications", err);
      }
      throw err;
    });
    silent.delete(service);
    await res.body?.cancel();
    if (res.status === 404 || res.status === 410) {
      getDb().prepare(`DELETE FROM push_devices WHERE endpoint = ?`).run(device.endpoint);
      return "gone";
    }
    if (!res.ok) {
      const err = new Error(`the browser's notification service answered ${res.status}`);
      if (res.status >= 500) health.failed("notifications", err);
      throw err;
    }
    health.ok("notifications");
    return "sent";
  } catch (err) {
    logger.error({ err, service }, "failed to send a notification");
    return "failed";
  }
}

/** Shows a message in every browser where the user turned notifications on. False if none got it and trying again may help. */
export async function notifyDevices(userId: number, text: string): Promise<boolean> {
  const devices = getDb().prepare(`SELECT endpoint, p256dh, auth FROM push_devices WHERE user_id = ?`).all(userId) as PushTarget[];
  const results = await Promise.all(devices.map((device) => send(userId, device, text)));
  return results.includes("sent") || !results.includes("failed");
}
