import { createPublicKey, verify } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() =>
  Object.assign(process.env, {
    RUN_MODE: "mainnet-dry-run", HOSTED: "true", PUBLIC_URL: "https://gapguard.example.com", ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    SOLANA_RPC_URL: "http://127.0.0.1:1", SOLANA_WS_URL: "ws://127.0.0.1:1", WALLET_PRIVATE_KEY: "", WALLET_KEYPAIR_PATH: "",
    MAX_USD_PER_HEDGE: "100", MAX_DAILY_USD: "500", MIN_SECONDS_BETWEEN_HEDGES: "0", DATABASE_PATH: ":memory:", LOG_LEVEL: "silent",
  })
);

import { addDevice, confirmTest, notificationsWork, notifyDevices, removeDevice, sendTest } from "../src/notify/devices.js";
import { encryptFor, makeVapidKeys, vapidHeader } from "../src/notify/webPush.js";
import { getDb } from "../src/portfolio/db.js";
import { issueCode, signUp } from "../src/users/users.js";
import { Browser } from "./e2e/standIn.js";

const at = (id: string) => `https://fcm.googleapis.com/fcm/send/${id}`;
let made = 0;
const newUser = () => signUp({ email: `n${++made}@example.com`, password: "a long test password", invite: issueCode("invite", null, 60_000) });
let calls: { url: string; init: RequestInit }[] = [];
beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response(null, { status: 201 })));
});
afterAll(() => getDb().close());

describe("a notification", () => {
  it("is encrypted as in the standard's own example", () => {
    // RFC 8291, section 5.
    const b = (s: string) => Buffer.from(s, "base64url");
    const target = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };
    const fixed = { salt: b("DGv6ra1nlYgDCS1FRnbzlw"), privateKey: b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") };
    expect(encryptFor(target, "When I grow up, I want to be a watermelon", fixed).toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    );
  });

  it("carries a signature its push service can check", () => {
    const keys = makeVapidKeys();
    const [, claims, signature] = /^vapid t=(.+\..+)\.(.+), k=/.exec(vapidHeader(at("x"), keys, "https://gapguard.example.com"))!;
    const point = Buffer.from(keys.publicKey, "base64url");
    const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    expect(verify("sha256", Buffer.from(claims!), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(claims!.split(".")[1]!, "base64url").toString())).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "https://gapguard.example.com" });
  });

  it("reaches every browser of its user, readable there and to nobody else's", async () => {
    const [ann, ben] = [await newUser(), await newUser()];
    const [laptop, phone] = [new Browser(), new Browser()];
    addDevice(ann, laptop.subscription(at("laptop")), "s1");
    addDevice(ann, phone.subscription(at("phone")), "s2");
    addDevice(ben, new Browser().subscription(at("ben")), "s3");
    expect(await notifyDevices(ann, "Short near liquidation: TSLA ⚠️\n" + "é".repeat(2000))).toBe(true);
    expect(calls.map((c) => c.url).sort()).toEqual([at("laptop"), at("phone")]);
    const body = Buffer.from(calls.find((c) => c.url === at("phone"))!.init.body as Uint8Array);
    expect(phone.read(body)).toMatch(/^Short near liquidation: TSLA ⚠️\né+…$/);
    expect(body.length).toBeLessThan(4096);
    expect(() => laptop.read(body)).toThrow();
  });
});

describe("turning notifications on", () => {
  it.each(["http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://fcm.googleapis.com.evil.example/x", "https://evil.example/fcm.googleapis.com", "https://fcm.googleapis.com:8080/x", "https://169.254.169.254/latest", "nonsense", 5])(
    "refuses an address that isn't a browser's push service (%s)",
    async (endpoint) => {
      const user = await newUser();
      expect(() => addDevice(user, { ...new Browser().subscription(""), endpoint }, null)).toThrow(/can't be used/);
      expect(() => addDevice(user, { endpoint: at("k"), keys: { p256dh: "BAAA", auth: "AAAA" } }, null)).toThrow(/can't be used/);
    }
  );

  it("serves the last account that used the browser, which has to test it again", async () => {
    const [ann, ben] = [await newUser(), await newUser()];
    const shared = new Browser().subscription(at("shared"));
    addDevice(ann, shared, "s1");
    await sendTest(ann, shared.endpoint);
    confirmTest(ann, shared.endpoint);
    expect(notificationsWork(ann)).toBe(true);
    expect(() => confirmTest(ann, shared.endpoint)).toThrow(/new test/); // each test counts once
    await expect(sendTest(ben, shared.endpoint)).rejects.toThrow(/Turn notifications on/);
    removeDevice(ben, shared.endpoint);
    expect(notificationsWork(ann)).toBe(true); // nobody else can turn it off
    expect(addDevice(ben, shared, "s2")).toEqual({ tested: false });
    expect([notificationsWork(ann), notificationsWork(ben)]).toEqual([false, false]);
  });
});
