/** Real hedges for several users: who is watched, who may open one, and what they get to read. Simulated chain, no network. */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const chain = vi.hoisted(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-live",
    HOSTED: "true",
    PUBLIC_URL: "http://127.0.0.1:8788",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    TEST_WALLET: "false",
    WALLET_PRIVATE_KEY: "",
    WALLET_KEYPAIR_PATH: "",
    SOLANA_RPC_URL: "http://127.0.0.1:1/v2/a-paid-key",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    GAP_POLL_INTERVAL_SECONDS: "3600",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
  return { read: [] as string[], nearLimit: new Set<string>(), hangs: new Set<string>(), localCopy: true };
});
vi.mock("../src/hedge/recovery.js", () => ({ recoverInterruptedHedges: async () => [] }));
vi.mock("../src/market/priceFeed.js", () => ({ getLivePrices: async () => new Map() }));
vi.mock("../src/market/gap.js", () => ({ getGapReading: async () => { throw new Error("past the checks"); }, getPriceReading: async () => { throw new Error("past the checks"); } }));
vi.mock("../src/wallet/localCopy.js", () => ({
  isLocalCopy: async () => chain.localCopy,
  assertLocalCopy: async () => { if (!chain.localCopy) throw new Error("not a copy"); },
}));
vi.mock("../src/hedge/kamino.js", () => ({
  getKaminoAccount: async (address: string, mints: string[]) => {
    chain.read.push(address);
    if (chain.hangs.has(address)) await new Promise(() => {});
    const mint = mints[0]!;
    return { collateralUsd: chain.nearLimit.has(address) ? 230 : 500, debtUsd: 100, debtUsdBorrowFactorAdjusted: 166, liquidationLtv: 0.75, ltv: 0.7, debts: new Map([[mint, 1]]), debtPricing: [{ mint, qty: 1, oraclePriceUsd: 100, borrowFactor: 1.66 }] };
  },
}));

import { listAlerts, notifyUser } from "../src/alerts.js";
import { recordHedge } from "../src/hedge/executor.js";
import { startHedgeSafety } from "../src/hedge/safety.js";
import { getDb, insertHedge } from "../src/portfolio/db.js";
import { SettingsStore } from "../src/settings.js";
import { runAsUser } from "../src/users/context.js";
import { agreeToRisks, RISKS_VERSION } from "../src/users/risks.js";
import { setDisabled } from "../src/users/users.js";

const store = new SettingsStore();
const addUser = (id: number, wallet: string | null, hedged = false) => {
  getDb().prepare("INSERT OR IGNORE INTO users (id, created_ts) VALUES (?, 1)").run(id);
  if (wallet) getDb().prepare("INSERT INTO user_wallets (user_id, address, wallet_name, verified_ts) VALUES (?, ?, 'Phantom', 1)").run(id, wallet);
  if (hedged) runAsUser(id, () => insertHedge({ ts: 1, xstockTicker: "QQQX", mint: "m", side: "open", usdAmount: 100, priceUsd: 100, gapPctAtHedge: 0, txSignature: "s", status: "confirmed", triggeredBy: "manual:web", notes: null, walletAddress: wallet! }));
};
const alertsOf = (id: number) => runAsUser(id, () => listAlerts().map((a) => a.text));

beforeEach(() => {
  getDb().exec("DELETE FROM hedge_ledger; DELETE FROM user_wallets; DELETE FROM alerts; UPDATE users SET risks_version = NULL, disabled_ts = NULL");
  Object.assign(chain, { read: [], nearLimit: new Set(), hangs: new Set(), localCopy: true });
});
afterAll(() => getDb().close());

describe("watching everyone's loans", () => {
  it("warns the user whose hedge is in danger and nobody else, even if their account was switched off", async () => {
    addUser(2, "calm", true);
    addUser(3, "danger", true);
    addUser(4, "never-hedged");
    setDisabled(3, true);
    chain.nearLimit.add("danger");
    const stop = startHedgeSafety(store);
    await vi.waitFor(() => expect(alertsOf(3)).toHaveLength(1));
    stop();
    expect(alertsOf(3)[0]).toMatch(/near liquidation/);
    expect([1, 2, 4].flatMap(alertsOf)).toEqual([]);
    expect(chain.read).not.toContain("never-hedged");
  });

  it("isn't held up for one user by another whose check never answers", async () => {
    addUser(2, "stuck", true);
    addUser(3, "danger", true);
    chain.hangs.add("stuck");
    chain.nearLimit.add("danger");
    const stop = startHedgeSafety(store);
    await vi.waitFor(() => expect(alertsOf(3)).toHaveLength(1));
    stop();
  });
});

describe("opening a real hedge", () => {
  const open = (id: number) => runAsUser(id, () => recordHedge("open", "QQQX", 50, () => store.get(), "manual:web"));

  it("needs each user's own yes to the risks", async () => {
    addUser(2, "two");
    addUser(3, "three");
    runAsUser(2, () => agreeToRisks(RISKS_VERSION));
    // Gets as far as asking for the price.
    await expect(open(2)).rejects.toThrow(/price of QQQX couldn't be read/);
    await expect(open(3)).rejects.toThrow(/accept the risks/);
  });

  it("is refused for everyone if this turns out not to be a copy of Solana", async () => {
    addUser(2, "two");
    runAsUser(2, () => agreeToRisks(RISKS_VERSION));
    chain.localCopy = false;
    await expect(open(2)).rejects.toThrow("not a copy");
  });
});

it("keeps the server's own addresses and keys out of messages", async () => {
  await runAsUser(1, () => notifyUser("It failed: http://127.0.0.1:1/v2/a-paid-key said no, path /v2/a-paid-key"));
  expect(alertsOf(1)[0]).toBe("It failed: [the Solana server] said no, path [the Solana server]");
});
