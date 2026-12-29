import { RiskLimitError } from "./riskLimits.js";

/** How far the live price and Kamino's may differ before a new short is refused. One of them may be wrong. */
export const MAX_PRICE_DISAGREEMENT_PCT = 10;
/** The worst sale and buyback accepted against the reference price, slippage included. */
export const MAX_SALE_LOSS_PCT = 3;
/** Looser than a sale: refusing to close leaves the user in a loan that may be heading for liquidation. */
export const MAX_BUYBACK_LOSS_PCT = 5;

function assertPrice(price: number, what: string): void {
  if (!Number.isFinite(price) || price <= 0) throw new RiskLimitError(`${what} isn't usable (${price}), so nothing was done`);
}

/**
 * The price to size a new short at. Two sources have to agree, and the higher one is used, so a price
 * that is too low can't make the short bigger than the dollars asked for.
 */
export function openingPrice(livePrice: number, oraclePrice: number): number {
  assertPrice(livePrice, "the live price");
  assertPrice(oraclePrice, "Kamino's price");
  const apartPct = (Math.abs(livePrice - oraclePrice) / Math.min(livePrice, oraclePrice)) * 100;
  if (apartPct > MAX_PRICE_DISAGREEMENT_PCT) {
    throw new RiskLimitError(
      `the live price ($${livePrice.toFixed(2)}) and Kamino's ($${oraclePrice.toFixed(2)}) are ${apartPct.toFixed(0)}% apart, ` +
        `so one of them may be wrong. No short is opened above ${MAX_PRICE_DISAGREEMENT_PCT}%`
    );
  }
  return Math.max(livePrice, oraclePrice);
}

const usable = (price: number) => Number.isFinite(price) && price > 0;

/**
 * The price a buyback is judged against: the live one, because Kamino's can lag. A live price far below Kamino's is
 * taken to be the wrong one, so that it can't stand in the way of closing.
 */
export function closingPrice(livePrice: number, oraclePrice: number): number {
  if (!usable(livePrice) && !usable(oraclePrice)) throw new RiskLimitError("there is no usable price, so nothing was done");
  if (!usable(livePrice)) return oraclePrice;
  return usable(oraclePrice) && livePrice < oraclePrice / (1 + MAX_LIVE_ABOVE_ORACLE_PCT / 100) ? oraclePrice : livePrice;
}

/** Above Kamino's price by more than this, a buyback needs a second yes. */
export const MAX_LIVE_ABOVE_ORACLE_PCT = 25;
const ASKED_AGAIN_FOR_MS = 10 * 60_000;
const doubts = new Map<string, { price: number; at: number }>();

/**
 * The live price and the quote come from the same company, so a wrong one could buy back at any price. When it is far
 * above Kamino's, the first try is refused with both prices. Trying again soon at about that price is the second yes,
 * so closing is never impossible.
 */
export function assertPriceBelievable(key: string, livePrice: number, oraclePrice: number, someoneIsThere: boolean, now = Date.now()): void {
  if (!usable(livePrice) || !usable(oraclePrice) || livePrice <= oraclePrice * (1 + MAX_LIVE_ABOVE_ORACLE_PCT / 100)) return;
  const shown = doubts.get(key);
  if (shown && now - shown.at <= ASKED_AGAIN_FOR_MS && livePrice <= shown.price * (1 + MAX_BUYBACK_LOSS_PCT / 100)) return;
  if (someoneIsThere) doubts.set(key, { price: livePrice, at: now });
  throw new RiskLimitError(
    `the live price ($${livePrice.toFixed(2)}) is far above Kamino's ($${oraclePrice.toFixed(2)}), so it may be wrong, and nothing was bought. ` +
      `Check the price somewhere else. If it is right, close the hedge again within 10 minutes`
  );
}

export function assertSalePrice(worstPrice: number, referencePrice: number): void {
  assertPrice(referencePrice, "the live price");
  const lossPct = (1 - worstPrice / referencePrice) * 100;
  if (!(lossPct <= MAX_SALE_LOSS_PCT)) {
    throw new RiskLimitError(`the sale could fetch as little as $${worstPrice.toFixed(2)}, ${lossPct.toFixed(1)}% below the $${referencePrice.toFixed(2)} market price (limit ${MAX_SALE_LOSS_PCT}%)`);
  }
}

export function assertBuybackPrice(worstPrice: number, referencePrice: number): void {
  const lossPct = (worstPrice / referencePrice - 1) * 100;
  if (!(lossPct <= MAX_BUYBACK_LOSS_PCT)) {
    throw new RiskLimitError(`the buyback could cost as much as $${worstPrice.toFixed(2)}, ${lossPct.toFixed(1)}% above the $${referencePrice.toFixed(2)} market price (limit ${MAX_BUYBACK_LOSS_PCT}%). Closing a smaller part may get a better price`);
  }
}
