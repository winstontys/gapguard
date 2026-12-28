import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, { RUN_MODE: "mainnet-dry-run", SOLANA_RPC_URL: "http://127.0.0.1:1", SOLANA_WS_URL: "ws://127.0.0.1:1", DATABASE_PATH: ":memory:", LOG_LEVEL: "silent" });
});

const { getReferenceClose } = await import("../src/market/referenceClose.js");

// A Thursday and Friday in January, in UTC. New York opens at 14:30 and closes at 21:00.
const THURSDAY_OPEN = Date.parse("2027-01-07T14:30:00Z");
const FRIDAY_OPEN = Date.parse("2027-01-08T14:30:00Z");
const FRIDAY_CLOSE = Date.parse("2027-01-08T21:00:00Z");
const MINUTE = 60_000;

let price: number;
let tradedAt: number;
let down: boolean;
let asked: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  down = false;
  asked = 0;
  vi.stubGlobal("fetch", async () => {
    asked++;
    if (down) return new Response("{}", { status: 500 });
    return Response.json({
      chart: { result: [{ meta: { regularMarketPrice: price, regularMarketTime: tradedAt / 1000 }, timestamp: [THURSDAY_OPEN / 1000, FRIDAY_OPEN / 1000], indicators: { quote: [{ open: [390, 388], close: [393.52, price] }] } }] },
    });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const at = (ts: number, p: number, traded = ts) => { vi.setSystemTime(ts); price = p; tradedAt = traded; };

describe("getReferenceClose", () => {
  it("gives yesterday's close as the last one while the market is open, next to the broker's price now", async () => {
    at(FRIDAY_OPEN + 60 * MINUTE, 382);
    expect(await getReferenceClose("A")).toMatchObject({ closePrice: 382, lastClose: { price: 393.52, date: "2027-01-07" } });
  });

  it("still measures from the last close before today's first trade is in", async () => {
    at(FRIDAY_OPEN + 1000, 393.52, THURSDAY_OPEN + 6.5 * 60 * MINUTE);
    expect((await getReferenceClose("B")).lastClose).toEqual({ price: 393.52, date: "2027-01-07" });
  });

  it("asks again every minute while the price moves, and rarely once it has settled", async () => {
    at(FRIDAY_CLOSE + MINUTE, 380, FRIDAY_CLOSE);
    await getReferenceClose("C");
    at(FRIDAY_CLOSE + 3 * MINUTE, 381, FRIDAY_CLOSE);
    expect((await getReferenceClose("C")).lastClose?.price).toBe(381);
    at(FRIDAY_CLOSE + 60 * MINUTE, 381, FRIDAY_CLOSE);
    await getReferenceClose("C");
    vi.setSystemTime(FRIDAY_CLOSE + 70 * MINUTE);
    await getReferenceClose("C");
    expect(asked).toBe(3);
  });

  it("keeps the last close through an outage until the market opens again, but never an older one", async () => {
    at(FRIDAY_CLOSE + 60 * MINUTE, 381, FRIDAY_CLOSE);
    await getReferenceClose("D");
    down = true;
    vi.setSystemTime(FRIDAY_CLOSE + 40 * 60 * MINUTE);
    expect((await getReferenceClose("D")).closePrice).toBe(381);
    vi.setSystemTime(Date.parse("2027-01-11T22:00:00Z")); // Monday, after a close it never saw
    await expect(getReferenceClose("D")).rejects.toThrow();
  });
});
