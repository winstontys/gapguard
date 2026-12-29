import "dotenv/config";
import { z } from "zod";

const LOCAL_HOSTS = ["127.0.0.1", "localhost"];
export const isLocal = (url: string) => LOCAL_HOSTS.includes(new URL(url).hostname);

/** Swaps and prices come from here, so nobody on the network may read or change them. */
const secureUrl = z
  .string()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const { protocol, hostname } = new URL(value);
    return protocol === "https:" || (protocol === "http:" && LOCAL_HOSTS.includes(hostname));
  }, "must be an https:// address");

/** What the network says about balances, loans and trial runs is relied on, and the address may hold a key. */
const solanaUrl = (scheme: "https:" | "wss:") =>
  z
    .string()
    .url()
    .refine((value) => URL.canParse(value) && (new URL(value).protocol === scheme || isLocal(value)), `must be a ${scheme}// address`);

/** 32 random bytes in base64: `openssl rand -base64 32`. */
const encryptionKey = z
  .string()
  .trim()
  .default("")
  .refine((value) => value === "" || Buffer.from(value, "base64").length === 32, "must be 32 bytes in base64: run `openssl rand -base64 32`");

/** Jupiter is retiring lite-api.jup.ag. An .env written before that keeps working. */
const jupiterUrl = secureUrl.transform((value) => value.replace("//lite-api.jup.ag/", "//api.jup.ag/"));

const runModeSchema = z.enum(["devnet", "mainnet-dry-run", "mainnet-live"]);

const envSchema = z
  .object({
    RUN_MODE: runModeSchema,
    // false: one person on their own computer, no sign-in, reachable from that computer only.
    // true: many people, each with an account, behind an https address. See docs/hosting.md.
    HOSTED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
    // Asks for a password on a one-person copy too. mainnet-live won't start without it. HOSTED always asks.
    REQUIRE_SIGN_IN: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
    /** The address people open, e.g. https://gapguard.example.com. */
    PUBLIC_URL: secureUrl.optional(),
    /** How many proxies of yours stand in front of the app. Each adds one address to X-Forwarded-For. */
    TRUSTED_PROXIES: z.coerce.number().int().nonnegative().default(1),
    // Who may create an account: anyone, only people with an invite link, or nobody.
    SIGNUP: z.enum(["open", "invite", "closed"]).default("invite"),
    /** Where users of a hosted copy can write for help. Shown to anyone who opens the sign-in page. */
    SUPPORT_EMAIL: z.union([z.literal(""), z.string().email()]).default(""),
    // Encrypts broker sign-ins in the database. A one-person copy makes its own key when this is blank.
    ENCRYPTION_KEY: encryptionKey,
    /** The key before this one, while changing it: see docs/hosting.md. */
    ENCRYPTION_KEY_OLD: encryptionKey,
    SOLANA_RPC_URL: solanaUrl("https:"),
    SOLANA_WS_URL: solanaUrl("wss:"),
    // Reads the balance of a wallet connected in the dashboard. Has to be a mainnet endpoint.
    WALLET_BALANCE_RPC_URL: secureUrl.default("https://api.mainnet-beta.solana.com"),
    // Testing only: hedges are signed with the key below instead of a user's wallet. Needs a local copy of Solana.
    TEST_WALLET: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
    WALLET_PRIVATE_KEY: z.string().optional().default(""),
    WALLET_KEYPAIR_PATH: z.string().optional().default(""),
    // Testing only: notifications may also be sent to this local address, which stands in for a browser's push service.
    PUSH_STAND_IN: z.literal("").or(secureUrl.refine((value) => LOCAL_HOSTS.includes(new URL(value).hostname), "PUSH_STAND_IN has to be a local address")).default(""),
    DATABASE_PATH: z.string().default("./data/gapguard.sqlite"),
    /** Daily copies of the database go here. Blank: a "backups" folder beside the database. */
    BACKUP_DIR: z.string().default(""),
    BACKUPS_KEPT: z.coerce.number().int().nonnegative().default(14),
    WEB_PORT: z.coerce.number().int().positive().default(8788),
    JUPITER_PRICE_BASE_URL: jupiterUrl.default("https://api.jup.ag/price/v3"),
    JUPITER_SWAP_BASE_URL: jupiterUrl.default("https://api.jup.ag/swap/v1"),
    JUPITER_API_KEY: z.string().optional().default(""),
    KAMINO_XSTOCKS_MARKET: z.string().default("5wJeMrUYECGq41fxRESKALVcHnNX26TAWy4W98yULsua"),
    // LTV a short is opened at. The hard 0.6 ceiling is deliberate: a weekend gap can't be hedged
    // by a position that gets liquidated on the same gap.
    HEDGE_TARGET_LTV: z.coerce.number().positive().max(0.6).default(0.4),
    MAX_USD_PER_HEDGE: z.coerce.number().positive(),
    MAX_DAILY_USD: z.coerce.number().positive(),
    // The most real money one user may have hedged at once, whatever their own limits say.
    REAL_MONEY_MAX_OPEN_USD: z.coerce.number().positive().max(10_000).default(250),
    MIN_SECONDS_BETWEEN_HEDGES: z.coerce.number().nonnegative(),
    GAP_ALERT_THRESHOLD_PCT: z.coerce.number().nonnegative().default(2),
    GAP_POLL_INTERVAL_SECONDS: z.coerce.number().positive().max(300).default(60),
    // Optional: a SnapTrade Personal API key, to load holdings from real brokerage accounts (read-only).
    SNAPTRADE_CLIENT_ID: z.string().trim().default(""),
    SNAPTRADE_CONSUMER_KEY: z.string().trim().default(""),
    // A Personal key reaches one person's accounts, so with accounts on only the owner can use it. A
    // Commercial key gives every user their own connections.
    SNAPTRADE_PLAN: z.enum(["personal", "commercial"]).default("personal"),
    SNAPTRADE_BASE_URL: secureUrl.default("https://api.snaptrade.com"),
    MOOMOO_BASE_URL: secureUrl.default("https://webapi.moomoo.com"),
    // SnapTrade asks for at most one read per account every 10 minutes.
    BROKERAGE_SYNC_MINUTES: z.coerce.number().min(10).max(1440).default(60),
    // Alert when a further rise of this many percent in the shorted xStock would liquidate the loan.
    LIQUIDATION_WARN_BUFFER_PCT: z.coerce.number().min(10).default(25),
    LIQUIDATION_URGENT_BUFFER_PCT: z.coerce.number().min(3).default(10),
    LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),
  })
  // A key in a file has no limits and asks nobody, so it must never reach real money.
  .refine((env) => !env.TEST_WALLET || isLocal(env.SOLANA_RPC_URL), {
    message: "TEST_WALLET only works with a local copy of Solana (SOLANA_RPC_URL on 127.0.0.1)",
    path: ["TEST_WALLET"],
  })
  .refine((env) => !env.TEST_WALLET || env.WALLET_PRIVATE_KEY || env.WALLET_KEYPAIR_PATH, {
    message: "TEST_WALLET needs WALLET_PRIVATE_KEY or WALLET_KEYPAIR_PATH",
    path: ["TEST_WALLET"],
  })
  .refine((env) => !env.HOSTED || env.PUBLIC_URL, { message: "HOSTED needs the address people open, e.g. https://gapguard.example.com", path: ["PUBLIC_URL"] })
  .refine((env) => !env.HOSTED || env.ENCRYPTION_KEY, { message: "HOSTED needs a key: run `openssl rand -base64 32`", path: ["ENCRYPTION_KEY"] })
  // Without it everyone looks like one visitor, and one stranger's wrong passwords would lock out everybody.
  .refine((env) => !env.HOSTED || env.TRUSTED_PROXIES > 0, { message: "HOSTED needs at least 1: https is handled by a proxy in front of the app", path: ["TRUSTED_PROXIES"] })
  .refine((env) => !env.PUSH_STAND_IN || (!env.HOSTED && env.RUN_MODE !== "mainnet-live") || isLocal(env.SOLANA_RPC_URL), {
    message: "PUSH_STAND_IN is for tests against a local copy of Solana",
    path: ["PUSH_STAND_IN"],
  })
  // One key in the server's settings must never trade for, or be reachable by, other people.
  .refine((env) => !env.HOSTED || (!env.TEST_WALLET && !env.WALLET_PRIVATE_KEY && !env.WALLET_KEYPAIR_PATH), {
    message: "HOSTED must not be given a wallet key: each user's own wallet pays for their hedges",
    path: ["WALLET_PRIVATE_KEY"],
  })
  // Not opened yet. Checked again before every hedge, because a local address can lead to the real network.
  .refine((env) => !env.HOSTED || env.RUN_MODE !== "mainnet-live" || isLocal(env.SOLANA_RPC_URL), {
    message: "with HOSTED, hedges are simulated: mainnet-live only runs against a local copy of Solana, for testing",
    path: ["RUN_MODE"],
  })
  .refine((env) => env.MAX_USD_PER_HEDGE <= env.MAX_DAILY_USD, {
    message: "MAX_USD_PER_HEDGE cannot exceed MAX_DAILY_USD",
    path: ["MAX_USD_PER_HEDGE"],
  })
  .refine((env) => env.LIQUIDATION_URGENT_BUFFER_PCT < env.LIQUIDATION_WARN_BUFFER_PCT, {
    message: "LIQUIDATION_URGENT_BUFFER_PCT must be below LIQUIDATION_WARN_BUFFER_PCT",
    path: ["LIQUIDATION_URGENT_BUFFER_PCT"],
  });

export type RunMode = z.infer<typeof runModeSchema>;

function loadConfig() {
  // A blank number would count as 0, so blank means not set. A blank HOSTED or REQUIRE_SIGN_IN is a mistake worth stopping for.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value?.trim() || name === "HOSTED" || name === "REQUIRE_SIGN_IN"));
  // Hosts choose the port through PORT.
  if (env.HOSTED === "true") env.WEB_PORT ??= env.PORT;
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}

export const config = loadConfig();

export const isLiveMode = config.RUN_MODE === "mainnet-live";
export const isDryRunMode = config.RUN_MODE === "mainnet-dry-run";
export const isDevnetMode = config.RUN_MODE === "devnet";

/** Whether the dashboard needs a sign-in. A one-person copy has a single account then: the owner's. */
export const signInRequired = config.HOSTED || config.REQUIRE_SIGN_IN;

/** Where people open the dashboard, without a trailing slash. */
export const appUrl = config.HOSTED && config.PUBLIC_URL ? new URL(config.PUBLIC_URL).origin : `http://127.0.0.1:${config.WEB_PORT}`;
