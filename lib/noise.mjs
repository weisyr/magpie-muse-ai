// Noise_XX_25519_AESGCM_SHA256, ported from GO/hatch/noise.go.
// XX pattern: -> e ; <- e, ee, s, es ; -> s, se. AES-256-GCM cipher states
// with nonce = 4 zero bytes || uint64-BE counter; HKDF is the Noise
// two-output HMAC-SHA256 construction from the Go code.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { x25519Public, x25519Shared } from "./nacl.mjs";
import { errBadRequest, errTransient } from "./errors.mjs";

const PROTOCOL = "Noise_XX_25519_AESGCM_SHA256";
const XX_PATTERN = [["e"], ["e", "ee", "s", "es"], ["s", "se"]];

const sha256 = (...parts) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};
const hmacSha256 = (key, ...parts) => {
  const m = createHmac("sha256", key);
  for (const p of parts) m.update(p);
  return new Uint8Array(m.digest());
};
// Go hkdf2: temp = HMAC(ck, ikm); o1 = HMAC(temp, 0x01); o2 = HMAC(temp, o1||0x02)
function hkdf2(ck, ikm) {
  const temp = hmacSha256(ck, ikm ?? new Uint8Array(0));
  const o1 = hmacSha256(temp, Uint8Array.of(1));
  const o2 = hmacSha256(temp, o1, Uint8Array.of(2));
  return [o1, o2];
}

// One direction of the transport (or the handshake cipher). A null key means
// "no cipher yet": encrypt/decrypt pass through, as in Go (aead == nil).
export class CipherState {
  constructor(key32 = null) {
    this._key = null;
    this._n = 0n;
    if (key32 !== null && key32 !== undefined) this._init(key32);
  }
  _init(key32) {
    if (!(key32 instanceof Uint8Array) || key32.length !== 32) {
      throw errBadRequest("invalid cipher key length");
    }
    this._key = new Uint8Array(key32);
    this._n = 0n;
  }
  get hasKey() { return this._key !== null; }
  _nonce() {
    const nb = new Uint8Array(12); // 4 zero bytes + 64-bit big-endian counter
    let n = this._n;
    for (let i = 11; i >= 4; i--) { nb[i] = Number(n & 0xffn); n >>= 8n; }
    return nb;
  }
  encrypt(ad, plaintext) {
    const pt = plaintext ?? new Uint8Array(0);
    if (!this._key) return new Uint8Array(pt);
    const cipher = createCipheriv("aes-256-gcm", this._key, this._nonce());
    if (ad && ad.length) cipher.setAAD(ad);
    const out = Buffer.concat([cipher.update(pt), cipher.final(), cipher.getAuthTag()]);
    this._n++;
    return new Uint8Array(out);
  }
  decrypt(ad, ciphertext) {
    const ct = ciphertext ?? new Uint8Array(0);
    if (!this._key) return new Uint8Array(ct);
    if (ct.length < 16) throw errTransient("noise: decryption failed");
    const decipher = createDecipheriv("aes-256-gcm", this._key, this._nonce());
    if (ad && ad.length) decipher.setAAD(ad);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    let out;
    try {
      out = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    } catch {
      throw errTransient("noise: decryption failed"); // counter not advanced (Go)
    }
    this._n++;
    return new Uint8Array(out);
  }
}

class SymmetricState {
  constructor() {
    const name = new TextEncoder().encode(PROTOCOL);
    const initial = name.length <= 32
      ? (() => { const pad = new Uint8Array(32); pad.set(name); return pad; })()
      : sha256(name);
    this.h = new Uint8Array(initial);
    this.ck = new Uint8Array(initial);
    this.cs = new CipherState(null);
  }
  mixHash(data) { this.h = sha256(this.h, data ?? new Uint8Array(0)); }
  mixKey(ikm) {
    const [ck, k] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.cs._init(k);
  }
  encryptAndHash(p) {
    const c = this.cs.encrypt(this.h, p);
    this.mixHash(c);
    return c;
  }
  decryptAndHash(c) {
    const p = this.cs.decrypt(this.h, c);
    this.mixHash(c);
    return p;
  }
}

// XX handshake for one side. staticSeed/ephemeralSeed are raw 32-byte X25519
// private seeds; null/undefined generates on first use (Go: generated on use).
// Public keys are exposed via .staticPublic / .ephemeralPublic (null until
// the key exists).
export class Handshake {
  constructor({ initiator, prologue, staticSeed, ephemeralSeed } = {}) {
    this.initiator = Boolean(initiator);
    this._ss = new SymmetricState();
    this._ss.mixHash(prologue ?? new Uint8Array(0));
    this._s = staticSeed ? checkedSeed(staticSeed) : null;
    this._e = ephemeralSeed ? checkedSeed(ephemeralSeed) : null;
    this._rs = null;
    this._re = null;
    this._msg = 0;
  }
  get done() { return this._msg >= XX_PATTERN.length; }
  get staticPublic() { return this._s ? x25519Public(this._s) : null; }
  get ephemeralPublic() { return this._e ? x25519Public(this._e) : null; }
  _myTurn() { return (this._msg % 2 === 0) === this.initiator; }
  _ensureStatic() { if (!this._s) this._s = new Uint8Array(randomBytes(32)); return this._s; }
  _ensureEphemeral() { if (!this._e) this._e = new Uint8Array(randomBytes(32)); return this._e; }
  _dh(privSeed, pub) {
    if (!privSeed || !pub) throw errTransient("noise: missing local key");
    try {
      return x25519Shared(privSeed, pub);
    } catch (e) {
      throw errTransient("noise: key agreement failed", { cause: e });
    }
  }
  _mixDH(tok) {
    let priv, pub;
    if (tok === "ee") { priv = this._e; pub = this._re; }
    else if (tok === "es") { [priv, pub] = this.initiator ? [this._e, this._rs] : [this._s, this._re]; }
    else /* se */ { [priv, pub] = this.initiator ? [this._s, this._re] : [this._e, this._rs]; }
    this._ss.mixKey(this._dh(priv, pub));
  }
  writeMessage(payload) {
    if (this.done || !this._myTurn()) throw errTransient("noise: not our turn to write");
    const parts = [];
    for (const tok of XX_PATTERN[this._msg]) {
      if (tok === "e") {
        const pub = x25519Public(this._ensureEphemeral());
        parts.push(pub);
        this._ss.mixHash(pub);
      } else if (tok === "s") {
        parts.push(this._ss.encryptAndHash(x25519Public(this._ensureStatic())));
      } else {
        this._mixDH(tok);
      }
    }
    parts.push(this._ss.encryptAndHash(payload ?? new Uint8Array(0)));
    this._msg++;
    return concat(parts);
  }
  readMessage(msg) {
    if (this.done || this._myTurn()) throw errTransient("noise: not our turn to read");
    let rest = msg instanceof Uint8Array ? msg : new Uint8Array(msg ?? []);
    for (const tok of XX_PATTERN[this._msg]) {
      if (tok === "e") {
        if (rest.length < 32) throw errTransient("noise: message too short");
        this._re = new Uint8Array(rest.subarray(0, 32));
        rest = rest.subarray(32);
        this._ss.mixHash(this._re);
      } else if (tok === "s") {
        const n = this._ss.cs.hasKey ? 48 : 32;
        if (rest.length < n) throw errTransient("noise: message too short");
        this._rs = this._ss.decryptAndHash(rest.subarray(0, n));
        rest = rest.subarray(n);
      } else {
        this._mixDH(tok);
      }
    }
    const payload = this._ss.decryptAndHash(rest);
    this._msg++;
    return payload;
  }
  // Transport ciphers [initiator->responder, responder->initiator].
  split() {
    const [k1, k2] = hkdf2(this._ss.ck, null);
    return [new CipherState(k1), new CipherState(k2)];
  }
  handshakeHash() { return new Uint8Array(this._ss.h); }
  remoteStatic() { return this._rs ? new Uint8Array(this._rs) : null; }
}

function checkedSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw errBadRequest("invalid noise key seed length");
  }
  return new Uint8Array(seed);
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
