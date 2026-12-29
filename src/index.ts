import { appUrl, config, isLiveMode, signInRequired } from "./config.js";
import { notifyUser } from "./alerts.js";
import { runQueuedRestore, startBackups } from "./backup.js";
import { holdInstanceLock } from "./instanceLock.js";
import { logger } from "./logger.js";
import { SettingsStore } from "./settings.js";
import { getDb } from "./portfolio/db.js";
import { startGapMonitor } from "./market/monitor.js";
import { startHedgeSafety } from "./hedge/safety.js";
import { finishHedges } from "./hedge/journal.js";
import { assertLocalCopy } from "./wallet/localCopy.js";
import { dropApprovals } from "./wallet/approvals.js";
import { startWebServer } from "./web/server.js";
import { protectionPerUser, startProtection } from "./protection/engine.js";
import { OWNER_ID, runAsUser } from "./users/context.js";
import { assertSecretsReadable } from "./users/secrets.js";
import { forEachUser, hasPassword } from "./users/users.js";
import { startBrokerageSync } from "./brokerage/sync.js";
import { pauseNotices } from "./ops/awake.js";
import { health, startHealthAlerts } from "./ops/health.js";
import { watchedSince } from "./ops/watched.js";
import { getMarketState, formatCountdown } from "./market/clock.js";

/** Hosts usually wait 30 seconds before they end an app by force. */
const HEDGES_FINISH_WITHIN_MS = 25_000;

async function main() {
  logger.info({ mode: config.RUN_MODE }, "starting gapguard");

  // Checked here and not with the other settings, so the scripts that test live hedges on a local copy of
  // Solana, which never open a dashboard, need no exception that could be misused.
  if (isLiveMode && !signInRequired) {
    throw new Error("mainnet-live moves real money, so the dashboard has to ask for a password. Set REQUIRE_SIGN_IN=true: see docs/operations.md.");
  }

  // Real money isn't open to other people yet, and a local address alone doesn't prove that it is a copy.
  if (isLiveMode && config.HOSTED) await assertLocalCopy();

  // Everything this app writes is private to the account running it.
  process.umask(0o077);
  holdInstanceLock();
  runQueuedRestore();
  // Creates or upgrades the tables.
  getDb();
  if (signInRequired) {
    assertSecretsReadable();
    if (!hasPassword(OWNER_ID)) logger.warn("nobody can sign in yet - run `npm run admin -- owner <your email>` to set the owner's password");
  }

  const settingsStore = new SettingsStore();
  const stopMonitor = startGapMonitor(settingsStore);
  const stopBrokerageSync = startBrokerageSync();
  const stopBackups = startBackups();
  // The title stays the same while a message is retried, which its reason may not.
  const notify = (text: string) => notifyUser(text, text.split("\n")[0]);
  const stopHealthAlerts = startHealthAlerts(
    (text) => runAsUser(OWNER_ID, () => notify(text)),
    () => forEachUser("pause notice", (userId) => pauseNotices.tell(userId, watchedSince(), notify))
  );
  // Not every host restarts an app that has stopped working, but they all restart one that has ended.
  if (config.HOSTED) {
    setInterval(() => {
      if (!health.stalled()) return;
      logger.fatal("the regular checks have stopped, ending so that the host starts Afterbell again");
      process.exit(1);
    }, 60_000).unref();
  }
  health.expectLoops();
  const protection = protectionPerUser(settingsStore);
  // Recovery signs transactions, so it waits until this process holds the dashboard port. A second copy
  // started by accident fails on the port instead of acting on the first copy's running hedge. The same
  // goes for automatic protection, so two copies can't both hedge one holding.
  let stopSafety = () => {};
  let stopProtection = () => {};
  const stopWeb = startWebServer(settingsStore, protection, () => {
    stopSafety = startHedgeSafety(settingsStore);
    stopProtection = startProtection(protection);
  });

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  let stopping = false;
  async function shutdown() {
    // Asked twice, it goes at once.
    if (stopping) process.exit(1);
    stopping = true;
    logger.info("shutting down");
    stopMonitor();
    stopHealthAlerts();
    stopBrokerageSync();
    stopBackups();
    stopProtection();
    stopSafety();
    dropApprovals();
    if (!(await finishHedges(HEDGES_FINISH_WITHIN_MS))) logger.error("stopping with a hedge still running, which is recovered at the next start");
    stopWeb();
    process.exit(0);
  }

  const market = getMarketState();
  const status = market.isOpen
    ? `Market is open (closes in ${formatCountdown(market.msUntilNextTransition)}).`
    : `Market is closed (reopens in ${formatCountdown(market.msUntilNextTransition)}).`;

  logger.info(`running on ${appUrl}. ${status}`);
}

main().catch((err) => {
  logger.error({ err }, "fatal error during startup");
  process.exit(1);
});
