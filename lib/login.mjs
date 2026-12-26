// Password / email-OTP / cookie login for existing Muse accounts.
// Ported from login/login.go (Login, confirmOTP, finishLogin, request,
// navigate, allowed, checkGate, checkIdentity, recordingJar) and
// login/password.go (confirmPassword). Password encryption itself lives in
// ./password.mjs (readPasswordEncryption / encryptPassword); it is loaded
// lazily so OTP and cookie login work even if that module is unavailable,
// and tests may inject encryptPasswordImpl / readPasswordEncryptionImpl.
//
// Errors are MuseError with stage/code/httpStatus and the fixed messages of
// Go's login.Error.Error(). Messages never include upstream bodies, URLs,
// passwords, OTP codes, or cookies. Go's login.Error has no Kind; the kind
// mapping below is the plugin-side classification.

import { Kind, MuseError } from "./errors.mjs";
import {
  DEFAULT_SITE,
  DEFAULT_UA,
  cookieHeader,
  fetchWithTimeout,
  isLoopbackHost,
  mergeSetCookies,
  missingCookies,
  normalizeSite,
  parseCookies,
  parseSetCookie,
  retryAfterMsFromHeaders,
  setCookieLines,
} from "./session.mjs";

const BUILD_ID = "csrf-pool-1";
const MAX_RESPONSE = 2 << 20;
const VALID_OTP = /^[0-9]{4,16}$/;

export const MANUAL_INTERVENTION_MESSAGE = "需要在浏览器中完成账号验证或设置后重试";

// Go: NormalizeEmail. Trims, validates a bare addr-spec, lowercases.
export function normalizeEmail(raw) {
  const fail = () => new MuseError(Kind.BadRequest, "邮箱地址格式无效", { code: "invalid_email" });
  if (typeof raw !== "string") throw fail();
  const email = raw.trim();
  if (
    email.length === 0 ||
    email.length > 254 ||
    /[\r\n\t ]/.test(email) ||
    email.split("@").length !== 2
  ) {
    throw fail();
  }
  const [local, domain] = email.split("@");
  // Dot-atom local part (Go mail.ParseAddress also rejects display names,
  // quoted strings that do not round-trip, and empty atoms).
  const atom = "[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+";
  if (!new RegExp(`^${atom}(\\.${atom})*$`).test(local) || local.length > 64) throw fail();
  if (domain.startsWith("[") && domain.endsWith("]")) {
    if (!/^\[\d{1,3}(\.\d{1,3}){3}\]$/.test(domain)) throw fail();
  } else {
    const label = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
    if (!new RegExp(`^${label}(\\.${label})*$`).test(domain)) throw fail();
  }
  return email.toLowerCase();
}

function kindForCode(code, httpStatus) {
  switch (code) {
    case "manual_intervention":
    case "identity_mismatch":
    case "session_not_authenticated":
    case "missing_session_cookie":
    case "password_unavailable":
    case "hatch_admission_invalidated":
      return Kind.Auth;
    case "invalid_otp":
      return Kind.BadRequest;
    case "upstream_error":
      if (httpStatus === 401) return Kind.Auth;
      if (httpStatus === 429) return Kind.RateLimit;
      if (httpStatus === 400 || httpStatus === 413 || httpStatus === 422) return Kind.BadRequest;
      return Kind.Transient;
    default:
      return Kind.Transient;
  }
}

// Upstream error identifiers are shown to the user only after this narrow
// allowlist. Never echo an upstream body, message, or credential.
const safeUpstreamToken = (value) => {
  if (typeof value !== "string") return "";
  const v = value.trim();
  return /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : "";
};

function upstreamTokenOf(data) {
  for (const key of ["type", "code", "error_code", "error"]) {
    const value = safeUpstreamToken(stringValue(data, key));
    if (value) return value;
  }
  return "";
}

// Go: login.Error.Error() message selection.
function loginMessage(stage, code, httpStatus, detail, upstreamType = "", upstreamReason = "") {
  if (code === "manual_intervention") {
    const safe = typeof detail === "string" ? detail.replace(/[^A-Za-z0-9_.:@/=\-]/g, "").slice(0, 700) : "";
    return safe ? `${MANUAL_INTERVENTION_MESSAGE}（${safe}）` : MANUAL_INTERVENTION_MESSAGE;
  }
  if (code === "password_unavailable") return "此账号当前未开放密码登录，请使用邮箱验证码";
  if (code === "password_state_unrecognized") return "登录服务返回了未识别的账号状态，未提交密码";
  if (code === "hatch_admission_invalidated" || upstreamType === "hatchAdmissionInvalidated") {
    if (upstreamReason === "activation") {
      return "该账号尚未通过 Muse 激活/准入检查（需先在浏览器登录 muse.ai 完成年龄验证，或账号所在地区受限/在等候名单）";
    }
    if (upstreamReason === "entitlement") return "该账号当前没有 Muse 使用资格，请在浏览器登录 muse.ai 查看账号状态";
    if (upstreamReason === "session") return "Muse 登录校验未通过（会话失效），请重试";
    return "该账号当前未通过 Muse 准入检查（可能需要先在浏览器完成验证）";
  }
  const known = {
    invalidPassword: "邮箱或密码不正确",
    invalid_password: "邮箱或密码不正确",
    weakPassword: "密码强度不符合 Muse 要求",
    pendingConfirmation: "该账号登录还需要额外确认，请在浏览器完成验证后重试，或改用 Cookie 登录",
    additionalVerificationRequired: "该账号需要额外验证，请在浏览器完成验证后重试，或改用 Cookie 登录",
    confirmationFailed: "该账号需要额外验证，请在浏览器完成验证后重试，或改用 Cookie 登录",
    contactPointIsTwoFactorMethod: "该账号启用了两步验证，请在 Muse 网页完成验证或关闭两步验证后再试，或改用 Cookie 登录",
    twoFactorRequired: "该账号启用了两步验证，请在 Muse 网页完成验证或关闭两步验证后再试，或改用 Cookie 登录",
    twoFactorMethodUnsupported: "该账号的两步验证方式暂不支持，请在 Muse 网页处理后改用 Cookie 登录",
    tooManyAttempts: "登录尝试次数过多，请稍后再试",
    regionNotSupported: "该账号所在地区不受 Muse 支持",
    authFlowExpired: "登录流程已过期，请重试",
    session_invalid: "登录流程已过期，请重试",
  };
  if (upstreamType && known[upstreamType]) return known[upstreamType];
  if (upstreamType) return `登录步骤 ${stage} 失败 (HTTP ${httpStatus || 400}, ${upstreamType})`;
  if (httpStatus) return `登录步骤 ${stage} 失败 (HTTP ${httpStatus})`;
  return `登录步骤 ${stage} 失败: ${code}`;
}

function failure(stage, code, opts = {}) {
  const httpStatus = opts.httpStatus ?? 0;
  const upstreamType = safeUpstreamToken(opts.upstreamType || "");
  const upstreamReason = safeUpstreamToken(opts.upstreamReason || "");
  const err = new MuseError(
    kindForCode(code, httpStatus),
    loginMessage(stage, code, httpStatus, opts.detail, upstreamType, upstreamReason),
    {
    stage,
    code,
    httpStatus,
    retryAfterMs: opts.retryAfterMs ?? 0,
    },
  );
  if (upstreamType) err.upstreamType = upstreamType;
  if (upstreamReason) err.upstreamReason = upstreamReason;
  return err;
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const stringValue = (data, key) => (isPlainObject(data) && typeof data[key] === "string" ? data[key] : "");
const isRedirect = (n) => n === 301 || n === 302 || n === 303 || n === 307 || n === 308;
const sameOrigin = (a, b) => a.origin === b.origin;

// Minimal RFC 6265 cookie jar with domain/path/secure/expiry scoping,
// standing in for Go's cookiejar + recordingJar. Loopback http is treated
// as a secure context so Secure cookies work against local test servers.
class CookieJar {
  constructor() {
    this.entries = new Map(); // host|path|name -> entry
    this.seq = 0;
  }

  setFromHeaders(headers, requestUrl, nowMs = Date.now()) {
    for (const line of setCookieLines(headers)) {
      const cookie = parseSetCookie(line);
      if (!cookie) continue;
      const requestHost = requestUrl.hostname.toLowerCase();
      let host = requestHost;
      let hostOnly = true;
      if (cookie.domain) {
        if (requestHost !== cookie.domain && !requestHost.endsWith(`.${cookie.domain}`)) continue;
        host = cookie.domain;
        hostOnly = false;
      }
      const path = cookie.path || defaultCookiePath(requestUrl.pathname);
      const key = `${host}|${path}|${cookie.name}`;
      let expiresMs = null;
      if (cookie.maxAge !== null) {
        if (cookie.maxAge <= 0) {
          this.entries.delete(key);
          continue;
        }
        expiresMs = nowMs + cookie.maxAge * 1000;
      } else if (cookie.expiresMs !== null) {
        if (cookie.expiresMs <= nowMs) {
          this.entries.delete(key);
          continue;
        }
        expiresMs = cookie.expiresMs;
      }
      // seq must advance on every Set-Cookie, including updates to an
      // existing entry: cookiesFor() dedups same-name cookies across
      // scopes by highest seq, so keeping the original seq on update
      // let a stale scope (e.g. .muse.ai) shadow the freshly rotated
      // host-only value, breaking CSRF cookie/token pairing.
      this.entries.set(key, {
        name: cookie.name,
        value: cookie.value,
        host,
        hostOnly,
        path,
        secure: cookie.secure,
        expiresMs,
        seq: this.seq++,
      });
    }
  }

  cookiesFor(url, nowMs = Date.now()) {
    const host = url.hostname.toLowerCase();
    const secureContext = url.protocol === "https:" || isLoopbackHost(host);
    const out = [];
    for (const [key, entry] of this.entries) {
      if (entry.expiresMs !== null && entry.expiresMs <= nowMs) {
        this.entries.delete(key);
        continue;
      }
      const domainOk = entry.hostOnly
        ? host === entry.host
        : host === entry.host || host.endsWith(`.${entry.host}`);
      if (!domainOk) continue;
      if (entry.secure && !secureContext) continue;
      if (!pathMatches(entry.path, url.pathname)) continue;
      out.push(entry);
    }
    // Same-name cookies can exist host-only and for .muse.ai (restart
    // clears and re-issues both scopes); simple-map clients keep only the
    // latest value, and sending duplicates can confuse CSRF/device checks.
    const byName = new Map();
    for (const entry of out) {
      const prev = byName.get(entry.name);
      if (!prev || entry.seq >= prev.seq) byName.set(entry.name, entry);
    }
    const deduped = [...byName.values()];
    // Go cookiejar order: longer paths first, then earlier creation.
    deduped.sort((a, b) => b.path.length - a.path.length || a.seq - b.seq);
    return deduped;
  }

  headerFor(url) {
    return this.cookiesFor(url)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  // Go: recordingJar.snapshot — only cookies applicable to the given URL.
  snapshot(url) {
    const cookies = {};
    const cookieExpires = {};
    for (const entry of this.cookiesFor(url)) {
      cookies[entry.name] = entry.value;
      if (entry.expiresMs !== null && entry.expiresMs > 0) cookieExpires[entry.name] = entry.expiresMs;
      else delete cookieExpires[entry.name];
    }
    return { cookies, cookieExpires };
  }
}

function defaultCookiePath(pathname) {
  if (!pathname || !pathname.startsWith("/")) return "/";
  const at = pathname.lastIndexOf("/");
  return at <= 0 ? "/" : pathname.slice(0, at);
}

function pathMatches(cookiePath, requestPath) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

let passwordModulePromise = null;
function loadPasswordModule() {
  if (!passwordModulePromise) passwordModulePromise = import("./password.mjs");
  return passwordModulePromise;
}


// hatch_native_auth_csrf cookie is "token.signature" form. Real browser
// evidence (2026-12-19, send-otp 201): X-Hatch-Csrf-Token carries only
// the portion BEFORE the first '.', while the Cookie header carries the
// whole value. Sending the whole cookie (v0.2.23) or body csrf_token
// (earlier) both csrfFailed. Keep the prefix byte-exact (no decoding).
function csrfCookieValue(raw) {
  let v = typeof raw === "string" ? raw.trim().replace(/^"|"$/g, "") : "";
  if (v.startsWith("{")) {
    try {
      const o = JSON.parse(v);
      if (isPlainObject(o)) v = stringValue(o, "csrf_token") || stringValue(o, "csrfToken") || stringValue(o, "token") || stringValue(o, "value") || v;
    } catch { /* keep raw */ }
  }
  const dot = v.indexOf(".");
  return dot > 0 ? v.slice(0, dot) : v;
}

// Body/header csrf_token may itself be token.signature form (v0.2.25
// hypothesis: device showed hatch_native_auth_csrf cookie EMPTY while
// body:restart token was sent whole and csrfFailed; browser header is
// the prefix). Apply the same prefix split to every token source.
function csrfTokenPrefix(raw) {
  return csrfCookieValue(raw);
}
function csrfFullValue(raw) {
  const v = typeof raw === "string" ? raw.trim().replace(/^"|"$/g, "") : "";
  return v.includes(".") ? v : "";
}

class LoginSession {
  constructor({ base, fetchImpl, signal, onStage, email, requestTimeoutMs, variant = "knock" }) {
    // Two coherent upstream sequences exist in public clients; the plugin
    // used to mix them (home GET + restart {resume:false} from
    // muse-protocol, then native/start from MuseKnock) and send-otp kept
    // failing csrfFailed on device. "knock" = MuseKnock postWeb sequence
    // verbatim (no home GET, restart {}, start when flow_state=new,
    // simple name->value cookie map). "protocol" = muse-protocol sequence
    // (home GET for initial cookies, restart {resume:false}, send-otp
    // directly). login() tries knock first and falls back to protocol on
    // a send-otp csrfFailed.
    this.variant = variant;
    this.csrfSource = "";
    this.flowState = "";
    this.simpleCookies = new Map();
    this.base = base; // URL
    this.fetchImpl = fetchImpl;
    this.signal = signal;
    this.onStage = onStage;
    this.email = email;
    this.requestTimeoutMs = requestTimeoutMs;
    this.jar = new CookieJar();
    this.csrf = "";
    this.csrfFull = "";
    this.requestCsrfState = "none";
    this.handoffState = "not_run";
    // Non-empty hatch_native_auth_csrf values seen so far, newest last.
    this.csrfCookiePool = [];
    this.phase = "";
    this.waterfall = globalThis.crypto?.randomUUID?.() || fallbackUuid();
  }

  stage(phase) {
    this.phase = phase;
    if (this.onStage) {
      try {
        this.onStage(phase);
      } catch {
        // A progress callback must not break the login itself.
      }
    }
  }

  manual(detail) {
    const at = this.phase || "initializing";
    this.stage("manual_intervention");
    return failure(at, "manual_intervention", { detail: detail || `stage=${at}` });
  }

  // Go: allowed(). Same origin always; cross-origin only for the real
  // muse.ai site and only to the known auth handoff hosts/paths.
  allowed(url) {
    if (url.username || url.password || url.hash) return false;
    if (sameOrigin(this.base, url)) return true;
    if (this.base.origin !== DEFAULT_SITE || url.protocol !== "https:" || url.port !== "") return false;
    switch (url.hostname) {
      case "auth.muse.ai":
        return true;
      case "auth.meta.com":
        return (
          url.pathname === "/hatch/session/bootstrap/" ||
          url.pathname === "/aymh/redirect-cycle/" ||
          url.pathname === "/oidc" ||
          url.pathname.startsWith("/oidc/")
        );
      case "www.facebook.com":
      case "www.instagram.com":
        return url.pathname === "/aymh/redirect-cycle/";
      default:
        return false;
    }
  }

  async request(target, payload, csrf) {
    return this.requestMethod(payload === null || payload === undefined ? "GET" : "POST", target, payload, csrf);
  }

  // Go: requestMethod(). Redirects are never followed here; navigate()
  // follows GET redirects explicitly and POST redirects surface to
  // requireSuccess() as manual intervention (never replayed).
  async requestMethod(method, target, payload, csrf) {
    if (this.signal?.aborted) throw this.signal.reason;
    let url;
    try {
      url = new URL(target, `${this.base.origin}/`);
    } catch {
      throw failure(this.phase, "invalid_target");
    }
    if (!this.allowed(url)) throw this.manual();

    const isForm = payload instanceof URLSearchParams;
    let body;
    if (payload !== null && payload !== undefined) {
      if (isForm) body = payload.toString();
      else if (typeof payload === "string") body = payload;
      else {
        try {
          body = JSON.stringify(payload);
        } catch {
          throw failure(this.phase, "invalid_payload");
        }
      }
    }

    // Same-origin POST headers match MuseKnock postWeb exactly; extra
    // fingerprint headers (Accept-Language/Cache-Control/Sec-CH-UA) the
    // plugin used to add are not sent by any working public client.
    const headers = {
      "User-Agent": DEFAULT_UA,
      Accept: "application/json, text/html;q=0.9, */*;q=0.8",
      Referer: `${this.base.origin}/`,
    };
    if (sameOrigin(this.base, url)) {
      headers["Sec-Fetch-Site"] = "same-origin";
      headers["Sec-Fetch-Mode"] = "cors";
      headers["Sec-Fetch-Dest"] = "empty";
      if (method === "POST") {
        headers["X-Hatch-Waterfall-Id"] = this.waterfall;
        // Real browser send-otp carries this entry-point header.
        headers["X-Hatch-Caa-Reg-Entry-Point"] = "login_home";
      }
    } else {
      headers["Sec-Fetch-Site"] = "cross-site";
      headers["Sec-Fetch-Mode"] = "navigate";
      headers["Sec-Fetch-Dest"] = "document";
    }
    if (method === "GET" && !url.pathname.startsWith("/api/")) {
      headers.Accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
      headers["Sec-Fetch-Mode"] = "navigate";
      headers["Sec-Fetch-Dest"] = "document";
      headers["Sec-Fetch-User"] = "?1";
      headers["Upgrade-Insecure-Requests"] = "1";
      // auth.muse.ai's AYMH handoff rejects a Chrome User-Agent that
      // arrives without matching Client Hints (HTTP 400, verified in
      // Bun on 2026-12-26), which skips the cross-app handoff cookies
      // restart expects. A real browser sends these on document GETs;
      // API posts stay unchanged.
      const chrome = /Chrome\/(\d+)/.exec(DEFAULT_UA)?.[1] || "141";
      headers["Sec-CH-UA"] = `"Google Chrome";v="${chrome}", "Chromium";v="${chrome}", "Not_A Brand";v="24"`;
      headers["Sec-CH-UA-Mobile"] = "?0";
      headers["Sec-CH-UA-Platform"] = '"macOS"';
      headers["Accept-Language"] = "en-US,en;q=0.9";
      if (this.phase === "initializing" && url.pathname === "/") headers["Sec-Fetch-Site"] = "none";
    }
    if (method === "POST") {
      headers.Origin = this.base.origin;
      if (isForm) headers["Content-Type"] = "application/x-www-form-urlencoded";
      else if (payload !== null && payload !== undefined) headers["Content-Type"] = "application/json";
    }
    // Same-origin cookies use MuseKnock's simple map (latest Set-Cookie
    // per name, no domain/path/expiry filtering, empty values kept);
    // the RFC jar's stricter scoping could drop or shadow the cookie
    // the CSRF token is paired with. Cross-origin keeps jar scoping so
    // muse.ai cookies are never replayed to auth.meta.com.
    let cookie;
    if (sameOrigin(this.base, url)) {
      const map = new Map(this.simpleCookies);
       // Never invent an auth cookie from a response-body token: the
       // server signs its own cookie and an unsigned replacement fails.
       // When the jar holds only a clear (empty), restore the newest
       // server-issued value that pairs with the token being sent.
       if (!map.get("hatch_native_auth_csrf") && this.csrfCookiePool.length) {
         const token = csrf || this.csrf;
         const paired = token
           ? [...this.csrfCookiePool].reverse().find((v) => v.startsWith(`${token}.`))
           : "";
         map.set("hatch_native_auth_csrf", paired || this.csrfCookiePool[this.csrfCookiePool.length - 1]);
       }
       if (csrf) {
         // Native auth uses the csrf_token supplied by the preceding API
         // response; its body value must be sent without splitting dots.
         this.csrf = csrf;
         headers["X-Hatch-CSRF-Token"] = csrf;
       }
       cookie = [...map.entries()].filter(([, v]) => v !== "").map(([n, v]) => `${n}=${v}`).join("; ");
    } else {
      cookie = this.jar.headerFor(url);
    }
    if (cookie) headers.Cookie = cookie;
    // Record only request-side presence and pairing, never token values.
    if (sameOrigin(this.base, url)) {
      const sent = /(?:^|; )hatch_native_auth_csrf=([^;]*)/.exec(cookie || "")?.[1] || "";
      const token = headers["X-Hatch-CSRF-Token"] || "";
      this.requestCsrfState = !sent ? (token ? "header_only" : "none")
        : !token ? "cookie_only"
        : csrfTokenPrefix(sent) === token ? "paired" : "mismatch";
    }

    let resp;
    try {
      resp = await fetchWithTimeout(
        this.fetchImpl,
        url.toString(),
        { method, headers, body, redirect: "manual" },
        { signal: this.signal, timeoutMs: this.requestTimeoutMs },
      );
    } catch (err) {
      if (this.signal?.aborted) throw this.signal.reason;
      // A per-request deadline is a network error, as with Go's client timeout.
      throw failure(this.phase, "network_error");
    }
    this.jar.setFromHeaders(resp.headers, url);
    if (!sameOrigin(this.base, url)) {
      // Auth handoff (auth.muse.ai/aymh/) sets hatch_native_auth_*
      // cookies scoped to .muse.ai; surface those applicable to the
      // base origin in the simple map used for same-origin requests.
      for (const entry of this.jar.cookiesFor(new URL("/", `${this.base.origin}/`))) {
        this.simpleCookies.set(entry.name, entry.value);
      }
    }
    const setCookieNames = new Set();
    // Restart answers with three hatch_native_auth_csrf Set-Cookie lines:
    // two clears (Path=/, Domain=.muse.ai) then the real value. A runtime
    // that reorders or drops lines can leave the jar holding the clear
    // (empty), which makes send-otp header-only and 403 csrfFailed.
    // Keep every non-empty candidate so pairing can still be recovered.
    const csrfCandidates = [];
    if (sameOrigin(this.base, url)) {
      for (const line of setCookieLines(resp.headers)) {
        const m = /^([^=;]+)=([^;]*)/.exec(line);
        if (m) {
          const name = m[1].trim();
          this.simpleCookies.set(name, m[2]);
          setCookieNames.add(name);
          if (name === "hatch_native_auth_csrf" && m[2] !== "") csrfCandidates.push(m[2]);
        }
      }
      if (csrfCandidates.length) this.csrfCookiePool.push(...csrfCandidates);
    }

    let raw;
    try {
      raw = await readCapped(resp, MAX_RESPONSE);
    } catch (err) {
      if (this.signal?.aborted) throw this.signal.reason;
      if (err === TOO_LARGE) throw failure(this.phase, "response_too_large");
      throw failure(this.phase, "read_failed");
    }
    let data = {};
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) data = parsed;
    } catch {
      // Non-JSON bodies leave data empty, as in Go.
    }
    // Follow the native API's body token verbatim. A Set-Cookie value is
    // independent server state, not a replacement for this header token.
    if (sameOrigin(this.base, url)) {
      const step = url.pathname.split("/").filter(Boolean).pop() || "root";
      const cookieCsrf = setCookieNames.has("hatch_native_auth_csrf")
        ? csrfCookieValue(this.simpleCookies.get("hatch_native_auth_csrf") || "")
        : "";
       const sources = [
         ["body", stringValue(data, "csrf_token")],
         ["bodycamel", stringValue(data, "csrfToken")],
         ["nested", isPlainObject(data.data) ? stringValue(data.data, "csrf_token") : ""],
         ["header", resp.headers?.get?.("x-hatch-csrf-token") || ""],
         ["headerx", resp.headers?.get?.("x-csrf-token") || ""],
         ["cookie", cookieCsrf],
      ];
      const hit = sources.find(([, v]) => v);
      if (hit) {
        const full = csrfFullValue(hit[1]) || csrfFullValue(this.simpleCookies.get("hatch_native_auth_csrf") || "");
        if (full) this.csrfFull = full;
         this.csrf = hit[0] === "cookie" ? csrfCookieValue(hit[1]) : hit[1];
        this.csrfSource = `${hit[0]}:${step}${resp.status >= 400 ? ":err" : ""}`;
      }
      const fs = stringValue(data, "flow_state");
      if (fs) this.flowState = fs;
    }
    return {
      status: resp.status,
      data,
      location: resp.headers?.get?.("location") || "",
      target: url,
      headers: resp.headers,
    };
  }

  // Go: requireSuccess().
  requireSuccess(resp) {
    this.checkGate(resp.data);
    if (isRedirect(resp.status)) throw this.manual(`stage=${this.phase}:http_${resp.status}_redirect`);
    const upstreamType = upstreamTokenOf(resp.data);
    const upstreamReason = safeUpstreamToken(stringValue(resp.data, "reason"));
    // Admission invalidation is a business refusal, not a CSRF problem:
    // activation/entitlement cannot be fixed by replaying login, while
    // reason=session can be retried in another sequence (login()).
    if (resp.status === 403 && upstreamType === "hatchAdmissionInvalidated") {
      throw failure(this.phase, "hatch_admission_invalidated", {
        httpStatus: resp.status,
        upstreamType,
        upstreamReason,
      });
    }
    if (resp.status === 403) {
      // Diagnostic names only (never values): which step/source the
      // CSRF token came from, flow variant/state, cookie names present.
      const known = ["hatch_native_auth_device", "hatch_sess", "datr"];
      const names = [...this.simpleCookies.keys()];
      const ordered = [...known.filter((n) => names.includes(n)), ...names.filter((n) => !known.includes(n))];
      const csrfCookieState = !names.includes("hatch_native_auth_csrf") ? "absent" : (csrfCookieValue(this.simpleCookies.get("hatch_native_auth_csrf") || "") ? "present" : "empty");
       const diag = `:csrf=${this.csrfSource || "none"}:reqcsrf=${this.requestCsrfState}:handoff=${this.handoffState}:via=${this.variant}:flow=${this.flowState || "none"}:cookies=${ordered.join(".") || "none"}:csrfcookie=${csrfCookieState}:build=${BUILD_ID}`;
      throw this.manual(`stage=${this.phase}:http_403${upstreamType ? `:type=${upstreamType}` : ""}${upstreamReason ? `:reason=${upstreamReason}` : ""}${diag}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw failure(this.phase, "upstream_error", {
        httpStatus: resp.status,
        upstreamType,
        upstreamReason,
        retryAfterMs: resp.status === 429 ? retryAfterMsFromHeaders(resp.headers) : 0,
      });
    }
  }

  // Go: navigate(). Follows GET redirects up to hops, whitelist-checked.
  async navigate(resp, hops) {
    for (let i = 0; isRedirect(resp.status); i++) {
      if (i >= hops || !resp.location) throw this.manual();
      let url;
      try {
        url = new URL(resp.location, resp.target);
      } catch {
        throw this.manual();
      }
      if (!this.allowed(url)) throw this.manual();
      resp = await this.request(url.toString(), null, "");
    }
    return resp;
  }

  // Go: checkGate(), narrowed: continuable states (account selection,
  // password/OTP entry) are handled by the caller and must not be
  // misclassified as checkpoint. Everything else surfaces its state name.
  checkGate(data) {
    if (!isPlainObject(data)) return;
    for (const key of ["error", "code", "error_code", "type"]) {
      const value = stringValue(data, key).toLowerCase();
      for (const marker of ["captcha", "checkpoint", "consent_required", "age_verification", "challenge_required"]) {
        if (value.includes(marker)) throw this.manual(`state=${value}`);
      }
    }
    if (stringValue(data, "checkpoint_url") !== "") throw this.manual("state=checkpoint_url");
    const state = stringValue(data, "registration_state").toLowerCase();
    const continuable = ["account_selection_required", "password_required", "otp_required", "otp_sent", "started", "new", ""];
    if (!continuable.includes(state) && (state === "ntp_upsell" || state.includes("required") || state.includes("checkpoint") || state.includes("blocked"))) {
      throw this.manual(`state=${state}`);
    }
    for (const key of ["requires_age_verification", "requires_consent", "requires_name", "reactivation_required"]) {
      if (data[key] === true) throw this.manual(`state=${key}`);
    }
  }

  // Go: checkIdentity(). Any email-shaped field that is present must be the
  // account being logged in, recursively through user/account/profile/identity.
  checkIdentity(data) {
    const check = (obj, depth) => {
      if (!isPlainObject(obj)) return;
      for (const key of ["email", "email_address", "contact_point"]) {
        const value = stringValue(obj, key);
        if (value !== "") {
          let normalized;
          try {
            normalized = normalizeEmail(value);
          } catch {
            throw failure(this.phase, "identity_mismatch");
          }
          if (normalized !== this.email) throw failure(this.phase, "identity_mismatch");
        }
      }
      if (depth < 2) {
        for (const key of ["user", "account", "profile", "identity"]) {
          if (isPlainObject(obj[key])) check(obj[key], depth + 1);
        }
      }
    };
    check(data, 0);
  }

  // restart may land in flow_state "new"; send-otp is only valid once the
  // flow is "started" (MuseKnock browser-setup sequence). Both password
  // and OTP login must pass through here before send-otp.
  async ensureStarted(restart) {
    this.checkIdentity(restart.data);
    const flowState = stringValue(restart.data, "flow_state");
    if (this.variant === "protocol") return restart; // muse-protocol: send-otp directly after restart
    // "knock" follows MuseKnock: start only when flow_state=new.
    // "start" is the third fallback: device flow_state was already
    // "started" yet send-otp csrfFailed and no
    // hatch_native_auth_device cookie was issued, so December
    // upstream may require native/start regardless (it may be the
    // step that issues the device/csrf cookie pair).
    if (this.variant !== "start" && (flowState === "started" || flowState === "")) return restart;
    if (flowState !== "new" && flowState !== "started" && flowState !== "") {
      throw this.manual(`state=flow_state:${flowState}`);
    }
    const bootstrap = await this.request("/api/auth/native/start", {}, this.csrf);
    this.requireSuccess(bootstrap);
    const state = stringValue(bootstrap.data, "flow_state");
    if (state !== "" && state !== "started") throw this.manual(`state=flow_state:${state}`);
    this.checkIdentity(bootstrap.data);
    // Keep restart fields (e.g. password_encryption) that a
    // start-always response may not repeat.
    return { ...bootstrap, data: { ...restart.data, ...bootstrap.data } };
  }

  // send-otp is the step that kept failing csrfFailed (sending_otp in
  // OTP mode, checking_account in password mode). A csrfFailed 403 is
  // rejected before processing, and the error body may carry the
  // rotated csrf_token (requestMethod already captured it into
  // this.csrf); retry exactly once with the newest token when it
  // changed. No retry when the token did not rotate.
  async sendOtp(payload) {
    // The server requires BOTH the hatch_native_auth_csrf cookie
    // ("token.signature", server-signed) and the matching
    // X-Hatch-CSRF-Token header (the token part). Header-only is
    // rejected with 403 csrfFailed, and a token cannot be fabricated
    // into a valid cookie, so requestMethod restores a paired cookie
    // from the pool when the jar holds only a clear.
    const before = this.csrf;
    const sent = await this.request("/api/auth/native/send-otp", payload, before);
    const type = ["type", "error_code", "code", "error"]
      .map((k) => stringValue(sent.data, k))
      .find((v) => v !== "");
    if (sent.status === 403 && type === "csrfFailed" && this.csrf && this.csrf !== before) {
      return this.request("/api/auth/native/send-otp", payload, this.csrf);
    }
    return sent;
  }

  // Go: confirmOTP() in login/login.go.
  async confirmOTP({ getOtp, region, restart }) {
    if (restart) await this.ensureStarted(restart);
    this.stage("sending_otp");
    const sentAt = Date.now();
    const payload = { contact_point: this.email };
    if (region) payload.region = region.toUpperCase();
    const sent = await this.sendOtp(payload);
    this.requireSuccess(sent);
    this.checkIdentity(sent.data);
    this.checkGate(sent.data);
    if (stringValue(sent.data, "registration_state") !== "otp_sent") {
      throw failure(this.phase, "otp_not_confirmed_sent");
    }
    this.stage("waiting_otp");
    if (this.signal?.aborted) throw this.signal.reason;
    let code;
    try {
      code = await getOtp(sentAt, this.signal);
    } catch {
      if (this.signal?.aborted) throw this.signal.reason;
      throw failure(this.phase, "otp_unavailable");
    }
    code = typeof code === "string" ? code.trim() : "";
    if (!VALID_OTP.test(code)) throw failure(this.phase, "invalid_otp");
    if (this.signal?.aborted) throw this.signal.reason;
    this.stage("confirming");
    return this.request("/api/auth/native/confirm-otp", { otp_code: code, remember_device: true, supports_muse_link_transparency: true, return_to: "/" }, this.csrf);
  }

  // Go: confirmPassword() in login/password.go.
  async confirmPassword({ password, region, restart, encryptPasswordImpl, readPasswordEncryptionImpl }) {
    const bootstrap = await this.ensureStarted(restart);

    let readEncryption = readPasswordEncryptionImpl;
    let encrypt = encryptPasswordImpl;
    if (!readEncryption || !encrypt) {
      let mod = null;
      try {
        mod = await loadPasswordModule();
      } catch {
        mod = null;
      }
      readEncryption = readEncryption || mod?.readPasswordEncryption;
      encrypt = encrypt || mod?.encryptPassword;
    }
    let encryption;
    try {
      if (typeof readEncryption !== "function") throw new Error("unavailable");
      encryption = readEncryption(bootstrap.data);
    } catch {
      throw failure(this.phase, "password_encryption_unavailable");
    }
    if (this.signal?.aborted) throw this.signal.reason;

    this.stage("checking_account");
    const payload = { contact_point: this.email };
    if (region) payload.region = region.toUpperCase();
    // This is the front end's only contact-initialization operation. It may
    // send a code, but password mode never reads or confirms an OTP.
    const contact = await this.sendOtp(payload);
    const state = stringValue(contact.data, "registration_state");
    const checked = { ...contact, data: { ...contact.data } };
    if (state === "password_required") delete checked.data.registration_state;
    this.requireSuccess(checked);
    this.checkIdentity(contact.data);
    const available = contact.data.password_login_available;
    // The browser shows the password action unless availability is exactly
    // false. A password_required state enters that screen unconditionally.
    if (state === "password_required") {
      // proceed
    } else if (state === "otp_sent") {
      if (available === false) throw failure(this.phase, "password_unavailable");
    } else {
      // An unrecognized response is not evidence that this account lacks
      // password login. Do not submit a password or echo upstream state.
      throw failure(this.phase, "password_state_unrecognized");
    }
    this.stage("encrypting_password");
    if (this.signal?.aborted) throw this.signal.reason;
    let encrypted;
    try {
      if (typeof encrypt !== "function") throw new Error("unavailable");
      encrypted = await encrypt(password, encryption, Date.now());
      if (typeof encrypted !== "string" || encrypted === "") throw new Error("unavailable");
    } catch {
      throw failure(this.phase, "password_encryption_failed");
    }
    this.stage("confirming_password");
    if (this.signal?.aborted) throw this.signal.reason;
    return this.request(
      "/api/auth/native/confirm-password",
      { password: encrypted, remember_device: true, supports_muse_link_transparency: true, return_to: "/" },
      this.csrf,
    );
  }

  // Go: finishLogin().
  async finishLogin(confirmed) {
    // Existing accounts sometimes require the standard Meta session handoff.
    const meta = isPlainObject(confirmed.data.auth_meta_session) ? confirmed.data.auth_meta_session : null;
    const token = meta ? stringValue(meta, "frl_access_token") : "";
    if (token !== "") {
      if (this.base.origin !== DEFAULT_SITE) throw this.manual();
      let handoff = await this.request(
        "https://auth.meta.com/hatch/session/bootstrap/",
        new URLSearchParams({ frl_access_token: token }),
        "",
      );
      handoff = await this.navigate(handoff, 8);
      if (handoff.status >= 400) throw this.manual();
    }
    // Current login chain lands the session cookie via save-account.
    try { await this.request("/api/auth/save-account", {}, this.csrf); } catch { /* verified below */ }
    this.stage("verifying");
    // The browser checks the authenticated session with a bodyless POST.
    const auth = await this.requestMethod("POST", "/api/auth/check", null, "");
    this.requireSuccess(auth);
    // A successful response need not include an authenticated field; an
    // explicit value must still be literal true.
    if ("authenticated" in auth.data && auth.data.authenticated !== true) {
      throw failure(this.phase, "session_not_authenticated");
    }
    this.checkIdentity(auth.data);
    const info = await this.request("/api/session", null, "");
    this.requireSuccess(info);
    this.checkIdentity(info.data);
    const status = stringValue(info.data, "status");
    if (status !== "assigned" || stringValue(info.data, "vm_id").trim() === "") {
      throw failure(this.phase, "session_not_authenticated");
    }
    const snap = this.jar.snapshot(new URL("/api/session", `${this.base.origin}/`));
    const cookies = { ...Object.fromEntries(this.simpleCookies), ...snap.cookies };
    const cookieExpires = snap.cookieExpires;
    if (!cookies.hatch_sess) throw failure(this.phase, "missing_session_cookie");
    const result = {
      email: this.email,
      identityVerified: true,
      accountId: "",
      sessionStatus: status,
      cookies,
      cookieExpires,
    };
    for (const data of [auth.data, info.data, confirmed.data]) {
      const id = stringValue(data, "account_id");
      if (id !== "") {
        result.accountId = id;
        break;
      }
    }
    if (this.signal?.aborted) throw this.signal.reason;
    this.stage("completed");
    return result;
  }
}

const TOO_LARGE = Symbol("response-too-large");

async function readCapped(resp, cap) {
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw TOO_LARGE;
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      merged.set(chunk, at);
      at += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await resp.text();
  if (new TextEncoder().encode(text).byteLength > cap) throw TOO_LARGE;
  return text;
}

function fallbackUuid() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Go: ValidateOptions (proxy validation is the host's concern in the plugin).
function validateLoginOptions({ site, email, password, getOtp, region, timeoutMs }) {
  const normalizedEmail = normalizeEmail(email);
  const origin = normalizeSite(site, "login");
  const hasPassword = password !== undefined && password !== null && password !== "";
  if (hasPassword) {
    if (typeof password !== "string" || new TextEncoder().encode(password).byteLength > 4096) {
      throw new MuseError(Kind.BadRequest, "密码格式无效或超过长度限制", { code: "invalid_password" });
    }
  }
  if (getOtp !== undefined && getOtp !== null && typeof getOtp !== "function") {
    throw new MuseError(Kind.BadRequest, "请提供密码或验证码回调 GetOTP", { code: "invalid_options" });
  }
  if (hasPassword && getOtp) {
    throw new MuseError(Kind.BadRequest, "密码登录不能同时配置验证码输入", { code: "invalid_options" });
  }
  if (!hasPassword && !getOtp) {
    throw new MuseError(Kind.BadRequest, "请提供密码或验证码回调 GetOTP", { code: "invalid_options" });
  }
  if (region !== undefined && region !== null && region !== "" && !/^[A-Za-z]{2}$/.test(region)) {
    throw new MuseError(Kind.BadRequest, "地区应为两位国家代码", { code: "invalid_region" });
  }
  if (
    timeoutMs !== undefined &&
    timeoutMs !== null &&
    (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 15 * 60 * 1000)
  ) {
    throw new MuseError(Kind.BadRequest, "登录超时必须在 0–900 秒之间", { code: "invalid_timeout" });
  }
  return { email: normalizedEmail, origin, hasPassword };
}

// Go: Login(). Exactly one of password / getOtp. getOtp(sentAtMs, signal)
// returns a 4–16 digit code. Extra options: region, requestTimeoutMs
// (Go client timeout 30s), encryptPasswordImpl, readPasswordEncryptionImpl.
export async function login({
  site,
  email,
  password,
  getOtp,
  region,
  fetchImpl = globalThis.fetch,
  signal,
  onStage,
  timeoutMs,
  requestTimeoutMs = 30_000,
  encryptPasswordImpl,
  readPasswordEncryptionImpl,
} = {}) {
  const validated = validateLoginOptions({ site, email, password, getOtp, region, timeoutMs });
  const budget = timeoutMs ? timeoutMs : 4 * 60 * 1000;

  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) throw signal.reason;
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, budget);

  let session = null;
  const attempt = async (variant) => {
    session = new LoginSession({
      base: new URL(validated.origin),
      fetchImpl,
      signal: controller.signal,
      onStage,
      email: validated.email,
      requestTimeoutMs,
      variant,
    });
    session.stage("initializing");
    if (session.base.origin === DEFAULT_SITE) {
      // Browser login goes through auth.muse.ai/aymh/ first; that
      // handoff issues hatch_native_auth_temp/device/state cookies
      // present on the real send-otp. Plugin diagnostics showed only
      // datr+csrf without it. Non-fatal: restart still runs if the
      // handoff page errors.
      try {
        let auth = await session.request(
          "https://auth.muse.ai/aymh/?origin=https%3A%2F%2Fmuse.ai",
          null,
          "",
        );
        auth = await session.navigate(auth, 6);
        session.handoffState = `http_${auth.status}`;
      } catch (err) {
        if (controller.signal.aborted) throw err;
        session.handoffState = err?.code || "error";
        // manual() changes the phase; a failed optional handoff must not
        // relabel the login stage (or hide a later retryable failure as
        // manual_intervention).
        session.phase = "initializing";
      }
    }
    if (variant === "protocol") {
      let home = await session.request("/", null, "");
      home = await session.navigate(home, 6);
      if (home.status !== 200 || !sameOrigin(session.base, home.target)) throw session.manual();
    }
    const restart = await session.request(
      "/api/auth/native/restart",
      variant === "protocol" ? { resume: false } : {},
      "",
    );
    session.requireSuccess(restart);
    if (session.csrf === "") throw failure(session.phase, "missing_csrf");

    let confirmed = validated.hasPassword
      ? await session.confirmPassword({
          password,
          region,
          restart,
          encryptPasswordImpl,
          readPasswordEncryptionImpl,
        })
      : await session.confirmOTP({ getOtp, region, restart });
    session.requireSuccess(confirmed);
    session.checkIdentity(confirmed.data);
    session.checkGate(confirmed.data);
    const regState = stringValue(confirmed.data, "registration_state");
    const accountList = Array.isArray(confirmed.data.accounts) ? confirmed.data.accounts : [];
    if (regState === "account_selection_required" || (regState === "" && accountList.length > 0 && !confirmed.data.auth_meta_session)) {
      const idOf = (a) => {
        if (!isPlainObject(a)) return "";
        for (const k of ["account_id", "id", "abra_user_id", "fbid", "user_id"]) {
          const v = a[k];
          if (typeof v === "string" && v) return v;
          if (typeof v === "number" && Number.isFinite(v)) return String(v);
        }
        return "";
      };
      const statusOf = (a) => stringValue(a, "account_status") || stringValue(a, "status");
      const pick = accountList.find((a) => idOf(a) && !["deactivated", "scheduled_for_deletion"].includes(statusOf(a)))
        || accountList.find((a) => idOf(a));
      if (!pick) throw session.manual("state=account_selection_required:no_candidates");
      session.stage("selecting_account");
      confirmed = await session.request("/api/auth/native/select-account", { account_id: idOf(pick) }, session.csrf);
      session.requireSuccess(confirmed);
      session.checkIdentity(confirmed.data);
      session.checkGate(confirmed.data);
    }
    return await session.finishLogin(confirmed);
  };
  try {
    // Replay the whole chain in another sequence only while no credential
    // has been accepted yet: csrfFailed at send-otp is rejected before
    // processing, authFlowExpired / session_invalid mean the flow is dead,
    // an admission refusal with reason=session did not stick, and a
    // network_error before a code is requested never reached the verifier.
    // A wrong password or a real activation/region block is never replayed.
    // Preserve every attempt's diagnostic (names only) in the final error
    // instead of letting the fallback overwrite the first failure.
    const attemptDiags = [];
    let lastErr = null;
    const detailOf = (err) => {
      const m = /\uff08([^\uff09]*)\uff09/.exec(String(err?.message || ""));
      if (m) return m[1];
      const parts = [String(err?.code || "error")];
      if (err?.upstreamType) parts.push(`type=${err.upstreamType}`);
      if (err?.upstreamReason) parts.push(`reason=${err.upstreamReason}`);
      if (err?.httpStatus) parts.push(`http=${err.httpStatus}`);
      return parts.join(":");
    };
    const retryable = (err, variant) => {
      if (controller.signal.aborted) return false;
      const msg = String(err?.message || "");
      const stage = err?.stage || session?.phase || "";
      const atSendOtp = msg.includes("stage=sending_otp") || msg.includes("stage=checking_account");
      // csrfFailed at send-otp: rejected before processing (no code mailed).
      if (atSendOtp && msg.includes("csrfFailed")) return true;
      // Flow-level failures get one other sequence; activation/region
      // refusals are final.
      if (
        (err?.upstreamType === "hatchAdmissionInvalidated" || msg.includes("hatchAdmissionInvalidated"))
        && variant === "knock"
        && (!err?.upstreamReason || err.upstreamReason === "session")
      ) return true;
      if (
        (err?.upstreamType === "authFlowExpired" || err?.upstreamType === "session_invalid"
          || msg.includes("authFlowExpired") || msg.includes("session_invalid"))
        && variant === "knock"
      ) return true;
      // Transport errors before a code was requested: a flaky network or
      // proxy should not make the user type the credentials again. Password
      // mode may have mailed a code at checking_account, but it never reads
      // or confirms one, so a fresh attempt is safe.
      if (err?.code === "network_error") {
        if (stage === "initializing") return true;
        if (validated.hasPassword && (stage === "checking_account" || stage === "sending_otp")) return true;
      }
      return false;
    };
    for (const variant of ["knock", "protocol", "start"]) {
      try {
        return await attempt(variant);
      } catch (err) {
        lastErr = err;
        if (!retryable(err, variant)) {
          if (attemptDiags.length === 0) throw err;
          attemptDiags.push(detailOf(err));
          // Every fallback was transport-level: keep the real failure
          // instead of dressing it up as a browser verification step.
          if (err?.code === "network_error") throw err;
          throw failure(session.phase || "initializing", "manual_intervention", {
            detail: attemptDiags.map((d, i) => `attempt${i + 1}=${d}`).join("/"),
          });
        }
        attemptDiags.push(detailOf(err));
      }
    }
    if (lastErr?.code === "network_error" && attemptDiags.every((d) => d === "network_error")) throw lastErr;
    throw failure(session.phase || "initializing", "manual_intervention", {
      detail: attemptDiags.map((d, i) => `attempt${i + 1}=${d}`).join("/"),
    });
  } catch (err) {
    if (timedOut && !(signal && signal.aborted)) {
      throw failure(session.phase || "initializing", "timeout");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

function extractIdentity(data) {
  let email = "";
  let accountId = "";
  const visit = (obj, depth) => {
    if (!isPlainObject(obj)) return;
    if (!accountId) accountId = stringValue(obj, "account_id");
    if (!email) {
      for (const key of ["email", "email_address", "contact_point"]) {
        const value = stringValue(obj, key);
        if (value !== "") {
          try {
            email = normalizeEmail(value);
            break;
          } catch {
            // Best effort only; an unparsable identity field is ignored here.
          }
        }
      }
    }
    if (depth < 2) {
      for (const key of ["user", "account", "profile", "identity"]) visit(obj[key], depth + 1);
    }
  };
  visit(data, 0);
  return { email, accountId };
}

// Cookie import login: parse pasted cookies, verify with GET /api/session,
// merge any rotation, and extract identity best-effort (email "" when the
// session payload does not carry one). Same Result shape as login().
export async function loginWithCookies({
  site,
  cookieText,
  fetchImpl = globalThis.fetch,
  signal,
  onStage,
  requestTimeoutMs = 20_000,
} = {}) {
  const origin = normalizeSite(site, "login");
  const stage = (phase) => {
    if (onStage) {
      try { onStage(phase); } catch { /* ignore */ }
    }
  };
  const jar = parseCookies(cookieText ?? "");
  if (missingCookies(jar).length > 0) {
    throw new MuseError(Kind.BadRequest, "导入的 Cookie 中缺少 hatch_sess，请重新复制完整 Cookie", {
      stage: "verifying",
      code: "missing_session_cookie",
    });
  }
  const cookieExpires = {};
  stage("verifying");

  let url = `${origin}/api/session`;
  let resp = null;
  for (let hop = 0; ; hop++) {
    const headers = {
      "User-Agent": DEFAULT_UA,
      Accept: "application/json",
      Origin: origin,
      Referer: `${origin}/thread/new`,
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    };
    const cookie = cookieHeader(jar);
    if (cookie) headers.Cookie = cookie;
    try {
      resp = await fetchWithTimeout(
        fetchImpl,
        url,
        { method: "GET", headers, redirect: "manual" },
        { signal, timeoutMs: requestTimeoutMs },
      );
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      throw new MuseError(Kind.Transient, "/api/session 网络请求失败", {
        stage: "verifying",
        code: "network_error",
      });
    }
    mergeSetCookies(resp.headers, jar, cookieExpires);
    const location = resp.headers?.get?.("location");
    if (isRedirect(resp.status) && location && hop < 6) {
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
      stage("manual_intervention");
      throw failure("manual_intervention", "manual_intervention");
    }
    break;
  }

  if (resp.status === 401) {
    throw new MuseError(Kind.Auth, "会话已失效 (/api/session HTTP 401)，请重新导入 Cookie", {
      stage: "verifying",
      code: "session_rejected",
      httpStatus: 401,
    });
  }
  if (resp.status === 429) {
    throw new MuseError(Kind.RateLimit, "/api/session HTTP 429", {
      stage: "verifying",
      code: "rate_limited",
      httpStatus: 429,
      retryAfterMs: retryAfterMsFromHeaders(resp.headers),
    });
  }
  if (resp.status === 403) {
    throw new MuseError(
      Kind.Transient,
      "/api/session HTTP 403：访问被拒绝，检查出口 IP/地区，不能据此判定 Cookie 失效",
      { stage: "verifying", code: "upstream_error", httpStatus: 403 },
    );
  }
  if (resp.status !== 200) {
    throw new MuseError(Kind.Transient, `/api/session HTTP ${resp.status}`, {
      stage: "verifying",
      code: "upstream_error",
      httpStatus: resp.status,
    });
  }

  let data = {};
  try {
    const text = await resp.text();
    const parsed = JSON.parse(text);
    if (isPlainObject(parsed)) data = parsed;
  } catch {
    data = {};
  }
  const status = stringValue(data, "status");
  if (status !== "assigned" || stringValue(data, "vm_id").trim() === "") {
    throw new MuseError(Kind.Auth, `会话未登录 (/api/session status=${JSON.stringify(status)})`, {
      stage: "verifying",
      code: "session_not_authenticated",
      httpStatus: resp.status,
    });
  }
  if (!jar.hatch_sess) {
    throw failure("verifying", "missing_session_cookie");
  }
  const { email, accountId } = extractIdentity(data);
  stage("completed");
  return {
    email,
    identityVerified: email !== "",
    accountId,
    sessionStatus: status,
    cookies: jar,
    cookieExpires,
  };
}
