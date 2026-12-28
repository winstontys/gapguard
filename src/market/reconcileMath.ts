import type { DailyBar } from "./referenceClose.js";

export interface HedgeEvent {
  side: "open" | "unwind";
  usdAmount: number;
  priceUsd: number;
}

/** triggered_by values written by protection, as opposed to "manual:...". */
export const PROTECTION_OPENS = new Set(["approved", "auto"]);

/** Which open hedge a buy-back closes: the oldest that protection opened, then the oldest opened by hand. The same order as `protectionShortShares`. */
export function nextToClose(opens: { triggeredBy?: string | null }[]): number {
  return Math.max(0, opens.findIndex((o) => PROTECTION_OPENS.has(o.triggeredBy ?? "")));
}

/**
 * Mark-to-price P&L of a sequence of short-hedge trades: "open" short-sells
 * `usdAmount` of the xStock at `priceUsd`, "unwind" buys `usdAmount` back.
 * Cash-plus-position accounting, so any mix of opens and partial unwinds
 * values correctly without having to pair individual fills.
 */
export function hedgePnlAt(events: HedgeEvent[], markPrice: number): { pnlUsd: number; netShares: number } {
  let cash = 0;
  let shares = 0;
  for (const e of events) {
    const qty = e.usdAmount / e.priceUsd;
    if (e.side === "open") {
      cash += e.usdAmount;
      shares -= qty;
    } else {
      cash -= e.usdAmount;
      shares += qty;
    }
  }
  return { pnlUsd: cash + shares * markPrice, netShares: shares };
}

/**
 * What hedges gained or lost while the market was closed, and how many there were. One carried in from an
 * earlier session counts from this close, like the shares it covers. One opened in the session that led up to
 * the close, or after it, counts from its own price. `events` are oldest first and end at the reopening.
 */
export function closedHoursPnl<E extends HedgeEvent & { ts: number; triggeredBy?: string | null }>(
  events: E[],
  at: { sessionStartTs: number; closeTs: number; closePrice: number; openPrice: number }
): { pnlUsd: number; hedges: E[] } {
  const lots: { event: E; shares: number; base: number }[] = [];
  const counted = new Set<E>();
  let pnlUsd = 0;
  const count = (lot: (typeof lots)[number], shares: number, price: number) => {
    pnlUsd += shares * (lot.base - price);
    // Buying back leaves a sliver, which isn't a hedge.
    if (shares * price >= 1) counted.add(lot.event);
  };
  for (const event of events) {
    let shares = event.usdAmount / event.priceUsd;
    if (event.side === "open") {
      lots.push({ event, shares, base: event.ts < at.sessionStartTs ? at.closePrice : event.priceUsd });
      continue;
    }
    while (shares > 1e-9 && lots.length > 0) {
      const next = nextToClose(lots.map((l) => l.event));
      const lot = lots[next]!;
      const part = Math.min(shares, lot.shares);
      if (event.ts > at.closeTs) count(lot, part, event.priceUsd);
      shares -= part;
      lot.shares -= part;
      if (lot.shares <= 1e-9) lots.splice(next, 1);
    }
  }
  for (const lot of lots) count(lot, lot.shares, at.openPrice);
  return { pnlUsd, hedges: [...counted] };
}

export interface PricePoint {
  ts: number;
  price: number;
}

/** Last price at or before `ts` from an ascending tape, or null if the tape starts later. */
export function priceAt(points: PricePoint[], ts: number): number | null {
  let latest: number | null = null;
  for (const point of points) {
    if (point.ts > ts) break;
    latest = point.price;
  }
  return latest;
}

export interface ReopenWindow {
  /** The session whose close started the gap. */
  closed: DailyBar & { close: number };
  /** The session whose official open ended it. */
  reopened: DailyBar & { open: number };
}

/**
 * The most recent close->open window from daily bars (oldest first) whose
 * reopen has already printed an official open. Null if the latest started
 * session hasn't printed its open yet, or there aren't two usable bars.
 */
export function pickReopenWindow(bars: DailyBar[], now: number): ReopenWindow | null {
  const started = bars.filter((b) => b.sessionStartTs <= now);
  const reopened = started[started.length - 1];
  const closed = started[started.length - 2];
  if (!reopened || !closed || reopened.open === null || closed.close === null) return null;
  return { closed: { ...closed, close: closed.close }, reopened: { ...reopened, open: reopened.open } };
}
