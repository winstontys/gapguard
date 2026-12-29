import {
  insertHedgeStep,
  markHedgeStepSent,
  settleHedgeStep,
  type HedgeStepData,
  type HedgeStepName,
} from "../portfolio/db.js";
import { getConnection } from "../wallet/connection.js";
import { getTxOutcome, TxRejectedError, type OnSigned } from "../wallet/send.js";
import { logger } from "../logger.js";
import { currentUserId } from "../users/context.js";
import { RiskLimitError } from "./riskLimits.js";

/** A transaction was sent and its result can't be determined yet. The hedge stays pending and recovery settles it. */
export class OutcomeUnknownError extends Error {}

/** Together longer than the finalized height trails the newest one, or an expired transaction would still look unknown. */
const SETTLE_ATTEMPTS = 12;
const SETTLE_INTERVAL_MS = 2_000;

/**
 * Runs one transaction of a hedge, writing it to the journal around every point where the process
 * could die: before anything is signed, after signing but before broadcast, and once settled. So on
 * restart a step with no signature certainly never happened, and one with a signature can be looked up.
 */
export async function runStep(
  hedgeId: number,
  step: HedgeStepName,
  data: HedgeStepData,
  send: (onSigned: OnSigned) => Promise<string>,
  /** Last check before broadcast. If it throws, the transaction is never sent. */
  beforeSend?: () => void
): Promise<string> {
  const stepId = insertHedgeStep(hedgeId, step, data);
  let sent: { signature: string; lastValidBlockHeight: number } | null = null;

  try {
    const signature = await send((sig, lastValidBlockHeight) => {
      beforeSend?.();
      markHedgeStepSent(stepId, sig, lastValidBlockHeight);
      sent = { signature: sig, lastValidBlockHeight };
    });
    settleHedgeStep(stepId, "confirmed");
    return signature;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // TypeScript can't see the assignment inside the callback.
    const tx = sent as { signature: string; lastValidBlockHeight: number } | null;
    if (!tx || err instanceof TxRejectedError) {
      settleHedgeStep(stepId, "failed", message);
      throw err;
    }

    logger.warn({ err, step, signature: tx.signature }, "lost track of a sent transaction, checking whether it landed");
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
      const outcome = await getTxOutcome(getConnection(), tx.signature, tx.lastValidBlockHeight).catch(() => "unknown" as const);
      if (outcome === "landed") {
        settleHedgeStep(stepId, "confirmed");
        return tx.signature;
      }
      if (outcome === "failed" || outcome === "expired") {
        settleHedgeStep(stepId, "failed", `${outcome}: ${message}`);
        // It certainly had no effect, so it can be asked for again.
        throw new TxRejectedError(outcome === "expired" ? `the ${step} transaction ran out of time before the network took it, so it did nothing` : message);
      }
    }
    throw new OutcomeUnknownError(
      `the ${step} transaction ${tx.signature} was sent but its result isn't known yet. ` +
        `Afterbell will keep checking and finish or cancel this hedge; don't repeat it. Cause: ${message}`
    );
  }
}

const busy = new Set<number>();
const ended = new Map<number, number>();
let stopping = false;

/** How many hedges and recoveries have ended for this user, so that whatever was read before one is read again. */
export const hedgesEnded = (): number => ended.get(currentUserId()) ?? 0;

/** Takes no new hedges, and waits for the running ones: stopping between the borrow and the sale leaves a loan with no hedge. False if some still run. */
export async function finishHedges(withinMs: number): Promise<boolean> {
  stopping = true;
  const until = Date.now() + withinMs;
  while (busy.size > 0 && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
  return busy.size === 0;
}

export function isHedgeRunning(): boolean {
  return busy.has(currentUserId());
}

/** One live hedge or recovery at a time for each user: they share a wallet, so two at once could spend each other's tokens. */
export async function withHedgeLock<T>(fn: () => Promise<T>): Promise<T> {
  const userId = currentUserId();
  if (stopping) throw new RiskLimitError("Afterbell is restarting - try again in a minute");
  if (busy.has(userId)) throw new RiskLimitError("another hedge is still running - try again when it finishes");
  busy.add(userId);
  try {
    return await fn();
  } finally {
    busy.delete(userId);
    ended.set(userId, (ended.get(userId) ?? 0) + 1);
  }
}
