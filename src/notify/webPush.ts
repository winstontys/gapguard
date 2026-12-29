import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";

/** Where one browser listens, as it describes it itself. */
export interface PushTarget {
  endpoint: string;
  /** The browser's public key and its shared secret, in base64url. Only that browser can read what is encrypted for them. */
  p256dh: string;
  auth: string;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

const bytes = (base64url: string) => Buffer.from(base64url, "base64url");
const hkdf = (key: Buffer, salt: Buffer, info: Buffer | string, length: number) => Buffer.from(hkdfSync("sha256", key, salt, info, length));

/** The pair that shows push services who is sending. A browser's subscription only accepts messages signed with it. */
export function makeVapidKeys(): VapidKeys {
  const pair = createECDH("prime256v1");
  pair.generateKeys();
  // Leading zeros are dropped by getPrivateKey.
  const privateKey = Buffer.concat([Buffer.alloc(32), pair.getPrivateKey()]).subarray(-32);
  return { publicKey: pair.getPublicKey("base64url"), privateKey: privateKey.toString("base64url") };
}

/** Whether these are keys a browser could have made, so that a wrong one is refused when it is saved and not on every message. */
export function validKeys({ p256dh, auth }: Pick<PushTarget, "p256dh" | "auth">): boolean {
  try {
    const pair = createECDH("prime256v1");
    pair.generateKeys();
    pair.computeSecret(bytes(p256dh));
    return bytes(p256dh).length === 65 && bytes(auth).length === 16;
  } catch {
    return false;
  }
}

/** Encrypts a message for one browser (RFC 8291). `fixed` replaces the random parts, for checking against the standard's own example. */
export function encryptFor(target: Pick<PushTarget, "p256dh" | "auth">, text: string, fixed?: { salt: Buffer; privateKey: Buffer }): Buffer {
  const pair = createECDH("prime256v1");
  if (fixed) pair.setPrivateKey(fixed.privateKey);
  else pair.generateKeys();
  const theirs = bytes(target.p256dh);
  const ours = pair.getPublicKey();
  const salt = fixed?.salt ?? randomBytes(16);
  const secret = hkdf(pair.computeSecret(theirs), bytes(target.auth), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  const cipher = createCipheriv("aes-128-gcm", hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16), hkdf(secret, salt, "Content-Encoding: nonce\0", 12));
  // The byte after the text marks the last record.
  const body = Buffer.concat([cipher.update(text, "utf-8"), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  return Buffer.concat([salt, recordSize, Buffer.from([ours.length]), ours, body]);
}

/** The Authorization header for one push service (RFC 8292). `contact` is a web address or mailto: it can reach the sender by. */
export function vapidHeader(endpoint: string, keys: VapidKeys, contact: string, now = Date.now()): string {
  const point = bytes(keys.publicKey);
  const key = createPrivateKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", d: keys.privateKey, x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
  });
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact })}`;
  return `vapid t=${claims}.${sign("sha256", Buffer.from(claims), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}, k=${keys.publicKey}`;
}
