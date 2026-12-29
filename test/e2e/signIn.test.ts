import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { pushEnv, type Json } from "./app.js";
import { app, EVENING, MORNING, SATURDAY, weekend, world } from "./weekend.js";

const live = () => ({ RUN_MODE: "mainnet-live", WALLET_PRIVATE_KEY: bs58.encode(Keypair.generate().secretKey) });
const EMAIL = "owner@example.com", PASSWORD = "owner test password";

const post = (path: string, body: unknown, cookie = "") =>
  app.raw(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Gap-Guard": "1", Cookie: cookie }, body: JSON.stringify(body) });

/** As the owner does it: the admin command's link, a password, then signing in. Returns the cookie. */
async function signIn(): Promise<string> {
  const code = /#reset=(\S+)/.exec(await app.admin("owner", EMAIL))![1];
  expect((await post("/api/auth/reset", { code, password: PASSWORD })).status).toBe(200);
  const res = await post("/api/auth/login", { email: EMAIL, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

describe("signing in on a one-person copy", () => {
  it("is needed before live mode will start", async () => {
    await weekend(live);
    await expect(app.start(SATURDAY)).rejects.toThrow("REQUIRE_SIGN_IN=true");
  });

  it("keeps everything behind the owner's password, and lets nobody else sign up", async () => {
    await weekend(() => ({ REQUIRE_SIGN_IN: "true", SIGNUP: "open" }));
    await app.start(SATURDAY);
    expect(app.logs).toContain("nobody can sign in yet");
    const goes = async (path: string, cookie = "") => (await app.raw(path, { redirect: "manual", headers: { Cookie: cookie } })).headers.get("location");
    expect(await goes("/")).toBe("/welcome");
    expect(await goes("/start")).toBe("/login");
    for (const path of ["/welcome", "/welcome.js", "/style.css", "/fonts/archivo.woff2", "/api/gaps"]) expect((await app.raw(path)).status, path).toBe(200);
    expect(await goes("/app.js")).toBe("/login");
    for (const path of ["/api/state", "/api/trades", "/api/alerts"]) expect((await app.raw(path)).status, path).toBe(401);
    for (const path of ["/api/hedge", "/api/pause", "/api/limits", "/api/permission"]) expect((await post(path, {})).status, path).toBe(401);
    expect(await (await app.raw("/api/auth/options")).json()).toEqual({ signup: "closed", onePerson: true, live: false, support: null });
    expect((await post("/api/auth/signup", { email: "b@example.com", password: "another long password" })).status).toBe(400);
    await expect(app.admin("invite")).rejects.toThrow("one person");

    const cookie = await signIn();
    const state = await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json() as Json;
    expect(state.account).toMatchObject({ email: EMAIL, owner: true, hosted: false });
    expect(await goes("/", cookie)).toBeNull();
    // Someone who has signed in here before goes straight to signing in again, not to the introduction.
    expect((await post("/api/auth/logout", {}, cookie)).status).toBe(200);
    expect(await goes("/", cookie)).toBe("/login");
    // This computer only, still.
    expect((await app.raw("/api/state", { headers: { Cookie: cookie, Origin: "https://evil.example" } })).status).toBe(403);
  });

  it("opens no real hedge until the user has seen a test notification, but always lets one be closed", async () => {
    await weekend((w) => ({ ...live(), ...pushEnv(w), REQUIRE_SIGN_IN: "true" }));
    await app.start(SATURDAY);
    // The sign-in page says hedges are practice unless this is true.
    expect(await (await app.raw("/api/auth/options")).json()).toMatchObject({ live: true });
    const cookie = await signIn();
    const ask = async (path: string, body: unknown = {}) => {
      const res = await post(path, body, cookie);
      return { status: res.status, error: ((await res.json()) as Json).error as string | undefined };
    };
    const open = () => ask("/api/hedge", { ticker: "QQQ", amount: 50 });
    const works = async () => ((await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json()) as Json).notifications.work;
    const subscription = app.subscription(), { endpoint } = subscription;

    expect((await open()).error).toMatch(/turn on notifications/);
    expect((await ask("/api/unwind", { ticker: "QQQ", amount: "all" })).error).not.toMatch(/notifications/);
    expect((await ask("/api/pause", { paused: true })).status).toBe(200);
    expect((await ask("/api/pause", { paused: false })).status).toBe(200);

    expect((await ask("/api/notifications/on", { subscription })).status).toBe(200);
    expect((await ask("/api/notifications/seen", { endpoint })).status).toBe(400); // no test was sent
    world.down.push = true;
    expect((await ask("/api/notifications/test", { endpoint })).status).toBe(400);
    world.down.push = false;
    expect((await ask("/api/notifications/test", { endpoint })).status).toBe(200);
    expect(world.messages.at(-1)!.text).toMatch(/This is a test/);
    expect(await works()).toBe(false); // sent isn't seen
    expect((await open()).error).toMatch(/turn on notifications/);
    expect((await ask("/api/notifications/seen", { endpoint })).status).toBe(200);
    expect(await works()).toBe(true);
    // Past that, it stops because no wallet is connected.
    expect((await open()).error).toMatch(/connect your wallet/);

    // Reloading the page or restarting the app changes nothing.
    await app.kill();
    await app.start(SATURDAY);
    await ask("/api/notifications/on", { subscription });
    expect(await works()).toBe(true);

    // Turned off in the browser later: the next message that fails shows it.
    world.unsubscribed = true;
    await ask("/api/notifications/test", { endpoint });
    expect(await works()).toBe(false);
    expect((await open()).error).toMatch(/turn on notifications/);
  });

  it("never acts on its own with real money, even if it was allowed to in practice", async () => {
    await weekend(() => ({}));
    await app.start(MORNING);
    expect((await app.post("/api/permission", { mode: "auto", nights: "every" })).status).toBe(200);
    await app.kill();

    app.change({ ...live(), REQUIRE_SIGN_IN: "true" });
    await app.start(EVENING);
    const cookie = await signIn();
    const read = async () => (await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json()) as Json;
    await app.until("the holdings", async () => (await read()).holdings.length > 0);
    await app.settle();
    expect(await read()).toMatchObject({ live: true, proposals: [], hedges: [], permission: { available: false, canActAlone: false, unavailableReason: expect.stringMatching(/Connect your wallet/) } });

    expect((await post("/api/permission", { mode: "approve" }, cookie)).status).toBe(200);
    expect((await post("/api/permission", { mode: "auto" }, cookie)).status).toBe(400);
    expect((await read()).permission.mode).toBe("approve");
    expect((await post("/api/wallet/limited/plan", { hedgeUsd: 50 }, cookie)).status).toBe(400);
  });
});
