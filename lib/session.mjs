// Session cookie handling and /api/session renewal.
// Ported from muse/session.go and muse/upstream_errors.go (classifyHTTPError).
// Cookie jars are plain objects {name: value}; expiries are {name: unixMs}
// (Go stores unix seconds; the plugin contract uses milliseconds).
// Error messages are fixed strings and never include upstream bodies.

import { Kind, MuseError } from "./errors.mjs";

export const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
export const DEFAULT_SITE = "https://muse.ai";

// Go: RequiredCookies / KnownCookies. Only hatch_sess is mandatory; hatch_gw
// and hatch_vml are not issued to every session any more.
export const REQUIRED_COOKIES = ["hatch_sess"];
export const KNOWN_COOKIES = ["hatch_sess", "hatch_native_auth_device", "hatch_gw", "hatch_vml"];

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(m) && Number(m[1]) === 127 && m.slice(1).every((p) => Number(p) <= 255);
}

// normalizeSite validates a site origin. style "login" uses login/siteURL
// messages; style "endpoint" uses muse/types.go validateEndpoint messages.
// Returns the origin without a trailing slash.
export function normalizeSite(raw, style = "endpoint") {
  const loginStyle = style === "login";
  const invalid = () =>
    new MuseError(Kind.BadRequest, loginStyle ? "登录站点地址无效" : "invalid protocol endpoint", {
      code: "invalid_site",
    });
  if (raw === undefined || raw === null || raw === "") raw = DEFAULT_SITE;
  if (typeof raw !== "string") throw invalid();
  let url;
  try {
    url = new URL(raw.replace(/\/+$/, ""));
  } catch {
    throw invalid();
  }
  if (url.username || url.password || url.search || url.hash || !url.hostname) throw invalid();
  if (url.pathname !== "" && url.pathname !== "/") {
    if (loginStyle) throw invalid();
    throw new MuseError(Kind.BadRequest, "site URL must be an origin", { code: "invalid_site" });
  }
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url.origin;
  if (loginStyle) {
    // Go login/siteURL: a non-http(s) scheme is "invalid", plain http to a
    // non-loopback host must use HTTPS.
    if (url.protocol !== "http:") throw invalid();
    throw new MuseError(Kind.BadRequest, "登录站点必须使用 HTTPS", { code: "invalid_site" });
  }
  throw new MuseError(Kind.BadRequest, "protocol endpoints require TLS except on loopback", {
    code: "invalid_site",
  });
}

// Go: MissingCookies.
export function missingCookies(cookies) {
  const jar = isPlainObject(cookies) ? cookies : {};
  return REQUIRED_COOKIES.filter((name) => !jar[name]);
}

// Go: CookieHeader (parts sorted as whole "name=value" strings).
export function cookieHeader(cookies) {
  if (!isPlainObject(cookies)) return "";
  const parts = [];
  for (const [name, value] of Object.entries(cookies)) {
    if (value !== "" && value !== undefined && value !== null) parts.push(`${name}=${value}`);
  }
  parts.sort();
  return parts.join("; ");
}

function cookiesFromValue(value) {
  if (typeof value === "string") return parseCookies(value);
  if (Array.isArray(value)) {
    const out = {};
    for (const item of value) {
      if (isPlainObject(item) && typeof item.name === "string" && item.name !== "" && typeof item.value === "string") {
        out[item.name] = item.value;
      }
    }
    return out;
  }
  if (isPlainObject(value)) {
    if ("cookies" in value) return cookiesFromValue(value.cookies);
    const out = {};
    for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
    return out;
  }
  return {};
}

// Go: ParseCookies. Accepts "a=1; b=2", a JSON object (optionally wrapped in
// {"cookies": ...}), a JSON cookie array (EditThisCookie / DevTools export),
// a leading "Cookie:" prefix, or tab-separated DevTools rows, one per line.
export function parseCookies(text) {
  if (typeof text !== "string") return cookiesFromValue(text);
  text = text.trim();
  if (text === "") return {};
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return cookiesFromValue(JSON.parse(text));
    } catch {
      // Go falls through to text parsing when JSON decoding fails.
    }
  }
  text = text.replace(/^cookie:\s*/i, "");
  const out = {};
  for (const rawPart of text.split(/[;\n]/)) {
    const part = rawPart.trim();
    if (part === "") continue;
    // Tab separated rows copied from the DevTools cookie table.
    const fields = part.split("\t");
    if (fields.length >= 2 && !fields[0].includes("=")) {
      const name = fields[0].trim();
      if (name !== "") out[name] = fields[1].trim();
      continue;
    }
    const at = part.indexOf("=");
    if (at > 0) {
      const name = part.slice(0, at).trim();
      if (name !== "") out[name] = part.slice(at + 1).trim();
    }
  }
  return out;
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// Parse one Set-Cookie line. Returns null for lines Go's net/http would drop.
// maxAge is in seconds (null when absent/invalid); expiresMs is unix ms.
export function parseSetCookie(line) {
  if (typeof line !== "string") return null;
  const segments = line.split(";");
  const pair = segments[0];
  const at = pair.indexOf("=");
  if (at <= 0) return null;
  const name = pair.slice(0, at).trim();
  if (!COOKIE_NAME.test(name)) return null;
  let value = pair.slice(at + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  const attrs = {};
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf("=");
    if (eq === -1) {
      const key = segment.trim().toLowerCase();
      if (key) attrs[key] = true;
    } else {
      const key = segment.slice(0, eq).trim().toLowerCase();
      if (key) attrs[key] = segment.slice(eq + 1).trim();
    }
  }
  let maxAge = null;
  if (typeof attrs["max-age"] === "string" && /^-?\d+$/.test(attrs["max-age"])) {
    maxAge = Number(attrs["max-age"]);
  }
  let expiresMs = null;
  if (typeof attrs.expires === "string") {
    const t = Date.parse(attrs.expires);
    if (Number.isFinite(t)) expiresMs = t;
  }
  return {
    name,
    value,
    attrs,
    maxAge,
    expiresMs,
    domain: typeof attrs.domain === "string" ? attrs.domain.replace(/^\./, "").toLowerCase() : "",
    path: typeof attrs.path === "string" && attrs.path.startsWith("/") ? attrs.path : "",
    secure: "secure" in attrs,
    httpOnly: "httponly" in attrs,
  };
}

// Extract raw Set-Cookie lines from a Headers instance (or a look-alike).
export function setCookieLines(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) return headers.filter((h) => typeof h === "string");
  if (typeof headers.getSetCookie === "function") {
    try {
      const lines = headers.getSetCookie();
      if (Array.isArray(lines) && lines.length) return lines;
    } catch {
      // fall through to the combined header
    }
  }
  let combined = null;
  if (typeof headers.get === "function") combined = headers.get("set-cookie");
  else if (isPlainObject(headers)) combined = headers["set-cookie"] ?? headers["Set-Cookie"] ?? null;
  if (Array.isArray(combined)) return combined;
  if (typeof combined !== "string" || combined === "") return [];
  // Combined headers join cookies with ", " but Expires dates contain commas;
  // split only where a new "name=" pair starts after a comma.
  return combined.split(/,\s*(?=[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/);
}

// Go: mergeSetCookies, merging in place into jar/expires. Two deliberate
// deviations, both towards real cookie-jar semantics: Max-Age<=0 or a past
// Expires deletes the cookie (Go's session merge skips MaxAge<0 and keeps the
// stale value), and a re-issued cookie with no expiry attribute clears any
// recorded expiry (it is a session cookie now). An empty value without a
// deletion attribute keeps the old value, as in Go.
export function mergeSetCookies(headers, jar, expires, nowMs = Date.now()) {
  const target = isPlainObject(jar) ? jar : {};
  const exp = isPlainObject(expires) ? expires : {};
  for (const line of setCookieLines(headers)) {
    const cookie = parseSetCookie(line);
    if (!cookie) continue;
    const { name, value, maxAge, expiresMs } = cookie;
    if ((maxAge !== null && maxAge <= 0) || (maxAge === null && expiresMs !== null && expiresMs <= nowMs)) {
      delete target[name];
      delete exp[name];
      continue;
    }
    if (value !== "") {
      target[name] = value;
      if (maxAge !== null && maxAge > 0) exp[name] = nowMs + maxAge * 1000;
      else if (expiresMs !== null) exp[name] = expiresMs;
      else delete exp[name];
    } else if (maxAge !== null && maxAge > 0) {
      exp[name] = nowMs + maxAge * 1000;
    } else if (expiresMs !== null) {
      exp[name] = expiresMs;
    }
  }
  return target;
}

// Go: classifyHTTPError's Retry-After handling (seconds or HTTP date,
// clamped to 24h). Returns milliseconds.
export function retryAfterMsFromHeaders(headers, nowMs = Date.now()) {
  let raw = null;
  if (headers && typeof headers.get === "function") raw = headers.get("retry-after");
  else if (isPlainObject(headers)) raw = headers["retry-after"] ?? headers["Retry-After"] ?? null;
  if (typeof raw !== "string") return 0;
  raw = raw.trim();
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (seconds > 0) return Math.min(seconds, 24 * 60 * 60) * 1000;
    return 0;
  }
  const deadline = Date.parse(raw);
  if (Number.isFinite(deadline)) return Math.min(Math.max(deadline - nowMs, 0), 24 * 60 * 60 * 1000);
  return 0;
}

const TIMEOUT = Symbol("request-timeout");

// fetch with a per-request deadline linked to an optional outer signal.
// Rejects with the TIMEOUT symbol when only the deadline fires; an outer
// abort rejects with the signal's reason.
export async function fetchWithTimeout(fetchImpl, url, init, { signal, timeoutMs } = {}) {
  if (!timeoutMs || timeoutMs <= 0) return fetchImpl(url, { ...init, signal });
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut && !(signal && signal.aborted)) throw TIMEOUT;
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}
export const isRequestTimeout = (err) => err === TIMEOUT;

export function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function sessionHeaders(site, jar) {
  // Go: setHeaders.
  const headers = {
    "User-Agent": DEFAULT_UA,
    Accept: "application/json",
    Origin: site,
    Referer: `${site}/thread/new`,
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
  };
  const cookie = cookieHeader(jar);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function readJsonBody(resp) {
  // Go decodes only when Content-Type mentions JSON; also accept a missing
  // Content-Type so injected fetch mocks returning bare JSON still work.
  const type = resp.headers?.get?.("content-type") || "";
  let text = "";
  try {
    text = await resp.text();
  } catch {
    return {};
  }
  if (type && !type.toLowerCase().includes("json")) return {};
  if (!text || text.length > 2 * 1024 * 1024) return {};
  try {
    const data = JSON.parse(text);
    return isPlainObject(data) ? data : {};
  } catch {
    return {};
  }
}

const isRedirectStatus = (n) => n === 301 || n === 302 || n === 303 || n === 307 || n === 308;

// Go: RenewSession. GET /api/session (rotating cookies through Set-Cookie),
// optionally wake the VM and poll until RUNNING (2s interval, 20s budget).
// Returns {ok, status, vmId, vmState, wakeHttp, endpoint, cookies,
// cookieExpires, rotated}. Thrown MuseErrors carry .session/.cookies/
// .cookieExpires snapshots so callers can persist a rotation that arrived
// with a refusal. Extra options: cookieExpires (carried forward),
// requestTimeoutMs (Go client timeout 20s), pollIntervalMs, wakeTimeoutMs.
export async function renewSession({
  site,
  cookies,
  cookieExpires,
  fetchImpl = globalThis.fetch,
  signal,
  wake = false,
  requestTimeoutMs = 20_000,
  pollIntervalMs = 2_000,
  wakeTimeoutMs = 20_000,
} = {}) {
  const origin = normalizeSite(site, "endpoint");
  const input = isPlainObject(cookies) ? { ...cookies } : {};
  const jar = { ...input };
  const expires = isPlainObject(cookieExpires) ? { ...cookieExpires } : {};
  const info = { ok: false, status: "", vmId: "", vmState: "", wakeHttp: 0 };

  const snapshot = () => ({
    ...info,
    endpoint: origin,
    cookies: { ...jar },
    cookieExpires: { ...expires },
    rotated:
      Object.keys(jar).length !== Object.keys(input).length ||
      Object.entries(jar).some(([k, v]) => input[k] !== v),
  });
  const fail = (kind, message, opts = {}) => {
    const err = new MuseError(kind, message, opts);
    err.session = snapshot();
    err.cookies = err.session.cookies;
    err.cookieExpires = err.session.cookieExpires;
    return err;
  };

  let lastHeaders = null;
  const get = async () => {
    let url = `${origin}/api/session`;
    for (let hop = 0; ; hop++) {
      const resp = await fetchWithTimeout(
        fetchImpl,
        url,
        { method: "GET", headers: sessionHeaders(origin, jar), redirect: "manual" },
        { signal, timeoutMs: requestTimeoutMs },
      );
      lastHeaders = resp.headers;
      mergeSetCookies(resp.headers, jar, expires);
      const location = resp.headers?.get?.("location");
      if (isRedirectStatus(resp.status) && location && hop < 10) {
        // Go's client follows redirects; only follow same-origin here so the
        // session cookies are never replayed to another origin.
        let next;
        try {
          next = new URL(location, url);
        } catch {
          next = null;
        }
        if (next && next.origin === origin) {
          try { await resp.text(); } catch { /* drain */ }
          url = next.toString();
          continue;
        }
      }
      const body = await readJsonBody(resp);
      return { body, status: resp.status };
    }
  };

  let body, code;
  try {
    ({ body, status: code } = await get());
  } catch (err) {
    if (signal && signal.aborted) throw err;
    throw fail(Kind.Transient, "/api/session 网络请求失败", { code: "network_error" });
  }
  if (code === 401) {
    throw fail(Kind.Auth, "会话已失效 (/api/session HTTP 401)，请重新导入 Cookie", {
      code: "session_rejected",
      httpStatus: 401,
    });
  }
  if (code === 429) {
    // Go passes a fixed body to classifyHTTPError here, so a 429 from
    // /api/session is always rate_limit, never quota.
    throw fail(Kind.RateLimit, "/api/session HTTP 429", {
      code: "rate_limited",
      httpStatus: 429,
      retryAfterMs: retryAfterMsFromHeaders(lastHeaders),
    });
  }
  if (code === 403) {
    throw fail(
      Kind.Transient,
      "/api/session HTTP 403：访问被拒绝，检查出口 IP/地区，不能据此判定 Cookie 失效",
      { code: "upstream_error", httpStatus: 403 },
    );
  }
  if (code !== 200) {
    throw fail(Kind.Transient, `/api/session HTTP ${code}`, { code: "upstream_error", httpStatus: code });
  }

  info.status = typeof body.status === "string" ? body.status : "";
  info.vmId = typeof body.vm_id === "string" ? body.vm_id : "";
  info.vmState = typeof body.vm_state === "string" ? body.vm_state : "";
  info.ok = info.status === "assigned";
  if (!info.ok) {
    if (info.status === "" || info.status === "unauthenticated" || info.status === "anonymous") {
      throw fail(Kind.Auth, `会话未登录 (/api/session status=${JSON.stringify(info.status)})`, {
        code: "session_not_authenticated",
        httpStatus: code,
      });
    }
    return snapshot();
  }
  if (!wake || info.vmId === "" || info.vmState === "RUNNING" || info.vmState === "DISABLED") {
    return snapshot();
  }

  const payload = JSON.stringify({
    vm_id: info.vmId,
    retry_count: 0,
    connect_attempt_id: globalThis.crypto?.randomUUID?.() || fallbackUuid(),
  });
  try {
    const resp = await fetchWithTimeout(
      fetchImpl,
      `${origin}/api/hatch/vm/wake`,
      {
        method: "POST",
        headers: { ...sessionHeaders(origin, jar), "Content-Type": "application/json" },
        body: payload,
        redirect: "manual",
      },
      { signal, timeoutMs: requestTimeoutMs },
    );
    info.wakeHttp = resp.status;
    mergeSetCookies(resp.headers, jar, expires);
    try { await resp.text(); } catch { /* drain */ }
  } catch {
    // The wake answer itself says little (403 for an already running VM);
    // trust the state the session endpoint reports. Go swallows this error.
    if (signal && signal.aborted) throw signal.reason;
  }
  const deadline = Date.now() + wakeTimeoutMs;
  while (Date.now() < deadline) {
    await sleepAbortable(pollIntervalMs, signal);
    try {
      const polled = await get();
      if (polled.status === 200 && typeof polled.body.vm_state === "string" && polled.body.vm_state !== "") {
        info.vmState = polled.body.vm_state;
        if (info.vmState === "RUNNING") break;
      }
    } catch {
      if (signal && signal.aborted) throw signal.reason;
      // Poll failures are ignored, as in Go.
    }
  }
  return snapshot();
}

function fallbackUuid() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
