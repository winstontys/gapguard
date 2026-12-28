import { describe, expect, it } from "vitest";
import { closedHoursPnl, hedgePnlAt, pickReopenWindow, priceAt } from "../src/market/reconcileMath.js";

describe("priceAt", () => {
  const tape = [
    { ts: 1000, price: 10 },
    { ts: 2000, price: 20 },
    { ts: 3000, price: 30 },
  ];

  it("returns the price at an exact timestamp", () => {
    expect(priceAt(tape, 2000)).toBe(20);
  });

  it("returns the last price before a timestamp between points", () => {
    expect(priceAt(tape, 2500)).toBe(20);
  });

  it("returns the final price for a timestamp past the tape", () => {
    expect(priceAt(tape, 9999)).toBe(30);
  });

  it("returns null when the tape starts after the timestamp", () => {
    expect(priceAt(tape, 500)).toBeNull();
  });

  it("returns null for an empty tape", () => {
    expect(priceAt([], 1000)).toBeNull();
  });
});

describe("hedgePnlAt", () => {
  it("profits when the stock falls after a short", () => {
    // short $1,000 at $100 = 10 sh, marked at $90 -> +$100
    const { pnlUsd, netShares } = hedgePnlAt([{ side: "open", usdAmount: 1000, priceUsd: 100 }], 90);
    expect(pnlUsd).toBeCloseTo(100);
    expect(netShares).toBeCloseTo(-10);
  });

  it("loses when the stock rises after a short", () => {
    expect(hedgePnlAt([{ side: "open", usdAmount: 1000, priceUsd: 100 }], 110).pnlUsd).toBeCloseTo(-100);
  });

  it("locks in P&L on a full unwind, independent of the mark price", () => {
    // short 10 sh at $100, buy 10 sh back at $95 -> +$50 no matter where it opens
    const events = [
      { side: "open" as const, usdAmount: 1000, priceUsd: 100 },
      { side: "unwind" as const, usdAmount: 950, priceUsd: 95 },
    ];
    expect(hedgePnlAt(events, 50).pnlUsd).toBeCloseTo(50);
    expect(hedgePnlAt(events, 200).pnlUsd).toBeCloseTo(50);
  });

  it("is zero with no hedges", () => {
    expect(hedgePnlAt([], 123).pnlUsd).toBe(0);
  });
});

describe("pickReopenWindow", () => {
  const bar = (date: string, iso: string, open: number | null, close: number | null) => ({
    date,
    sessionStartTs: Date.parse(iso),
    open,
    close,
  });
  // Real AAPL daily bars around Labor Day 2026 (Mon 2026-09-07 closed); 09:30 EDT = 13:30 UTC.
  const bars = [
    bar("2026-09-03", "2026-09-03T13:30:00Z", 324.87, 328.21),
    bar("2026-09-04", "2026-09-04T13:30:00Z", 328.31, 319.97),
    bar("2026-09-08", "2026-09-08T13:30:00Z", 317.1, 316.22),
  ];

  it("spans a long weekend: Friday's close to Tuesday's open", () => {
    const w = pickReopenWindow(bars, Date.parse("2026-09-08T15:00:00Z"));
    expect(w?.closed.date).toBe("2026-09-04");
    expect(w?.closed.close).toBe(319.97);
    expect(w?.reopened.date).toBe("2026-09-08");
    expect(w?.reopened.open).toBe(317.1);
  });

  it("ignores bars for sessions that haven't started yet", () => {
    const w = pickReopenWindow(bars, Date.parse("2026-09-05T15:00:00Z"));
    expect(w?.closed.date).toBe("2026-09-03");
    expect(w?.reopened.date).toBe("2026-09-04");
  });

  it("returns null while the latest session's open hasn't printed", () => {
    const pending = [...bars.slice(0, 2), bar("2026-09-08", "2026-09-08T13:30:00Z", null, null)];
    expect(pickReopenWindow(pending, Date.parse("2026-09-08T13:30:05Z"))).toBeNull();
  });
});

describe("closedHoursPnl", () => {
  const at = { sessionStartTs: 100, closeTs: 200, closePrice: 90, openPrice: 80 };
  const e = (ts: number, side: "open" | "unwind", usdAmount: number, priceUsd: number) => ({ ts, side, usdAmount, priceUsd });

  it("counts a hedge opened before the close from its own price", () => {
    const { pnlUsd, hedges } = closedHoursPnl([e(190, "open", 1000, 100)], at);
    expect(pnlUsd).toBeCloseTo(200);
    expect(hedges).toHaveLength(1);
  });
  it("leaves out last night's hedge, closed after this morning's opening", () => {
    expect(closedHoursPnl([e(10, "open", 1000, 100), e(101, "unwind", 900, 90)], at)).toEqual({ pnlUsd: 0, hedges: [] });
  });
  it("counts a hedge left open for days only from this close", () => {
    const { pnlUsd, hedges } = closedHoursPnl([e(10, "open", 1000, 100)], at);
    expect(pnlUsd).toBeCloseTo(100);
    expect(hedges).toHaveLength(1);
  });
  it("counts one closed during the night at what it was closed for", () => {
    expect(closedHoursPnl([e(190, "open", 1000, 100), e(250, "unwind", 950, 95)], at).pnlUsd).toBeCloseTo(50);
  });
});

describe("closedHoursPnl with hedges by hand and by protection", () => {
  it("closes what protection opened first, like the trade history", () => {
    const events = [
      { ts: 1, side: "open" as const, usdAmount: 100, priceUsd: 100, triggeredBy: "manual:web" },
      { ts: 2, side: "open" as const, usdAmount: 200, priceUsd: 200, triggeredBy: "auto" },
      { ts: 30, side: "unwind" as const, usdAmount: 150, priceUsd: 150, triggeredBy: "auto:reopen" },
    ];
    const { pnlUsd, hedges } = closedHoursPnl(events, { sessionStartTs: 0, closeTs: 10, closePrice: 200, openPrice: 150 });
    expect(pnlUsd).toBeCloseTo(50 - 50);
    expect(hedges.map((h) => h.triggeredBy)).toEqual(["auto", "manual:web"]);
  });
});
