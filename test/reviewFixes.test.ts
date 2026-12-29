/** What a review found about real hedges: records that match the loan, reminders that are true, and no way to spend what isn't Afterbell's. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-live",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
});

const chain = vi.hoisted(() => ({ accounts: [] as { address: string; account: { debts: Map<string, number>; debtUsd: number; collateralUsd: number } }[], held: 0n }));
vi.mock("../src/hedge/wallets.js", async (original) => ({ ...(await original<object>()), readHedgeAccounts: async () => chain.accounts }));
vi.mock("../src/wallet/balances.js", () => ({ getRawTokenBalance: async () => chain.held, getSolBalance: async () => 1 }));
vi.mock("../src/market/gap.js", async (original) => ({ ...(await original<object>()), getPriceReading: async () => ({ livePrice: 100, token: { usd: 100, shares: 1 } }) }));

import { checkLoans, type LoanCheck } from "../src/hedge/loanCheck.js";
import { listStuckLoans } from "../src/hedge/openShorts.js";
import { assertPriceBelievable, closingPrice, comparedWithOracle } from "../src/hedge/priceCheck.js";
import type { GapReading } from "../src/market/gap.js";
import { addHolding, getDb, getRollingHedgeUsd, insertHedge, insertHedgeStep, leftoverStock, listHedgeFillsBetween, listHedgedTickers, listLedger, settleHedgeStep } from "../src/portfolio/db.js";
import { Protection, type ProtectionDeps } from "../src/protection/engine.js";
import { protectionShortShares } from "../src/protection/plan.js";
import { SettingsStore } from "../src/settings.js";
import { resolveTicker } from "../src/xstocks/resolver.js";

const MINT = resolveTicker("TSLAX")!.mint;
const FRIDAY_NOON = Date.parse("2027-01-08T17:00:00Z");
const FRIDAY_CLOSE = Date.parse("2027-01-08T21:00:00Z");
const MONDAY_OPEN = Date.parse("2027-01-11T14:30:00Z");
const MONDAY_CLOSE = Date.parse("2027-01-11T21:00:00Z");
const MINUTE = 60_000;

let now: number;
let messages: string[];
let online: boolean;
let gapPct: number;

const row = (extra: Partial<Parameters<typeof insertHedge>[0]> = {}) =>
  insertHedge({ ts: now, xstockTicker: "TSLAX", mint: MINT, side: "open", usdAmount: 100, priceUsd: 100, gapPctAtHedge: 0, txSignature: "x", status: "confirmed", triggeredBy: "approved", notes: null, ...extra });
const open = () => protectionShortShares(listHedgeFillsBetween("TSLAX", 0, now + 1)).total;

const gap = async (x: string): Promise<GapReading> => ({
  xstockTicker: x, underlyingTicker: x.slice(0, -1), livePrice: 100 + gapPct, token: { usd: 100 + gapPct, shares: 1 },
  referenceClose: 100, referenceCloseDate: "2027-01-08", lastClose: null, gapPct, marketOpen: false,
});
const make = (extra: Partial<ProtectionDeps> = {}) =>
  new Protection(new SettingsStore(), {
    now: () => now,
    risk: async () => ({ sizePct: 2, calmerPct: 90, risky: true, results: null }),
    gap,
    execute: async () => { throw new Error("not in this test"); },
    staleAccounts: () => new Set(),
    notify: async (text) => online && messages.push(text) > 0,
    walletMode: () => "approve",
    notReady: () => null,
    checkLoans: async () => ({ ended: [], reduced: [], stuck: [] }),
    ...extra,
  });

beforeEach(() => {
  getDb().exec("DELETE FROM holdings; DELETE FROM hedge_steps; DELETE FROM hedge_ledger; DELETE FROM hedge_proposals; DELETE FROM sent_notices; DELETE FROM settings_overrides;");
  Object.assign(chain, { accounts: [], held: 0n });
  now = FRIDAY_CLOSE + 30 * MINUTE;
  messages = [];
  online = true;
  gapPct = 0;
});

describe("the record of real hedges", () => {
  it("leaves practice hedges out", () => {
    row({ status: "dry-run" });
    expect(listHedgedTickers()).toEqual([]);
    expect(open()).toBe(0);
    expect(getRollingHedgeUsd(MINUTE, now)).toBe(0);
    row();
    expect(open()).toBe(1);
  });

  it("counts a failed hedge that did borrow towards the limits", () => {
    const failed = (borrow: "failed" | "confirmed") => settleHedgeStep(insertHedgeStep(row({ status: "failed" }), "borrow", { owner: "o" }), borrow);
    failed("failed");
    expect(getRollingHedgeUsd(MINUTE, now)).toBe(0);
    failed("confirmed");
    expect(getRollingHedgeUsd(MINUTE, now)).toBe(100);
  });

  it("ends a hedge whose loan is gone, but never one it can't see for sure", async () => {
    now = Date.now();
    row({ ts: now - 60 * MINUTE });
    expect((await checkLoans(now)).ended).toEqual([]); // no wallet to look at
    chain.accounts = [{ address: "a", account: { debts: new Map([[MINT, 1]]), debtUsd: 100, collateralUsd: 400 } }];
    expect((await checkLoans(now)).ended).toEqual([]);
    chain.accounts = [{ address: "a", account: { debts: new Map(), debtUsd: 0, collateralUsd: 10 } }];
    expect((await checkLoans(now - 55 * MINUTE)).ended).toEqual([]); // too fresh to be sure
    expect((await checkLoans(now)).ended).toEqual([]); // could be one wrong answer
    expect((await checkLoans(now + MINUTE)).ended).toEqual([]);
    expect((await checkLoans(now + 5 * MINUTE)).ended).toEqual(["TSLAX"]);
    expect(protectionShortShares(listHedgeFillsBetween("TSLAX", 0, Date.now() * 2)).total).toBe(0);
    expect(listLedger().at(-1)).toMatchObject({ side: "unwind", triggeredBy: "elsewhere" });
    expect((await checkLoans(now + 60 * MINUTE)).ended).toEqual([]);
  });

  it("keeps a hedge whose loan was only missing for a moment", async () => {
    now = Date.now();
    row({ ts: now - 60 * MINUTE });
    const loan = (qty: number) => (chain.accounts = [{ address: "a", account: { debts: new Map(qty ? [[MINT, qty]] : []), debtUsd: qty * 100, collateralUsd: 400 } }]);
    for (const [minutes, qty] of [[0, 0], [5, 1.002], [10, 0], [12, 0]] as const) {
      loan(qty);
      expect(await checkLoans(now + minutes * MINUTE)).toMatchObject({ ended: [], reduced: [] });
    }
    expect(open()).toBe(1);
  });

  it("notices when the lender sold part of it", async () => {
    now = Date.now();
    row({ ts: now - 60 * MINUTE });
    chain.accounts = [{ address: "a", account: { debts: new Map([[MINT, 0.3]]), debtUsd: 30, collateralUsd: 100 } }];
    expect((await checkLoans(now)).reduced).toEqual([]);
    expect(await checkLoans(now + 5 * MINUTE)).toMatchObject({ ended: [], reduced: [{ xstockTicker: "TSLAX", left: 0.3 }] });
    expect(protectionShortShares(listHedgeFillsBetween("TSLAX", 0, Date.now() * 2)).total).toBeCloseTo(0.3);
    expect((await checkLoans(now + 15 * MINUTE)).reduced).toEqual([]);
  });

  it("knows a loan that was never sold from stock that is the user's own", async () => {
    chain.accounts = [{ address: "So11111111111111111111111111111111111111112", account: { debts: new Map([[MINT, 1]]), debtUsd: 100, collateralUsd: 400 } }];
    chain.held = 100_000_000n;
    expect(leftoverStock("TSLAX")).toBeNull();
    const id = row({ status: "failed" });
    settleHedgeStep(insertHedgeStep(id, "borrow", { owner: "o", qtyBase: "100000000" }), "confirmed");
    expect(leftoverStock("TSLAX")).toEqual({ qty: 100_000_000n, boughtAt: null });
    expect(await listStuckLoans()).toEqual([{ xstockTicker: "TSLAX", usd: 100 }]);
    row({ side: "unwind" });
    expect(leftoverStock("TSLAX")).toBeNull();
  });
});

describe("the price a buyback is judged by", () => {
  it("is the live one, unless that is far too low", () => {
    expect(closingPrice(100, 110)).toBe(100);
    expect(closingPrice(20, 100)).toBe(100);
    expect(closingPrice(Number.NaN, 100)).toBe(100);
    expect(() => closingPrice(0, 0)).toThrow(/no usable price/);
  });

  it("needs a second yes when the live one is far above Kamino's", () => {
    const at = 1_000_000;
    const close = (key: string, live: number, now: number, there = true) => () => assertPriceBelievable(key, "close", live, 100, there, now);
    expect(close("a", 109, at)).not.toThrow();
    expect(close("a", 200, at)).toThrow(/may be wrong/);
    expect(close("b", 200, at)).toThrow(/may be wrong/);
    expect(close("a", 200, at + 50)).toThrow(/may be wrong/); // a double press isn't a second look
    expect(close("a", 260, at + 3000)).toThrow(/may be wrong/);
    expect(close("a", 261, at + 6000)).not.toThrow();
    expect(close("a", 261, at + 11 * MINUTE)).toThrow(/may be wrong/);
    // Nobody there to say yes.
    expect(close("c", 124, at, false)).not.toThrow();
    for (let i = 0; i < 2; i++) expect(close("c", 200, at + i * 5000, false)).toThrow(/may be wrong/);
  });

  it("needs one for opening when it is well below Kamino's, and the wallet's text says so", () => {
    const at = 1_000_000;
    const open = (live: number, now: number) => () => assertPriceBelievable("d", "open", live, 100, true, now);
    expect(open(97, at)).not.toThrow();
    expect(open(130, at)).not.toThrow(); // sells high, which costs nothing
    expect(open(91, at)).toThrow(/10% below Kamino's/);
    expect(open(85, at + 5000)).toThrow(/below Kamino's/); // worse than what was shown
    expect(open(85, at + 10_000)).not.toThrow();
    expect(comparedWithOracle("open", 88, 100)).toMatch(/12% less than Kamino's price/);
    expect(comparedWithOracle("close", 130, 100)).toMatch(/30% more than Kamino's price/);
    expect(comparedWithOracle("open", 99, 100)).toBe("");
  });
});

describe("a wallet that asks each time", () => {
  const proposals = (p: Protection) => p.proposalsView() as { id: number; side: string; usdAmount: number; reason: string; ticker: string }[];

  it("is reminded to close a hedge opened by hand, and not overnight", async () => {
    now = FRIDAY_CLOSE - 60 * MINUTE;
    row({ triggeredBy: "manual:web" });
    const protection = make();
    await protection.tick();
    expect(proposals(protection)).toEqual([]);
    now = MONDAY_OPEN + MINUTE;
    await protection.tick();
    expect(proposals(protection)).toMatchObject([{ side: "unwind", usdAmount: 100 }]);
    expect(messages.join()).toContain("Close the TSLA hedge?");
    now = MONDAY_CLOSE - 5 * MINUTE;
    await protection.tick();
    expect(proposals(protection)).toEqual([]);
    expect(messages.at(-1)).toContain("stays open tonight");
    const said = messages.length;
    now = MONDAY_CLOSE + 5 * 60 * MINUTE;
    await protection.tick();
    expect(messages).toHaveLength(said);
  });

  it("isn't offered the same room twice", async () => {
    addHolding("TSLA", "TSLAX", 10);
    addHolding("QQQ", "QQQX", 10);
    new SettingsStore().update({ maxUsdPerHedge: 400, maxDailyUsd: 500 });
    const protection = make();
    await protection.tick();
    now += MINUTE;
    await protection.tick();
    expect(proposals(protection).reduce((sum, p) => sum + p.usdAmount, 0)).toBeLessThanOrEqual(500);
  });

  it("gets a question again that didn't arrive, but not once it is decided", async () => {
    addHolding("TSLA", "TSLAX", 1);
    online = false;
    const protection = make();
    await protection.tick();
    online = true;
    now += 2 * MINUTE;
    await protection.tick();
    expect(messages.filter((m) => m.startsWith("*Hedge TSLA"))).toHaveLength(1);

    getDb().exec("DELETE FROM hedge_proposals");
    online = false;
    now += MINUTE;
    await protection.tick();
    protection.decline(proposals(protection)[0]!.id);
    online = true;
    now += 30 * MINUTE;
    await protection.tick();
    expect(messages.filter((m) => m.startsWith("*Hedge TSLA"))).toHaveLength(1);
  });

  it("is told about a question nobody answered", async () => {
    addHolding("TSLA", "TSLAX", 1);
    const protection = make();
    await protection.tick();
    now = FRIDAY_CLOSE + 121 * MINUTE;
    await protection.tick();
    expect(messages.at(-1)).toMatch(/TSLA was not hedged tonight[^]*Nobody answered in time/);
  });

  it("needs a yes to a big price move, even when it happened after the question", async () => {
    addHolding("TSLA", "TSLAX", 1);
    const execute = vi.fn(async () => ({ side: "open" as const, ticker: "TSLAX", live: true, usdAmount: 50, priceUsd: 85, gapPct: -15, signatures: [] }));
    const protection = make({ execute });
    await protection.tick();
    const [asked] = proposals(protection);
    gapPct = -15;
    await expect(protection.approve(asked!.id)).rejects.toThrow(/approve it again/);
    expect(execute).not.toHaveBeenCalled();
    await protection.approve(asked!.id);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("hears ahead of time what is still missing, with the time and not too late", async () => {
    addHolding("TSLA", "TSLAX", 1);
    now = FRIDAY_NOON + 2 * 60 * MINUTE + 30 * MINUTE;
    const protection = make({ notReady: () => "turn on notifications." });
    await protection.tick();
    expect(messages.join()).toMatch(/may suggest a hedge[^]*Before that: turn on notifications/);
    expect(messages.join()).toContain("3:50 PM New York time");
  });

  it("hears that a hedge is gone once, and about a loan that hedges nothing every hour", async () => {
    let loans: LoanCheck = { ended: ["TSLAX"], reduced: [], stuck: [{ xstockTicker: "QQQX", usd: 50 }] };
    const protection = make({ checkLoans: async () => loans });
    await protection.tick();
    loans = { ...loans, ended: [] };
    expect(messages.filter((m) => m.includes("hedge is gone"))).toHaveLength(1);
    for (let i = 0; i < 12; i++) { now += 6 * MINUTE; await protection.tick(); }
    expect(messages.filter((m) => m.includes("NOT hedged on QQQ"))).toHaveLength(2);
    expect(protection.holdingView("QQQ", "QQQX", 50)).toMatchObject({ status: "unhedged" });
  });

  it("hears about its loans while hedging is stopped too, and about one that shrank", async () => {
    new SettingsStore().set("paused", true);
    const protection = make({ checkLoans: async () => ({ ended: [], reduced: [{ xstockTicker: "TSLAX", left: 0.3 }], stuck: [{ xstockTicker: "QQQX", usd: 50 }] }) });
    await protection.tick();
    expect(messages.join()).toMatch(/TSLA hedge got smaller[^]*about 30% of it is left/);
    expect(messages.join()).toContain("NOT hedged on QQQ");
  });
});
