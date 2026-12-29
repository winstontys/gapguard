import { appUrl, config, isLiveMode, signInRequired } from "./config.js";
import { notifyUser } from "./alerts.js";
import { runQueuedRestore, startBackups } from "./backup.js";
import { holdInstanceLock } from "./instanceLock.js";
import { logger } from "./logger.js";
import { SettingsStore } from "./settings.js";
import { getDb } from "./portfolio/db.js";
import { getBot, listenForCommands, telegramEnabled } from "./telegram/bot.js";
import { registerCommands } from "./telegram/commands.js";
import { startGapMonitor } from "./market/monitor.js";
import { startHedgeSafety } from "./hedge/safety.js";
import { assertLocalCopy } from "./wallet/localCopy.js";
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

async function main() {
  logger.info({ mode: config.RUN_MODE, telegram: telegramEnabled }, "starting gapguard");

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

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  function shutdown() {
    logger.info("shutting down");
    stopMonitor();
    stopHealthAlerts();
    stopBrokerageSync();
    stopBackups();
    stopProtection();
    stopSafety();
    stopWeb();
    if (telegramEnabled) void getBot().stop();
    process.exit(0);
  }

  const market = getMarketState();
  const status = market.isOpen
    ? `Market is open (closes in ${formatCountdown(market.msUntilNextTransition)}).`
    : `Market is closed (reopens in ${formatCountdown(market.msUntilNextTransition)}).`;

  if (!telegramEnabled) {
    logger.warn(`Telegram not configured - running dashboard only on ${appUrl}. ${status}`);
    return;
  }

  registerCommands(settingsStore, protection);
  await runAsUser(OWNER_ID, () =>
    notifyUser(
      [
        `Afterbell started in *${config.RUN_MODE}* mode.`,
        status,
        `Dashboard: ${appUrl}`,
        "Add holdings with /holdings add <TICKER> <SHARES>.",
      ].join("\n")
    )
  );
  await listenForCommands();
}

main().catch((err) => {
  logger.error({ err }, "fatal error during startup");
  process.exit(1);
});
