import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() =>
  Object.assign(process.env, {
    RUN_MODE: "mainnet-dry-run", SOLANA_RPC_URL: "http://127.0.0.1:1", SOLANA_WS_URL: "ws://127.0.0.1:1", WALLET_PRIVATE_KEY: "", WALLET_KEYPAIR_PATH: "",
    DATABASE_PATH: ":memory:", LOG_LEVEL: "silent",
  })
);
const { getMarketState, isMarketOpen } = await import("../src/market/clock.js");
const { getReferenceClose } = await import("../src/market/referenceClose.js");
const { addDevice, notifyDevices } = await import("../src/notify/devices.js");
const { finishHedges, withHedgeLock } = await import("../src/hedge/journal.js");
const { Health } = await import("../src/ops/health.js");
const { tooManyFailed } = await import("../src/users/users.js");
const { getDb } = await import("../src/portfolio/db.js");
const { OWNER_ID, runAsUser } = await import("../src/users/context.js");

const MINUTE = 60_000;
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("answers from memory the same as from a fresh walk, on both sides of a bell", () => {
  const friday = Date.parse("2027-01-08T21:00:00Z"); // 16:00 in New York
  const monday = Date.parse("2027-01-11T14:30:00Z");
  for (const at of [friday - 90_500, friday - 1, friday, friday + 1, friday + 3 * MINUTE, monday - 1, monday, friday - 1]) {
    const state = getMarketState(new Date(at));
    expect(state.isOpen).toBe(isMarketOpen(new Date(at)));
    expect(state.nextTransition.getTime()).toBe(at < friday ? friday : at < monday ? monday : Date.parse("2027-01-11T21:00:00Z"));
    expect(state.msUntilNextTransition).toBe(state.nextTransition.getTime() - at);
  }
});

it("answers 200 users' checks at once in a moment", () => {
  const friday = Date.parse("2027-01-08T22:00:00Z");
  const started = performance.now();
  for (let i = 0; i < 2000; i++) getMarketState(new Date(friday + i));
  expect(performance.now() - started).toBeLessThan(500);
});

it("asks for a stock's close once, however many ask, and leaves a failing service alone for a while", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-08T22:00:00Z") });
  const fetch = vi.fn(async () => new Response("no", { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  const results = await Promise.allSettled(Array.from({ length: 200 }, () => getReferenceClose("ZZZ")));
  expect(results.every((r) => r.status === "rejected")).toBe(true);
  await expect(getReferenceClose("ZZZ")).rejects.toThrow(/500/);
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 31_000);
  await expect(getReferenceClose("ZZZ")).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("stops waiting for a push service that doesn't answer, and tries it again later", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-08T22:00:00Z") });
  const p256dh = (generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-65).toString("base64url");
  runAsUser(OWNER_ID, () => addDevice(OWNER_ID, { endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: { p256dh, auth: Buffer.alloc(16, 1).toString("base64url") } }, null));
  let up = false;
  const fetch = vi.fn(async () => {
    if (!up) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } });
    return new Response(null, { status: 201 });
  });
  vi.stubGlobal("fetch", fetch);
  for (let i = 0; i < 10; i++) expect(await notifyDevices(OWNER_ID, "hello")).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(3);
  up = true;
  vi.setSystemTime(Date.now() + 31_000);
  expect(await notifyDevices(OWNER_ID, "hello")).toBe(true);
});

it("doesn't let one user silence notifications for the others", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-08T23:00:00Z") });
  const keys = () => ({ p256dh: (generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-65).toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") });
  getDb().prepare("INSERT OR IGNORE INTO users (id, email, created_ts) VALUES (77, 'x@example.com', 0)").run();
  expect(() => addDevice(77, { endpoint: "https://u:p@fcm.googleapis.com/fcm/send/x", keys: keys() }, null)).toThrow(/can't be used/);
  addDevice(77, { endpoint: "https://fcm.googleapis.com/fcm/send/bad", keys: keys() }, null);
  addDevice(OWNER_ID, { endpoint: "https://fcm.googleapis.com/fcm/send/good", keys: keys() }, null);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("bad")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return new Response(null, { status: 201 });
  });
  for (let i = 0; i < 10; i++) expect(await notifyDevices(77, "x")).toBe(false);
  expect(await notifyDevices(OWNER_ID, "urgent")).toBe(true);
});

it("notices a check that hangs on its very first round", () => {
  let now = 0;
  const health = new Health(() => now);
  health.expectLoops();
  now = 5 * MINUTE;
  expect(health.stalled()).toBe(false);
  now = 60 * MINUTE;
  expect(health.stalled()).toBe(true);
  expect(health.view().ok).toBe(false);
});

it("tells one account's trouble from Afterbell's own", () => {
  expect([tooManyFailed(0, 0), tooManyFailed(1, 2), tooManyFailed(2, 15), tooManyFailed(5, 200)]).toEqual([false, false, false, false]);
  expect([tooManyFailed(1, 1), tooManyFailed(3, 20), tooManyFailed(199, 200)]).toEqual([true, true, true]);
});

// Last, because nothing starts after it.
it("lets a running hedge finish before stopping, and starts no other", async () => {
  let done = () => {};
  const hedge = runAsUser(OWNER_ID, () => withHedgeLock(() => new Promise<void>((resolve) => (done = resolve))));
  expect(await finishHedges(50)).toBe(false);
  await expect(runAsUser(OWNER_ID, () => withHedgeLock(async () => {}))).rejects.toThrow(/restarting/);
  setTimeout(done, 50);
  expect(await finishHedges(2000)).toBe(true);
  await hedge;
});
