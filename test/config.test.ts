import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("moves an old .env from Jupiter's retired address to the current one", async () => {
  vi.stubEnv("JUPITER_PRICE_BASE_URL", "https://lite-api.jup.ag/price/v3");
  vi.stubEnv("JUPITER_SWAP_BASE_URL", "https://lite-api.jup.ag/swap/v1");
  vi.resetModules();
  const { config } = await import("../src/config.js");
  expect(config.JUPITER_PRICE_BASE_URL).toBe("https://api.jup.ag/price/v3");
  expect(config.JUPITER_SWAP_BASE_URL).toBe("https://api.jup.ag/swap/v1");
});

it.each([
  [{ SOLANA_RPC_URL: "http://rpc.example.com" }, /SOLANA_RPC_URL/],
  [{ SOLANA_WS_URL: "ws://rpc.example.com" }, /SOLANA_WS_URL/],
  [{ HOSTED: "true", PUBLIC_URL: "https://a.example.com", ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"), TRUSTED_PROXIES: "0" }, /TRUSTED_PROXIES/],
  [{ RUN_MODE: "mainnet-live", SOLANA_RPC_URL: "https://rpc.example.com", PUSH_STAND_IN: "http://127.0.0.1:1" }, /PUSH_STAND_IN/],
  [{ GAP_POLL_INTERVAL_SECONDS: "86400" }, /GAP_POLL/],
  [{ LIQUIDATION_WARN_BUFFER_PCT: "0.1", LIQUIDATION_URGENT_BUFFER_PCT: "0.01" }, /LIQUIDATION/],
  [{ MIN_SECONDS_BETWEEN_HEDGES: "" }, /MIN_SECONDS/],
])("refuses to start with unsafe settings: %o", async (env, why) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.resetModules();
  await expect(import("../src/config.js")).rejects.toThrow(why);
});

it("takes a blank number as not set, and hides the server's own keys", async () => {
  for (const [name, value] of Object.entries({ TRUSTED_PROXIES: "", JUPITER_API_KEY: "jup-secret-key-1", SOLANA_RPC_URL: "https://rpc.example.com/?api-key=0123456789abcdef0123" })) vi.stubEnv(name, value);
  vi.resetModules();
  const { config } = await import("../src/config.js");
  expect(config.TRUSTED_PROXIES).toBe(1);
  const { redact } = await import("../src/redact.js");
  const line = redact('{"err":{"cause":{"message":"401 for https://rpc.example.com/?api-key=0123456789abcdef0123, key 0123456789abcdef0123, jup-secret-key-1"}}}');
  expect(line).not.toMatch(/0123456789abcdef|jup-secret/);
});
