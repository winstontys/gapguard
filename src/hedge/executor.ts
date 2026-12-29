import { config, isLiveMode } from "../config.js";
import { logger } from "../logger.js";
import { resolveTicker, type XStockEntry } from "../xstocks/resolver.js";
import { resolveUnderlying } from "../xstocks/underlying.js";
import { getGapReading, getPriceReading, type PriceReading } from "../market/gap.js";
import type { TokenPrice } from "../market/priceFeed.js";
import { hedgePnlAt } from "../market/reconcileMath.js";
import { protectionShortShares } from "../protection/plan.js";
import { assertNothingHalfFinished, simulatedOpenUsd } from "./openShorts.js";
import { assertCanSign, assertOnlyOurLoans, currentHedgeWallet, hedgeWalletMode, leavesOnlyInterest, loanToClose, mayHoldOurSecurity, readHedgeAccounts, walletToClose } from "./wallets.js";
import { assertHedgeAllowed, assertLtvAllowed, assertOpenTotalAllowed, assertUnwindAllowed, RiskLimitError, WalletSpentError } from "./riskLimits.js";
import { askedNow, stopsPressed, type AskedAt, type Settings } from "../settings.js";
import { finishHedge, insertHedge, leftoverStock, FOREVER, listHedgeFillsBetween, listHedgeSteps, listPendingHedges } from "../portfolio/db.js";
import { accountsToOpen, executeSwap, getQuote, precheckSwap, prepareSwap, USDC_MINT, type JupiterQuote } from "./jupiter.js";
import { assertBuybackPrice, assertPriceBelievable, assertSalePrice, closingPrice, comparedWithOracle, openingPrice } from "./priceCheck.js";
import { OutcomeUnknownError, runStep, withHedgeLock } from "./journal.js";
import { executeKaminoOp, getShortContext, prepareKaminoOp, sendKaminoOp, type KaminoAccount, type KaminoOp } from "./kamino.js";
import { affordableRepay, buybackRaw, collateralTopUpUsd, projectedLtv, toRaw, toRawCeil } from "./shortMath.js";
import { notificationsWork } from "../notify/devices.js";
import { currentUserId } from "../users/context.js";
import { getRawTokenBalance } from "../wallet/balances.js";
import { getConnection } from "../wallet/connection.js";
import { sendBuilt, type BuiltTx, type HedgeWallet } from "../wallet/hedgeWallet.js";
import { assertLocalCopy, isLocalCopy } from "../wallet/localCopy.js";
import { redact } from "../redact.js";
import { agreedToRisks } from "../users/risks.js";
import { simulateRaw, TxRejectedError, type OnSigned } from "../wallet/send.js";

export type HedgeSide = "open" | "unwind";

export interface HedgeOutcome {
  side: HedgeSide;
  ticker: string;
  live: boolean;
  usdAmount: number;
  priceUsd: number;
  /** Null for a close made while the stock market's own price couldn't be read. */
  gapPct: number | null;
  signatures: string[];
  detail?: string;
  /** Set when only part could be closed: what is still open, why, and what happens next. */
  rest?: string;
  /** Set when the hedge is closed but the USDC security is still at the lender. */
  securityLeft?: string;
}

const USDC_DECIMALS = 6;
const SLIPPAGE_BPS = 100;
// Headroom when buying back to repay: interest accrues between the quote and the repay landing.
const BUYBACK_BUFFER_BPS = 50n;

export interface LiveResult {
  usdAmount: number;
  priceUsd: number;
  signatures: string[];
  detail: string;
  rest?: string;
  securityLeft?: string;
}

function usdcFromRaw(raw: bigint): string {
  return `$${(Number(raw) / 10 ** USDC_DECIMALS).toFixed(2)}`;
}

function errMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

const worstSale = (quote: JupiterQuote, xstock: XStockEntry) => Number(quote.otherAmountThreshold) / 10 ** USDC_DECIMALS / (Number(quote.inAmount) / 10 ** xstock.decimals);

/** Quote for selling an xStock, refused if even its worst case is far below `referencePrice`. */
async function saleQuote(xstock: XStockEntry, qtyBase: bigint, referencePrice: number): Promise<JupiterQuote> {
  const quote = await getQuote(xstock.mint, USDC_MINT, qtyBase, SLIPPAGE_BPS);
  assertSalePrice(worstSale(quote, xstock), referencePrice);
  return quote;
}

/** The amount as wallets show it, so the user can compare the two. */
const tokens = (raw: bigint, xstock: XStockEntry, shares: number) => `${((Number(raw) / 10 ** xstock.decimals) * shares).toFixed(6)} ${xstock.ticker}`;
/** Per share, to record. */
const salePrice = (quote: JupiterQuote, xstock: XStockEntry, shares: number) =>
  Number(quote.outAmount) / 10 ** USDC_DECIMALS / (Number(quote.inAmount) / 10 ** xstock.decimals) / shares;

const sellText = (quote: JupiterQuote, xstock: XStockEntry, shares: number) =>
  `Sell the borrowed ${tokens(BigInt(quote.inAmount), xstock, shares)} for at least ${usdcFromRaw(BigInt(quote.otherAmountThreshold))} USDC. This is the hedge.`;

/** A swap the user approved together with the transaction before it. */
interface SignedSwap {
  built: BuiltTx;
  priceUsd: number;
}

/** About 14 seconds: enough to send and confirm several transactions one after another. */
const BLOCKS_TO_SEND = 35;

/**
 * Asks for several transactions at once, so the user approves a hedge in one go and can't leave between
 * its halves. The first is tried without signing before they are bothered with it.
 */
async function signTogether(wallet: HedgeWallet, txs: BuiltTx[], beforeSend?: () => void): Promise<BuiltTx[]> {
  const first = txs[0];
  if (first) {
    const trial = await simulateRaw(getConnection(), first.tx.serialize());
    if (trial.err) throw new TxRejectedError(`it failed a test run, so nothing was sent: ${JSON.stringify(trial.err)} ${trial.logs.slice(-4).join(" ")}`);
  }
  beforeSend?.();
  const signed = await wallet.sign(txs);
  // The later ones wait for the first to confirm. If they ran out meanwhile, a loan would be left with no hedge.
  const height = await getConnection().getBlockHeight("confirmed");
  if (Math.min(...signed.map((t) => t.lastValidBlockHeight)) - height < BLOCKS_TO_SEND) {
    throw new RiskLimitError("your wallet's answer came too late for the network, so nothing was sent. Try again and approve it a little sooner");
  }
  return signed;
}

/** True if a step that failed with this certainly had no effect, so it can be asked for again. */
function hadNoEffect(err: unknown): boolean {
  return err instanceof TxRejectedError || err instanceof RiskLimitError;
}

/** Second half of opening a short: sells the borrowed xStock for USDC through Jupiter. Also used by recovery. */
export async function sellBorrowed(
  hedgeId: number,
  wallet: HedgeWallet,
  xstock: XStockEntry,
  qtyBase: bigint,
  live: TokenPrice,
  approved?: SignedSwap
): Promise<{ signature: string; priceUsd: number }> {
  const step = (priceUsd: number, send: Parameters<typeof runStep>[3]) =>
    runStep(hedgeId, "sell", { owner: wallet.owner.toBase58(), qtyBase: qtyBase.toString(), priceUsd, shares: live.shares }, send);
  if (approved) {
    try {
      const signature = await step(approved.priceUsd, (onSigned) => sendBuilt(approved.built, onSigned));
      return { signature, priceUsd: approved.priceUsd };
    } catch (err) {
      if (!hadNoEffect(err)) throw err;
      logger.warn({ err, hedgeId }, "the approved sale couldn't be used any more, asking again");
    }
  }
  const quote = await saleQuote(xstock, qtyBase, live.usd);
  const priceUsd = salePrice(quote, xstock, live.shares);
  const signature = await step(priceUsd, (onSigned) => executeSwap(wallet, quote, sellText(quote, xstock, live.shares), onSigned));
  return { signature, priceUsd };
}

/** A limited wallet that runs out halfway leaves a loan with no hedge, so it has to have room for all of it. */
async function assertRoomFor(wallet: HedgeWallet, needs: { mint: string; amount: bigint }[], opening = false): Promise<void> {
  for (const { mint, amount } of needs) {
    const left = await wallet.spendable?.(mint);
    if (left === undefined || left.left >= amount) continue;
    if (left.limit === 0n) throw new WalletSpentError("the separate wallet wasn't set up for this stock. Take away its access and set it up again to include it");
    if (left.limit < amount) {
      throw new WalletSpentError("this is more than the separate wallet's limit ever allows. Hedge less, or take away its access and set it up again with a bigger one");
    }
    const refills = `It refills in about ${Math.max(1, Math.ceil(left.refillsInMs / 3_600_000))} hours`;
    if (opening) throw new WalletSpentError(`earlier hedges used up part of the separate wallet's limit, and what is left isn't enough to open this one and close it again. ${refills}`);
    throw new RiskLimitError(`the separate wallet's limit doesn't leave enough room for this. ${refills}. To close a hedge sooner, cancel the separate wallet and approve the closing yourself`);
  }
}

/** What opening an account for a token costs at most, for tokens with a few extensions. */
const ACCOUNT_LAMPORTS = 2_200_000n;
/** Routes rarely go through more tokens than this. If one does, closing falls back to a single pool. */
const ACCOUNTS_TO_CLOSE = 3n;
/**
 * In the key's own account before opening: the sale and the buyback at the most each may cost
 * (MAX_SWAP_FEE_LAMPORTS), borrowing and repaying at theirs (MAX_LOAN_FEE_LAMPORTS), the small fixed fees, and the 0.0009 SOL an account can't go below.
 */
export const FEES_TO_CLOSE = 5_000_000n;
/** Deposits for the accounts Kamino opens for someone's first loan. */
const FIRST_LOAN_LAMPORTS = 40_000_000n;
/** A hedge loses money when the stock rises, so this much of it has to be in the wallet on top of the security, or it couldn't be closed again. */
const ROOM_TO_CLOSE = 0.25;
/** Real hedges need 4 to 6 times their size. More than this means a wrong answer from the network. */
const MOST_SECURITY_TIMES = 10;
/** Below this, or below a tenth of what is open, closing part of a hedge isn't worth the fees. */
const MIN_PART_USD = 1;

/** A hedge that can't be bought back is the worst outcome, so the SOL for that has to be there before one is opened. */
async function assertSolToClose(wallet: HedgeWallet, sale: JupiterQuote, firstLoan: boolean): Promise<void> {
  const sol = await wallet.spendableSol?.();
  const needed = (BigInt(await accountsToOpen(wallet.owner, sale)) + ACCOUNTS_TO_CLOSE) * ACCOUNT_LAMPORTS;
  if (!sol) {
    const all = needed + FEES_TO_CLOSE + (firstLoan ? FIRST_LOAN_LAMPORTS : 0n);
    const held = BigInt(await getConnection().getBalance(wallet.owner));
    if (held >= all) return;
    throw new RiskLimitError(
      `this hedge needs about ${(Number(all) / 1e9).toFixed(3)} SOL for network costs, most of it refundable deposits, and your wallet has ${(Number(held) / 1e9).toFixed(3)}. Add SOL on the Solana network first`
    );
  }
  if (sol.left >= needed && sol.feesLeft >= FEES_TO_CLOSE) return;
  throw new WalletSpentError(
    sol.low || sol.feesLeft < FEES_TO_CLOSE
      ? "the separate wallet is low on SOL for network costs, so a hedge might not be closed again. Add money to it, which tops that up as well"
      : `the separate wallet's limit for network costs doesn't leave enough to close a hedge again. It refills in about ${Math.max(1, Math.ceil(sol.refillsInMs / 3_600_000))} hours`
  );
}

/**
 * Opens a real short: tops USDC collateral up to HEDGE_TARGET_LTV, borrows the
 * xStock from Kamino's xStocks Market, then sells it for USDC through Jupiter.
 */
async function openShort(
  hedgeId: number,
  wallet: HedgeWallet,
  xstock: XStockEntry,
  usdAmount: number,
  live: TokenPrice,
  settings: () => Settings,
  beforeSend: () => void
): Promise<LiveResult> {
  const { owner } = wallet;
  await wallet.assertUsable?.();
  await assertOnlyOurLoans(wallet);
  const ctx = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
  if (!ctx.borrowable) {
    throw new RiskLimitError(`${ctx.notBorrowableReason} - hedge that exposure through SPY or QQQ instead`);
  }

  // Kamino's own total, so interest, price rises and loans taken outside this app count too.
  const elsewhere = (await readHedgeAccounts([xstock.mint])).filter((a) => a.address !== owner.toBase58());
  assertOpenTotalAllowed(elsewhere.reduce((sum, a) => sum + a.account.debtUsd, ctx.account.debtUsd), usdAmount, settings());

  const qty = usdAmount / openingPrice(live.usd, ctx.oraclePriceUsd);
  assertPriceBelievable(`${currentUserId()}:${xstock.ticker}`, "open", live.usd, ctx.oraclePriceUsd, wallet.interactive);
  if (qty > ctx.availableQty) {
    throw new RiskLimitError(`Kamino only has ${ctx.availableQty.toFixed(4)} ${xstock.ticker} available to borrow`);
  }

  const sizing = {
    collateralUsd: ctx.account.collateralUsd,
    debtUsdBorrowFactorAdjusted: ctx.account.debtUsdBorrowFactorAdjusted,
    newDebtUsd: usdAmount,
    borrowFactor: ctx.borrowFactor,
    targetLtv: config.HEDGE_TARGET_LTV,
  };
  const topUpUsd = collateralTopUpUsd(sizing);
  const ltvAfter = projectedLtv({ ...sizing, topUpUsd });
  assertLtvAllowed(ltvAfter);
  if (topUpUsd > (usdAmount + ctx.account.debtUsd) * MOST_SECURITY_TIMES) {
    throw new RiskLimitError(`Kamino seems to ask for $${topUpUsd.toFixed(0)} of security for a $${usdAmount.toFixed(2)} hedge, which can't be right, so nothing was done`);
  }

  const depositUsdcBase = toRawCeil(topUpUsd, USDC_DECIMALS);
  const usdcHeld = await getRawTokenBalance(owner, USDC_MINT);
  const usdcNeeded = depositUsdcBase + toRawCeil(usdAmount * ROOM_TO_CLOSE, USDC_DECIMALS);
  if (usdcNeeded > usdcHeld) {
    throw new RiskLimitError(
      `a $${usdAmount.toFixed(2)} hedge needs ${usdcFromRaw(usdcNeeded)} USDC in your wallet: ${usdcFromRaw(depositUsdcBase)} as security, and the rest so you can still close it if the stock rises. ` +
        `It has ${usdcFromRaw(usdcHeld)}. Add USDC on the Solana network, or choose a smaller hedge`
    );
  }

  const qtyBase = toRaw(qty, xstock.decimals);
  // Room to close it again before the limit refills as well, even if the price has gone up.
  await assertRoomFor(wallet, [
    { mint: USDC_MINT, amount: depositUsdcBase + toRawCeil(usdAmount * 1.05, USDC_DECIMALS) },
    { mint: xstock.mint, amount: (qtyBase * 202n) / 100n },
  ], true);
  // Tried before borrowing, so a sale that would be refused is found while there is still no loan.
  const quote = await saleQuote(xstock, qtyBase, live.usd);
  if (!wallet.interactive) await precheckSwap(getConnection(), wallet, quote);
  await assertSolToClose(wallet, quote, !ctx.account.obligationExists);

  const borrow: KaminoOp = { kind: "borrow", xstockMint: xstock.mint, qtyBase, depositUsdcBase };
  const borrowText =
    (depositUsdcBase > 0n ? `Put ${usdcFromRaw(depositUsdcBase)} USDC into Kamino as security, and borrow ` : "Borrow ") +
    `${tokens(qtyBase, xstock, live.shares)} (about $${usdAmount.toFixed(2)}) against it.`;
  let sendBorrow = (onSigned: OnSigned) => executeKaminoOp(wallet, borrow, borrowText, onSigned);
  let approved: SignedSwap | undefined;
  if (wallet.interactive) {
    const lending = await prepareKaminoOp(wallet, borrow, borrowText);
    const sale = await prepareSwap(wallet, quote, sellText(quote, xstock, live.shares) + comparedWithOracle("open", worstSale(quote, xstock), ctx.oraclePriceUsd), true);
    const signed = await signTogether(wallet, [...lending, sale], beforeSend);
    approved = { built: signed.at(-1)!, priceUsd: salePrice(quote, xstock, live.shares) };
    sendBorrow = (onSigned) => sendKaminoOp(signed.slice(0, -1), onSigned);
  }

  const borrowSig = await runStep(
    hedgeId,
    "borrow",
    { owner: owner.toBase58(), qtyBase: qtyBase.toString(), debtBefore: ctx.account.debts.get(xstock.mint) ?? 0 },
    sendBorrow,
    beforeSend
  );

  try {
    const { signature: sellSig, priceUsd } = await sellBorrowed(hedgeId, wallet, xstock, qtyBase, live, approved);
    return {
      // What was really borrowed and sold, so the record matches the loan.
      usdAmount: (Number(qtyBase) / 10 ** xstock.decimals) * live.shares * priceUsd,
      priceUsd,
      signatures: [borrowSig, sellSig],
      detail: `deposited ${usdcFromRaw(depositUsdcBase)} USDC collateral, LTV now ${(ltvAfter * 100).toFixed(1)}%`,
    };
  } catch (err) {
    if (err instanceof OutcomeUnknownError) throw err;
    throw new Error(
      `borrowed ${qty.toFixed(6)} ${xstock.ticker} (tx ${borrowSig}) but selling it failed, so the position is flat, not short. ` +
        `Close the hedge to repay the loan. Cause: ${errMessage(err)}`
    );
  }
}

/**
 * Quote for buying at least `needRaw`. The first guess comes from the reference price and the next ones
 * from what Jupiter actually offers, so a wrong price can't make this spend more than the buyback needs.
 */
async function buybackQuote(xstock: XStockEntry, needRaw: bigint, refPrice: number, directOnly = false): Promise<JupiterQuote> {
  const needQty = Number(needRaw) / 10 ** xstock.decimals;
  let usdcBase = toRawCeil(needQty * refPrice * (1 + SLIPPAGE_BPS / 10_000), USDC_DECIMALS);
  for (let attempt = 0; attempt < 4; attempt++) {
    const quote = await getQuote(USDC_MINT, xstock.mint, usdcBase, SLIPPAGE_BPS, directOnly);
    // otherAmountThreshold is the worst-case output after slippage - it has to cover the repay on its own.
    const worst = BigInt(quote.otherAmountThreshold);
    if (worst >= needRaw && worst * 100n <= needRaw * 103n) {
      assertBuybackPrice(Number(usdcBase) / 10 ** USDC_DECIMALS / (Number(worst) / 10 ** xstock.decimals), refPrice);
      return quote;
    }
    if (worst <= 0n) break;
    usdcBase = (usdcBase * needRaw * 1005n) / (worst * 1000n) + 1n;
  }
  throw new RiskLimitError(`couldn't get a steady price for buying back ${needQty.toFixed(6)} ${xstock.ticker}, so nothing was bought`);
}

/** The buyback quote this wallet can pay the network costs of. */
async function payableBuyback(wallet: HedgeWallet, xstock: XStockEntry, needRaw: bigint, refPrice: number): Promise<JupiterQuote> {
  const quote = await buybackQuote(xstock, needRaw, refPrice);
  const sol = await wallet.spendableSol?.();
  if (!sol || BigInt(await accountsToOpen(wallet.owner, quote)) * ACCOUNT_LAMPORTS <= sol.left) return quote;
  return buybackQuote(xstock, needRaw, refPrice, true);
}

/** What this wallet can close of a hedge right now, or null if that is all of it. */
async function affordablePart(
  wallet: HedgeWallet, xstock: XStockEntry, repayRaw: bigint, xstockHeld: bigint, quote: JupiterQuote, bufferBps: bigint
): Promise<{ repayRaw: bigint; why: string } | null> {
  const [usdc, stock, usdcHeld] = await Promise.all([wallet.spendable?.(USDC_MINT), wallet.spendable?.(xstock.mint), getRawTokenBalance(wallet.owner, USDC_MINT)]);
  if (!usdc || !stock) {
    if (BigInt(quote.inAmount) <= usdcHeld) return null;
    return {
      repayRaw: affordableRepay({ repayRaw, walletRaw: xstockHeld, bufferBps, costUsdc: BigInt(quote.inAmount), usdcLeft: usdcHeld, xstockLeft: repayRaw * 2n }),
      why: "your wallet doesn't have enough USDC for all of it. Add USDC on the Solana network, then close the rest",
    };
  }
  const costUsdc = BigInt(quote.inAmount);
  const usdcLeft = usdc.left < usdcHeld ? usdc.left : usdcHeld;
  if (costUsdc <= usdcLeft && (repayRaw * 1005n) / 1000n <= stock.left) return null;
  const part = affordableRepay({ repayRaw, walletRaw: xstockHeld, bufferBps, costUsdc, usdcLeft, xstockLeft: stock.left });
  const hours = Math.max(1, Math.ceil(Math.max(usdc.refillsInMs, stock.refillsInMs) / 3_600_000));
  const why =
    usdcHeld < costUsdc && usdcHeld < usdc.left
      ? "the separate wallet ran out of USDC. Add money to it to close the rest"
      : `the separate wallet reached its limit, which refills in about ${hours} hours. To close the rest sooner, take away its access and approve the closing yourself`;
  return { repayRaw: part, why };
}

/**
 * Closes a short: buys the xStock back through Jupiter, repays Kamino, and withdraws collateral once
 * nothing is owed. It works from what is owed and held right now, so running it again after an
 * interruption does only what is left.
 */
export async function closeShort(
  hedgeId: number,
  wallet: HedgeWallet,
  xstock: XStockEntry,
  amount: number | "all",
  live: TokenPrice,
  buybackBufferBps = BUYBACK_BUFFER_BPS,
  beforeSend?: () => void
): Promise<LiveResult> {
  const { owner } = wallet;
  const ctx = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
  const owedQty = ctx.account.debts.get(xstock.mint) ?? 0;
  const debtQty = loanToClose(wallet, xstock, owedQty);
  // Part of the loan may be the user's own, taken out elsewhere. That part, and the security for it, stays.
  const refPrice = closingPrice(live.usd, ctx.oraclePriceUsd);
  const leftover = leftoverStock(xstock.ticker);
  const wantsAll = amount === "all" || leavesOnlyInterest(wallet, xstock, amount / refPrice);
  let closeAll = wantsAll && debtQty === owedQty;
  const onlyCollateralLeft = closeAll && mayHoldOurSecurity(wallet) && debtQty <= 0 && canWithdrawAll(ctx.account);
  if (debtQty <= 0 && !onlyCollateralLeft) throw new Error(`no open Kamino short on ${xstock.ticker}`);

  const signatures: string[] = [];
  let priceUsd = leftover?.boughtAt ?? live.usd / live.shares;
  let repayQty = wantsAll ? debtQty : Math.min(debtQty, amount / refPrice);
  let detail = "nothing was owed";
  let rest: string | undefined;

  if (!onlyCollateralLeft) {
    let repayRaw = toRaw(repayQty, xstock.decimals);
    // Only what an interrupted hedge left there. Anything else is the user's own, and closing doesn't spend it unasked.
    const held = leftover ? await getRawTokenBalance(owner, xstock.mint) : 0n;
    const ours = ((leftover?.qty ?? 0n) * 102n) / 100n;
    const xstockHeld = held < ours ? held : ours;
    let needRaw = buybackRaw(repayRaw, xstockHeld, buybackBufferBps);
    if (needRaw > 0n) assertPriceBelievable(`${currentUserId()}:${xstock.ticker}`, "close", live.usd, ctx.oraclePriceUsd, wallet.interactive);
    let quote = needRaw > 0n ? await payableBuyback(wallet, xstock, needRaw, refPrice) : undefined;
    // After a big price rise, buying all of it back can cost more than the wallet has or may spend at once.
    // Closing what it can cover leaves less open than closing nothing.
    if (quote) {
      const part = await affordablePart(wallet, xstock, repayRaw, xstockHeld, quote, buybackBufferBps);
      const partUsd = part ? (Number(part.repayRaw) / 10 ** xstock.decimals) * refPrice : 0;
      if (part && partUsd >= Math.max(MIN_PART_USD, (repayQty * refPrice) / 10)) {
        const leftUsd = (repayQty - Number(part.repayRaw) / 10 ** xstock.decimals) * refPrice;
        rest =
          leftUsd < MIN_PART_USD
            ? `About $${leftUsd.toFixed(2)} of the hedge is still open. That is too little to close by itself, so it closes together with the next one`
            : `About $${leftUsd.toFixed(2)} of the hedge is still open, because ${part.why}`;
        repayRaw = part.repayRaw;
        repayQty = Number(repayRaw) / 10 ** xstock.decimals;
        closeAll = false;
        needRaw = buybackRaw(repayRaw, xstockHeld, buybackBufferBps);
        quote = needRaw > 0n ? await payableBuyback(wallet, xstock, needRaw, refPrice) : undefined;
      }
    }
    // Taking the security back in the same transaction only works while nothing else is owed.
    const onlyLoan = ctx.account.debtUsd <= debtQty * ctx.oraclePriceUsd * 1.001 + 0.01;
    const repay: RepayPlan = { amount: closeAll ? "all" : repayRaw, qtyBase: repayRaw, withdraw: closeAll && onlyLoan && !wallet.keepsSecurity };
    let approvedRepay: BuiltTx[] | undefined;
    if (quote) {
      const needQty = Number(needRaw) / 10 ** xstock.decimals;
      const buyback = quote;
      const usdcBase = BigInt(quote.inAmount);
      const usdcHeld = await getRawTokenBalance(owner, USDC_MINT);
      if (usdcBase > usdcHeld) {
        throw new RiskLimitError(
          `buying back ${needQty.toFixed(6)} ${xstock.ticker} needs ${usdcFromRaw(usdcBase)} USDC, and the wallet has ${usdcFromRaw(usdcHeld)}. Add USDC on the Solana network, then close it again`
        );
      }
      await assertRoomFor(wallet, [
        { mint: USDC_MINT, amount: usdcBase },
        { mint: xstock.mint, amount: (repayRaw * 1005n) / 1000n },
      ]);
      priceUsd = Number(buyback.inAmount) / 10 ** USDC_DECIMALS / (Number(buyback.outAmount) / 10 ** xstock.decimals) / live.shares;
      const buyText = `Buy at least ${tokens(BigInt(buyback.otherAmountThreshold), xstock, live.shares)} for ${usdcFromRaw(usdcBase)} USDC, to return what was borrowed.${comparedWithOracle("close", Number(usdcBase) / 10 ** USDC_DECIMALS / (Number(buyback.otherAmountThreshold) / 10 ** xstock.decimals), ctx.oraclePriceUsd)}`;
      let send = async (onSigned: OnSigned) => {
        try {
          return await executeSwap(wallet, buyback, buyText, onSigned);
        } catch (err) {
          // Refused before it was sent. A single pool needs the least, so it is worth one more try.
          if (!(err instanceof RiskLimitError) || !wallet.spendableSol) throw err;
          const simpler = await buybackQuote(xstock, needRaw, refPrice, true).catch(() => null);
          if (!simpler || BigInt(simpler.inAmount) > (usdcBase * 102n) / 100n) throw err;
          logger.warn({ err, hedgeId }, "the buyback was refused, trying it through a single pool");
          return executeSwap(wallet, simpler, buyText, onSigned);
        }
      };
      if (wallet.interactive) {
        const purchase = await prepareSwap(wallet, buyback, buyText);
        const [signedPurchase, ...rest] = await signTogether(wallet, [purchase, ...(await prepareKaminoOp(wallet, repayOp(xstock, repay), repayText(xstock, repay, live.shares)))], beforeSend);
        approvedRepay = rest;
        send = (onSigned) => sendBuilt(signedPurchase!, onSigned);
      }
      signatures.push(await runStep(hedgeId, "buyback", { owner: owner.toBase58(), qtyBase: repayRaw.toString(), priceUsd, shares: live.shares, closeAll }, send, beforeSend));
    }

    try {
      signatures.push(await repayLoan(hedgeId, wallet, xstock, repay, { priceUsd, shares: live.shares }, signatures.length === 0 ? beforeSend : undefined, approvedRepay));
    } catch (err) {
      if (err instanceof OutcomeUnknownError || signatures.length === 0) throw err;
      throw new Error(
        `bought back ${repayQty.toFixed(6)} ${xstock.ticker} but repaying Kamino failed, so the loan is still open and the wallet holds ` +
          `the xStock to repay it. Close the hedge again to finish it. Cause: ${errMessage(err)}`
      );
    }
    detail = `repaid ${repayQty.toFixed(6)} ${xstock.ticker}${rest ? `. ${rest}` : ""}`;
  }

  let securityLeft: string | undefined;
  if (closeAll && !wallet.keepsSecurity) {
    const { account } = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
    if (canWithdrawAll(account)) {
      try {
        signatures.push(
          await runStep(hedgeId, "withdraw", { owner: owner.toBase58(), closeAll }, (onSigned) =>
            executeKaminoOp(wallet, { kind: "withdrawCollateral", usdcBase: "all" }, "Take all your USDC security back from Kamino.", onSigned),
            onlyCollateralLeft ? beforeSend : undefined
          )
        );
        detail += " and withdrew all USDC collateral";
      } catch (err) {
        // The short is closed at this point, so the unwind succeeded: only the collateral is left behind.
        if (err instanceof OutcomeUnknownError || onlyCollateralLeft) throw err;
        detail += `, but the USDC collateral is still on Kamino. Cause: ${errMessage(err)}`;
        securityLeft = `Your ${usdcFromRaw(toRaw(account.collateralUsd, USDC_DECIMALS))} USDC security is still at Kamino. Press "Take back security" under Open hedges to get it back`;
      }
    } else if (!onlyCollateralLeft && account.collateralUsd <= 0.01) {
      detail += " and withdrew all USDC collateral";
    }
  }

  // Interest is bought back as well, and records go by what was sold. A finished close ends the hedge there too.
  let shares = repayQty * live.shares;
  if (closeAll && !rest) {
    const open = protectionShortShares(listHedgeFillsBetween(xstock.ticker, 0, FOREVER)).total;
    if (open > 0 && Math.abs(open - shares) <= open * RECORD_ROOM) shares = open;
  }
  return { usdAmount: shares * priceUsd, priceUsd, signatures, detail, rest, securityLeft };
}

/** How far the record of a hedge may be off its loan, through interest and rounding, and still be the same hedge. */
const RECORD_ROOM = 0.15;

function canWithdrawAll(account: KaminoAccount): boolean {
  return account.debtUsdBorrowFactorAdjusted < 0.01 && account.collateralUsd > 0.01;
}

export interface RepayPlan {
  amount: bigint | "all";
  /** The same in base units, for the record. */
  qtyBase: bigint;
  /** Take all the security back in the same transaction. */
  withdraw: boolean;
}

function repayOp(xstock: XStockEntry, plan: RepayPlan): KaminoOp {
  return plan.withdraw ? { kind: "repayAndWithdraw", xstockMint: xstock.mint } : { kind: "repay", xstockMint: xstock.mint, qtyBase: plan.amount };
}

const repayText = (xstock: XStockEntry, plan: RepayPlan, shares: number) =>
  `Return the borrowed ${tokens(plan.qtyBase, xstock, shares)} to Kamino${plan.withdraw ? " and take all your USDC security back" : ""}.`;

/** Repays a Kamino loan from xStock already in the wallet. Also used by recovery. */
export async function repayLoan(
  hedgeId: number,
  wallet: HedgeWallet,
  xstock: XStockEntry,
  plan: RepayPlan,
  price: { priceUsd: number; shares: number },
  beforeSend?: () => void,
  approved?: BuiltTx[]
): Promise<string> {
  const step = (send: Parameters<typeof runStep>[3]) =>
    runStep(hedgeId, "repay", { owner: wallet.owner.toBase58(), qtyBase: plan.qtyBase.toString(), ...price, closeAll: plan.amount === "all" }, send, beforeSend);
  const ask = (p: RepayPlan) => step((onSigned) => executeKaminoOp(wallet, repayOp(xstock, p), repayText(xstock, p, price.shares), onSigned));
  try {
    return await (approved ? step((onSigned) => sendKaminoOp(approved, onSigned)) : ask(plan));
  } catch (err) {
    // Repaying is what matters. If the lender can't pay the security out right now, that must not hold it up.
    if (!(err instanceof TxRejectedError) || !(approved || plan.withdraw)) throw err;
    logger.warn({ err, hedgeId }, "couldn't repay as planned, repaying on its own");
    return ask({ ...plan, withdraw: false });
  }
}

/** USD value of the simulated short still open on a ticker, from the dry-run ledger. */
function simulatedShortUsd(xstockTicker: string, livePrice: number): number {
  const { netShares } = hedgePnlAt(listHedgeFillsBetween(xstockTicker, 0, FOREVER), livePrice);
  if (netShares >= -1e-9) throw new RiskLimitError(`there is no open ${resolveUnderlying(xstockTicker) ?? xstockTicker} hedge to close`);
  return -netShares * livePrice;
}

/**
 * An open hedge can be liquidated while nobody is looking at the dashboard, so a real one needs a way to reach
 * its owner first. Where the money is fake there is nothing to warn about: the test wallet only ever signs on a
 * local copy of Solana. Closing never asks this.
 */
async function assertWarningsArrive(): Promise<void> {
  if (config.TEST_WALLET || notificationsWork(currentUserId()) || (await isLocalCopy().catch(() => false))) return;
  throw new RiskLimitError("turn on notifications first and check that a test arrives (under Alerts), so a warning about this hedge can reach you");
}

/** What a user still has to set up before a real hedge can open, in words for them, or null. */
export function missingForRealMoney(): string | null {
  if (!isLiveMode || config.TEST_WALLET) return null;
  const missing = [
    ...(agreedToRisks() ? [] : ["read and accept the risks, next to your wallet"]),
    ...(notificationsWork(currentUserId()) ? [] : ["turn on notifications and check that a test arrives"]),
  ];
  return missing.length > 0 ? `${missing.join(", and ")}.` : null;
}

/** What has to be true of a user before real money moves for them. Closing never asks any of it. */
async function assertReadyForRealMoney(): Promise<void> {
  // Not open to other people yet. A local address alone doesn't prove that the money is fake.
  if (config.HOSTED) await assertLocalCopy();
  if (!config.TEST_WALLET && hedgeWalletMode() !== "none" && !agreedToRisks()) {
    throw new RiskLimitError("read and accept the risks of hedging with real money first, next to your wallet on the dashboard");
  }
  await assertWarningsArrive();
}

/** Closes a person asks for. Anything not listed counts as automatic, which Stop always blocks. */
const ASKED_BY_A_PERSON = new Set(["manual:web", "approved"]);

/** Nothing has been sent yet when this fails. A close goes ahead on the live price alone, because it must never have to wait for Yahoo. */
async function readPrice(ticker: string, side: "open" | "unwind"): Promise<PriceReading & { gapPct: number | null }> {
  try {
    return await getGapReading(ticker);
  } catch (err) {
    logger.warn({ err, ticker, side }, "couldn't read the price for a hedge");
    if (side === "unwind") return { ...(await getPriceReading(ticker)), gapPct: null };
    throw new RiskLimitError(`the price of ${ticker} couldn't be read just now, so nothing was opened. Try again in a minute`);
  }
}

/**
 * Opens ("open") or closes ("unwind") a short hedge on an xStock. mainnet-live
 * executes it through Kamino + Jupiter; every other mode records the same
 * trade at the live xStock price without signing anything.
 *
 * Pass `settings` as a function where possible: Pause and the limits are read again after the price
 * arrives and once more before the first transaction is sent, so a change made meanwhile counts.
 * A RiskLimitError always means nothing was sent.
 */
export async function recordHedge(
  side: HedgeSide,
  ticker: string,
  amount: number | "all",
  settings: Settings | (() => Settings),
  triggeredBy: string,
  /** When the user asked, if anything was waited for since. */
  asked: AskedAt = askedNow(typeof settings === "function" ? settings() : settings)
): Promise<HedgeOutcome> {
  const upperTicker = ticker.toUpperCase();
  const xstock = resolveTicker(upperTicker);
  if (!xstock) throw new RiskLimitError(`unknown stock: ${upperTicker}`);

  const current = typeof settings === "function" ? settings : () => settings;
  // Pressing Stop after this was asked for cancels it, even if hedging was stopped already.
  const afterStop = side === "unwind" && ASKED_BY_A_PERSON.has(triggeredBy) && asked.paused;
  const assertNotStopped = () => assertUnwindAllowed(current(), afterStop && stopsPressed() === asked.stops);
  /** The user may lower a limit, or press Stop, while their wallet is asking. This hedge is already in the daily total. */
  const assertStillWithin = () => {
    assertNotStopped();
    if (amount !== "all" && amount > current().maxUsdPerHedge) throw new RiskLimitError(`your limit per hedge is now $${current().maxUsdPerHedge}, so nothing was sent`);
  };
  const assertAllowed = (price?: number) => {
    if (side === "open") {
      if (amount === "all") throw new Error("a hedge needs a USD amount");
      assertHedgeAllowed({ usdAmount: amount, ticker: upperTicker, triggeredBy }, current());
      // Live hedges are held to this in openShort, against the real loan.
      if (!isLiveMode) assertOpenTotalAllowed(simulatedOpenUsd(price ? { ticker: upperTicker, price } : undefined), amount, current());
    } else {
      assertNotStopped();
    }
  };
  // Asked now so a refusal is quick. What counts is asking again below, in the same step as recording the hedge.
  assertAllowed();
  if (isLiveMode && side === "open") await assertReadyForRealMoney();

  const gap = await readPrice(upperTicker, side);
  const entry = { xstockTicker: upperTicker, mint: xstock.mint, side, gapPctAtHedge: gap.gapPct, triggeredBy };

  if (!isLiveMode) {
    assertAllowed(gap.livePrice);
    // Never more than is open: buying back extra would hide the next hedge.
    const openUsd = side === "unwind" ? simulatedShortUsd(upperTicker, gap.livePrice) : 0;
    const usdAmount = side === "unwind" ? Math.min(amount === "all" ? Infinity : amount, openUsd) : Number(amount);
    if (side === "unwind" && usdAmount < 1 && usdAmount < openUsd) throw new RiskLimitError("close at least $1, or all of it");
    insertHedge({ ...entry, ts: Date.now(), usdAmount, priceUsd: gap.livePrice, txSignature: null, status: "dry-run", notes: null });
    logger.info({ side, ticker: upperTicker, usdAmount }, "dry-run hedge recorded, nothing signed");
    return { side, ticker: upperTicker, live: false, usdAmount, priceUsd: gap.livePrice, gapPct: gap.gapPct, signatures: [] };
  }

  return withHedgeLock(async () => {
    if (listPendingHedges().length > 0) {
      throw new RiskLimitError("an earlier hedge was interrupted and is still being recovered - try again once that is settled");
    }
    if (side === "open") await assertNothingHalfFinished();
    const wallet = side === "open" ? currentHedgeWallet() : await walletToClose(xstock);
    assertCanSign(wallet);

    assertAllowed();

    // Recorded before anything is signed, so a crash at any point leaves a trace to recover from.
    const hedgeId = insertHedge({
      ...entry,
      ts: Date.now(),
      usdAmount: amount === "all" ? 0 : amount,
      priceUsd: gap.livePrice,
      txSignature: null,
      status: "pending",
      notes: null,
      walletAddress: wallet.owner.toBase58(),
    });
    // Pause still counts up to the first broadcast. After that, stopping halfway would leave a loan with no hedge.
    try {
      const r =
        side === "open" && amount !== "all"
          ? await openShort(hedgeId, wallet, xstock, amount, gap.token, current, assertStillWithin)
          : await closeShort(hedgeId, wallet, xstock, amount, gap.token, undefined, assertNotStopped);
      finishHedge(hedgeId, {
        usdAmount: r.usdAmount,
        priceUsd: r.priceUsd,
        txSignature: r.signatures.at(-1) ?? null,
        status: "confirmed",
        notes: `${r.detail}; txs ${r.signatures.join(" ")}`,
      });
      logger.info({ side, ticker: upperTicker, ...r }, "live hedge executed");
      return { side, ticker: upperTicker, live: true, gapPct: gap.gapPct, ...r };
    } catch (err) {
      // Left pending on purpose: recovery settles it once the transaction's fate is known.
      if (err instanceof OutcomeUnknownError) throw err;
      finishHedge(hedgeId, {
        usdAmount: amount === "all" ? 0 : amount,
        priceUsd: gap.livePrice,
        txSignature: null,
        status: "failed",
        notes: errMessage(err),
      });
      // Nothing was even signed, so nothing happened. It may be tried again, for example after a busy price service.
      if (!(err instanceof RiskLimitError) && !listHedgeSteps(hedgeId).some((s) => s.signature)) throw new RiskLimitError(`nothing was sent: ${errMessage(err)}`);
      throw err;
    }
  });
}
