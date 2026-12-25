// NaCl primitives ported to pure JS (zero npm deps; X25519 via node:crypto).
// Byte-for-byte compatible with golang.org/x/crypto/nacl/{secretbox,box}
// as used by GO/login/password.go (box.SealAnonymous).
//
//   secretbox = XSalsa20-Poly1305, output = Poly1305 tag(16) || ciphertext
//   box.SealAnonymous = libsodium crypto_box_seal:
//     ephemeral X25519 keypair, shared secret -> HSalsa20(shared, 0^16)
//     subkey, nonce = BLAKE2b(ephPub || recipPub) with 24-byte output
//     (digest length in the BLAKE2 parameter block, as in Go blake2b.New(24)
//     and libsodium crypto_generichash(outlen=24) -- NOT a truncated 512),
//     output = ephPub(32) || secretbox(subkey, nonce, plaintext)

import { createPrivateKey, createPublicKey, diffieHellman, randomBytes } from "node:crypto";
import { errBadRequest } from "./errors.mjs";

const SIGMA = new TextEncoder().encode("expand 32-byte k"); // Salsa20 constants

function need(cond, msg) {
  if (!cond) throw errBadRequest(msg);
}
function asBytes(v, len, what) {
  need(v instanceof Uint8Array && v.length === len, `invalid ${what} length`);
  return v;
}
function asAnyBytes(v, what) {
  need(v instanceof Uint8Array, `invalid ${what}`);
  return v;
}

const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
function putLe32(out, i, v) {
  out[i] = v & 0xff;
  out[i + 1] = (v >>> 8) & 0xff;
  out[i + 2] = (v >>> 16) & 0xff;
  out[i + 3] = (v >>> 24) & 0xff;
}
const rotl = (v, n) => ((v << n) | (v >>> (32 - n))) >>> 0;

// Salsa20 core permutation (20 rounds), in place on a 16-word state.
// If feedForward, adds the original state (Salsa20 block); HSalsa20 omits it.
function salsa20Core(x, feedForward) {
  const orig = feedForward ? Uint32Array.from(x) : null;
  const qr = (a, b, c, d) => {
    x[b] ^= rotl((x[a] + x[d]) >>> 0, 7);
    x[c] ^= rotl((x[b] + x[a]) >>> 0, 9);
    x[d] ^= rotl((x[c] + x[b]) >>> 0, 13);
    x[a] ^= rotl((x[d] + x[c]) >>> 0, 18);
  };
  for (let i = 0; i < 10; i++) {
    // column round
    qr(0, 4, 8, 12); qr(5, 9, 13, 1); qr(10, 14, 2, 6); qr(15, 3, 7, 11);
    // row round
    qr(0, 1, 2, 3); qr(5, 6, 7, 4); qr(10, 11, 8, 9); qr(15, 12, 13, 14);
  }
  if (orig) for (let i = 0; i < 16; i++) x[i] = (x[i] + orig[i]) >>> 0;
}

function initialState(key32, input16) {
  const x = new Uint32Array(16);
  x[0] = le32(SIGMA, 0);
  x[1] = le32(key32, 0); x[2] = le32(key32, 4); x[3] = le32(key32, 8); x[4] = le32(key32, 12);
  x[5] = le32(SIGMA, 4);
  x[6] = le32(input16, 0); x[7] = le32(input16, 4); x[8] = le32(input16, 8); x[9] = le32(input16, 12);
  x[10] = le32(SIGMA, 8);
  x[11] = le32(key32, 16); x[12] = le32(key32, 20); x[13] = le32(key32, 24); x[14] = le32(key32, 28);
  x[15] = le32(SIGMA, 12);
  return x;
}

// HSalsa20(key, input16) -> 32-byte subkey. No feed-forward; output words
// are state[0,5,10,15,6,7,8,9].
export function hsalsa20(key, input) {
  asBytes(key, 32, "key");
  asBytes(input, 16, "input");
  const x = initialState(key, input);
  salsa20Core(x, false);
  const out = new Uint8Array(32);
  const idx = [0, 5, 10, 15, 6, 7, 8, 9];
  for (let i = 0; i < 8; i++) putLe32(out, i * 4, x[idx[i]]);
  return out;
}

// XSalsa20 keystream XOR: subkey = HSalsa20(key, nonce[0:16]), then Salsa20
// with 8-byte nonce nonce[16:24] and a 64-bit block counter starting at 0.
function xsalsa20Xor(key32, nonce24, data) {
  const subkey = hsalsa20(key32, nonce24.subarray(0, 16));
  const input = new Uint8Array(16);
  input.set(nonce24.subarray(16, 24), 0); // counter words input[8:16] stay 0
  const out = new Uint8Array(data.length);
  const block = new Uint8Array(64);
  for (let off = 0; off < data.length; off += 64) {
    const x = initialState(subkey, input);
    salsa20Core(x, true);
    for (let i = 0; i < 16; i++) putLe32(block, i * 4, x[i]);
    const n = Math.min(64, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i] ^ block[i];
    // increment 64-bit little-endian block counter at input[8:16]
    for (let i = 8; i < 16; i++) {
      input[i] = (input[i] + 1) & 0xff;
      if (input[i] !== 0) break;
    }
  }
  subkey.fill(0);
  return out;
}

// Poly1305 one-time authenticator (BigInt arithmetic; inputs here are small).
function poly1305(msg, key32) {
  const leBig = (b) => {
    let v = 0n;
    for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return v;
  };
  const r = leBig(key32.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const s = leBig(key32.subarray(16, 32));
  const p = (1n << 130n) - 5n;
  let acc = 0n;
  for (let off = 0; off < msg.length; off += 16) {
    const chunk = msg.subarray(off, Math.min(off + 16, msg.length));
    const n = leBig(chunk) + (1n << BigInt(8 * chunk.length));
    acc = ((acc + n) * r) % p;
  }
  const tag = (acc + s) & ((1n << 128n) - 1n);
  const out = new Uint8Array(16);
  let v = tag;
  for (let i = 0; i < 16; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// NaCl crypto_secretbox_xsalsa20poly1305 (Go secretbox.Seal):
// first 32 keystream bytes are the Poly1305 key; output tag(16) || ciphertext.
export function secretboxSeal(key32, nonce24, plaintext) {
  asBytes(key32, 32, "key");
  asBytes(nonce24, 24, "nonce");
  asAnyBytes(plaintext, "plaintext");
  const stream = xsalsa20Xor(key32, nonce24, new Uint8Array(32 + plaintext.length));
  const polyKey = stream.subarray(0, 32);
  const ct = new Uint8Array(plaintext.length);
  for (let i = 0; i < plaintext.length; i++) ct[i] = plaintext[i] ^ stream[32 + i];
  const tag = poly1305(ct, polyKey);
  const out = new Uint8Array(16 + ct.length);
  out.set(tag, 0);
  out.set(ct, 16);
  stream.fill(0);
  return out;
}

// Returns plaintext, or null if authentication fails / input too short.
export function secretboxOpen(key32, nonce24, boxed) {
  asBytes(key32, 32, "key");
  asBytes(nonce24, 24, "nonce");
  asAnyBytes(boxed, "boxed");
  if (boxed.length < 16) return null;
  const tag = boxed.subarray(0, 16);
  const ct = boxed.subarray(16);
  const stream = xsalsa20Xor(key32, nonce24, new Uint8Array(32 + ct.length));
  const want = poly1305(ct, stream.subarray(0, 32));
  if (!timingSafeEqual(tag, want)) { stream.fill(0); return null; }
  const pt = new Uint8Array(ct.length);
  for (let i = 0; i < ct.length; i++) pt[i] = ct[i] ^ stream[32 + i];
  stream.fill(0);
  return pt;
}

// ---- BLAKE2b (RFC 7693), pure JS with BigInt 64-bit words, unkeyed.
// Output length is a parameter-block input: BLAKE2b-24 (box nonce) differs
// from truncating BLAKE2b-512.

const B2_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];
const M64 = (1n << 64n) - 1n;
const rotr64 = (v, n) => ((v >> BigInt(n)) | (v << BigInt(64 - n))) & M64;

export function blake2b(data, outLen = 64) {
  asAnyBytes(data, "data");
  need(Number.isInteger(outLen) && outLen >= 1 && outLen <= 64, "invalid blake2b output length");
  const h = [...B2_IV];
  h[0] ^= 0x01010000n ^ BigInt(outLen); // digest_length=outLen, key_length=0, fanout=1, depth=1
  const compress = (block, count, last) => {
    const m = new Array(16);
    for (let i = 0; i < 16; i++) {
      let v = 0n;
      for (let j = 7; j >= 0; j--) v = (v << 8n) | BigInt(block[i * 8 + j]);
      m[i] = v;
    }
    const v = [...h, ...B2_IV];
    v[12] ^= BigInt(count) & M64;
    v[13] ^= BigInt(count) >> 64n;
    if (last) v[14] ^= M64;
    const G = (a, b, c, d, x, y) => {
      v[a] = (v[a] + v[b] + x) & M64; v[d] = rotr64(v[d] ^ v[a], 32);
      v[c] = (v[c] + v[d]) & M64; v[b] = rotr64(v[b] ^ v[c], 24);
      v[a] = (v[a] + v[b] + y) & M64; v[d] = rotr64(v[d] ^ v[a], 16);
      v[c] = (v[c] + v[d]) & M64; v[b] = rotr64(v[b] ^ v[c], 63);
    };
    for (let round = 0; round < 12; round++) {
      const s = B2_SIGMA[round];
      G(0, 4, 8, 12, m[s[0]], m[s[1]]);
      G(1, 5, 9, 13, m[s[2]], m[s[3]]);
      G(2, 6, 10, 14, m[s[4]], m[s[5]]);
      G(3, 7, 11, 15, m[s[6]], m[s[7]]);
      G(0, 5, 10, 15, m[s[8]], m[s[9]]);
      G(1, 6, 11, 12, m[s[10]], m[s[11]]);
      G(2, 7, 8, 13, m[s[12]], m[s[13]]);
      G(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  };
  let off = 0;
  // All but the final block (final block may be full 128 bytes).
  while (data.length - off > 128) {
    compress(data.subarray(off, off + 128), off + 128, false);
    off += 128;
  }
  const tail = new Uint8Array(128);
  tail.set(data.subarray(off));
  compress(tail, data.length, true);
  const full = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    let v = h[i];
    for (let j = 0; j < 8; j++) { full[i * 8 + j] = Number(v & 0xffn); v >>= 8n; }
  }
  return full.subarray(0, outLen);
}

export const blake2b512 = (data) => blake2b(data, 64);

// ---- X25519 via node:crypto, raw 32-byte seeds/keys spliced into
// PKCS8 / SPKI DER prefixes (OID 1.3.101.110).

const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function privateKeyObject(seed32) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seed32)]),
    format: "der",
    type: "pkcs8",
  });
}
function publicKeyObject(pub32) {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(pub32)]),
    format: "der",
    type: "spki",
  });
}

export function x25519Public(seed32) {
  asBytes(seed32, 32, "seed");
  const der = createPublicKey(privateKeyObject(seed32)).export({ format: "der", type: "spki" });
  return new Uint8Array(der.subarray(der.length - 32));
}

// Raw X25519 shared secret. Throws (MuseError) if node:crypto rejects the
// peer public key (e.g. low-order point yielding an all-zero secret).
export function x25519Shared(seed32, pub32) {
  asBytes(seed32, 32, "seed");
  asBytes(pub32, 32, "public key");
  try {
    const secret = diffieHellman({ privateKey: privateKeyObject(seed32), publicKey: publicKeyObject(pub32) });
    return new Uint8Array(secret);
  } catch (e) {
    throw errBadRequest("x25519 key agreement failed", { cause: e });
  }
}

// ---- Anonymous sealed box (Go box.SealAnonymous / libsodium crypto_box_seal).

function boxSubkeyAndNonce(shared, ephPub, recipPub) {
  const subkey = hsalsa20(shared, new Uint8Array(16));
  const both = new Uint8Array(64);
  both.set(ephPub, 0);
  both.set(recipPub, 32);
  const nonce = blake2b(both, 24); // Go: blake2b.New(24, nil)
  return { subkey, nonce };
}

// ephemeralPrivSeed32 is optional (random when omitted); it exists so tests
// can reproduce a fixed sealed box. Output: ephPub(32) || tag(16) || ct.
export function boxSealAnonymous(recipientPub32, plaintext, ephemeralPrivSeed32) {
  asBytes(recipientPub32, 32, "recipient public key");
  asAnyBytes(plaintext, "plaintext");
  const ephSeed = ephemeralPrivSeed32 === undefined
    ? new Uint8Array(randomBytes(32))
    : new Uint8Array(asBytes(ephemeralPrivSeed32, 32, "ephemeral seed"));
  try {
    const ephPub = x25519Public(ephSeed);
    const shared = x25519Shared(ephSeed, recipientPub32);
    const { subkey, nonce } = boxSubkeyAndNonce(shared, ephPub, recipientPub32);
    const boxed = secretboxSeal(subkey, nonce, plaintext);
    shared.fill(0);
    subkey.fill(0);
    const out = new Uint8Array(32 + boxed.length);
    out.set(ephPub, 0);
    out.set(boxed, 32);
    return out;
  } finally {
    ephSeed.fill(0);
  }
}

// Recipient-side open (tests / verification). Null on any failure.
export function boxOpenAnonymous(recipientPrivSeed32, recipientPub32, sealed) {
  asBytes(recipientPrivSeed32, 32, "recipient private key");
  asBytes(recipientPub32, 32, "recipient public key");
  asAnyBytes(sealed, "sealed");
  if (sealed.length < 48) return null;
  const ephPub = sealed.subarray(0, 32);
  let shared;
  try {
    shared = x25519Shared(recipientPrivSeed32, ephPub);
  } catch {
    return null;
  }
  const { subkey, nonce } = boxSubkeyAndNonce(shared, ephPub, recipientPub32);
  const pt = secretboxOpen(subkey, nonce, sealed.subarray(32));
  shared.fill(0);
  subkey.fill(0);
  return pt;
}
