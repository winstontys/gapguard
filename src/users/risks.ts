import { logger } from "../logger.js";
import { getDb } from "../portfolio/db.js";
import { RiskLimitError } from "../hedge/riskLimits.js";
import { currentUserId } from "./context.js";

/** Goes up when the text of the agreement in src/web/wallet.js changes in meaning, so that everyone is asked again. */
export const RISKS_VERSION = 1;

/** Whether the current user agreed to the risks of hedging with real money, as they are described now. */
export function agreedToRisks(): boolean {
  return getDb().prepare(`SELECT risks_version FROM users WHERE id = ?`).pluck().get(currentUserId()) === RISKS_VERSION;
}

/** `version` is the one the page showed, which can be older than this copy if it was open during an update. */
export function agreeToRisks(version: unknown, now = Date.now()): void {
  if (version !== RISKS_VERSION) throw new RiskLimitError("this text has changed since you opened the page. Reload it and read it again");
  const userId = currentUserId();
  getDb().prepare(`UPDATE users SET risks_agreed_ts = ?, risks_version = ? WHERE id = ?`).run(now, RISKS_VERSION, userId);
  logger.warn({ userId, version: RISKS_VERSION }, "agreed to the risks of hedging with real money");
}
