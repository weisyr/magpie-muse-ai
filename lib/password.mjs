// Password envelope, ported from GO/login/password.go
// (readPasswordEncryption + encryptPassword).
//
// Envelope: "#PWD_BROWSER:5:<unixSeconds>:<base64>" where the base64 body is
//   version(1) || keyId(1) || sealedKeyLen uint16-LE || sealedKey
//   || AES-256-GCM tag(16) || ciphertext
// The AES key is fresh per attempt (so the zero GCM nonce is never reused);
// GCM AAD is the decimal unix-seconds stamp. sealedKey is the AES key under
// box.SealAnonymous (libsodium crypto_box_seal) to the server public key.

import { createCipheriv, randomBytes } from "node:crypto";
import { boxSealAnonymous } from "./nacl.mjs";
import { errTransient } from "./errors.mjs";

// Go: errors.New("password_encryption_unavailable") / ("password_encryption_failed").
// The login layer wraps these with stage/code; kind here is transient.
const unavailable = () => errTransient("password_encryption_unavailable", { code: "password_encryption_unavailable" });
const failed = () => errTransient("password_encryption_failed", { code: "password_encryption_failed" });

// data: parsed JSON object; reads data.password_encryption.{key_id,public_key}.
// Returns { keyId:number(0..255), publicKey:Uint8Array(32) }.
export function readPasswordEncryption(data) {
  const params = data && typeof data === "object" ? data.password_encryption : undefined;
  if (!params || typeof params !== "object" || Array.isArray(params)) throw unavailable();
  const id = params.key_id;
  // Go: float64, not NaN/Inf, 0..255, integral.
  if (typeof id !== "number" || !Number.isFinite(id) || id < 0 || id > 255 || Math.trunc(id) !== id) {
    throw unavailable();
  }
  const raw = typeof params.public_key === "string" ? params.public_key.trim() : "";
  let decoded = null;
  if (raw.length === 64 && /^[0-9a-fA-F]{64}$/.test(raw)) {
    decoded = new Uint8Array(Buffer.from(raw, "hex"));
  }
  if (decoded === null) {
    // Go base64.StdEncoding.DecodeString: padding required, \r\n ignored.
    const compact = raw.replace(/[\r\n]/g, "");
    if (compact.length === 0
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) {
      throw unavailable();
    }
    decoded = new Uint8Array(Buffer.from(compact, "base64"));
  }
  if (decoded.length !== 32) throw unavailable();
  return { keyId: id, publicKey: decoded };
}

// password: string (UTF-8 encoded, untrimmed -- Go uses []byte(password)).
// enc: result of readPasswordEncryption. nowMs: milliseconds since epoch.
export function encryptPassword(password, enc, nowMs) {
  if (typeof password !== "string" || !enc || !(enc.publicKey instanceof Uint8Array) || enc.publicKey.length !== 32
      || !Number.isInteger(enc.keyId) || enc.keyId < 0 || enc.keyId > 255 || !Number.isFinite(nowMs)) {
    throw failed();
  }
  const aesKey = new Uint8Array(randomBytes(32));
  try {
    const stamp = String(Math.floor(nowMs / 1000)); // Go: now.Unix()
    const cipher = createCipheriv("aes-256-gcm", aesKey, new Uint8Array(12));
    cipher.setAAD(Buffer.from(stamp, "utf8"));
    const ct = Buffer.concat([cipher.update(Buffer.from(password, "utf8")), cipher.final()]);
    const tag = cipher.getAuthTag(); // 16 bytes; Go appends it, browser puts it first
    let sealedKey;
    try {
      sealedKey = boxSealAnonymous(enc.publicKey, aesKey);
    } catch {
      throw failed();
    }
    if (sealedKey.length > 0xffff) throw failed();
    const envelope = new Uint8Array(4 + sealedKey.length + 16 + ct.length);
    envelope[0] = 1;
    envelope[1] = enc.keyId;
    envelope[2] = sealedKey.length & 0xff;
    envelope[3] = (sealedKey.length >> 8) & 0xff;
    envelope.set(sealedKey, 4);
    envelope.set(tag, 4 + sealedKey.length);
    envelope.set(ct, 4 + sealedKey.length + 16);
    return `#PWD_BROWSER:5:${stamp}:${Buffer.from(envelope).toString("base64")}`;
  } finally {
    aesKey.fill(0);
  }
}
