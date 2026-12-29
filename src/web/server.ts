import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appUrl, config, isLiveMode, signInRequired } from "../config.js";
import { listAlerts } from "../alerts.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import { InvalidSettingError, loosens, openLimitUsd, type Settings, type SettingsStore } from "../settings.js";
import { ProtectionError, type Protection } from "../protection/engine.js";
import { formatCountdown, getMarketState } from "../market/clock.js";
import { getGapReading, getPriceReading, getTrackedPrice } from "../market/gap.js";
import { getLivePrice } from "../market/priceFeed.js";
import { reconcile, type Reconciliation } from "../market/reconcile.js";
import { hedgePnlAt } from "../market/reconcileMath.js";
import { hasHedgedFrom,
  addHolding,
  getDb,
  HoldingError,
  getRollingHedgeUsd,
  FOREVER, listHedgeFillsBetween,
  listLedger,
  listHedgedTickers,
  listHoldings,
  listRecentHedges,
  removeHolding,
} from "../portfolio/db.js";
import { recordHedge } from "../hedge/executor.js";
import { agreedToRisks } from "../users/risks.js";
import { RiskLimitError } from "../hedge/riskLimits.js";
import { listStuckLoans } from "../hedge/openShorts.js";
import { getProposal } from "../protection/proposals.js";
import { hedgeAddresses, hedgeWalletMode, readHedgeAccounts } from "../hedge/wallets.js";
import {
  brokerageStatus,
  createConnectLink,
  disconnectMoomoo,
  finishMoomooSignIn,
  MOOMOO_CALLBACK_PATH,
  startMoomooSignIn,
  syncNow,
} from "../brokerage/sync.js";
import { MoomooError } from "../brokerage/moomoo.js";
import { listBrokerAccounts, removeDoubtfulAccount } from "../brokerage/store.js";
import { SnapTradeError } from "../brokerage/snaptrade.js";
import { readLiquidationRisk, trackedXStocks } from "../hedge/safety.js";
import type { LiquidationRisk } from "../hedge/liquidation.js";
import { currentUserId, OWNER_ID, runAsUser } from "../users/context.js";
import { hedgesEnded, OutcomeUnknownError } from "../hedge/journal.js";
import { TxRejectedError } from "../wallet/send.js";
import { redact } from "../redact.js";
import { BusyError } from "../users/password.js";
import { AccountError, type Session } from "../users/users.js";
import { accountView, handleAccount, handleSignedOut, hasSignedInBefore, requireConfirmed, sessionOf } from "./auth.js";
import { checkRequest } from "./guard.js";
import { publicGaps } from "./gaps.js";
import { RateLimit, RequestError } from "./rateLimit.js";
import { buildSession } from "./session.js";
import { buildTrades, tradesView } from "./trades.js";
import { USDC_MINT } from "../hedge/jupiter.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { listSupportedUnderlyingTickers, resolveXStockFor } from "../xstocks/underlying.js";
import { getRawTokenBalance, getSolBalance } from "../wallet/balances.js";
import { handleWalletRoute } from "./walletRoutes.js";
import { WalletAddressError, WalletBalanceError } from "../wallet/userWallet.js";
import { addDevice, confirmTest, notificationsView, notificationsWork, removeDevice, sendTest } from "../notify/devices.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 4096;

interface ShortPositionView {
  ticker: string;
  qty: number;
  usd: number | null;
  /** Borrowed but never sold, so it protects nothing. */
  stuck?: boolean;
  pnlUsd?: number;
  /** Average price the hedges still open were opened at, and the price now. */
  openPrice?: number;
  price?: number;
}

function errMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new RequestError("request body too large", 413);
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    // The original error quotes the text, which can be a password, and would end up in the log.
    throw new RequestError("the request body isn't valid JSON", 400);
  }
  if (body === null || typeof body !== "object") throw new RequestError("the request body must be a JSON object", 400);
  return body as Record<string, unknown>;
}

function numberIn(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new InvalidSettingError(`${what} must be a number from ${min} to ${max}.`);
  return value;
}

function isRefusal(err: unknown): boolean {
  return [RiskLimitError, ProtectionError, InvalidSettingError, AccountError, HoldingError, WalletAddressError].some((type) => err instanceof type);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

function databaseAnswers(): boolean {
  try {
    getDb().prepare("SELECT 1 FROM users LIMIT 1").get();
    return true;
  } catch {
    return false;
  }
}

async function walletView(): Promise<{ address: string; sol: number; usdc: number } | null> {
  const address = hedgeAddresses()[0];
  if (!address) return null;
  try {
    const owner = new PublicKey(address);
    const [sol, usdc] = await Promise.all([getSolBalance(owner), getRawTokenBalance(owner, USDC_MINT)]);
    return { address: owner.toBase58(), sol, usdc: Number(usdc) / 1e6 };
  } catch (err) {
    logger.debug({ err }, "wallet view unavailable");
    return null;
  }
}

/** Open shorts: Kamino's real position in live mode, the ledger's net simulated shorts otherwise. */
async function shortsView(): Promise<{
  kind: "live" | "simulated";
  collateralUsd?: number;
  debtUsd?: number;
  ltv?: number;
  liquidationLtv?: number;
  risk?: LiquidationRisk | null;
  /** Security left at the lender with no loan behind it, and the stock to name when taking it back. */
  securityUsd?: number;
  securityTicker?: string;
  positions: ShortPositionView[];
  error?: string;
}> {
  try {
    if (isLiveMode) {
      const xstocks = trackedXStocks();
      const read = await readHedgeAccounts(xstocks.map((x) => x.mint));
      const accounts = read.map((a) => a.account);
      const idle = read.filter((a) => a.account.debtUsd <= 0.01 && hasHedgedFrom(a.address)).reduce((sum, a) => sum + a.account.collateralUsd, 0);
      const positions: ShortPositionView[] = [];
      const stuck = new Set((await listStuckLoans()).map((s) => s.xstockTicker));
      for (const xstock of xstocks) {
        const qty = accounts.reduce((sum, a) => sum + (a.debts.get(xstock.mint) ?? 0), 0);
        if (!qty) continue;
        const price = (await getLivePrice(xstock.mint))?.token.usd ?? null;
        positions.push({ ticker: xstock.ticker, qty, usd: price === null ? null : qty * price, ...(stuck.has(xstock.ticker) ? { stuck: true } : {}) });
      }
      // Each wallet has its own loan. The one closest to being liquidated is the one to show.
      const closest = [...accounts].sort((a, b) => b.ltv / (b.liquidationLtv || 1) - a.ltv / (a.liquidationLtv || 1))[0];
      return {
        kind: "live",
        collateralUsd: accounts.reduce((sum, a) => sum + a.collateralUsd, 0),
        debtUsd: accounts.reduce((sum, a) => sum + a.debtUsdBorrowFactorAdjusted, 0),
        ltv: closest?.ltv,
        liquidationLtv: closest?.liquidationLtv,
        risk: closest ? await readLiquidationRisk(closest) : null,
        ...(idle > 1 ? { securityUsd: idle, securityTicker: listLedger().at(-1)?.xstockTicker } : {}),
        positions,
      };
    }

    const positions: ShortPositionView[] = [];
    const ledger = listLedger();
    for (const ticker of listHedgedTickers()) {
      const xstock = resolveTicker(ticker);
      // An open hedge is always listed, even while its price can't be read.
      const price = xstock ? (await getTrackedPrice(xstock.mint).catch(() => undefined))?.usdPrice : undefined;
      const { netShares } = hedgePnlAt(listHedgeFillsBetween(ticker, 0, FOREVER), 0);
      if (netShares >= -1e-9) continue;
      if (!price) {
        positions.push({ ticker, qty: -netShares, usd: null });
        continue;
      }
      // Only what is still open: hedges closed earlier have their own line in the history.
      const open = buildTrades(ledger, () => price).filter((t) => t.status === "open" && t.simulated && t.xstockTicker === ticker);
      const shares = open.reduce((sum, t) => sum + t.usdAmount / t.openPrice, 0);
      positions.push({
        ticker,
        qty: -netShares,
        usd: -netShares * price,
        pnlUsd: open.reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0),
        openPrice: shares > 0 ? open.reduce((sum, t) => sum + t.usdAmount, 0) / shares : undefined,
        price,
      });
    }
    return { kind: "simulated", positions };
  } catch (err) {
    logger.warn({ err }, "open hedges can't be read");
    return { kind: isLiveMode ? "live" : "simulated", positions: [], error: errMessage(err) };
  }
}

type LiveViews = [Awaited<ReturnType<typeof shortsView>>, Awaited<ReturnType<typeof walletView>>];
const LIVE_VIEW_MS = 25_000;
const liveViews = new Map<number, { at: number; hedges: number; views: Promise<LiveViews> }>();

/** The loan and the wallet's balance. In live mode both come from Solana, so an open page reads them again only now and then, or after a hedge or a press. */
function moneyViews(): Promise<LiveViews> {
  const read = (): Promise<LiveViews> => Promise.all([shortsView(), walletView()]);
  if (!isLiveMode) return read();
  const userId = currentUserId();
  const known = liveViews.get(userId);
  if (known && Date.now() - known.at < LIVE_VIEW_MS && known.hedges === hedgesEnded()) return known.views;
  const entry = { at: Date.now(), hedges: hedgesEnded(), views: read() };
  liveViews.set(userId, entry);
  const forget = () => liveViews.get(userId) === entry && liveViews.delete(userId);
  entry.views.then(([shorts, wallet]) => (shorts.error || (!wallet && hedgeAddresses().length > 0)) && forget(), forget);
  return entry.views;
}

async function buildState(settingsStore: SettingsStore, protection: Protection): Promise<unknown> {
  const market = getMarketState();
  const settings = settingsStore.get();

  const holdings = await Promise.all(
    listHoldings().map(async (holding) => {
      try {
        const gap = await getGapReading(holding.xstockTicker);
        return {
          ...holding,
          refClose: gap.referenceClose,
          exposure: holding.shares * gap.referenceClose,
          livePrice: gap.livePrice,
          gapPct: gap.gapPct,
          // What the page measures a stock's move from. The gap is against the broker's price, which moves too while the market is open.
          lastClose: gap.lastClose?.price ?? null,
        };
      } catch (err) {
        const live = await getPriceReading(holding.xstockTicker).catch(() => null);
        if (live) {
          logger.warn({ err, ticker: holding.ticker }, "no closing price for a holding");
          return { ...holding, refClose: null, exposure: null, livePrice: live.livePrice, gapPct: null, lastClose: null, error: "The stock market's closing price can't be read right now, so the change isn't shown." };
        }
        return { ...holding, refClose: null, exposure: null, livePrice: null, gapPct: null, lastClose: null, error: errMessage(err) };
      }
    })
  );

  const [shorts, wallet] = await moneyViews();

  return {
    mode: config.RUN_MODE,
    live: isLiveMode,
    walletMode: hedgeWalletMode(),
    /** What has to be in place before a real hedge. */
    ready: isLiveMode ? { wallet: hedgeWalletMode() !== "none", risks: config.TEST_WALLET || agreedToRisks(), notifications: config.TEST_WALLET || notificationsWork(currentUserId()) } : null,
    notifications: notificationsView(currentUserId()),
    account: accountView(),
    market: {
      isOpen: market.isOpen,
      countdown: formatCountdown(market.msUntilNextTransition),
      nextTransition: market.nextTransition.toISOString(),
    },
    holdings: holdings.map((h) => ({
      ...h,
      protection: protection.holdingView(h.ticker, h.xstockTicker, shorts.positions.find((p) => p.ticker === h.xstockTicker)?.usd ?? 0),
    })),
    permission: protection.permissionView(),
    proposals: protection.proposalsView(),
    totalExposure: holdings.reduce((sum, h) => sum + (h.exposure ?? 0), 0),
    brokerage: { ...brokerageStatus(), accounts: listBrokerAccounts() },
    shorts,
    wallet,
    limits: {
      maxUsdPerHedge: settings.maxUsdPerHedge,
      maxDailyUsd: settings.maxDailyUsd,
      maxOpenUsd: openLimitUsd(settings),
      hedged24h: getRollingHedgeUsd(DAY_MS),
      gapAlertThresholdPct: settings.gapAlertThresholdPct,
      paused: settings.paused,
    },
    hedges: listRecentHedges(12),
    supportedTickers: listSupportedUnderlyingTickers(),
  };
}

async function buildReport(): Promise<Array<Reconciliation | { xstockTicker: string; error: string }>> {
  const tickers = [...new Set(listHoldings().map((h) => h.xstockTicker))];
  return Promise.all(
    tickers.map(async (ticker) => {
      try {
        return await reconcile(ticker);
      } catch (err) {
        return { xstockTicker: ticker, error: errMessage(err) };
      }
    })
  );
}

const PAGES: Record<string, { file: string; type: string }> = {
  "GET /": { file: "index.html", type: "text/html" },
  "GET /app.js": { file: "app.js", type: "text/javascript" },
  "GET /wallet.js": { file: "wallet.js", type: "text/javascript" },
  "GET /account.js": { file: "account.js", type: "text/javascript" },
  "GET /welcome": { file: "welcome.html", type: "text/html" },
  "GET /welcome.js": { file: "welcome.js", type: "text/javascript" },
  "GET /sw.js": { file: "sw.js", type: "text/javascript" },
  "GET /manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json" },
  "GET /icon-180.png": { file: "icon-180.png", type: "image/png" },
  "GET /icon-192.png": { file: "icon-192.png", type: "image/png" },
  "GET /icon-512.png": { file: "icon-512.png", type: "image/png" },
  "GET /login": { file: "login.html", type: "text/html" },
  "GET /login.js": { file: "login.js", type: "text/javascript" },
  "GET /style.css": { file: "style.css", type: "text/css" },
  "GET /fonts/archivo.woff2": { file: "fonts/archivo.woff2", type: "font/woff2" },
  "GET /fonts/public-sans.woff2": { file: "fonts/public-sans.woff2", type: "font/woff2" },
  "GET /fonts/azeret-mono.woff2": { file: "fonts/azeret-mono.woff2", type: "font/woff2" },
};
/** These hold no personal data, and are what someone needs in order to sign in. */
const SIGN_IN_PAGES = new Set(["GET /login", "GET /login.js"]);
/** The same for everyone, signed in or not: the introduction and the look. */
/** The introduction says different things about money on a copy that uses it. */
const forRealMoney = (html: string) => html.replaceAll('data-when="live" hidden', 'data-when="live"').replaceAll('data-when="practice"', 'data-when="practice" hidden');

const OPEN_PAGES = new Set(["GET /welcome", "GET /welcome.js", "GET /sw.js", ...Object.keys(PAGES).filter((route) => /\.(css|woff2|png|webmanifest)$/.test(route))]);
/** Says only that this browser has been past the introduction. */
const WELCOMED_COOKIE = "gapguard-welcomed=1";

/** Whether to introduce Afterbell instead of opening it: until someone has signed in here, or on a copy without sign-in, has added a stock or gone past the introduction. */
function isNewHere(req: IncomingMessage, url: URL): boolean {
  if (signInRequired) return !hasSignedInBefore(req);
  if (url.searchParams.has("open") || (req.headers.cookie ?? "").split(/;\s*/).includes(WELCOMED_COOKIE)) return false;
  return runAsUser(OWNER_ID, () => listHoldings().length === 0);
}

const perUser = new RateLimit(240, 60_000);
/** Each of these makes requests to someone else's service. */
const outside = new RateLimit(20, 10 * 60_000);
/** Stopping, closing and answering the wallet must work even when open pages have used up the other limit. */
const urgent = new RateLimit(240, 60_000);
const URGENT_ROUTES = new Set(["/api/pause", "/api/unwind", "/api/proposals/approve", "/api/wallet/approval", "/api/wallet/approval/answer", "/api/wallet/approval/decline"]);
const OUTSIDE_ROUTES = new Set(["/api/brokerage/sync", "/api/brokerage/connect", "/api/wallet/balance", "/api/notifications/test"]);

/** Linking a wallet, or giving Afterbell its own way into one. Taking that away again never needs a password. */
const WALLET_ROUTES_CONFIRMED = new Set(["/api/wallet/prove/finish", "/api/wallet/risks/agree", "/api/wallet/limited/create", "/api/wallet/limited/resume"]);

/**
 * When Afterbell signs by itself, no wallet asks before real money is spent, so the password does. Only for
 * opening a hedge: closing one must never have to wait for it.
 */
function confirmOpening(session: Session | null): void {
  if (hedgeWalletMode() === "limited") requireConfirmed(session);
}

/** Nothing may load from, or be sent to, anywhere but this dashboard, and no other site may show it inside its own page. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  if (appUrl.startsWith("https:")) res.setHeader("Strict-Transport-Security", "max-age=31536000");
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

/** Everything the signed-in user can see and do. Runs as that user. Undefined if there is no such route. */
async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  settingsStore: SettingsStore,
  protection: () => Protection,
  session: Session | null
): Promise<unknown> {
  const route = `${req.method} ${url.pathname}`;
  if (route === "GET /api/state") return buildState(settingsStore, protection());
  if (route === "GET /api/report") return buildReport();
  if (route === "GET /api/trades") return tradesView();
  if (route === "GET /api/session") return buildSession();
  if (route === "GET /api/alerts") return listAlerts();
  if (req.method !== "POST") return undefined;
  const body = await readJsonBody(req);
  // The body can be held back for a while, and the session may have been ended since.
  if (session) {
    const still = sessionOf(req);
    if (still?.userId !== session.userId) throw new RequestError("Sign in first.", 401);
    session = still;
  }

  if (url.pathname === "/api/hedge" || url.pathname === "/api/unwind") {
    const side = url.pathname === "/api/hedge" ? "open" : "unwind";
    const ticker = (typeof body.ticker === "string" ? body.ticker.trim() : "").toUpperCase();
    const amount = body.amount === "all" ? "all" : Number(body.amount);
    if (!ticker || (amount !== "all" && (!Number.isFinite(amount) || amount <= 0))) {
      throw new RequestError("ticker and a positive amount (or 'all' to unwind) are required", 400);
    }
    if (side === "open") confirmOpening(session);
    return recordHedge(side, resolveXStockFor(ticker) ?? ticker, amount, () => settingsStore.get(), "manual:web");
  }

  if (url.pathname === "/api/holdings") {
    const ticker = (typeof body.ticker === "string" ? body.ticker.trim() : "").toUpperCase();
    const shares = Number(body.shares);
    if (!Number.isFinite(shares) || shares <= 0) throw new RequestError("shares must be a positive number", 400);
    const xstockTicker = resolveXStockFor(ticker);
    if (!xstockTicker) throw new RequestError(`Afterbell can't watch ${ticker.slice(0, 12) || "that"} yet. It covers ${listSupportedUnderlyingTickers().join(", ")}.`, 400);
    return { id: addHolding(ticker, xstockTicker, shares) };
  }

  if (url.pathname === "/api/holdings/remove") {
    const id = Number(body.id);
    if (!Number.isFinite(id)) throw new RequestError("id is required", 400);
    return { removed: removeHolding(id) };
  }

  if (url.pathname === "/api/brokerage/connect") {
    if (body.broker === "MOOMOO") return { url: await startMoomooSignIn() };
    const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
    return { url: await createConnectLink({ reconnect: text(body.connectionId), broker: text(body.broker) }) };
  }

  if (url.pathname === "/api/brokerage/moomoo/disconnect") {
    disconnectMoomoo();
    return { disconnected: true };
  }

  if (url.pathname === "/api/brokerage/remove") {
    if (typeof body.id !== "string") throw new RequestError("id is required", 400);
    if (!removeDoubtfulAccount(body.id)) throw new RequestError("This account is still connected, or was already removed.", 400);
    return { removed: true };
  }

  if (url.pathname === "/api/brokerage/sync") return syncNow();

  if (url.pathname.startsWith("/api/wallet/")) {
    if (WALLET_ROUTES_CONFIRMED.has(url.pathname)) requireConfirmed(session);
    return handleWalletRoute(route, body);
  }

  if (url.pathname === "/api/permission") {
    const current = settingsStore.get();
    const mode = body.mode ?? current.protectionMode;
    if (mode !== "off" && mode !== "approve" && mode !== "auto") throw new RequestError("mode must be off, approve or auto", 400);
    const hedgePct = body.hedgePct === undefined ? undefined : numberIn(body.hedgePct, 1, 100, "The share to hedge");
    const { nights } = body;
    if (nights !== undefined && nights !== "risky" && nights !== "every") throw new RequestError("nights must be risky or every", 400);
    const changes = { ...(hedgePct === undefined ? {} : { hedgePct }), ...(nights === undefined ? {} : { hedgeNights: nights as Settings["hedgeNights"] }) };
    if (loosens(current, { protectionMode: mode, ...changes })) requireConfirmed(session);
    protection().setMode(mode, changes);
    return protection().permissionView();
  }

  if (url.pathname === "/api/proposals/approve" || url.pathname === "/api/proposals/decline") {
    const id = Number(body.id);
    if (!Number.isInteger(id)) throw new RequestError("id is required", 400);
    if (url.pathname.endsWith("approve")) {
      if (getProposal(id)?.side !== "unwind") confirmOpening(session);
      return protection().approve(id);
    }
    protection().decline(id);
    return { declined: true };
  }

  if (url.pathname === "/api/limits") {
    const changes: Partial<Settings> = {};
    if (body.maxUsdPerHedge !== undefined) changes.maxUsdPerHedge = numberIn(body.maxUsdPerHedge, 1, 1_000_000, "The per-hedge limit");
    if (body.maxDailyUsd !== undefined) changes.maxDailyUsd = numberIn(body.maxDailyUsd, 1, 1_000_000, "The daily limit");
    if (body.maxOpenUsd !== undefined) changes.maxOpenUsd = numberIn(body.maxOpenUsd, 1, 1_000_000, "The limit on all open hedges");
    if (body.gapAlertThresholdPct !== undefined) changes.gapAlertThresholdPct = numberIn(body.gapAlertThresholdPct, 0.1, 50, "The move that triggers an alert");
    if (loosens(settingsStore.get(), changes)) requireConfirmed(session);
    settingsStore.update(changes);
    logger.warn({ changes, userId: currentUserId() }, "limits changed from dashboard");
    const saved = settingsStore.get();
    const { maxUsdPerHedge, maxDailyUsd, gapAlertThresholdPct } = saved;
    return { maxUsdPerHedge, maxDailyUsd, maxOpenUsd: openLimitUsd(saved), gapAlertThresholdPct };
  }

  if (url.pathname.startsWith("/api/notifications/")) {
    const userId = currentUserId();
    switch (url.pathname) {
      case "/api/notifications/on":
        return addDevice(userId, body.subscription, session?.token ?? null);
      case "/api/notifications/test":
        await sendTest(userId, body.endpoint);
        return { sent: true };
      case "/api/notifications/seen":
        confirmTest(userId, body.endpoint);
        return { works: true };
      case "/api/notifications/off":
        removeDevice(userId, body.endpoint);
        return { off: true };
    }
  }

  if (url.pathname === "/api/pause") {
    const paused = Boolean(body.paused);
    // Stopping is always one press. Starting again lets hedges run.
    if (loosens(settingsStore.get(), { paused })) requireConfirmed(session);
    settingsStore.set("paused", paused);
    logger.warn({ paused, userId: currentUserId() }, "kill switch toggled from dashboard");
    return { paused };
  }

  return session ? handleAccount(route, body, session, res) : undefined;
}

/** moomoo sends the browser back here. The one-time state inside is checked before anything is saved. */
async function finishMoomoo(url: URL, res: ServerResponse): Promise<void> {
  const failure = await finishMoomooSignIn({ code: url.searchParams.get("code"), state: url.searchParams.get("state") }).then(() => null, errMessage);
  const text = (failure ?? "Moomoo is connected. You can close this tab.").replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  res.writeHead(failure ? 400 : 200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end(`<!doctype html><meta charset="utf-8"><title>Afterbell</title><p style="font:16px system-ui;margin:3em">${text}</p>`);
}

/**
 * The dashboard. A one-person copy binds to 127.0.0.1
 * and answers only this computer, as its owner, who signs in first if REQUIRE_SIGN_IN is on. With HOSTED on it answers everyone at PUBLIC_URL, and
 * a session decides whose data they get.
 */
export function startWebServer(settingsStore: SettingsStore, protection: () => Protection, onListening: () => void): () => void {
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const route = `${req.method} ${url.pathname}`;
    const page = Object.hasOwn(PAGES, route) ? PAGES[route] : undefined;
    const session = signInRequired ? sessionOf(req) : null;

    if (route === "GET /start") {
      res.setHeader("Set-Cookie", `${WELCOMED_COOKIE}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${appUrl.startsWith("https:") ? "; Secure" : ""}`);
      // Marked, so that it opens even in a browser that refuses cookies.
      return redirect(res, signInRequired ? (session ? "/" : "/login") : "/?open");
    }
    if (page) {
      if (route === "GET /" && !session && isNewHere(req, url)) return redirect(res, "/welcome");
      if (signInRequired && !session && !SIGN_IN_PAGES.has(route) && !OPEN_PAGES.has(route)) return redirect(res, "/login");
      if (!signInRequired && SIGN_IN_PAGES.has(route)) return redirect(res, "/");
      const fixed = /^(font|image)\//.test(page.type);
      res.writeHead(200, { "Content-Type": fixed ? page.type : `${page.type}; charset=utf-8`, "Cache-Control": fixed ? "max-age=604800" : "no-cache" });
      const file = readFileSync(join(__dirname, page.file));
      res.end(isLiveMode && page.file === "welcome.html" ? forRealMoney(file.toString()) : file);
      return;
    }

    if (route === "GET /api/gaps") return json(res, 200, await publicGaps());

    if (signInRequired && /^\/api\/auth\/(options|login|signup|reset)$/.test(url.pathname)) {
      const result = await handleSignedOut(route, req.method === "POST" ? await readJsonBody(req) : {}, req, res);
      return result === undefined ? json(res, 404, { error: "no such route" }) : json(res, 200, result);
    }

    if (signInRequired && !session) {
      if (route === `GET ${MOOMOO_CALLBACK_PATH}`) {
        // On this computer moomoo comes back to "localhost", while the session may belong to 127.0.0.1.
        const elsewhere = header(req, "host") !== new URL(appUrl).host;
        return redirect(res, elsewhere ? appUrl + url.pathname + url.search : "/login");
      }
      throw new RequestError("Sign in first.", 401);
    }
    const userId = session?.userId ?? OWNER_ID;
    if (config.HOSTED && (!(URGENT_ROUTES.has(url.pathname) ? urgent : perUser).allow(String(userId)) || (OUTSIDE_ROUTES.has(url.pathname) && !outside.allow(`${userId} ${url.pathname}`)))) {
      throw new RequestError("Too many requests. Wait a minute and try again.", 429);
    }

    await runAsUser(userId, async () => {
      if (route === `GET ${MOOMOO_CALLBACK_PATH}`) return finishMoomoo(url, res);
      const result = await handleApi(req, res, url, settingsStore, protection, session).finally(() => req.method === "POST" && liveViews.delete(userId));
      if (result === undefined) return json(res, 404, { error: "no such route" });
      json(res, 200, result);
    });
  }

  const server = createServer((req, res) => {
    setSecurityHeaders(res);
    // A path like "//" isn't a valid URL. Left to throw here, it would take the whole process down.
    if (!URL.canParse(req.url ?? "/", appUrl)) return json(res, 400, { error: "bad request path" });
    const url = new URL(req.url ?? "/", appUrl);
    const route = `${req.method} ${url.pathname}`;

    // For the host, to know when a restart would help. Before the other checks, because hosts ask from inside
    // their own network, by address. It says nothing but yes or no.
    if (route === "GET /livez") {
      const ok = databaseAnswers() && !health.stalled();
      return json(res, ok ? 200 : 503, { ok });
    }

    const guard = checkRequest({
      method: req.method ?? "GET",
      host: header(req, "host"),
      origin: header(req, "origin"),
      guardHeader: header(req, "x-gap-guard"),
      remoteAddress: req.socket.remoteAddress ?? undefined,
      port: config.WEB_PORT,
      publicOrigin: config.HOSTED ? appUrl : undefined,
    });
    if (!guard.ok) {
      logger.warn({ route, host: header(req, "host"), origin: header(req, "origin") }, "dashboard request refused");
      return json(res, guard.status, { error: guard.error });
    }

    // For a monitoring tool: also says when an outside service is down, which a restart wouldn't fix.
    if (route === "GET /healthz") {
      const view = health.view();
      return json(res, view.ok ? 200 : 503, view);
    }

    handle(req, res, url).catch((err: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (err instanceof RequestError) return json(res, err.status, { error: err.message, ...err.extra });
      // Refusals and bad input are the caller's problem; anything else is ours.
      // Money may have moved, so the user has to be told what happened.
      const status = isRefusal(err) ? 400 : err instanceof OutcomeUnknownError || err instanceof TxRejectedError ? 502 : err instanceof BusyError ? 503 : [SnapTradeError, MoomooError, WalletBalanceError].some((type) => err instanceof type) ? 502 : 500;
      logger.warn({ err, route, status }, "dashboard request failed");
      // An unexpected error can name internal addresses, which only the person running this should see.
      json(res, status, { error: status === 500 && config.HOSTED ? "Something went wrong. Try again in a minute." : errMessage(err) });
    });
  });

  // Bodies are tiny, so one that takes longer is somebody holding the line.
  server.requestTimeout = 20_000;

  server.on("error", (err) => {
    logger.fatal({ err, port: config.WEB_PORT }, "the dashboard can't start. Is another copy of Afterbell using this port?");
    process.exit(1);
  });

  server.listen(config.WEB_PORT, config.HOSTED ? undefined : "127.0.0.1", () => {
    logger.info(`dashboard on ${appUrl}`);
    onListening();
  });

  return () => server.close();
}
