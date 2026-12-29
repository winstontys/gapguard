/**
 * Two people using one hosted copy with their own wallets, end to end on a local copy of mainnet with fake funds.
 * One of them is slow, one gets close to liquidation, and neither may notice the other.
 *
 *   surfpool start --network mainnet --no-tui --no-studio --no-deploy -y
 *   HOSTED=true PUBLIC_URL=http://127.0.0.1:8788 ENCRYPTION_KEY=$(openssl rand -base64 32) RUN_MODE=mainnet-live \
 *   SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_WS_URL=ws://127.0.0.1:8900 \
 *   DATABASE_PATH=$(mktemp -d)/fork.sqlite npx tsx scripts/fork-hosted.ts
 */
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { listAlerts } from "../src/alerts.js";
import { USDC_MINT } from "../src/hedge/jupiter.js";
import { executeKaminoOp } from "../src/hedge/kamino.js";
import { startHedgeSafety } from "../src/hedge/safety.js";
import { currentHedgeWallet, readHedgeAccounts } from "../src/hedge/wallets.js";
import { addHolding, getDb, listPendingHedges, listRecentHedges } from "../src/portfolio/db.js";
import { protectionPerUser } from "../src/protection/engine.js";
import { SettingsStore } from "../src/settings.js";
import { runAsUser } from "../src/users/context.js";
import { setDisabled } from "../src/users/users.js";
import { answerApproval, pendingApproval } from "../src/wallet/approvals.js";
import { getRawTokenBalance } from "../src/wallet/balances.js";
import { getConnection } from "../src/wallet/connection.js";
import { handleWalletRoute } from "../src/web/walletRoutes.js";
import { resolveTicker } from "../src/xstocks/resolver.js";
import { check, giveTokens, signWith } from "./fork-setup.js";

const xstock = resolveTicker("QQQX")!;
const settings = new SettingsStore();

class Person {
  readonly key = Keypair.generate();
  readonly address = this.key.publicKey.toBase58();
  delayMs = 0;
  asked = 0;
  private readonly seen = new Set<string>();

  constructor(readonly id: number, readonly name: string) {
    getDb().prepare("INSERT OR IGNORE INTO users (id, created_ts) VALUES (?, ?)").run(id, Date.now());
    setInterval(() => this.as(() => this.look()), 200).unref();
  }

  as<T>(fn: () => T): T {
    return runAsUser(this.id, fn);
  }

  post = (path: string, body: Record<string, unknown> = {}) => this.as(() => handleWalletRoute(`POST /api/wallet/${path}`, body)) as Promise<any>;

  private look(): void {
    const p = pendingApproval(this.address);
    if (!p || this.seen.has(p.id)) return;
    this.seen.add(p.id);
    this.asked++;
    const signed = p.transactions.map((t) => {
      const tx = VersionedTransaction.deserialize(Buffer.from(t.base64, "base64"));
      tx.sign([this.key]);
      return Buffer.from(tx.serialize()).toString("base64");
    });
    setTimeout(() => this.as(() => { try { answerApproval(p.id, signed); } catch { /* the refusal reaches whoever asked */ } }), this.delayMs);
  }

  async moveIn(): Promise<void> {
    this.as(() => addHolding("QQQ", "QQQX", 1));
    this.as(() => settings.update({ maxUsdPerHedge: 50 }));
    const connection = getConnection();
    await connection.confirmTransaction(await connection.requestAirdrop(this.key.publicKey, 2e9));
    await giveTokens(this.address, USDC_MINT, 1_000_000_000);
    const { message } = await this.post("prove/start", { address: this.address });
    await this.post("prove/finish", { signature: signWith(this.key, message), wallet: "Phantom" });
  }

  loan = () => this.as(async () => (await readHedgeAccounts([xstock.mint])).reduce((s, a) => ({ debt: s.debt + (a.account.debts.get(xstock.mint) ?? 0), collateral: s.collateral + a.account.collateralUsd }), { debt: 0, collateral: 0 }));
  alerts = () => this.as(() => listAlerts().map((a) => a.text));
}

const ann = new Person(2, "Ann");
const ben = new Person(3, "Ben");
await Promise.all([ann.moveIn(), ben.moveIn()]);

let later = 0;
const closeAt = Date.now() + 5 * 60_000;
const protectionOf = protectionPerUser(settings, {
  now: () => Date.now() + later,
  session: (at) => { const next = at < closeAt + 17 * 3_600_000 ? closeAt : closeAt + 24 * 3_600_000; return { closeAt: next, reopenAt: next + 17 * 3_600_000 }; },
  risk: async () => ({ sizePct: 2, calmerPct: 95, risky: true, results: null }),
  staleAccounts: () => new Set(),
});
const tick = (p: Person) => p.as(() => protectionOf().tick());
const suggestion = (p: Person, side: string) => p.as(() => protectionOf().proposalsView()).find((s) => s.side === side);
const yes = (p: Person, side: string) => p.as(() => protectionOf().approve(suggestion(p, side)!.id as number));

await Promise.all([tick(ann), tick(ben)]);
check(Boolean(suggestion(ann, "open") && suggestion(ben, "open")) && ann.asked + ben.asked === 0, "both get a suggestion, and nothing is opened without them");
const early = await yes(ann, "open").then(() => "", (err: Error) => err.message);
check(/accept the risks/.test(early) && ann.asked === 0, "nobody can open a real hedge before accepting the risks");
await Promise.all([ann.post("risks/agree", { agreed: true, version: 1 }), ben.post("risks/agree", { agreed: true, version: 1 })]);

ben.delayMs = 25_000;
let benDone = false;
const benOpens = yes(ben, "open").then(() => (benDone = true), (err: Error) => err.message);
while (ben.asked === 0) await new Promise((done) => setTimeout(done, 100));
check(ann.as(() => pendingApproval(ben.address, "another page")) === null, "Ann can't see what Ben's wallet is being asked");
await yes(ann, "open");
check(!benDone && ann.asked === 1 && (await ann.loan()).debt > 0, "Ann's hedge opens while Ben is still thinking");
const answer = await benOpens;
if (answer !== true) console.log(`      Ben: ${answer}`);
check(answer === true && ben.asked === 1 && (await ben.loan()).debt > 0, "then Ben's opens too, from his own wallet");
check([ann, ben].every((p) => p.as(() => listRecentHedges(9)).length === 1), "each sees only their own hedge");
ben.delayMs = 0;

// Kamino refuses to lend past its limit, so borrow in shrinking steps until it says no.
let slice = BigInt(Math.floor((await ben.loan()).debt * 10 ** xstock.decimals)) / 2n;
for (let i = 0; i < 9; i++) {
  await ben.as(() => executeKaminoOp(currentHedgeWallet(), { kind: "borrow", xstockMint: xstock.mint, qtyBase: slice, depositUsdcBase: 0n }, "Borrow more")).catch(() => (slice /= 2n));
}
setDisabled(ben.id, true);
const stop = startHedgeSafety(settings);
for (let i = 0; i < 40 && !ben.alerts().some((a) => /near liquidation/.test(a)); i++) await new Promise((done) => setTimeout(done, 500));
stop();
check(ben.alerts().some((a) => /near liquidation/.test(a)), "Ben is warned that he is close to liquidation, although his account was switched off");
check(!ann.alerts().some((a) => /liquidation/.test(a)), "Ann isn't");
setDisabled(ben.id, false);

later = 18 * 3_600_000;
await Promise.all([tick(ann), tick(ben)]);
check(Boolean(suggestion(ann, "unwind")) && (await ann.loan()).debt > 0, "at the reopening it asks to close, and closes nothing by itself");
const benBefore = (await ben.loan()).debt;
await yes(ann, "unwind");
const closed = await ann.loan();
check(closed.debt === 0 && closed.collateral < 0.01 && ann.as(() => listPendingHedges()).length === 0, "Ann's hedge is closed and her security is back in her wallet");
check((await ben.loan()).debt >= benBefore, "Ben's is untouched");
console.log(`      Ann has ${(Number(await getRawTokenBalance(ann.key.publicKey, USDC_MINT)) / 1e6).toFixed(2)} of 1000 fake USDC left`);

console.log("\nAll checks with two users passed.");
process.exit(0);
