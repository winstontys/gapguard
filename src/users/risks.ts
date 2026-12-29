import { logger } from "../logger.js";
import { getDb } from "../portfolio/db.js";
import { currentUserId } from "./context.js";

/** Goes up when the text of the agreement in src/web/wallet.js changes in meaning, so that everyone is asked again. */
export const RISKS_VERSION = 1;

/** Whether the current user agreed to the risks of hedging with real money, as they are described now. */
export function agreedToRisks(): boolean {
  return getDb().prepare(`SELECT risks_version FROM users WHERE id = ?`).pluck().get(currentUserId()) === RISKS_VERSION;
}

export function agreeToRisks(now = Date.now()): void {
  const userId = currentUserId();
  getDb().prepare(`UPDATE users SET risks_agreed_ts = ?, risks_version = ? WHERE id = ?`).run(now, RISKS_VERSION, userId);
  logger.warn({ userId, version: RISKS_VERSION }, "agreed to the risks of hedging with real money");
}
