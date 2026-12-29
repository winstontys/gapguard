import { config } from "./config.js";

/** Addresses of paid services often hold their key, and errors can quote them. */
const PRIVATE = [config.SOLANA_RPC_URL, config.SOLANA_WS_URL, config.WALLET_BALANCE_RPC_URL].flatMap((address) => {
  const { origin, pathname, search } = new URL(address);
  return [address, `${origin}${pathname}${search}`, ...(pathname.length > 8 ? [pathname] : []), ...(search.length > 8 ? [search] : [])];
});

/** Takes the server's own addresses and keys out of a message that a user will see. */
export const redact = (text: string): string => PRIVATE.reduce((out, secret) => out.replaceAll(secret, "[the Solana server]"), text);
