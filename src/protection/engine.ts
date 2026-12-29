import { appUrl, config } from "../config.js";
import { redact } from "../redact.js";
import { listBrokerAccounts } from "../brokerage/store.js";
import { brokerageStatus } from "../brokerage/sync.js";
import { missingForRealMoney, recordHedge, type HedgeOutcome } from "../hedge/executor.js";
import { checkLoans, type LoanCheck } from "../hedge/loanCheck.js";
import { hedgeWalletMode, type HedgeWalletMode } from "../hedge/wallets.js";
import { simulatedOpenUsd } from "../hedge/openShorts.js";
import { RiskLimitError, WalletSpentError } from "../hedge/riskLimits.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import { closedSession, type ClosedSession } from "../market/clock.js";
import { getGapReading, getPriceReading, type GapReading, type PriceReading } from "../market/gap.js";
import { markNoticed, wasNoticed } from "../market/notices.js";
import { buildTrades } from "../web/trades.js";
import { resolveUnderlying } from "../xstocks/underlying.js";
import { getRollingHedgeUsd, listHedgedTickers, FOREVER, listHedgeFillsBetween, listHoldings, listLedger } from "../portfolio/db.js";
import { askedNow, type AskedAt, type Settings, type SettingsStore } from "../settings.js";
import { currentUserId } from "../users/context.js";
import { forEachUser } from "../users/users.js";
import { forgetAlert, notifyUser } from "../alerts.js";
import { escapeMd, marketTime, usd } from "../format.js";
import type { GapRisk } from "../strategy/risk.js";
import {
  ASK_BEFORE_CLOSE_MS,
  byDollarsAtRisk,
  groupHoldings,
  OPEN_AFTER_CLOSE_MS,
  OPEN_BEFORE_CLOSE_MS,
  planHedge,
  protectionShortShares,
  SHORTABLE,
  staleAccountLabels,
  yearlyCostUsd,
  type Plan,
  type Position,
} from "./plan.js";
import {
  addReason,
  closeInterruptedProposals,
  findSessionProposal,
  getProposal,
  insertProposal,
  lastSessionEnd,
  listApprovedProposals,
  listFailedProposals,
  listPendingProposals,
  moveProposal,
  refreshProposal,
  setBlockedReason,
  type Proposal,
  type ProposalDraft,
} from "./proposals.js";
import { getGapRisk } from "./riskFeed.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const REMIND_EVERY_MS = 60 * 60_000;
const CHECK_LOANS_EVERY_MS = 5 * 60_000;
const DUST_USD = 1;
/** A message that doesn't arrive is tried less often, but never less than this, and for a day at most. */
const RESEND_WITHIN_MS = 15 * 60_000;
const RESEND_FOR_MS = 24 * 60 * 60_000;
/** When a message that didn't arrive stops being true, so it isn't sent late. */
interface Validity {
  /** The hedge that has to be open still. */
  open?: string;
  /** The question that has to be waiting still. */
  proposal?: number;
  until?: number;
}

interface Unsent {
  text: string;
  while?: Validity;
  since: number;
  times: number;
  retryAt: number;
}
/** A close that keeps being refused is tried less often, but never less than this. */
const RETRY_CLOSE_WITHIN_MS = 10 * 60_000;
const REPEAT_REFUSED_MS = 6 * 60 * 60_000;
/** Checks in a row without a price before the user hears that a hedge can't close. One or two are usually a hiccup. */
const UNREADABLE_CHECKS = 5;
/** Noted per closed session once automatic mode has looked in the time in which hedges open, so a restart later on knows. */
const WATCHED = "watched";

const ONLY_PRACTICE = "Automatic protection only works in simulation for now.";
/** A check that takes longer than this is stuck. */
const STUCK_MS = 10 * 60_000;
/** Noted per closed session once the user has been told to have their wallet ready. */
const HEADS_UP = "heads-up";

/** A request that can't be carried out, with a message meant for the user. */
export class ProtectionError extends Error {}

/** The user's yes came before the close, so the hedge opens then. */
export interface Scheduled {
  scheduled: true;
  ticker: string;
  usdAmount: number;
  opensAt: number;
}

/** What the hedges closed by the latest buy-back made or lost, to set against the shares they covered. */
function resultOfLastClose(xstockTicker: string): string {
  const closed = buildTrades(listLedger(), () => null).filter((t) => t.status === "closed" && t.xstockTicker === xstockTicker);
  const last = Math.max(...closed.map((t) => t.closedTs ?? 0));
  if (closed.length === 0) return "";
  const pnl = closed.filter((t) => t.closedTs === last).reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0);
  return ` The hedge itself ${pnl < 0 ? "lost" : "made"} ${usd(Math.abs(pnl))} before costs.`;
}

export interface ProtectionDeps {
  now: () => number;
  /** The closed session going on now, or the next one while the market is open. */
  session: (now: number) => ClosedSession;
  risk: (ticker: string, session: ClosedSession) => Promise<GapRisk>;
  gap: (xstockTicker: string) => Promise<GapReading>;
  /** The live price alone, for closing a hedge while the last close can't be read. */
  price: (xstockTicker: string) => Promise<PriceReading>;
  execute: typeof recordHedge;
  /** Labels of brokerage accounts whose share counts may be out of date. */
  staleAccounts: () => Set<string>;
  /** False: it should have reached the user and didn't, and is worth trying again with the same `retryKey`. */
  notify: (text: string, retryKey?: string) => Promise<boolean>;
  /** Gives up on a message that didn't arrive. */
  forget: (retryKey: string) => void;
  walletMode: () => HedgeWalletMode;
  /** What the user still has to set up before a real hedge can open, or null. */
  notReady: () => string | null;
  /** Compares real hedges with the loans behind them. */
  checkLoans: (now: number) => Promise<LoanCheck>;
  /** False switches everything off, whatever the settings say. Left out, it depends on what pays for the hedges. */
  available?: boolean;
}

const defaultDeps: ProtectionDeps = {
  now: Date.now,
  session: closedSession,
  risk: getGapRisk,
  gap: getGapReading,
  price: getPriceReading,
  execute: recordHedge,
  staleAccounts: () => staleAccountLabels(listBrokerAccounts(), brokerageStatus().error !== null, Date.now()),
  notify: notifyUser,
  forget: forgetAlert,
  walletMode: hedgeWalletMode,
  notReady: missingForRealMoney,
  checkLoans,
};

interface Candidate {
  position: Position;
  gap: GapReading;
  risk: GapRisk;
  valueUsd: number;
}

export interface HoldingProtection {
  status: "none" | "unhedged" | "watching" | "proposed" | "planned" | "protected" | "unavailable";
  note: string;
  /** How the coming night looks, or null while that isn't known. */
  risk: GapRisk | null;
  /** The user said no to it for the coming night. */
  declined: boolean;
}

/**
 * Insurance for the hours when a broker is closed. On nights that look risky (or every night, if the user
 * prefers) it hedges part of each holding at the close, by asking first ("approve") or by itself ("auto").
 * One yes covers the round trip, so whatever it opened it also closes once the market is open again. Every hedge goes through recordHedge, so the caps and the kill switch
 * apply exactly as they do to one placed by hand.
 */
export class Protection {
  private readonly deps: ProtectionDeps;
  private readonly tonight = new Map<string, { risk: GapRisk; valueUsd: number }>();
  private readonly reminded = new Map<string, number>();
  /** Messages that didn't arrive, by retry key. */
  private readonly unsent = new Map<string, Unsent>();
  /** Hedges the user was told the separate wallet can't pay for tonight. */
  private readonly toldSpent = new Set<number>();
  /** Automatic closes that were refused, per xStock. */
  private readonly refused = new Map<string, { times: number; retryAt: number; toldAt: number }>();
  /** Checks in a row in which a hedge that is due to close had no price, per xStock. */
  private readonly unreadable = new Map<string, number>();
  /** Stocks whose price or risk couldn't be read on this check. */
  private readonly unjudged = new Set<string>();
  /** In automatic mode: why each stock that may have needed a hedge has none yet, for the closed session ending at `for`. */
  private missed = { for: 0, why: new Map<string, string>() };
  /** Loans that hedge nothing, per xStock, and when the user was last told. */
  private stuck = new Set<string>();
  private readonly toldStuck = new Map<string, number>();
  private loansAt = -Infinity;
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private busySince: number | null = null;

  constructor(
    private readonly settingsStore: SettingsStore,
    deps: Partial<ProtectionDeps> = {}
  ) {
    this.deps = { ...defaultDeps, ...deps };
    const interrupted = closeInterruptedProposals(this.deps.now());
    if (interrupted > 0) logger.warn({ interrupted }, "found proposals interrupted mid-hedge, not offering them again");
  }

  /** Why nothing is suggested, or null. With real money every hedge needs a yes in the user's own wallet: nothing here may spend it unattended. */
  private unavailable(): string | null {
    if (this.deps.available !== undefined) return this.deps.available ? null : ONLY_PRACTICE;
    const mode = this.deps.walletMode();
    if (mode === "none") return "Connect your wallet and confirm it is yours. Then Afterbell can suggest hedges, and your wallet asks you before each one.";
    return mode === "limited" ? ONLY_PRACTICE : null;
  }

  private assertAvailable(): void {
    const why = this.unavailable();
    if (why) throw new ProtectionError(why);
  }

  /** How long this user has had something going on, in ms. Waiting for their wallet counts. */
  busyFor(): number {
    return this.busySince === null ? 0 : Math.max(1, Date.now() - this.busySince);
  }

  /** One pass: close what is due, then look for holdings that need a hedge. */
  tick(): Promise<void> {
    return this.exclusive(async () => {
      if (this.unavailable() !== null) return;
      const now = this.deps.now();
      await this.resend(now);
      await this.expire((p) => p.sessionEnd <= now);
      const settings = this.settingsStore.get();
      const session = this.deps.session(now);
      const tooLate = now >= session.closeAt + OPEN_AFTER_CLOSE_MS;
      // Also after Stop: it only looks, and a loan without a hedge costs money either way.
      await this.lookAtLoans(now);
      if (settings.paused) {
        if (tooLate) await this.expire((p) => p.sessionEnd === session.reopenAt, "Hedging was stopped.");
        return this.tellLeftOpen(now);
      }

      await this.closeDue(now);
      this.dropClosed();

      const wanted = byDollarsAtRisk(await this.look(session));
      if (settings.protectionMode === "off") return;
      if (this.missed.for !== session.reopenAt) this.missed = { for: session.reopenAt, why: new Map() };
      const automatic = settings.protectionMode === "auto" && this.canActAlone();
      if (tooLate) {
        if (automatic) this.findUnwatched(wanted, session, settings);
        await this.tellMissed();
        return this.expire((p) => p.sessionEnd === session.reopenAt);
      }
      if (now < this.askFrom(session)) return this.headsUp(wanted, session, settings);
      for (const candidate of wanted) {
        try {
          await this.check(candidate, session, settings);
        } catch (err) {
          logger.error({ err, ticker: candidate.position.ticker }, "protection check failed");
        }
      }
      this.withdrawSold();
      if (!automatic) return;
      if (now < session.closeAt - OPEN_BEFORE_CLOSE_MS) return;
      markNoticed(session.reopenAt, WATCHED);
      for (const p of this.positions()) {
        if (this.shortShares(p.xstockTicker) > 0) continue;
        const decided = findSessionProposal(p.xstockTicker, session.reopenAt);
        if (this.unjudged.has(p.ticker) && (!decided || decided.status === "pending")) this.missed.why.set(p.ticker, "Its price or tonight's risk couldn't be read.");
      }
    });
  }

  /** Hours ahead, for someone who has to be at their wallet around the close. Nothing can be agreed to yet. */
  private async headsUp(wanted: Candidate[], session: ClosedSession, settings: Settings): Promise<void> {
    if (this.deps.now() < session.closeAt - ASK_BEFORE_CLOSE_MS || wasNoticed(session.reopenAt, HEADS_UP)) return;
    const risky = wanted.filter((c) => this.plan(c, session, settings).kind === "hedge").map((c) => c.position.ticker);
    if (risky.length === 0) return;
    markNoticed(session.reopenAt, HEADS_UP);
    const asksAt = session.closeAt - OPEN_BEFORE_CLOSE_MS;
    const minutes = Math.round((asksAt - this.deps.now()) / 60_000);
    // The question itself is about to come.
    if (minutes < 15) return;
    const wait = minutes >= 90 ? `${Math.round(minutes / 30) / 2} hours` : `${Math.round(minutes / 5) * 5} minutes`;
    const missing = this.deps.notReady();
    await this.tell(
      `heads-up:${session.reopenAt}`,
      `*Tonight looks risky for ${risky.join(", ")}*\nIn about ${wait}, at ${marketTime(asksAt)}, Afterbell may suggest a hedge. Your wallet has to approve it, so have it ready then, with USDC of about 4 to 6 times the hedge and a little SOL. You can also approve up to two hours after the close.` +
        (missing ? `\nBefore that: ${escapeMd(missing)}` : ""),
      { until: asksAt }
    );
  }

  private shortShares(xstockTicker: string): number {
    return protectionShortShares(listHedgeFillsBetween(xstockTicker, 0, FOREVER)).total;
  }

  /** Afterbell was off or stopped for all of the time in which hedges open, so what it would have hedged has none. */
  private findUnwatched(wanted: Candidate[], session: ClosedSession, settings: Settings): void {
    if (wasNoticed(session.reopenAt, WATCHED)) return;
    markNoticed(session.reopenAt, WATCHED);
    const heldAtClose = new Set(listHoldings().filter((h) => h.addedTs < session.closeAt).map((h) => h.xstockTicker));
    for (const candidate of wanted) {
      const { ticker, xstockTicker } = candidate.position;
      if (!heldAtClose.has(xstockTicker) || findSessionProposal(xstockTicker, session.reopenAt)) continue;
      const plan = this.plan(candidate, session, settings);
      if (plan.kind === "hedge" || plan.limit) this.missed.why.set(ticker, "Afterbell was off or stopped around the close.");
    }
  }

  /** Stop also keeps hedges open past the reopening, where they no longer protect anything. Said once per reopening. */
  private async tellLeftOpen(now: number): Promise<void> {
    for (const xstockTicker of listHedgedTickers()) {
      const reopenedAt = lastSessionEnd(xstockTicker) ?? 0;
      const { protection } = protectionShortShares(listHedgeFillsBetween(xstockTicker, 0, FOREVER));
      const notice = `stopped:${xstockTicker}`;
      if (protection === 0 || reopenedAt === 0 || reopenedAt > now || wasNoticed(reopenedAt, notice)) continue;
      const ticker = resolveUnderlying(xstockTicker) ?? xstockTicker;
      markNoticed(reopenedAt, notice);
      await this.tell(notice, `*The ${ticker} hedge is still open*\nThe market has reopened, but you stopped hedging, so Afterbell won't close it. Until you close it or resume, it loses money whenever ${ticker} rises.`, { open: xstockTicker });
    }
  }

  /** Once it is too late to open a hedge: in automatic mode nobody was asked, so nobody would know that one is missing. */
  private async tellMissed(): Promise<void> {
    const { why } = this.missed;
    if (why.size === 0) return;
    this.missed = { ...this.missed, why: new Map() };
    const lines = [...why].map(([ticker, reason]) => `${ticker}: ${escapeMd(reason)}`);
    await this.tell(`missed:${this.missed.for}`, `*Not hedged tonight: ${[...why.keys()].join(", ")}*\n${lines.join("\n")}\nIt is too late to open a hedge for this closing. You still get alerts.`);
  }

  /** Runs a waiting hedge because the user said yes. */
  approve(id: number): Promise<HedgeOutcome | Scheduled> {
    // Noted before waiting for a turn and for a price.
    const asked = askedNow(this.settingsStore.get());
    return this.exclusive(async () => {
      this.assertAvailable();
      const proposal = this.requireUndecided(id);
      if (proposal.side === "unwind") return this.runUnwind(proposal, asked);
      const now = this.deps.now();
      const opensAt = this.deps.session(now).closeAt - OPEN_BEFORE_CLOSE_MS;
      if (now >= opensAt) return this.run(id, "user");
      if (this.settingsStore.get().paused) throw new ProtectionError("Afterbell is paused. Resume it first.");
      if (!moveProposal(id, "pending", "approved", now, "user")) throw new ProtectionError("This hedge has already been decided.");
      return { scheduled: true, ticker: proposal.ticker, usdAmount: proposal.usdAmount, opensAt };
    });
  }

  /** A no, which also takes back a yes until the hedge has opened. */
  decline(id: number): void {
    const { status, side } = this.requireUndecided(id, true);
    if (side === "unwind") throw new ProtectionError("This hedge stays open until you close it.");
    if (!moveProposal(id, status, "declined", this.deps.now(), "user")) throw new ProtectionError("This hedge has already been decided.");
    logger.info({ id }, "proposed hedge declined");
  }

  setMode(mode: Settings["protectionMode"], changes: Partial<Pick<Settings, "hedgePct" | "hedgeNights">> = {}): void {
    if (mode === "auto" && !this.canActAlone()) {
      throw new ProtectionError("Your wallet asks you to confirm every transaction, so Afterbell can't act on its own with it.");
    }
    this.settingsStore.update({ protectionMode: mode, ...changes });
    logger.warn({ mode, ...changes }, "protection permission changed");
    // Someone who turns it on overnight wasn't let down at the close.
    const session = this.deps.session(this.deps.now());
    if (mode === "auto" && this.deps.now() >= session.closeAt + OPEN_AFTER_CLOSE_MS) markNoticed(session.reopenAt, WATCHED);
    if (mode === "off") for (const p of this.undecidedOpens()) moveProposal(p.id, p.status, "withdrawn", this.deps.now());
  }

  permissionView(): Record<string, unknown> {
    const settings = this.settingsStore.get();
    const { closeAt, reopenAt } = this.deps.session(this.deps.now());
    return {
      mode: settings.protectionMode,
      hedgePct: settings.hedgePct,
      nights: settings.hedgeNights,
      canActAlone: this.canActAlone(),
      closeAt,
      reopenAt,
      asksFrom: closeAt - OPEN_BEFORE_CLOSE_MS,
      asksUntil: closeAt + OPEN_AFTER_CLOSE_MS,
      /** What hedging costs in a year at these settings, before anything hedges gain or lose. */
      yearlyCostUsd: this.tonight.size > 0 ? yearlyCostUsd([...this.tonight].map(([ticker, t]) => ({ ticker, valueUsd: t.valueUsd })), settings) : null,
      available: this.unavailable() === null,
      unavailableReason: this.unavailable(),
      note: this.note(),
      failure: this.failure(),
    };
  }

  proposalsView(): Array<Record<string, unknown>> {
    if (this.unavailable() !== null) return [];
    return [...listPendingProposals(), ...listApprovedProposals()]
      .filter((p) => p.side === "unwind" || p.sessionEnd > this.deps.now())
      .map((p) => ({
        id: p.id,
        side: p.side,
        /** "approved" means the user said yes and it opens at `opensAt`. */
        status: p.status,
        ticker: p.ticker,
        xstockTicker: p.xstockTicker,
        usdAmount: p.usdAmount,
        shares: p.shares,
        livePrice: p.livePrice,
        refClose: p.refClose,
        gapPct: p.gapPct,
        costUsd: p.costUsd,
        exposure: p.shares * p.refClose,
        reason: p.reason,
        blockedReason: p.blockedReason,
        createdAt: p.createdTs,
        ...this.times(p),
      }));
  }

  /** The part of a hedge that is due to close, and since when. A real hedge opened by hand has nobody else to remind its owner. */
  private closing(xstockTicker: string, now: number): { due: number; total: number; reopenedAt: number } {
    const fills = listHedgeFillsBetween(xstockTicker, 0, FOREVER);
    const { protection, total } = protectionShortShares(fills);
    const suggested = lastSessionEnd(xstockTicker) ?? 0;
    const opened = fills.filter((f) => f.side === "open").at(-1);
    if (this.canActAlone() || total === 0 || !opened) return { due: protection, total, reopenedAt: suggested };
    return { due: total, total, reopenedAt: Math.max(suggested, this.deps.session(opened.ts).reopenAt) };
  }

  /** Real hedges can end or get stuck without Afterbell doing it, and the record alone wouldn't show that. */
  private async lookAtLoans(now: number): Promise<void> {
    if (now - this.loansAt < CHECK_LOANS_EVERY_MS) return;
    this.loansAt = now;
    let loans: LoanCheck;
    try {
      loans = await this.deps.checkLoans(now);
    } catch (err) {
      logger.warn({ err }, "couldn't compare hedges with their loans, will try again");
      return;
    }
    this.stuck = new Set(loans.stuck.map((s) => s.xstockTicker));
    for (const xstockTicker of loans.ended) {
      const ticker = resolveUnderlying(xstockTicker) ?? xstockTicker;
      this.drop(`refused:${xstockTicker}`);
      await this.tell(
        `ended:${xstockTicker}`,
        `*The ${ticker} hedge is gone*\nIts loan at Kamino doesn't exist any more, so it was closed outside Afterbell: by you, or by the lender because the loan grew too big. It no longer protects you. Look at your Kamino account to see what happened.`
      );
    }
    for (const { xstockTicker, left } of loans.reduced) {
      const ticker = resolveUnderlying(xstockTicker) ?? xstockTicker;
      await this.tell(
        `reduced:${xstockTicker}:${now}`,
        `*The ${ticker} hedge got smaller*\nOnly about ${Math.round(left * 100)}% of it is left. The rest of its loan at Kamino was closed outside Afterbell: by you, or by the lender, who then also kept some of your security. Look at your Kamino account, and close the hedge if the stock keeps rising.`
      );
    }
    for (const { xstockTicker, usd: amount } of loans.stuck) {
      if (now - (this.toldStuck.get(xstockTicker) ?? -Infinity) < REMIND_EVERY_MS) continue;
      const ticker = resolveUnderlying(xstockTicker) ?? xstockTicker;
      const text = `*You are NOT hedged on ${ticker}*\nAbout ${usd(amount)} was borrowed, but the sale after it didn't go through. The loan costs interest and protects nothing. Open Afterbell and press Close under Open hedges to repay it.`;
      if (await this.deps.notify(text, `stuck:${xstockTicker}`)) this.toldStuck.set(xstockTicker, now);
    }
  }

  private times(p: Proposal): { opensAt: number | null; opensNow: boolean; expiresAt: number | null; reopensAt: number } {
    if (p.side === "unwind") return { opensAt: null, opensNow: false, expiresAt: null, reopensAt: p.sessionEnd };
    const { closeAt } = this.deps.session(p.createdTs);
    const opensAt = closeAt - OPEN_BEFORE_CLOSE_MS;
    return { opensAt, opensNow: this.deps.now() >= opensAt, expiresAt: closeAt + OPEN_AFTER_CLOSE_MS, reopensAt: p.sessionEnd };
  }

  holdingView(ticker: string, xstockTicker: string, shortUsd: number): HoldingProtection {
    const risk = this.tonight.get(ticker)?.risk ?? null;
    const declined = findSessionProposal(xstockTicker, this.deps.session(this.deps.now()).reopenAt)?.status === "declined";
    const view = (status: HoldingProtection["status"], note: string): HoldingProtection => ({ status, note, risk, declined });
    if (this.stuck.has(xstockTicker)) return view("unhedged", "Borrowed but NOT hedged: close it to repay");
    if (shortUsd >= DUST_USD) return view("protected", `${usd(shortUsd)} hedged`);
    if (!SHORTABLE.has(ticker)) return view("unavailable", `${ticker} can't be hedged, only watched`);
    const proposal = this.undecidedOpens().find((p) => p.xstockTicker === xstockTicker);
    if (proposal?.status === "approved") return view("planned", "Will be hedged at the close");
    if (proposal) return view("proposed", "A hedge is waiting for your answer");
    if (this.unavailable() !== null || this.settingsStore.get().protectionMode === "off") return view("none", "Alerts only");
    return view("watching", "Checked before every close");
  }

  private canActAlone(): boolean {
    const mode = this.deps.walletMode();
    return mode === "practice" || mode === "limited";
  }

  /** A wallet that has to confirm each transaction can't be asked hours ahead, because nothing can sign at the close. */
  private askFrom(session: ClosedSession): number {
    return session.closeAt - (this.canActAlone() ? ASK_BEFORE_CLOSE_MS : OPEN_BEFORE_CLOSE_MS);
  }

  private undecidedOpens(): Proposal[] {
    return [...listPendingProposals(), ...listApprovedProposals()].filter((p) => p.side === "open");
  }

  /** A hedge that broke off needs a person whatever the mode, and even while paused. */
  private failure(): string | null {
    if (this.unavailable() !== null) return null;
    const failed = listFailedProposals(this.deps.now());
    if (failed.length === 0) return null;
    return `The ${failed.map((p) => p.ticker).join(" and ")} hedge failed and won't be tried again. Check your open hedges. ${failed.at(-1)?.blockedReason ?? ""}`.trim();
  }

  private note(): string | null {
    const s = this.settingsStore.get();
    if (this.unavailable() !== null) return null;
    if (s.paused) return "Paused. Nothing opens or closes by itself. You can still close open hedges yourself.";
    const failure = this.failure();
    if (failure) return failure;
    if (s.protectionMode === "off") return "Off. You get alerts, but no hedges are proposed.";
    return null;
  }

  private positions(): Position[] {
    return groupHoldings(listHoldings(), this.deps.staleAccounts());
  }

  /** Reads the price and tonight's risk of everything that can be hedged. One that can't be read is left out. */
  private async look(session: ClosedSession): Promise<Candidate[]> {
    this.unjudged.clear();
    const candidates = await Promise.all(
      this.positions()
        .filter((p) => SHORTABLE.has(p.ticker))
        .map(async (position): Promise<Candidate[]> => {
          try {
            const [gap, risk] = await Promise.all([this.deps.gap(position.xstockTicker), this.deps.risk(position.ticker, session)]);
            return [{ position, gap, risk, valueUsd: position.shares * gap.livePrice }];
          } catch (err) {
            logger.error({ err, ticker: position.ticker }, "can't judge tonight's risk");
            this.unjudged.add(position.ticker);
            return [];
          }
        })
    );
    this.tonight.clear();
    for (const c of candidates.flat()) this.tonight.set(c.position.ticker, { risk: c.risk, valueUsd: c.valueUsd });
    return candidates.flat();
  }

  private plan({ position, gap, risk }: Candidate, session: ClosedSession, settings: Settings, own?: Proposal, deciding = false): Plan {
    const now = this.deps.now();
    const short = protectionShortShares(listHedgeFillsBetween(position.xstockTicker, 0, FOREVER));
    // Two questions can't both be offered the same room. The first one asked keeps its place, and a yes goes before any question.
    const offered = this.undecidedOpens()
      .filter((p) => p.sessionEnd === session.reopenAt && p.xstockTicker !== position.xstockTicker && (p.status === "approved" || (!deciding && p.id < (own?.id ?? Infinity))))
      .reduce((sum, p) => sum + p.usdAmount, 0);
    return planHedge({
      position,
      gap,
      risk,
      session,
      shortUsd: short.total * gap.livePrice,
      hedged24hUsd: getRollingHedgeUsd(DAY_MS, now) + offered,
      // A real loan is valued at the lender's own price, which can be a little higher.
      openUsd: simulatedOpenUsd({ ticker: position.xstockTicker, price: gap.livePrice }) * (this.canActAlone() ? 1 : 1.03) + offered,
      settings,
      alreadyProposed: own !== undefined,
    });
  }

  private async check(candidate: Candidate, session: ClosedSession, settings: Settings): Promise<void> {
    const { position, gap } = candidate;
    const now = this.deps.now();
    const canOpen = now >= session.closeAt - OPEN_BEFORE_CLOSE_MS;
    const auto = settings.protectionMode === "auto" && this.canActAlone();
    this.missed.why.delete(position.ticker);
    const existing = findSessionProposal(position.xstockTicker, session.reopenAt);
    if (existing?.status === "approved") {
      if (canOpen) await this.tryRun(existing.id, "user", position.ticker);
      return;
    }
    if (existing && existing.status !== "pending") return; // already decided for this closed session

    const plan = this.plan(candidate, session, settings, existing);
    if (plan.kind === "none") {
      if ((auto || !this.canActAlone()) && canOpen && plan.limit) this.missed.why.set(position.ticker, sentence(plan.why));
      if (!existing) return;
      if (plan.limit) setBlockedReason(existing.id, sentence(plan.why));
      else moveProposal(existing.id, "pending", "withdrawn", now);
      return;
    }

    if (auto && !canOpen) return;
    const draft: ProposalDraft = {
      side: "open",
      sessionEnd: session.reopenAt,
      ticker: position.ticker,
      xstockTicker: position.xstockTicker,
      shares: position.shares,
      livePrice: gap.livePrice,
      refClose: gap.referenceClose,
      gapPct: gap.gapPct,
      // Never raised once shown, so a yes can't end up covering more than the user read. In automatic mode nobody has to.
      usdAmount: auto && !plan.needsPerson ? plan.usdAmount : Math.min(plan.usdAmount, existing?.usdAmount ?? Infinity),
      costUsd: plan.costUsd,
      reason: plan.needsPerson && !auto ? `${plan.reason} ${plan.needsPerson}` : plan.reason,
      blockedReason: auto ? plan.needsPerson : null,
    };

    let id = existing?.id;
    if (id !== undefined) {
      refreshProposal(id, draft);
    } else {
      id = insertProposal(draft, now);
      logger.info({ id, ticker: position.ticker, usdAmount: draft.usdAmount, auto }, "hedge proposed");
      if (!auto || plan.needsPerson) await this.tell(`ask:${id}`, describeProposal(id, draft, canOpen, this.canActAlone() ? undefined : appUrl), { proposal: id });
    }
    if (auto && !plan.needsPerson) await this.tryRun(id, "auto", position.ticker);
  }

  /** Opens a hedge nobody is waiting for on screen, and reports it. What only waits for a limit is tried again. */
  private async tryRun(id: number, by: "user" | "auto", ticker: string): Promise<void> {
    try {
      const outcome = await this.run(id, by);
      await this.deps.notify(
        `*${outcome.live ? "" : "Simulated: "}hedged ${ticker}${by === "auto" ? " automatically" : ", as you agreed"}*\nShorted ${usd(outcome.usdAmount)} at ${usd(outcome.priceUsd)}. It closes when the market reopens.` +
          (outcome.heldDownBy ? `\nThat is less than you wanted hedged, because of your ${outcome.heldDownBy}.` : "")
      );
    } catch (err) {
      // Stays waiting with the reason shown, and is tried again on the next check.
      if (!(err instanceof RiskLimitError || err instanceof ProtectionError)) throw err;
      logger.info({ id, reason: err.message }, "hedge held back");
      if (by === "auto" && !(err instanceof WalletSpentError)) this.missed.why.set(ticker, sentence(err.message));
      if (!(err instanceof WalletSpentError) || this.toldSpent.has(id)) return;
      this.toldSpent.add(id);
      await this.tell(`unopened:${id}`, `*The ${ticker} hedge didn't open*\n${escapeMd(sentence(err.message))}\nUntil then, ${ticker} has no new hedge.`);
    }
  }

  /** Drops hedges it is too late to open, because what they were for may already have happened. Someone who said yes is told. */
  private async expire(isLate: (p: Proposal) => boolean, why?: string): Promise<void> {
    for (const p of this.undecidedOpens().filter(isLate)) {
      if (!moveProposal(p.id, p.status, "expired", this.deps.now())) continue;
      if (p.status === "pending") {
        // In automatic mode nobody was asked, and `tellMissed` says why there is no hedge.
        if (this.settingsStore.get().protectionMode === "auto" && this.canActAlone()) continue;
        const because = why ?? (p.blockedReason ? p.blockedReason : "Nobody answered in time.");
        await this.tell(`unanswered:${p.id}`, `*${p.ticker} was not hedged tonight*\n${escapeMd(because)} It is too late to open this hedge now.`, { until: p.sessionEnd });
      } else if (!this.toldSpent.has(p.id)) await this.tell(`unopened:${p.id}`, `*The ${p.ticker} hedge didn't open*\n${escapeMd(why ?? p.blockedReason ?? "Afterbell couldn't open it in the two hours after the close.")}`);
    }
  }

  private async run(id: number, by: "user" | "auto"): Promise<HedgeOutcome & { heldDownBy: string | null }> {
    this.assertAvailable();
    const proposal = this.requireUndecided(id, true);
    const settings = this.settingsStore.get();
    if (settings.paused) throw new ProtectionError("Afterbell is paused. Resume it first.");

    const now = this.deps.now();
    const session = this.deps.session(now);
    if (proposal.sessionEnd !== session.reopenAt || now >= session.closeAt + OPEN_AFTER_CLOSE_MS) {
      moveProposal(id, proposal.status, "expired", now);
      throw new ProtectionError("It's too late to open this hedge, so it has expired.");
    }

    // The price, the holding and the limits may all have changed since this was shown.
    const position = this.positions().find((p) => p.xstockTicker === proposal.xstockTicker);
    let plan: Plan = { kind: "none", why: "you no longer hold it" };
    if (position) {
      const [gap, risk] = await Promise.all([this.deps.gap(position.xstockTicker), this.deps.risk(position.ticker, session)]);
      plan = this.plan({ position, gap, risk, valueUsd: 0 }, session, settings, proposal, true);
    }
    if (plan.kind === "none") {
      if (plan.limit) setBlockedReason(id, sentence(plan.why));
      else moveProposal(id, proposal.status, "withdrawn", now);
      throw new ProtectionError(plan.limit ? sentence(plan.why) : `This hedge is no longer needed: ${plan.why}.`);
    }
    if (by === "user" && plan.needsPerson && !proposal.reason.includes(plan.needsPerson)) {
      // Something the user couldn't have known when they said yes. Their next yes covers it.
      addReason(id, plan.needsPerson);
      if (proposal.status === "pending") throw new ProtectionError(`${plan.needsPerson} If you still want this hedge, approve it again`);
      moveProposal(id, "approved", "pending", now);
      setBlockedReason(id, plan.needsPerson);
      await this.deps.notify(`*Still hedge ${proposal.ticker}?*\n${escapeMd(plan.needsPerson)}\nOpen Afterbell to answer.`);
      throw new ProtectionError(plan.needsPerson);
    }

    // Reading the prices takes a moment, in which the user may have stopped it.
    const latest = this.settingsStore.get();
    if (latest.paused || (by === "auto" && latest.protectionMode !== "auto")) throw new ProtectionError("You changed what Afterbell may do, so nothing was opened.");
    if (!moveProposal(id, proposal.status, "executing", now, by)) throw new ProtectionError("This hedge has already been decided.");
    try {
      const amount = Math.min(plan.usdAmount, proposal.usdAmount);
      const outcome = await this.deps.execute("open", proposal.xstockTicker, amount, () => this.settingsStore.get(), by === "user" ? "approved" : "auto");
      moveProposal(id, "executing", "executed", this.deps.now(), by);
      return { ...outcome, heldDownBy: plan.heldDownBy };
    } catch (err) {
      const reason = sentence(err instanceof Error ? err.message : String(err));
      setBlockedReason(id, reason);
      if (err instanceof RiskLimitError) {
        // Refused before anything was sent, so it can wait for the limit to clear.
        moveProposal(id, "executing", proposal.status, this.deps.now());
      } else {
        // Anything else may have sent a transaction. Trying again could borrow twice, so it ends here.
        moveProposal(id, "executing", "failed", this.deps.now());
        logger.error({ err, id, ticker: proposal.ticker }, "hedge broke off, not retrying");
        await this.tell(`failed:${id}`, `*The ${proposal.ticker} hedge failed*\n${escapeMd(reason)}\nIt won't be tried again. Check your open hedges before doing anything else.`);
      }
      throw err;
    }
  }

  private drop(key: string): void {
    if (this.unsent.delete(key)) this.deps.forget(key);
  }

  /** Tries again what didn't arrive, less and less often, and drops what is no longer true or too old to matter. */
  private async resend(now: number): Promise<void> {
    for (const [key, message] of [...this.unsent]) {
      const { open, proposal, until } = message.while ?? {};
      const over =
        (open !== undefined && protectionShortShares(listHedgeFillsBetween(open, 0, FOREVER)).total === 0) ||
        (proposal !== undefined && getProposal(proposal)?.status !== "pending") ||
        (until !== undefined && now >= until);
      if (over || now - message.since >= RESEND_FOR_MS) this.drop(key);
      else if (now >= message.retryAt) await this.tell(key, message.text, message.while, message);
    }
  }

  /**
   * For what the user has to know: tried again until it arrives. A newer message with the same key replaces it.
   * `valid` says until when it is true.
   */
  private async tell(key: string, text: string, valid?: Validity, earlier?: Unsent): Promise<void> {
    const arrived = await this.deps.notify(text, key).catch((err: unknown) => {
      logger.error({ err, key }, "couldn't send a message");
      return false;
    });
    if (arrived) {
      this.unsent.delete(key);
      return;
    }
    const now = this.deps.now();
    const times = (earlier?.times ?? 0) + 1;
    this.unsent.set(key, { text, while: valid, since: earlier?.since ?? now, times, retryAt: now + Math.min(RESEND_WITHIN_MS, 60_000 * 2 ** (times - 1)) });
  }

  /**
   * Closes hedges protection opened once their market has reopened. If the app wasn't running at the
   * reopening, that is the first check after it starts again.
   */
  private async closeDue(now: number): Promise<void> {
    for (const xstockTicker of listHedgedTickers()) {
      try {
        const { due: protection, total, reopenedAt } = this.closing(xstockTicker, now);
        if (protection === 0) {
          this.refused.delete(xstockTicker);
          this.drop(`refused:${xstockTicker}`);
        }
        if (protection === 0 || reopenedAt > now) continue;
        if (!this.canActAlone() && now >= this.deps.session(now).closeAt - OPEN_BEFORE_CLOSE_MS) {
          await this.keepOverNight(xstockTicker, now);
          continue;
        }
        const gap = await this.readToClose(xstockTicker, now);
        const { livePrice, underlyingTicker } = gap;
        if (protection * livePrice < DUST_USD) continue;
        if (!this.canActAlone()) {
          await this.askToClose(gap, protection, reopenedAt, now);
          continue;
        }
        const before = this.refused.get(xstockTicker);
        if (before && now < before.retryAt) continue;
        const amount = total - protection < 1e-6 ? "all" : protection * livePrice;
        const outcome = await this.deps
          .execute("unwind", xstockTicker, amount, () => this.settingsStore.get(), "auto:reopen")
          .catch(async (err: unknown) => {
            await this.closeRefused(xstockTicker, underlyingTicker, err, now);
            throw err;
          });
        this.refused.delete(xstockTicker);
        // The rest can't close straight away, and the user hears about it now.
        if (outcome.rest) this.refused.set(xstockTicker, { times: 1, retryAt: now + RETRY_CLOSE_WITHIN_MS, toldAt: now });
        logger.info({ xstockTicker, usdAmount: outcome.usdAmount }, "hedge closed after the reopening");
        // Whatever was said about it being refused is out of date.
        this.drop(`refused:${xstockTicker}`);
        await this.tell(
          `closed:${xstockTicker}`,
          `*${outcome.live ? "" : "Simulated: "}closed ${outcome.rest ? "part of " : ""}the ${underlyingTicker} hedge*\nThe market has reopened. Bought back ${usd(outcome.usdAmount)} at ${usd(outcome.priceUsd)}.${resultOfLastClose(xstockTicker)}` +
            [outcome.rest, outcome.securityLeft].map((more) => (more ? `\n${escapeMd(more)}.` : "")).join(""),
          outcome.rest ? { open: xstockTicker } : undefined
        );
      } catch (err) {
        logger.error({ err, xstockTicker }, "closing a hedge failed, will retry on the next check");
      }
    }
  }

  /** Buying back needs only the live price, so an outage of the stock market's own prices doesn't hold it up. */
  private priceToClose(xstockTicker: string): Promise<PriceReading & Partial<GapReading>> {
    return this.deps.gap(xstockTicker).catch(() => this.deps.price(xstockTicker));
  }

  private async readToClose(xstockTicker: string, now: number): Promise<PriceReading & Partial<GapReading>> {
    try {
      const reading = await this.priceToClose(xstockTicker);
      const refused = this.refused.get(xstockTicker);
      // There is a price again, so there is nothing left to wait for.
      if (refused && (this.unreadable.get(xstockTicker) ?? 0) >= UNREADABLE_CHECKS) refused.retryAt = now;
      this.unreadable.delete(xstockTicker);
      return reading;
    } catch (err) {
      const times = (this.unreadable.get(xstockTicker) ?? 0) + 1;
      this.unreadable.set(xstockTicker, times);
      if (times >= UNREADABLE_CHECKS) await this.closeRefused(xstockTicker, resolveUnderlying(xstockTicker) ?? xstockTicker, new Error("its live price can't be read"), now);
      throw err;
    }
  }

  /** Tells the user straight away, because until it closes the hedge loses money whenever the stock rises. */
  private async closeRefused(xstockTicker: string, ticker: string, err: unknown, now: number): Promise<void> {
    const before = this.refused.get(xstockTicker);
    const times = (before?.times ?? 0) + 1;
    const tell = !before || now - before.toldAt >= REPEAT_REFUSED_MS;
    this.refused.set(xstockTicker, { times, retryAt: now + Math.min(RETRY_CLOSE_WITHIN_MS, 60_000 * 2 ** (times - 1)), toldAt: tell ? now : before.toldAt });
    if (!tell) return;
    const why = sentence(err instanceof Error ? err.message : String(err));
    await this.tell(`refused:${xstockTicker}`, `*The ${ticker} hedge is still open*\nThe market has reopened, but closing it didn't work. ${escapeMd(why)}\nAfterbell keeps trying. Until it closes, it loses money whenever ${ticker} rises.`, { open: xstockTicker });
  }

  /** With the next close about to come, a hedge that is still open protects again, so asking to close it would be wrong. */
  private async keepOverNight(xstockTicker: string, now: number): Promise<void> {
    const asked = listPendingProposals().filter((p) => p.side === "unwind" && p.xstockTicker === xstockTicker);
    if (asked.length === 0) return;
    for (const p of asked) moveProposal(p.id, "pending", "withdrawn", now);
    this.reminded.delete(xstockTicker);
    const ticker = resolveUnderlying(xstockTicker) ?? xstockTicker;
    await this.tell(`carried:${xstockTicker}`, `*The ${ticker} hedge stays open tonight*\nIt wasn't closed today, so it protects you tonight as well. Afterbell asks again when the market reopens. You can close it any time under Open hedges.`, { open: xstockTicker });
  }

  /** For a wallet only the user can sign with. The hedge counts as open until their close has gone through. */
  private async askToClose(gap: PriceReading & Partial<GapReading>, shares: number, reopenedAt: number, now: number): Promise<void> {
    const { xstockTicker, underlyingTicker: ticker, livePrice } = gap;
    const draft: ProposalDraft = {
      side: "unwind",
      sessionEnd: reopenedAt,
      ticker,
      xstockTicker,
      shares,
      livePrice,
      // Neither is shown for a close, so not having them is no reason to wait.
      refClose: gap.referenceClose ?? livePrice,
      gapPct: gap.gapPct ?? 0,
      usdAmount: shares * livePrice,
      costUsd: 0,
      reason: `The market has reopened, so the ${ticker} hedge has done its job. Until you close it, it loses money whenever ${ticker} rises.`,
      blockedReason: null,
    };
    const existing = listPendingProposals().find((p) => p.side === "unwind" && p.xstockTicker === xstockTicker);
    if (existing) refreshProposal(existing.id, { ...draft, blockedReason: existing.blockedReason });
    const id = existing?.id ?? insertProposal(draft, now);
    if (now - (this.reminded.get(xstockTicker) ?? -Infinity) < REMIND_EVERY_MS) return;
    const text = `*Close the ${ticker} hedge?*\n${escapeMd(draft.reason)}\nTo close it, open Afterbell where your wallet is: ${escapeMd(appUrl)}`;
    if (await this.deps.notify(text, `close:${id}`)) this.reminded.set(xstockTicker, now);
  }

  private async runUnwind(proposal: Proposal, asked: AskedAt): Promise<HedgeOutcome> {
    const { id, xstockTicker } = proposal;
    const { due: protection, total } = this.closing(xstockTicker, this.deps.now());
    if (protection === 0) {
      moveProposal(id, "pending", "withdrawn", this.deps.now());
      throw new ProtectionError("This hedge is already closed.");
    }
    const { livePrice } = await this.priceToClose(xstockTicker);
    if (!moveProposal(id, "pending", "executing", this.deps.now(), "user")) throw new ProtectionError("This hedge has already been decided.");
    try {
      const amount = total - protection < 1e-6 ? "all" : protection * livePrice;
      const outcome = await this.deps.execute("unwind", xstockTicker, amount, () => this.settingsStore.get(), "approved", asked);
      moveProposal(id, "executing", "executed", this.deps.now(), "user");
      // The user has just heard what is left, so the rest can wait an hour.
      if (outcome.rest) this.reminded.set(xstockTicker, this.deps.now());
      else this.reminded.delete(xstockTicker);
      return outcome;
    } catch (err) {
      // Closing only ever reduces the hedge, so it is safe to ask again, for example after a no in the wallet.
      moveProposal(id, "executing", "pending", this.deps.now());
      setBlockedReason(id, sentence(err instanceof Error ? err.message : String(err)));
      throw err;
    }
  }

  /** Requests to close a hedge that has been closed some other way. */
  private dropClosed(): void {
    for (const p of listPendingProposals()) {
      if (p.side === "unwind" && this.closing(p.xstockTicker, this.deps.now()).due === 0) {
        moveProposal(p.id, "pending", "withdrawn", this.deps.now());
      }
    }
  }

  private withdrawSold(): void {
    const held = new Set(this.positions().map((p) => p.xstockTicker));
    for (const p of this.undecidedOpens()) if (!held.has(p.xstockTicker)) moveProposal(p.id, p.status, "withdrawn", this.deps.now());
  }

  private requireUndecided(id: number, orApproved = false): Proposal {
    const proposal = getProposal(id);
    if (!proposal) throw new ProtectionError("There is no such hedge to decide on.");
    if (proposal.status !== "pending" && !(orApproved && proposal.status === "approved")) throw new ProtectionError("This hedge has already been decided, or is no longer needed.");
    return proposal;
  }

  /** One thing at a time, so an approval can't land in the middle of a check and spend the same limit twice. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.waiting++;
    this.busySince ??= Date.now();
    const result = this.queue.then(fn, fn).finally(() => {
      this.busySince = --this.waiting > 0 ? Date.now() : null;
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function sentence(message: string): string {
  const text = redact(message);
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${text.endsWith(".") ? "" : "."}`;
}

/** `walletAt` is where the user has to go when their own wallet pays, because a notification can't sign for it. */
export function describeProposal(id: number, p: Pick<Proposal, "ticker" | "usdAmount" | "costUsd" | "reason" | "blockedReason">, now: boolean, walletAt?: string): string {
  return [
    `*Hedge ${p.ticker} ${now ? "until the next open" : "tonight"}?*`,
    // Broker account labels contain asterisks, which would break the message.
    escapeMd([p.reason, p.blockedReason].filter(Boolean).join(" ")),
    `Yes shorts ${usd(p.usdAmount)} ${now ? "now" : "just before the close"} and ${walletAt ? "stays open until you approve closing it, once the market reopens" : "closes it when the market reopens"}. It costs about ${usd(p.costUsd)}, and it loses what the stock gains if it rises.`,
    walletAt ? `This is real money. To approve, open Afterbell where your wallet is: ${escapeMd(walletAt)}` : "Open Afterbell to answer.",
  ].join("\n");
}

/** Each user's own Protection, made the first time they need it. They share nothing, so one user's hedge never waits for another's. */
export function protectionPerUser(settingsStore: SettingsStore, deps: Partial<ProtectionDeps> = {}): () => Protection {
  const byUser = new Map<number, Protection>();
  return () => {
    const userId = currentUserId();
    let protection = byUser.get(userId);
    if (!protection) byUser.set(userId, (protection = new Protection(settingsStore, deps)));
    return protection;
  };
}

export function startProtection(protection: () => Protection): () => void {
  // Somebody may be waiting at their wallet for a minute. That holds up their own next check, and nobody else's.
  const check = async () => {
    const mine = protection();
    const busy = mine.busyFor();
    if (busy > STUCK_MS) throw new Error("the last check never finished");
    if (busy === 0) await mine.tick();
  };
  const run = () => {
    forEachUser("protection check", check)
      .then(() => health.ok("protection"))
      .catch((err) => {
        health.failed("protection", err);
        logger.error({ err }, "protection check failed");
      });
  };
  run();
  const timer = setInterval(run, config.GAP_POLL_INTERVAL_SECONDS * 1000);
  return () => clearInterval(timer);
}
