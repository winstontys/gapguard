import { config } from "./config.js";

/** Addresses of paid services often hold their key, and errors can quote them, whole or in part. */
const ADDRESSES = [config.SOLANA_RPC_URL, config.SOLANA_WS_URL, config.WALLET_BALANCE_RPC_URL].flatMap((address) => {
  const { origin, pathname, search, searchParams } = new URL(address);
  const keys = [...searchParams.values(), ...pathname.split("/")].filter((part) => part.length >= 16);
  return [address, `${origin}${pathname}${search}`, ...(pathname.length > 8 ? [pathname] : []), ...(search.length > 8 ? [search] : []), ...keys];
});

const SECRETS = [config.ENCRYPTION_KEY, config.ENCRYPTION_KEY_OLD, config.JUPITER_API_KEY, config.SNAPTRADE_CONSUMER_KEY, config.WALLET_PRIVATE_KEY].filter((secret) => secret.length >= 8);

/** Takes the server's own addresses and keys out of a message that a user will see, or that goes to the log. */
export const redact = (text: string): string =>
  SECRETS.reduce((out, secret) => out.replaceAll(secret, "[hidden]"), ADDRESSES.reduce((out, address) => out.replaceAll(address, "[the Solana server]"), text));
