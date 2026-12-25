// Hatch gateway connection: WebSocket carrying a Noise_XX_25519_AESGCM_SHA256
// channel, HTTP-like requests multiplexed as protobuf frames.
// Ported from muse-protocol-go hatch/conn.go (Connect/handshake/Conn/Stream).
// Wire encoding lives in wire.mjs, Noise in noise.mjs (contract section A);
// both are resolved through their module namespaces so this file only relies
// on the contract surface.

import { randomUUID, randomBytes } from "node:crypto";
import * as noise from "./noise.mjs";
import * as wire from "./wire.mjs";
import { MuseError, Kind, errTransient, errBadRequest } from "./errors.mjs";

// Service ids (Go hatch/wire.go: ServiceDaemon=0, Sentinel=1, Vault=2, Authd=3).
const svc = wire.Service ?? {};
export const Service = {
  Daemon: svc.Daemon ?? svc.ServiceDaemon ?? wire.ServiceDaemon ?? 0,
  Sentinel: svc.Sentinel ?? svc.ServiceSentinel ?? wire.ServiceSentinel ?? 1,
  Vault: svc.Vault ?? svc.ServiceVault ?? wire.ServiceVault ?? 2,
  Authd: svc.Authd ?? svc.ServiceAuthd ?? wire.ServiceAuthd ?? 3,
};

const SEND_CHUNK_PAYLOAD = 48 << 10; // Go sendChunkPayload
export const MAX_RESPONSE_BODY = 512 << 20; // Go maxResponseBody
export const MAX_STREAM_PENDING = 8 << 20; // Go maxStreamPending
const MAX_CHUNK_PENDING = MAX_RESPONSE_BODY; // Go maxChunkPending
const EMPTY = new Uint8Array(0);
const DEFAULT_GATEWAY = "wss://hatch.metaaivm.com/v1/noise";

// Go hatch.HandshakeError: refused upgrade or failed Noise handshake.
// Browser/Bun WebSocket error events do not expose the upgrade HTTP status,
// so status is usually 0 here (known deviation, see delivery report).
export class HandshakeError extends MuseError {
  constructor(status = 0, cause) {
    super(
      Kind.Transient,
      status ? `hatch 网关拒绝连接 (HTTP ${status})` : "hatch 握手失败",
      cause ? { cause } : {},
    );
    this.name = "HandshakeError";
    this.status = status;
    this.httpStatus = status;
  }
}

function closedError() {
  return errTransient("hatch: connection closed");
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === "string") return new TextEncoder().encode(data);
  return null; // Blob handled by caller
}

// Minimal protobuf field scan for the RV-challenge check only
// (Go conn.go looksLikeRVChallenge via wire.go parsePB; wire.mjs does not
// export a generic parser in the contract, so this stays local and tiny).
function parsePBFields(data) {
  const fields = [];
  let i = 0;
  const varint = () => {
    let v = 0n, shift = 0n;
    for (;;) {
      if (i >= data.length) throw new Error("protobuf: truncated varint");
      const b = data[i++];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
      shift += 7n;
      if (shift > 70n) throw new Error("protobuf: varint too long");
    }
  };
  while (i < data.length) {
    const tag = varint();
    const num = Number(tag >> 3n), wt = Number(tag & 7n);
    if (wt === 0) fields.push({ num, wire: wt, v: varint() });
    else if (wt === 1) { fields.push({ num, wire: wt, b: data.subarray(i, i + 8) }); i += 8; }
    else if (wt === 2) {
      const len = Number(varint());
      if (i + len > data.length) throw new Error("protobuf: truncated bytes");
      fields.push({ num, wire: wt, b: data.subarray(i, i + len) });
      i += len;
    } else if (wt === 5) { fields.push({ num, wire: wt, b: data.subarray(i, i + 4) }); i += 4; }
    else throw new Error("protobuf: unsupported wire type");
    if (i > data.length) throw new Error("protobuf: truncated field");
  }
  return fields;
}

// Go conn.go looksLikeRVChallenge: confidential-VM challenge carries
// state (field 2 varint 1|2) plus a 32-byte vm_nonce (field 3).
function looksLikeRVChallenge(p) {
  if (!p || p.length === 0) return false;
  let fs;
  try { fs = parsePBFields(p); } catch { return false; }
  let state = false, nonce = false;
  for (const f of fs) {
    if (f.num === 2 && f.wire === 0 && (f.v === 1n || f.v === 2n)) state = true;
    if (f.num === 3 && f.wire === 2 && f.b.length === 32) nonce = true;
  }
  return state && nonce;
}

function isLoopbackHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && Number(m[1]) === 127;
}

// ---------------------------------------------------------------- Stream

// One request's response: a status, then body bytes until end.
// Go hatch.Stream. nextJson/nextChunk resolve null at clean EOF (Go io.EOF),
// reject on reset / connection loss / abort.
export class Stream {
  constructor(conn, id, service) {
    this._conn = conn;
    this.id = id;
    this._service = service;
    this._status = 0;
    this._headers = [];
    this._gotHead = false;
    this._all = []; // Uint8Array parts, whole-response buffering
    this._allLen = 0;
    this._streaming = false;
    this._pending = new Uint8Array(0); // bytes not yet consumed
    this._limit = 0;
    this._scan = { pos: 0, depth: 0, inStr: false, esc: false };
    this._done = false;
    this._err = null;
    this._waiters = new Set();
  }

  get status() { return this._status; }
  get headers() { return this._headers.map((h) => ({ ...h })); }
  get done() { return this._done; }

  _wake() {
    const waiters = [...this._waiters];
    this._waiters.clear();
    for (const w of waiters) w();
  }

  // Wait until feed/finish/close/abort. Resolves false on abort.
  _wait(signal) {
    if (this._done) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const onAbort = () => { this._waiters.delete(wake); resolve(false); };
      const wake = () => { signal?.removeEventListener?.("abort", onAbort); resolve(true); };
      this._waiters.add(wake);
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  // Go Stream.feed
  _feed(frame) {
    if (this._done) return;
    let body = null;
    const response = frame.response ?? null;
    const reset = frame.reset ?? null;
    const isChunk = frame.isChunk ?? frame.IsChunk ?? (frame.chunk != null || frame.Chunk != null);
    if (response) {
      this._gotHead = true;
      this._status = response.status ?? response.Status ?? 0;
      this._headers = (response.headers ?? response.Headers ?? []).map((h) => ({
        key: h.key ?? h.Key ?? "",
        value: h.value ?? h.Value ?? "",
      }));
      body = response.body ?? response.Body ?? null;
      this._done = Boolean(response.endBody ?? response.EndBody);
    } else if (isChunk) {
      body = frame.chunk ?? frame.Chunk ?? null;
      this._done = Boolean(frame.chunkEnd ?? frame.ChunkEnd);
    } else if (reset) {
      this._done = true;
      // A reset after headers still represents a truncated response.
      this._err = errTransient(`hatch: stream reset (${reset.code ?? reset.Code ?? 0})`);
    }
    if (body && body.length > 0) {
      const bytes = toBytes(body) ?? new Uint8Array(body);
      if (this._streaming) {
        if (bytes.length > this._limit - this._pending.length) {
          this._done = true;
          this._err = errTransient("hatch: response body too large");
        } else {
          const next = new Uint8Array(this._pending.length + bytes.length);
          next.set(this._pending);
          next.set(bytes, this._pending.length);
          this._pending = next;
        }
      } else if (bytes.length > MAX_RESPONSE_BODY - this._allLen) {
        this._done = true;
        this._err = errTransient("hatch: response body too large");
      } else {
        this._all.push(bytes);
        this._allLen += bytes.length;
      }
    }
    if (this._done) this._conn._drop(this.id);
    this._wake();
  }

  // Go Stream.finish (connection shutdown)
  _finish(err) {
    if (!this._done) {
      this._done = true;
      if (!this._err) this._err = err;
    }
    this._wake();
  }

  // Go Stream.Wait: resolves when the body is complete, rejects on error/abort.
  async wait({ signal } = {}) {
    for (;;) {
      if (this._done) {
        if (this._err) throw this._err;
        return;
      }
      if (!(await this._wait(signal))) throw abortError(signal);
    }
  }

  _startStreaming(limit) {
    if (!this._streaming) {
      this._streaming = true;
      const all = new Uint8Array(this._allLen);
      let off = 0;
      for (const part of this._all) { all.set(part, off); off += part.length; }
      this._pending = all;
      this._all = [];
      this._allLen = 0;
      this._limit = limit;
    }
  }

  // Go Stream.NextJSON; returns the parsed value, or null at EOF.
  async nextJson({ signal } = {}) {
    this._startStreaming(MAX_STREAM_PENDING);
    for (;;) {
      const cut = this._cutPending();
      if (cut) return JSON.parse(new TextDecoder().decode(cut));
      if (this._done) {
        if (this._err) throw this._err;
        return null;
      }
      if (!(await this._wait(signal))) throw abortError(signal);
    }
  }

  // Go Stream.NextChunk; returns bytes since the previous call, or null at EOF.
  async nextChunk({ signal } = {}) {
    this._startStreaming(MAX_CHUNK_PENDING);
    for (;;) {
      if (this._pending.length > 0) {
        const b = this._pending;
        this._pending = new Uint8Array(0);
        return b;
      }
      if (this._done) {
        if (this._err) throw this._err;
        return null;
      }
      if (!(await this._wait(signal))) throw abortError(signal);
    }
  }

  // Go Stream.cutPendingLocked + jsonScan.end + cutJSON.
  _cutPending() {
    let buf = this._pending;
    if (this._scan.pos === 0) {
      let i = 0;
      while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0d || buf[i] === 0x0a)) i++;
      if (i > 0) buf = buf.subarray(i);
      this._pending = buf;
    }
    if (buf.length > 0 && (buf[0] === 0x7b || buf[0] === 0x5b)) { // { or [
      const n = this._scanEnd(buf);
      if (n < 0) return null;
      const v = buf.subarray(0, n);
      try {
        JSON.parse(new TextDecoder().decode(v));
        this._pending = buf.subarray(n);
        return v.slice();
      } catch { /* fall through to generic cut */ }
    }
    this._scan = { pos: 0, depth: 0, inStr: false, esc: false };
    const { value, rest } = cutJSON(buf);
    this._pending = rest;
    return value;
  }

  _scanEnd(buf) {
    const j = this._scan;
    for (; j.pos < buf.length; j.pos++) {
      const c = buf[j.pos];
      if (j.inStr) {
        if (j.esc) j.esc = false;
        else if (c === 0x5c) j.esc = true;
        else if (c === 0x22) j.inStr = false;
      } else if (c === 0x22) j.inStr = true;
      else if (c === 0x7b || c === 0x5b) j.depth++;
      else if (c === 0x7d || c === 0x5d) {
        if (--j.depth === 0) {
          const n = j.pos + 1;
          this._scan = { pos: 0, depth: 0, inStr: false, esc: false };
          return n;
        }
      }
    }
    return -1;
  }

  // Go Stream.Close: cancels the stream on the gateway if still open and
  // wakes readers with EOF (no error).
  close() {
    const wasDone = this._done;
    this._done = true;
    this._conn._drop(this.id);
    this._wake();
    if (!wasDone && this._conn.alive()) {
      try {
        this._conn._sendFrame(this._service, {
          streamId: this.id,
          reset: { code: 1, reason: "client done" },
        });
      } catch { /* gateway already gone */ }
    }
  }
}

// Go cutJSON: split the first complete JSON value off buf; skip garbage
// lines (e.g. an SSE prefix) up to the next newline.
function cutJSON(buf) {
  let cur = buf;
  for (;;) {
    let i = 0;
    while (i < cur.length && (cur[i] === 0x20 || cur[i] === 0x09 || cur[i] === 0x0d || cur[i] === 0x0a)) i++;
    const trimmed = cur.subarray(i);
    if (trimmed.length === 0) return { value: null, rest: buf };
    const text = new TextDecoder().decode(trimmed);
    // Try progressively: a complete value may be followed by more data, so
    // find the smallest prefix that parses. Objects/arrays are handled by
    // the resumable scan in _cutPending; here values are scalars/strings
    // or malformed input, so a bounded scan is fine.
    let parsed = null, used = 0;
    // Fast path: whole buffer parses.
    try { parsed = JSON.parse(text); used = trimmed.length; } catch { /* scan */ }
    if (!used) {
      // Scan for a value boundary: string end, or scalar token end.
      const end = scalarEnd(text);
      if (end > 0) {
        try { parsed = JSON.parse(text.slice(0, end)); used = end; } catch { /* garbage */ }
      }
    }
    if (used > 0) {
      // used counts UTF-16 units of decoded text; re-encode to byte length.
      const byteLen = new TextEncoder().encode(text.slice(0, used)).length;
      return { value: trimmed.subarray(0, byteLen).slice(), rest: trimmed.subarray(byteLen) };
    }
    // Incomplete value (no newline yet and could still grow) vs garbage:
    // Go distinguishes via decoder UnexpectedEOF. A prefix that is a valid
    // JSON value start but unterminated waits for more bytes.
    const nl = trimmed.indexOf(0x0a);
    if (nl < 0) return { value: null, rest: buf };
    const firstLine = text.slice(0, text.indexOf("\n"));
    if (looksIncomplete(firstLine)) return { value: null, rest: buf };
    cur = trimmed.subarray(nl + 1);
  }
}

function scalarEnd(text) {
  const c = text[0];
  if (c === '"') {
    for (let i = 1; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === '"') return i + 1;
    }
    return -1;
  }
  const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text);
  if (m && m[0].length > 0) {
    // A number at the very end of the buffer may still grow; Go's decoder
    // would also accept it as complete, matching this behaviour.
    return m[0].length;
  }
  for (const lit of ["true", "false", "null"]) {
    if (text.startsWith(lit)) return lit.length;
  }
  return -1;
}

function looksIncomplete(line) {
  const t = line.trim();
  if (!t) return false;
  // Unterminated string / partial literal / dangling number syntax.
  if (t.startsWith('"') && scalarEnd(t) < 0) return true;
  for (const lit of ["true", "false", "null"]) {
    if (lit.startsWith(t) && t.length < lit.length) return true;
  }
  return /^-?\d*\.?\d*[eE][+-]?$/.test(t) || t === "-";
}

// ---------------------------------------------------------------- Conn

export class Conn {
  constructor(ws, { appId, locale } = {}) {
    this._ws = ws;
    this._appId = appId || "hatch-web";
    this._locale = locale || "en-US";
    this._tx = null;
    this._rx = null;
    this._streams = new Map();
    this._nextId = 1;
    this._closed = false;
    this._err = null;
    this._lastActive = Date.now();
    this._reassembler = null;
    this._inbox = []; // messages received before transport keys exist
    this._inboxWaiters = [];
    this._processChain = Promise.resolve();
    this._pingTimer = null;
    this.proxyDropped = false;
    this.headersDropped = false;
  }

  get closed() { return this._closed; }
  get err() { return this._err; }
  alive() { return !this._closed; }
  idleMs() { return Date.now() - this._lastActive; }
  _touch() { this._lastActive = Date.now(); }

  close() { this._shutdown(closedError()); }

  _shutdown(err) {
    if (this._closed) return;
    this._closed = true;
    this._err = err;
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    const streams = [...this._streams.values()];
    this._streams.clear();
    try { this._ws.close(); } catch { /* already gone */ }
    for (const s of streams) s._finish(err);
    // Wake a pending handshake reader, if any.
    const waiters = this._inboxWaiters;
    this._inboxWaiters = [];
    for (const w of waiters) w.reject(err);
  }

  _drop(id) { this._streams.delete(id); }

  // Incoming WS message (ArrayBuffer/Uint8Array/Blob/string).
  _onMessage(data) {
    this._touch();
    // Serialize processing so Blob decoding cannot reorder frames.
    this._processChain = this._processChain.then(async () => {
      let bytes = toBytes(data);
      if (!bytes && data && typeof data.arrayBuffer === "function") {
        bytes = new Uint8Array(await data.arrayBuffer());
      }
      if (!bytes) return;
      if (!this._rx) {
        // Handshake phase: hand to the handshake reader / buffer extras.
        const waiter = this._inboxWaiters.shift();
        if (waiter) waiter.resolve(bytes);
        else this._inbox.push(bytes);
        return;
      }
      this._onTransport(bytes);
    }).catch(() => { /* _onTransport handles its own errors */ });
  }

  // Go Conn.readLoop body for one transport message.
  _onTransport(msg) {
    if (this._closed) return;
    this._touch();
    let plain;
    try {
      plain = this._rx.decrypt(EMPTY, msg);
    } catch (e) {
      // Nonces are now out of sync; the channel is unusable.
      this._shutdown(e instanceof MuseError ? e : errTransient("noise: decryption failed", { cause: e }));
      return;
    }
    let fulls;
    try {
      fulls = this._reassembler.feed(plain);
    } catch {
      return; // Go readLoop ignores malformed assemblies
    }
    if (!fulls) return;
    if (!Array.isArray(fulls)) fulls = [fulls];
    for (const full of fulls) {
      if (!full) continue;
      let frame;
      try { frame = wire.decodeResponse(full); } catch { continue; }
      if (!frame) continue;
      const id = frame.streamId ?? frame.streamID ?? frame.StreamID;
      const stream = this._streams.get(id) ?? this._streams.get(Number(id));
      if (stream) stream._feed(frame);
    }
  }

  _nextInboxMessage() {
    if (this._inbox.length > 0) return Promise.resolve(this._inbox.shift());
    if (this._closed) return Promise.reject(this._err ?? closedError());
    return new Promise((resolve, reject) => this._inboxWaiters.push({ resolve, reject }));
  }

  // Go Conn.sendContext: encrypt chunked envelope in order. WS send is
  // synchronous enqueue in JS, so nonce order matches call order without
  // Go's write gate.
  _sendFrame(service, frame) {
    if (this._closed) throw this._err ?? closedError();
    const env = wire.encodeRequest(service, frame);
    for (const chunk of wire.splitChunks(env, SEND_CHUNK_PAYLOAD)) {
      const cipher = this._tx.encrypt(EMPTY, chunk);
      try {
        this._ws.send(cipher);
      } catch (e) {
        const err = errTransient("hatch: websocket send failed", { cause: e });
        this._shutdown(err);
        throw err;
      }
    }
    this._touch();
  }

  // Go Conn.OpenContext. Synchronous: the request is enqueued before return.
  // req: {method, path, body?:Uint8Array, service?, headers?:[{key,value}]}
  open(req, { signal } = {}) {
    if (signal?.aborted) throw abortError(signal);
    if (this._err) throw this._err;
    if (this._closed) throw closedError();
    const service = req.service ?? Service.Daemon;
    const id = this._nextId++;
    const stream = new Stream(this, id, service);
    this._streams.set(id, stream);
    const headers = [];
    const body = req.body ? toBytes(req.body) ?? new Uint8Array(req.body) : null;
    if (body && body.length > 0) headers.push({ key: "Content-Type", value: "application/json" });
    headers.push(
      { key: "x-request-id", value: randomUUID() },
      { key: "x-app-id", value: this._appId },
      { key: "Accept-Language", value: this._locale },
    );
    for (const h of req.headers ?? []) {
      headers.push({ key: h.key ?? h.Key ?? "", value: h.value ?? h.Value ?? "" });
    }
    try {
      this._sendFrame(service, {
        streamId: id,
        request: {
          verb: req.method,
          path: req.path,
          headers,
          body: body ?? EMPTY,
          endBody: true,
        },
      });
    } catch (e) {
      this._drop(id);
      throw e;
    }
    return stream;
  }

  // Go Conn.Do: unary request, whole body.
  async do(req, { signal } = {}) {
    const stream = this.open(req, { signal });
    try {
      await stream.wait({ signal });
      const body = new Uint8Array(stream._allLen);
      let off = 0;
      for (const part of stream._all) { body.set(part, off); off += part.length; }
      return { status: stream.status, headers: stream.headers, body };
    } finally {
      stream.close();
    }
  }

  // Go Conn.DoJSON convenience (engine uses it for register/approvals).
  async doJson(service, method, path, params, { signal } = {}) {
    let body;
    if (method !== "GET" && params != null) {
      body = new TextEncoder().encode(JSON.stringify(params));
    }
    return this.do({ method, path, body, service }, { signal });
  }

  _startPing() {
    // Go Conn.pingLoop: 20s ticker. Only Bun's client exposes ping();
    // elsewhere this is a no-op (known deviation).
    if (typeof this._ws.ping !== "function") return;
    this._pingTimer = setInterval(() => {
      if (this._closed) return;
      try { this._ws.ping(); } catch (e) {
        this._shutdown(errTransient("hatch: websocket ping failed", { cause: e }));
      }
    }, 20_000);
    this._pingTimer.unref?.();
  }
}

// ---------------------------------------------------------------- connect

// Go hatch.Connect + handshake.
// session: {vmId, endpoint, authToken, notaryToken}
export async function connectHatch({
  url = DEFAULT_GATEWAY,
  session,
  appId = "hatch-web",
  origin = "https://muse.ai",
  userAgent,
  locale = "en-US",
  proxy,
  signal,
  timeoutMs = 20_000,
  webSocketImpl,
} = {}) {
  if (!session?.vmId || !session?.authToken) {
    throw errTransient("hatch: VM ID and auth token are required");
  }
  let parsed;
  try { parsed = new URL(url); } catch { throw errBadRequest("hatch: invalid gateway URL"); }
  if (parsed.username || parsed.password || !parsed.hostname || parsed.search || parsed.hash) {
    throw errBadRequest("hatch: invalid gateway URL");
  }
  if (parsed.protocol !== "wss:" && !(parsed.protocol === "ws:" && isLoopbackHost(parsed.hostname))) {
    throw errBadRequest("hatch: gateway requires TLS except on loopback");
  }
  if (signal?.aborted) throw abortError(signal);

  // Go url.Values.Encode sorts keys; mirror that order.
  const q = new URLSearchParams();
  q.set("app_id", appId);
  q.set("auth_token", session.authToken);
  if (session.notaryToken) q.set("notary_token", session.notaryToken);
  q.set("request_id", randomUUID());
  q.set("vm_id", session.vmId);
  const fullUrl = `${url}?${q.toString()}`;

  const headers = {
    Origin: origin,
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };
  if (userAgent) headers["User-Agent"] = userAgent;

  const Impl = webSocketImpl ?? globalThis.WebSocket;
  if (typeof Impl !== "function") throw errTransient("hatch: WebSocket is not available");

  // Bun extension options: {headers, proxy}. Constructor failure (e.g.
  // socks proxy in Bun, object arg in Node) falls back stepwise and is
  // flagged on the connection, per contract.
  let ws = null;
  let proxyDropped = false;
  let headersDropped = false;
  const attempts = [];
  if (proxy) attempts.push({ headers, proxy });
  attempts.push({ headers });
  attempts.push(undefined);
  let lastCtorErr = null;
  for (let i = 0; i < attempts.length; i++) {
    try {
      ws = attempts[i] === undefined ? new Impl(fullUrl) : new Impl(fullUrl, attempts[i]);
      if (proxy && i > 0) proxyDropped = true;
      if (attempts[i] === undefined) headersDropped = true;
      break;
    } catch (e) {
      lastCtorErr = e;
      ws = null;
    }
  }
  if (!ws) throw new HandshakeError(0, lastCtorErr);
  try { ws.binaryType = "arraybuffer"; } catch { /* Blob path handles it */ }

  const conn = new Conn(ws, { appId, locale });
  conn.proxyDropped = proxyDropped;
  conn.headersDropped = headersDropped;

  const deadline = Date.now() + timeoutMs;
  let timer = null;
  let onAbort = null;
  const failure = new Promise((_, reject) => {
    const remain = Math.max(0, deadline - Date.now());
    timer = setTimeout(() => reject(new HandshakeError(0, new Error("hatch: connect timeout"))), remain);
    timer.unref?.();
    if (signal) {
      onAbort = () => reject(abortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  // Avoid unhandled rejection when the handshake wins the race.
  failure.catch(() => {});

  try {
    await Promise.race([
      (async () => {
        await waitOpen(ws, conn);
        // Noise XX initiator (Go handshake): m1 carries {bytes client_nonce=1}.
        const hs = new noise.Handshake({
          initiator: true,
          prologue: EMPTY,
          staticSeed: null,
          ephemeralSeed: null,
        });
        const nonce = randomBytes(32);
        const m1Payload = new Uint8Array(2 + 32);
        m1Payload[0] = 0x0a; // field 1, wire type 2
        m1Payload[1] = 32;
        m1Payload.set(nonce, 2);
        ws.send(hs.writeMessage(m1Payload));
        const m2 = await conn._nextInboxMessage();
        const payload2 = hs.readMessage(m2);
        if (looksLikeRVChallenge(payload2)) {
          throw errTransient("该账号是机密 VM（需要 RV 密钥认证），暂不支持");
        }
        ws.send(hs.writeMessage(EMPTY));
        const [tx, rx] = hs.split();
        conn._tx = tx;
        conn._rx = rx;
        conn._reassembler = new wire.Reassembler();
        conn._touch();
        conn._startPing();
        // Anything pipelined after m2 is transport data.
        const buffered = conn._inbox;
        conn._inbox = [];
        for (const msg of buffered) conn._onTransport(msg);
      })(),
      failure,
    ]);
  } catch (e) {
    conn._shutdown(e instanceof MuseError ? e : new HandshakeError(0, e));
    if (signal?.aborted) throw abortError(signal);
    if (e instanceof MuseError) throw e;
    throw new HandshakeError(0, e);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
  return conn;
}

function waitOpen(ws, conn) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      ws.removeEventListener?.("open", onOpen);
      ws.removeEventListener?.("error", onError);
      ws.removeEventListener?.("close", onClose);
    };
    const onOpen = () => { if (!settled) { settled = true; cleanup(); attach(); resolve(); } };
    const onError = (e) => {
      if (conn._rx) return; // post-handshake errors arrive via close
      if (!settled) { settled = true; cleanup(); reject(new HandshakeError(0, e instanceof Error ? e : undefined)); }
    };
    const onClose = () => {
      if (conn._rx) { conn._shutdown(errTransient("hatch: websocket closed")); return; }
      if (!settled) { settled = true; cleanup(); reject(new HandshakeError(0)); }
    };
    const attach = () => {
      // Permanent handlers after open.
      ws.addEventListener("close", () => conn._shutdown(errTransient("hatch: websocket closed")));
      ws.addEventListener("error", () => {
        if (!conn._rx) conn._shutdown(new HandshakeError(0));
      });
    };
    // Single message handler for the connection's whole life: handshake
    // messages go to the inbox, transport messages to the read loop.
    ws.addEventListener("message", (e) => conn._onMessage(e.data));
    if (ws.readyState === 1) { onOpen(); return; }
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}
