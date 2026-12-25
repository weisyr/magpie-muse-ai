// Hatch wire format, ported from GO/hatch/wire.go: minimal protobuf shapes
// for ServiceRequest/ServiceResponse/ServiceFrame plus NoiseTransportFrame
// chunking/reassembly. Field order and presence rules match Go exactly
// (e.g. empty body omitted, endBody always written, streamId always written).

import { randomBytes } from "node:crypto";
import { errBadRequest, errTransient } from "./errors.mjs";

export const Service = {
  Daemon: 0,
  Sentinel: 1,
  Vault: 2,
  Authd: 3,
};

export const MAX_CHUNK_PAYLOAD = 4 << 20;
export const SEND_CHUNK_PAYLOAD = 48 << 10;
export const MAX_CHUNKS = 256;
export const MAX_ASSEMBLY = 64 << 20;
const MAX_PENDING_ASSEMBLIES = 32;

// ---- minimal protobuf encoding

function varintBytes(v) { // v: BigInt >= 0
  const out = [];
  let x = v;
  do {
    let b = Number(x & 0x7fn);
    x >>= 7n;
    if (x) b |= 0x80;
    out.push(b);
  } while (x);
  return out;
}

class PBuf {
  constructor() { this.parts = []; }
  _push(bytes) { this.parts.push(bytes); return this; }
  varint(v) { return this._push(Uint8Array.from(varintBytes(BigInt(v)))); }
  tag(field, wire) { return this.varint(BigInt(field << 3 | wire)); }
  uint(field, v) { return this.tag(field, 0).varint(v); } // v: number|BigInt, uint64 semantics
  bytes(field, v) {
    const b = v instanceof Uint8Array ? v : new Uint8Array(v ?? []);
    return this.tag(field, 2).varint(BigInt(b.length))._push(b);
  }
  str(field, v) { return this.bytes(field, new TextEncoder().encode(v ?? "")); }
  boolean(field, v) { return this.uint(field, v ? 1n : 0n); }
  build() {
    const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of this.parts) { out.set(p, off); off += p.length; }
    return out;
  }
}

// Go uint64(v) for possibly-negative int64/int32 values: two's complement.
const u64 = (v) => BigInt.asUintN(64, typeof v === "bigint" ? v : BigInt(Math.trunc(v)));

// Parse into [{num, wire, v:BigInt, b:Uint8Array}]; mirrors Go parsePB,
// including accepting wire types 0/1/2/5 and rejecting the rest.
function parsePB(data) {
  const out = [];
  let rest = data instanceof Uint8Array ? data : new Uint8Array(data ?? []);
  const readUvarint = () => {
    let v = 0n, shift = 0n;
    for (let i = 0; i < rest.length && i < 10; i++) {
      const b = rest[i];
      if (i === 9 && b > 1) return null; // overflows uint64 (Go: n < 0)
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) { rest = rest.subarray(i + 1); return v; }
      shift += 7n;
    }
    return null;
  };
  while (rest.length > 0) {
    const tag = readUvarint();
    if (tag === null) throw errTransient("protobuf: bad tag");
    const f = { num: Number(tag >> 3n), wire: Number(tag & 7n), v: 0n, b: null };
    if (f.wire === 0) {
      const v = readUvarint();
      if (v === null) throw errTransient("protobuf: bad varint");
      f.v = v;
    } else if (f.wire === 1) {
      if (rest.length < 8) throw errTransient("protobuf: truncated fixed64");
      f.b = rest.subarray(0, 8); rest = rest.subarray(8);
    } else if (f.wire === 2) {
      const l = readUvarint();
      if (l === null || BigInt(rest.length) < l) throw errTransient("protobuf: truncated bytes");
      f.b = rest.subarray(0, Number(l)); rest = rest.subarray(Number(l));
    } else if (f.wire === 5) {
      if (rest.length < 4) throw errTransient("protobuf: truncated fixed32");
      f.b = rest.subarray(0, 4); rest = rest.subarray(4);
    } else {
      throw errTransient(`protobuf: unsupported wire type ${f.wire}`);
    }
    out.push(f);
  }
  return out;
}

const utf8 = (b) => new TextDecoder().decode(b ?? new Uint8Array(0));

// ---- application layer
// frame: { streamId, request?, response?, chunk?, chunkEnd, isChunk, reset? }
// appRequest: { verb, path, headers:[{key,value}], body, endBody }
// appResponse: { status, headers:[{key,value}], body, endBody }
// reset: { code, reason }

function encodeHeader(h) {
  return new PBuf().str(1, h.key).str(2, h.value).build();
}
function decodeHeader(b) {
  const h = { key: "", value: "" };
  let fs;
  try { fs = parsePB(b); } catch { return h; } // Go ignores the error
  for (const f of fs) {
    if (f.num === 1) h.key = utf8(f.b);
    else if (f.num === 2) h.value = utf8(f.b);
  }
  return h;
}

function encodeAppRequest(r) {
  const b = new PBuf().str(1, r.verb).str(2, r.path);
  for (const h of r.headers ?? []) b.bytes(3, encodeHeader(h));
  if (r.body && r.body.length > 0) b.bytes(4, r.body);
  return b.boolean(5, r.endBody).build();
}
function decodeAppRequest(b) {
  const r = { verb: "", path: "", headers: [], body: null, endBody: false };
  for (const f of parsePB(b)) {
    if (f.num === 1) r.verb = utf8(f.b);
    else if (f.num === 2) r.path = utf8(f.b);
    else if (f.num === 3) r.headers.push(decodeHeader(f.b));
    else if (f.num === 4) r.body = new Uint8Array(f.b);
    else if (f.num === 5) r.endBody = f.v !== 0n;
  }
  return r;
}

function encodeAppResponse(r) {
  const b = new PBuf().uint(1, u64(r.status ?? 0));
  for (const h of r.headers ?? []) b.bytes(2, encodeHeader(h));
  if (r.body && r.body.length > 0) b.bytes(3, r.body);
  return b.boolean(4, r.endBody).build();
}
function decodeAppResponse(b) {
  const r = { status: 0, headers: [], body: null, endBody: false };
  for (const f of parsePB(b)) {
    if (f.num === 1) r.status = Number(BigInt.asIntN(32, f.v)); // Go int(int32(f.v))
    else if (f.num === 2) r.headers.push(decodeHeader(f.b));
    else if (f.num === 3) r.body = new Uint8Array(f.b);
    else if (f.num === 4) r.endBody = f.v !== 0n;
  }
  return r;
}

function encodeFrame(f) {
  const b = new PBuf().uint(1, u64(f.streamId ?? 0));
  if (f.request) b.bytes(2, encodeAppRequest(f.request));
  else if (f.response) b.bytes(3, encodeAppResponse(f.response));
  else if (f.isChunk) b.bytes(4, new PBuf().bytes(1, f.chunk ?? new Uint8Array(0)).boolean(2, f.chunkEnd).build());
  else if (f.reset) b.bytes(5, new PBuf().uint(1, u64(f.reset.code ?? 0)).str(2, f.reset.reason).build());
  return b.build();
}

function decodeFrame(b) {
  const fr = {
    streamId: 0, request: null, response: null,
    chunk: null, chunkEnd: false, isChunk: false, reset: null,
  };
  for (const f of parsePB(b)) {
    if (f.num === 1) fr.streamId = Number(BigInt.asIntN(64, f.v));
    else if (f.num === 2) fr.request = decodeAppRequest(f.b);
    else if (f.num === 3) fr.response = decodeAppResponse(f.b);
    else if (f.num === 4) {
      fr.isChunk = true;
      for (const g of parsePB(f.b)) {
        if (g.num === 1) fr.chunk = new Uint8Array(g.b);
        else if (g.num === 2) fr.chunkEnd = g.v !== 0n;
      }
    } else if (f.num === 5) {
      fr.reset = { code: 0, reason: "" };
      let inner = [];
      try { inner = parsePB(f.b); } catch { /* Go ignores the error */ }
      for (const g of inner) {
        if (g.num === 1) fr.reset.code = Number(g.v);
        else if (g.num === 2) fr.reset.reason = utf8(g.b);
      }
    }
  }
  return fr;
}

// Client -> gateway: ServiceRequest { service=1, payload=2 }
export function encodeRequest(service, frame) {
  return new PBuf().uint(1, u64(service)).bytes(2, encodeFrame(frame)).build();
}
export function decodeRequest(bytes) {
  let service = 0;
  let payload = null;
  for (const f of parsePB(bytes)) {
    if (f.num === 1) service = Number(f.v);
    else if (f.num === 2) payload = f.b;
  }
  return { service, frame: decodeFrame(payload ?? new Uint8Array(0)) };
}

// Gateway -> client: ServiceResponse { payload=1 }
export function encodeResponse(frame) {
  return new PBuf().bytes(1, encodeFrame(frame)).build();
}
export function decodeResponse(bytes) {
  for (const f of parsePB(bytes)) {
    if (f.num === 1 && f.wire === 2) return decodeFrame(f.b);
  }
  throw errTransient("ServiceResponse without payload");
}

// ---- Noise transport chunking

// Frames data as NoiseTransportFrames {chunk_id=1, chunk_index=2,
// total_chunks=3, payload=4} of at most size payload bytes each. All chunks
// of one message share a random int64 chunk_id (Go randomInt64).
export function splitChunks(data, size) {
  if (!(data instanceof Uint8Array)) throw errBadRequest("invalid chunk data");
  if (!Number.isInteger(size) || size <= 0) throw errBadRequest("invalid chunk size");
  let total = Math.ceil(data.length / size);
  if (total === 0) total = 1;
  const idBytes = randomBytes(8);
  let id = 0n;
  for (let i = 7; i >= 0; i--) id = (id << 8n) | BigInt(idBytes[i]); // LE uint64
  const out = [];
  for (let i = 0; i < total; i++) {
    const part = data.subarray(Math.min(i * size, data.length), Math.min((i + 1) * size, data.length));
    out.push(new PBuf().uint(1, id).uint(2, BigInt(i)).uint(3, BigInt(total)).bytes(4, part).build());
  }
  return out;
}

// Joins chunked NoiseTransportFrames back into messages. feed() returns an
// array of completed messages (empty = still assembling); Go returns a
// single message or nil, and at most one can complete per feed.
export class Reassembler {
  constructor() {
    this._pending = new Map(); // id(BigInt as string key via Map<bigint>) -> {total, parts:Map, size}
    this._order = [];
    this._buffered = 0;
  }
  feed(raw) {
    const fs = parsePB(raw);
    let id = 0n, idx = 0, total = 1, payload = null;
    for (const f of fs) {
      if (f.num === 1) id = BigInt.asIntN(64, f.v);
      else if (f.num === 2) idx = Number(f.v);
      else if (f.num === 3) total = Number(f.v);
      else if (f.num === 4) payload = f.b;
    }
    if (total < 1 || total > MAX_CHUNKS || idx < 0 || idx >= total
        || (payload !== null && payload.length > MAX_CHUNK_PAYLOAD)) {
      throw errTransient("invalid noise chunk");
    }
    if (total === 1) return [payload === null ? new Uint8Array(0) : new Uint8Array(payload)];
    let a = this._pending.get(id);
    if (!a) {
      if (this._pending.size >= MAX_PENDING_ASSEMBLIES) this._remove(this._order[0]);
      a = { total, parts: new Map(), size: 0 };
      this._pending.set(id, a);
      this._order.push(id);
    }
    // Go duplicate check is a.parts[idx] != nil, and an empty payload stores
    // a nil slice -- so a duplicate of an empty chunk is not detected there.
    // Mirrored here: empty parts are stored as null.
    if (a.total !== total || (a.parts.has(idx) && a.parts.get(idx) !== null)) {
      this._remove(id);
      throw errTransient("inconsistent noise chunks");
    }
    const part = payload ?? new Uint8Array(0);
    if (part.length > MAX_ASSEMBLY - a.size || part.length > MAX_ASSEMBLY - this._buffered) {
      this._remove(id);
      throw errTransient("noise message buffer too large");
    }
    a.parts.set(idx, part.length ? new Uint8Array(part) : null);
    a.size += part.length;
    this._buffered += part.length;
    if (a.parts.size < total) return [];
    this._remove(id);
    const out = new Uint8Array(a.size);
    let off = 0;
    for (let i = 0; i < total; i++) {
      const p = a.parts.get(i);
      if (p) { out.set(p, off); off += p.length; }
    }
    return [out];
  }
  _remove(id) {
    const a = this._pending.get(id);
    if (a) this._buffered -= a.size;
    this._pending.delete(id);
    const i = this._order.indexOf(id);
    if (i >= 0) this._order.splice(i, 1);
  }
}
