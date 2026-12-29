import { config, isLocal } from "../config.js";

/** Only for a moment: something else, such as a tunnel to the real network, may take the copy's place on the same port. */
const ANSWER_COUNTS_MS = 3_000;
let yesAt = -Infinity;

/**
 * Whether the RPC is a surfpool copy of Solana on this computer, where money is fake. A local address alone doesn't
 * prove that: it could be a tunnel to the real network, and a copy even gives the same answer as mainnet about which
 * network it is. The answer alone doesn't either, because a server elsewhere can say anything.
 */
export async function isLocalCopy(): Promise<boolean> {
  if (!isLocal(config.SOLANA_RPC_URL)) return false;
  if (Math.abs(Date.now() - yesAt) < ANSWER_COUNTS_MS) return true;
  const res = await fetch(config.SOLANA_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" }),
  });
  const { result } = (await res.json()) as { result?: Record<string, unknown> };
  if (!result) throw new Error("the Solana RPC didn't say what it is");
  const yes = typeof result["surfnet-version"] === "string";
  yesAt = yes ? Date.now() : -Infinity;
  return yes;
}

export async function assertLocalCopy(): Promise<void> {
  if (!(await isLocalCopy())) throw new Error("SOLANA_RPC_URL isn't a surfpool copy of Solana, so the test key signs nothing");
}
