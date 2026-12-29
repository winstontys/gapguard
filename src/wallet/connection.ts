import { Connection } from "@solana/web3.js";
import { config } from "../config.js";

/** Without this, a server that accepts and never answers holds up the loan checks for minutes. */
export const SOLANA_TIMEOUT_MS = 20_000;

let cachedConnection: Connection | null = null;

export function getConnection(): Connection {
  if (!cachedConnection) {
    cachedConnection = new Connection(config.SOLANA_RPC_URL, {
      commitment: "confirmed",
      wsEndpoint: config.SOLANA_WS_URL,
      fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(SOLANA_TIMEOUT_MS) }),
    });
  }
  return cachedConnection;
}
