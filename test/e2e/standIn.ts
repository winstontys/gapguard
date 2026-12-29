import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const xstocks = JSON.parse(readFileSync(new URL("../../data/xstocks.json", import.meta.url), "utf-8")) as unknown;

/** Every { ticker, mint } in data/xstocks.json, however it is nested. */
function mintsByTicker(value: unknown, out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(value)) for (const v of value) mintsByTicker(v, out);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.ticker === "string" && typeof o.mint === "string") out.set(o.ticker.toUpperCase(), o.mint);
    else for (const v of Object.values(o)) mintsByTicker(v, out);
  }
  return out;
}
const MINTS = mintsByTicker(xstocks);

export interface Bar {
  /** 09:30 New York on the session's date. */
  start: number;
  open: number | null;
  close: number | null;
}

/** A browser with notifications on, which can read what is sent to it as a real one would (RFC 8291). */
export class Browser {
  private readonly pair = createECDH("prime256v1");
  private readonly auth = randomBytes(16);
  constructor() {
    this.pair.generateKeys();
  }

  subscription(endpoint: string) {
    return { endpoint, keys: { p256dh: this.pair.getPublicKey("base64url"), auth: this.auth.toString("base64url") } };
  }

  read(body: Buffer): string {
    const salt = body.subarray(0, 16), length = body[20]!, sender = body.subarray(21, 21 + length), sealed = body.subarray(21 + length);
    const hkdf = (key: Buffer, by: Buffer, info: Buffer | string, size: number) => Buffer.from(hkdfSync("sha256", key, by, info, size));
    const secret = hkdf(this.pair.computeSecret(sender), this.auth, Buffer.concat([Buffer.from("WebPush: info\0"), this.pair.getPublicKey(), sender]), 32);
    const open = createDecipheriv("aes-128-gcm", hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16), hkdf(secret, salt, "Content-Encoding: nonce\0", 12)).setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
    return text.subarray(0, text.lastIndexOf(2)).toString("utf-8");
  }
}

/**
 * Pretends to be every outside service the app talks to: Jupiter prices, Yahoo closes, DEX history,
 * SnapTrade, moomoo and the browsers' push services. Tests set the fields to say what each one answers.
 */
export class StandIn {
  /** Live xStock price by xStock ticker, e.g. QQQX. */
  prices: Record<string, number> = {};
  /** The stock's last regular-session price and when it was struck. */
  quotes: Record<string, { price: number; time: number }> = {};
  bars: Record<string, Bar[]> = {};
  /** US stock positions the broker reports. */
  positions: { symbol: string; units: number }[] = [];
  /** When each company filed results with the SEC, by its number there. */
  filings: Record<string, number[]> = {};
  /** NVIDIA's investor calendar: titles and Pacific times such as "02/24/2027 14:00:00". */
  calendar: { Title: string; StartDate: string }[] = [];
  down = { results: false, prices: false, closes: false, broker: false, push: false };
  /** Whether the browser turned notifications off by itself. */
  unsubscribed = false;
  readonly browser = new Browser();
  /** Notifications the browser showed. */
  readonly messages: { text: string }[] = [];
  readonly requests: string[] = [];
  url = "";

  /** How far the app's clock is from the real one, so messages carry the time the app thinks it is. */
  clockOffsetMs = 0;
  private readonly server = createServer((req, res) => {
    this.handle(req, res).catch((err: unknown) => this.send(res, 500, { error: String(err) }));
  });

  async start(): Promise<void> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://stand-in");
    const path = url.pathname;
    this.requests.push(`${req.method} ${path}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks), text = raw.toString("utf-8");

    // As the Solana network: enough to answer what it is, and that it isn't a local copy.
    if (path === "/" && text.includes('"getVersion"')) return this.send(res, 200, { jsonrpc: "2.0", id: 1, result: { "solana-core": "3.0.0" } });

    if (path === "/price/v3") {
      if (this.down.prices) return this.send(res, 503, { error: "stand-in outage" });
      const wanted = new Set((url.searchParams.get("ids") ?? "").split(","));
      const known = Object.entries(this.prices).filter(([ticker]) => wanted.has(MINTS.get(ticker) ?? ""));
      return this.send(res, 200, Object.fromEntries(known.map(([ticker, usdPrice]) => [MINTS.get(ticker), { usdPrice }])));
    }

    if (path.startsWith("/v8/finance/chart/")) {
      const ticker = decodeURIComponent(path.split("/").at(-1)!);
      const quote = this.quotes[ticker];
      if (this.down.closes || !quote) return this.send(res, 503, {});
      const bars = this.bars[ticker] ?? [];
      return this.send(res, 200, {
        chart: {
          result: [
            {
              meta: { regularMarketPrice: quote.price, regularMarketTime: quote.time / 1000 },
              timestamp: bars.map((b) => b.start / 1000),
              indicators: { quote: [{ open: bars.map((b) => b.open), close: bars.map((b) => b.close) }] },
            },
          ],
        },
      });
    }

    if (path.startsWith("/submissions/CIK")) {
      const times = this.filings[path.slice("/submissions/CIK".length, -".json".length)];
      if (this.down.results || !times) return this.send(res, 503, {});
      const recent = { form: times.map(() => "8-K"), items: times.map(() => "2.02,9.01"), acceptanceDateTime: times.map((at) => new Date(at).toISOString()) };
      return this.send(res, 200, { filings: { recent } });
    }
    if (path === "/feed/Event.svc/GetEventList") return this.down.results ? this.send(res, 503, {}) : this.send(res, 200, { GetEventListResult: this.calendar });

    // No DEX history: the app has to manage with what it recorded itself.
    if (path.startsWith("/api/v2/networks/")) return this.send(res, 200, { data: [] });

    if (["/authorizations", "/accounts/all", "/snapTrade/login"].includes(path) || path.endsWith("/positions/all")) return this.snapTrade(path, res);
    if (path.startsWith("/oauth2/") || path.startsWith("/api/v1.0/accounts/")) return this.moomoo(path, res);

    if (path === "/push/browser") {
      if (this.unsubscribed) return this.send(res, 410, {});
      if (this.down.push || !/^vapid t=.+, k=.+/.test(req.headers.authorization ?? "")) return this.send(res, 503, {});
      this.messages.push({ text: this.browser.read(raw) });
      return this.send(res, 201, {});
    }

    this.send(res, 404, { error: `the stand-in has no ${path}` });
  }

  private snapTrade(path: string, res: ServerResponse): void {
    if (this.down.broker) return this.send(res, 503, {});
    if (path === "/authorizations") return this.send(res, 200, [{ id: "c1", disabled: false, brokerage: { name: "Stand-in Broker" } }]);
    if (path === "/snapTrade/login") return this.send(res, 200, { redirectURI: "https://app.snaptrade.com/stand-in" });
    if (path === "/accounts/all") {
      return this.send(res, 200, {
        results: [{ kind: "investment", id: "a1", connection_id: "c1", masked_account_number: "****1234", sync_status: { positions: "done" } }],
      });
    }
    this.send(res, 200, {
      results: this.positions.map((p) => ({ instrument: { kind: "stock", symbol: p.symbol, currency: "USD" }, units: p.units })),
      data_freshness: { as_of: new Date(Math.max(...Object.values(this.quotes).map((q) => q.time))).toISOString() },
    });
  }

  private moomoo(path: string, res: ServerResponse): void {
    if (this.down.broker) return this.send(res, 503, {});
    if (path === "/oauth2/register") return this.send(res, 200, { client_id: "stand-in" });
    if (path === "/oauth2/token") return this.send(res, 200, { access_token: "read", refresh_token: "again", expires_in: 7200, scope: "trade:read" });
    if (path.endsWith("/authorized_trd_accs")) {
      return this.send(res, 200, { s: "ok", d: { accounts: [{ account_id_str: "9", security_firm: "FUTUMY", account_card_number: "00005678" }] } });
    }
    this.send(res, 200, {
      s: "ok",
      d: this.positions.map((p) => ({ position_side: "LONG", code: `US.${p.symbol}`, security_type: "STOCK", qty: String(p.units), currency: "USD" })),
    });
  }
}
