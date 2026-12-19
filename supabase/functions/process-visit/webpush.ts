// Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) with WebCrypto only, so it runs in Deno and Node.
// The private key comes from the VAPID_PRIVATE_KEY secret (base64url, 32 bytes). Never log it.

export type PushSub = { endpoint: string; p256dh: string; auth: string };
export type PushResult = { endpoint: string; status: number; ok: boolean; gone: boolean };

const enc = new TextEncoder();
const b64uDec = (s: string): Uint8Array => {
  const p = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(p);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const b64uEnc = (a: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const concat = (...xs: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) { out.set(x, o); o += x.length; }
  return out;
};
const subtle = globalThis.crypto.subtle;

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("HMAC", k, data));
}

let signKey: CryptoKey | null = null;
let signKeyFor = "";
async function vapidKey(pub: string, priv: string): Promise<CryptoKey> {
  if (signKey && signKeyFor === pub) return signKey;
  const p = b64uDec(pub);
  if (p.length !== 65 || p[0] !== 4) throw new Error("bad VAPID public key");
  const jwk = { kty: "EC", crv: "P-256", x: b64uEnc(p.slice(1, 33)), y: b64uEnc(p.slice(33, 65)), d: priv, ext: false };
  signKey = await subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  signKeyFor = pub;
  return signKey;
}

export async function vapidAuth(endpoint: string, pub: string, priv: string, subject: string): Promise<string> {
  const aud = new URL(endpoint).origin;
  const head = b64uEnc(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64uEnc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await vapidKey(pub, priv), enc.encode(head + "." + body)));
  return `vapid t=${head}.${body}.${b64uEnc(sig)}, k=${pub}`;
}

export async function encrypt(sub: PushSub, payload: Uint8Array): Promise<Uint8Array> {
  const uaPub = b64uDec(sub.p256dh);
  const authSecret = b64uDec(sub.auth);
  const as = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPub = new Uint8Array(await subtle.exportKey("raw", as.publicKey));
  const uaKey = await subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  // RFC 8291 3.4
  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, concat(enc.encode("WebPush: info\0"), uaPub, asPub, new Uint8Array([1])));
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const key = await subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 0x10, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

export async function sendPush(sub: PushSub, data: unknown, opt: { pub: string; priv: string; subject: string; ttl?: number; fetcher?: typeof fetch }): Promise<PushResult> {
  const body = await encrypt(sub, enc.encode(JSON.stringify(data)));
  const res = await (opt.fetcher ?? fetch)(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuth(sub.endpoint, opt.pub, opt.priv, opt.subject),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(opt.ttl ?? 86400),
      Urgency: "high",
    },
    body,
  });
  try { await res.arrayBuffer(); } catch { /* ignore */ }
  return { endpoint: sub.endpoint, status: res.status, ok: res.status >= 200 && res.status < 300, gone: res.status === 404 || res.status === 410 };
}
