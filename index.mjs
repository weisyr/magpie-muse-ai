// Magpie provider plugin for muse.ai web accounts (magpie-muse-ai).
//
// Sign-in is password / email-code / pasted Cookie, done by lib/login.mjs;
// chat runs over the Noise/Hatch protocol in lib/engine.mjs. The loader's
// fetch answers OpenAI chat-completions calls itself. muse-spark is pure
// original-words mode (v0.2.27): only the user's latest words go upstream
// (lib/pure.mjs), upstream Muse works with its own tools in a reused side
// chat, and the client turn ends when the upstream turn completes. No
// client system prompt, tool catalogue or history is forwarded, and no
// tool_calls are returned for the detected client (DSH/Eta) only. No browser.
//
// Host shapes verified against magpie-core internal/plugin/host.js:
// - an api method's authorize result is kept as OAuth when it carries
//   `refresh` (save(), ~line 3466); a bare `key` result drops accountId /
//   email / expires, and only OAuth sign-ins are renewed (renewAt(), ~3755).
//   So every method here returns refresh+access, whatever its type.
// - client.auth.set({path:{id}, body}) replaces the scoped account's whole
//   sign-in object, nothing merged (~line 1651).
// - auth.usage returns {plan, user, windows, signIn}; windows used is a
//   percent, so an account with no known quota reports windows: [].
// - the loader fetch is called as fetch(url, {method, headers, body, signal})
//   and its Response body is streamed back; a 401 without an
//   x-magpie-sign-in header may only mark the access token stale, so auth
//   failures here always send x-magpie-sign-in: expired.

import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Kind, errAuth, errBadRequest, kindOf, retryAfterMsOf } from "./lib/errors.mjs"
import { declaredTools, dedupeMediaFiles, extractPureTurn, localAuxReply, loopGuardRisk, stripMediaMetadata, weatherCardNote } from "./lib/pure.mjs"
import { cleanUpstreamText, hasUpstreamWidget, holdFrom } from "./lib/tools.mjs"
import { fetchUsage } from "./lib/usage.mjs"
import { allowedTools, bridgeInstructions, bridgeReminder, detectClient, isCloudIntent, isWorkIntent, parseSkillRequest, parseToolBlock, skillCatalogText, stripToolFences, toolResultPrompt } from "./lib/bridge.mjs"

const PROVIDER = "muse-ai"
const MODEL = "muse-spark"
// "muse-image" is an images-API id in magpie's catalog (ImagesAPI), which is
// what lists a plugin model in the image picker and routes draws to
// /v1/images/generations under the loader base. The video model is marked
// by capabilities/modalities output, which routes /v1/videos* here.
const IMAGE_MODEL = "muse-image"
const VIDEO_MODEL = "muse-video"
// Placeholder only: the loader fetch answers these calls itself and never
// sends them to muse.ai. The shape is what the OpenAI-compatible SDK joins
// "/chat/completions" onto.
const BASE_URL = "https://muse.ai/v1"
const DEFAULT_SITE = "https://muse.ai"
const DEFAULT_GATEWAY = "wss://hatch.metaaivm.com/v1/noise" // Go muse/types.go
const REFRESH_LEAD_MS = 10 * 60_000
// Muse Spark 1.3's published window is 1,048,576 tokens. muse.ai names no
// per-prompt limit; declaring the full window lets clients manage compaction
// themselves, at the cost of longer replays per request.
// DSH 不认 0=无限，声明 0 会回退默认 256K（真机证）。保持 1M。
const CONTEXT_TOKENS = 50000000
const OUTPUT_TOKENS = 16_000
// Wider than the Go engine default (3 min): a web turn with tool work on
// muse.ai's side can run long, and the client cancelling is the real stop.
const CHAT_TIMEOUT_MS = 10 * 60_000
const GENERATE_TIMEOUT_MS = 10 * 60_000 // Go GenerateTimeout
const VIDEO_JOB_TTL_MS = 60 * 60_000
const DAY_MS = 86_400_000

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ICON = (() => {
  const file = path.join(HERE, "icon.svg")
  try {
    return existsSync(file) ? `data:image/svg+xml;base64,${readFileSync(file).toString("base64")}` : ""
  } catch {
    return ""
  }
})()

// ---- credential packing -----------------------------------------------------
// refresh/access both hold this JSON string; the host keeps it verbatim.

function packCred({ cookies, cookieExpires, email, chats }) {
  // chats: side-chat fingerprint -> sessionId map (v0.2.45), stashed
  // in the credential pack because the host keeps it verbatim and
  // plugins have no documented storage API. Without it a plugin/core
  // restart loses every conversation binding and memory breaks once
  // per DSH conversation.
  const clean = {}
  if (chats && typeof chats === "object") {
    for (const [k, v] of Object.entries(chats)) {
      if (typeof k === "string" && typeof v === "string" && k && v) clean[k] = v
    }
  }
  return JSON.stringify({
    v: 1, cookies: cookies ?? {}, cookieExpires: cookieExpires ?? {},
    email: email ?? "", ...(Object.keys(clean).length ? { chats: clean } : {}),
  })
}

function unpackCred(auth) {
  const raw = auth?.refresh || auth?.access || auth?.key || ""
  let parsed = null
  try {
    parsed = typeof raw === "string" && raw ? JSON.parse(raw) : null
  } catch {
    parsed = null
  }
  if (!parsed || parsed.v !== 1 || !parsed.cookies || typeof parsed.cookies !== "object" || Array.isArray(parsed.cookies)) {
    throw Object.assign(errAuth("muse.ai 登录凭据无效，请重新登录"), { signIn: "expired" })
  }
  const chats = {}
  if (parsed.chats && typeof parsed.chats === "object" && !Array.isArray(parsed.chats)) {
    for (const [k, v] of Object.entries(parsed.chats)) {
      if (typeof v === "string" && k && v) chats[k] = v
    }
  }
  return {
    cookies: parsed.cookies,
    cookieExpires: parsed.cookieExpires && typeof parsed.cookieExpires === "object" ? parsed.cookieExpires : {},
    email: typeof parsed.email === "string" ? parsed.email : "",
    chats,
  }
}

// When the host should renew: the soonest cookie expiry still ahead, else a
// day out (muse.ai does not always expose one) and renew tries again then.
function expiresFrom(cookieExpires, now = Date.now()) {
  let soonest = Infinity
  for (const value of Object.values(cookieExpires ?? {})) {
    const at = Number(value)
    if (Number.isFinite(at) && at > now && at < soonest) soonest = at
  }
  return soonest === Infinity ? now + DAY_MS : soonest
}

function accountIdOf(auth, cred) {
  if (typeof auth?.accountId === "string" && auth.accountId) return auth.accountId
  if (cred.email) return cred.email
  // Cookie sign-in may not learn an email; a hash of the cookie values
  // (not their expiries, which move on every read) is stable until the
  // cookies rotate, which only costs the engine a fresh connection.
  return "muse-" + createHash("sha256").update(jarKey(cred.cookies, {})).digest("hex").slice(0, 16)
}

function successOf(result) {
  const email = typeof result?.email === "string" ? result.email : ""
  const packed = packCred({ cookies: result?.cookies, cookieExpires: result?.cookieExpires, email })
  const accountId = email || accountIdOf(null, unpackCred({ refresh: packed }))
  return {
    type: "success",
    refresh: packed,
    access: packed,
    expires: expiresFrom(result?.cookieExpires),
    accountId,
    ...(email ? { email } : {}),
  }
}

function failedOf(err) {
  const message = err instanceof Error && err.message ? err.message : "muse.ai 登录没有完成"
  return { type: "failed", error: message }
}

// Stable stringify for comparing cookie jars regardless of key order.
function jarKey(cookies, cookieExpires) {
  const sort = (obj) => Object.fromEntries(Object.entries(obj ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)))
  return JSON.stringify([sort(cookies), sort(cookieExpires)])
}

// ---- error mapping ----------------------------------------------------------

const ERROR_MAP = {
  [Kind.Auth]: { status: 401, type: "authentication_error", code: "sign_in_expired" },
  [Kind.Quota]: { status: 402, type: "insufficient_quota", code: "quota_exhausted" },
  [Kind.RateLimit]: { status: 429, type: "rate_limit_error", code: "rate_limited" },
  [Kind.BadRequest]: { status: 400, type: "invalid_request_error", code: "bad_request" },
  // An upstream refusal is text the model side produced, not a transport
  // failure: 400 with code "refusal" (to confirm on a real account).
  [Kind.Refusal]: { status: 400, type: "invalid_request_error", code: "refusal" },
  [Kind.Transient]: { status: 502, type: "api_error", code: "upstream_error" },
}

function errorBody(err) {
  const kind = kindOf(err)
  const map = ERROR_MAP[kind] ?? ERROR_MAP[Kind.Transient]
  // MuseError messages are fixed strings; anything else stays unnamed so an
  // upstream body or credential can never ride out in an error message.
  const message = err?.name === "MuseError" && err.message ? err.message : "muse.ai 请求失败"
  return { ...map, message, code: err?.code || map.code }
}

async function errorResponse(err, account, quotaLookup) {
  const { status, type, code, message } = errorBody(err)
  const headers = { "content-type": "application/json" }
  if (status === 401) headers["x-magpie-sign-in"] = "expired"
  let retryMs = retryAfterMsOf(err)
  // A quota refusal rarely names its reset; the weekly window's resetsAt
  // (cached usage read) does. Naming it lets magpie show the limit notice
  // with the reset time ("muse-spark 429 限流 · 14:17 重置") instead of a
  // bare failure, and rest the account until then.
  if ((status === 402 || status === 429) && retryMs <= 0 && account && quotaLookup) {
    try {
      const quota = await quotaLookup(account.id, account)
      const weekly = quota?.windows?.find((w) => w.name === "每周" && w.resetsAt)
      const at = weekly ? Date.parse(weekly.resetsAt) : NaN
      if (Number.isFinite(at) && at > Date.now()) retryMs = at - Date.now()
    } catch {}
  }
  const error = { message, type, code }
  if ((status === 402 || status === 429) && retryMs > 0) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(retryMs / 1000)))
    error.resets_at = Math.floor((Date.now() + retryMs) / 1000)
    error.resets_in_seconds = Math.max(1, Math.ceil(retryMs / 1000))
  }
  return new Response(JSON.stringify({ error }), { status, headers })
}

const isAbort = (err, signal) => signal?.aborted || err?.name === "AbortError"

// WS proxy from the environment, http(s) only: Bun's WebSocket proxy option
// speaks HTTP CONNECT, so a socks URL is ignored (README notes this) rather
// than handed over to fail every connection.
function wsProxyFromEnv(env = process.env) {
  for (const name of ["MAGPIE_HTTPS_PROXY", "MAGPIE_ALL_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    const value = typeof env?.[name] === "string" ? env[name].trim() : ""
    if (!value) continue
    try {
      const url = new URL(value)
      if (url.protocol === "http:" || url.protocol === "https:") return value
    } catch {}
    return undefined // the first set variable decides; do not fall through
  }
  return undefined
}

export const MuseAiPlugin = async (input, options) => {
  const opt = options && typeof options === "object" ? options : {}
  const site = String(opt.site || DEFAULT_SITE).replace(/\/+$/, "")
  const gatewayUrl = String(opt.gatewayUrl || DEFAULT_GATEWAY)
  const fetchImpl = typeof opt.fetchImpl === "function" ? opt.fetchImpl : undefined
  const client = input?.client

  // Sibling modules load lazily so an injected fake (tests) never touches
  // them, and a load failure names the sign-in/chat step, not plugin load.
  let loginMod = null
  let sessionMod = null
  let engineMod = null
  const loadLogin = async () => (loginMod ??= await import("./lib/login.mjs"))
  const loadSession = async () => (sessionMod ??= await import("./lib/session.mjs"))
  const loadEngine = async () => (engineMod ??= await import("./lib/engine.mjs"))

  const doLogin = async (args) =>
    typeof opt.login === "function" ? opt.login(args) : (await loadLogin()).login(args)
  const doLoginWithCookies = async (args) =>
    typeof opt.loginWithCookies === "function"
      ? opt.loginWithCookies(args)
      : (await loadLogin()).loginWithCookies(args)
  const doRenew = async (args) =>
    typeof opt.renewSession === "function" ? opt.renewSession(args) : (await loadSession()).renewSession(args)

  // Latest sign-in object seen per account id, for cookie-rotation writeback:
  // auth.set replaces the whole object, so the write needs every field.
  const knownAuth = new Map()

  async function writeBack(accountId, cookies, cookieExpires) {
    const auth = knownAuth.get(accountId)
    if (!auth || typeof client?.auth?.set !== "function") return false
    let cred
    try {
      cred = unpackCred(auth)
    } catch {
      return false
    }
    if (jarKey(cred.cookies, cred.cookieExpires) === jarKey(cookies, cookieExpires)) return false
    const packed = packCred({ cookies, cookieExpires, email: cred.email, chats: cred.chats })
    const body = { ...auth, type: "oauth", refresh: packed, access: packed, expires: expiresFrom(cookieExpires) }
    knownAuth.set(accountId, body)
    try {
      await client.auth.set({ path: { id: PROVIDER }, body })
    } catch {
      // The host logs a failed save; a chat must not fail over bookkeeping.
      // The next rotation compares against `body` and writes again.
    }
    return true
  }

  let engine = null
  async function getEngine() {
    if (engine) return engine
    if (opt.engine) {
      engine = opt.engine
    } else {
      const { Engine } = await loadEngine()
      engine = new Engine({
        site,
        gatewayUrl,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        approvalPolicy: "deny",
        autoDeleteSideChats: opt.autoDeleteSideChats !== false,
        chatTimeoutMs: CHAT_TIMEOUT_MS,
        generateTimeoutMs: GENERATE_TIMEOUT_MS,
        fetchImpl,
        webSocketImpl: opt.webSocketImpl,
        wsProxy: opt.wsProxy ?? wsProxyFromEnv(),
      })
    }
    engine.setHooks?.({
      onCookies: (accountId, cookies, cookieExpires) => {
        void writeBack(accountId, cookies, cookieExpires)
      },
      onSession: () => {},
    })
    return engine
  }

  const emailPrompt = {
    type: "text",
    key: "email",
    message: "muse.ai 邮箱",
    placeholder: "you@example.com",
    validate: (value) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value ?? "").trim()) ? null : "请输入有效的邮箱地址"),
  }

  async function passwordAuthorize(inputs, { signal } = {}) {
    try {
      const result = await doLogin({
        site,
        email: String(inputs?.email ?? ""),
        password: String(inputs?.password ?? ""),
        fetchImpl,
        signal,
      })
      return successOf(result)
    } catch (err) {
      return failedOf(err)
    }
  }

  async function cookieAuthorize(inputs, { signal } = {}) {
    try {
      const result = await doLoginWithCookies({
        site,
        cookieText: String(inputs?.cookie ?? ""),
        fetchImpl,
        signal,
      })
      return successOf(result)
    } catch (err) {
      return failedOf(err)
    }
  }

  // OTP: login() sends the code, then waits in getOtp. authorize returns as
  // soon as the code is on its way (or login failed before sending), and
  // the host's callback hands the typed code to the waiting login.
  async function otpAuthorize(inputs, { signal } = {}) {
    const email = String(inputs?.email ?? "")
    let deliverCode
    let codeSent
    const codePromise = new Promise((resolve) => (deliverCode = resolve))
    const sentPromise = new Promise((resolve) => (codeSent = resolve))
    const loginPromise = (async () => {
      try {
        const result = await doLogin({
          site,
          email,
          getOtp: async () => {
            codeSent(true)
            return codePromise
          },
          fetchImpl,
          signal,
        })
        return successOf(result)
      } catch (err) {
        return failedOf(err)
      }
    })()
    const sent = await Promise.race([sentPromise, loginPromise.then(() => false)])
    if (!sent) return loginPromise // failed before a code was sent
    return {
      method: "code",
      instructions: `验证码已发送到 ${email.trim()}，请输入邮件里的验证码。`,
      async callback(code) {
        deliverCode(String(code ?? "").trim())
        return loginPromise
      },
    }
  }

  // Shared renew path for refresh()/usage(): validate the session, fold any
  // cookie rotation into the packed credential. Auth rejection is marked
  // signIn:"expired"; anything else propagates / reports as transient.
  async function renewCred(auth, { signal } = {}) {
    const cred = unpackCred(auth)
    const info = await doRenew({
      site,
      cookies: { ...cred.cookies },
      cookieExpires: { ...cred.cookieExpires },
      fetchImpl,
      signal,
      wake: false,
    })
    const status = typeof info?.status === "string" ? info.status : ""
    if (status === "unauthenticated" || status === "anonymous") {
      throw Object.assign(errAuth("muse.ai 会话已失效，请重新登录"), { signIn: "expired" })
    }
    const cookies = info?.cookies && typeof info.cookies === "object" ? info.cookies : cred.cookies
    // Merge over the stored expiries: a renew that rotated nothing may
    // report none, and dropping them would read as a rotation every time.
    const cookieExpires = {
      ...cred.cookieExpires,
      ...(info?.cookieExpires && typeof info.cookieExpires === "object" ? info.cookieExpires : {}),
    }
    const rotated = jarKey(cookies, cookieExpires) !== jarKey(cred.cookies, cred.cookieExpires)
    return { cred, cookies, cookieExpires, rotated, status }
  }
  // ---- pure original-words chat -------------------------------------------
  // One upstream side chat per client conversation, bound by a local
  // fingerprint of the conversation so far (lib/pure.mjs). The map lives
  // persisted in the credential pack (v0.2.45, see packCred) so a
  // plugin/core restart keeps the bindings.
  const sideChats = new Map() // `${accountId}\0${fingerprint}` -> {sessionId, at}
  const sideChatKey = (accountId, fingerprint) => `${accountId}\u0000${fingerprint}`
  const seededAccounts = new Set()
  function seedSideChats(accountId, chats) {
    if (seededAccounts.has(accountId)) return
    seededAccounts.add(accountId)
    for (const [fingerprint, sessionId] of Object.entries(chats ?? {})) {
      const key = sideChatKey(accountId, fingerprint)
      if (!sideChats.has(key)) sideChats.set(key, { sessionId, at: 0 })
    }
  }
  const persistTimers = new Map()
  function persistSideChats(accountId) {
    // Debounced writeback into the credential pack via auth.set (the
    // same channel cookie rotation uses). Bookkeeping only: a failed
    // save costs one fresh side chat after restart, never the reply.
    if (typeof client?.auth?.set !== "function") return
    const pending = persistTimers.get(accountId)
    if (pending) clearTimeout(pending)
    const timer = setTimeout(async () => {
      persistTimers.delete(accountId)
      const auth = knownAuth.get(accountId)
      if (!auth) return
      let cred
      try { cred = unpackCred(auth) } catch { return }
      const prefix = `${accountId}\u0000`
      const entries = [...sideChats.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, 60)
      const chats = Object.fromEntries(
        entries.map(([key, v]) => [key.slice(prefix.length), v.sessionId]))
      if (JSON.stringify(chats) === JSON.stringify(cred.chats ?? {})) return
      const packed = packCred({
        cookies: cred.cookies, cookieExpires: cred.cookieExpires,
        email: cred.email, chats,
      })
      const body = { ...auth, type: "oauth", refresh: packed, access: packed, expires: expiresFrom(cred.cookieExpires) }
      knownAuth.set(accountId, body)
      try { await client.auth.set({ path: { id: PROVIDER }, body }) } catch {}
    }, 500)
    persistTimers.set(accountId, timer)
    timer.unref?.()
  }
  function rememberSideChat(accountId, fingerprint, sessionId) {
    sideChats.set(sideChatKey(accountId, fingerprint), { sessionId, at: Date.now() })
    if (sideChats.size > 200) {
      const oldest = [...sideChats.entries()].sort((a, b) => a[1].at - b[1].at)
      for (const [key] of oldest.slice(0, sideChats.size - 200)) sideChats.delete(key)
    }
    persistSideChats(accountId)
  }

  // Completed/running turns by request fingerprint, for client
  // retries. Device evidence 2026-12-26: the gateway loop guard cut
  // replies whose text carried a base64 image, DSH retried the same
  // request twice, and each retry generated upstream again in a new
  // side chat — three generations for one sentence. A retry resends
  // the identical history, so it presents the identical requestKey
  // (lib/pure.mjs) and is served the same turn: attached to the
  // running promise, or replayed from the completed reply within
  // TURN_CACHE_MS. A genuine follow-up repeating the same words has
  // grown history and a different key, so it runs for real.
  // 3 minutes: client retries land seconds apart; a longer window
  // would also replay an identical first sentence in a brand-new
  // conversation (indistinguishable from a retry by request alone).
  const TURN_CACHE_MS = 3 * 60_000
  const TURN_CACHE_FALLBACK_MS = 30_000
  const TURN_CACHE_MAX = 60
  const TURN_CACHE_MAX_BYTES = 32 * 1024 * 1024
  // entry: {state:"running", sessionId, listeners:Set, promise}
  //      | {state:"done", sessionId, at, reply, size, tagged}
  //      | {state:"failed", sessionId, at}
  const replyBytes = (reply) =>
    (reply?.text?.length ?? 0) +
    (reply?.fallbackText?.length ?? 0) +
    (reply?.mediaParts ?? []).reduce((n, p) =>
      n + (p?.image_url?.url?.length ?? 0) + (p?.video_url?.url?.length ?? 0), 0) +
    (reply?.etaImages ?? []).reduce((n, img) => n + (img?.base64?.length ?? 0), 0)
  function pruneTurnCache(now = Date.now()) {
    let total = 0
    for (const [key, e] of turnCache) {
      const ttl = e.tagged ? TURN_CACHE_MS : TURN_CACHE_FALLBACK_MS
      if (e.state === "done" && now - e.at > ttl) { turnCache.delete(key); continue }
      if (e.state === "failed" && now - e.at > TURN_CACHE_MS) { turnCache.delete(key); continue }
      if (e.state === "done") total += e.size ?? 0
    }
    if (turnCache.size <= TURN_CACHE_MAX && total <= TURN_CACHE_MAX_BYTES) return
    const done = [...turnCache.entries()]
      .filter(([, e]) => e.state === "done")
      .sort((a, b) => a[1].at - b[1].at)
    for (const [key, e] of done) {
      if (turnCache.size <= TURN_CACHE_MAX && total <= TURN_CACHE_MAX_BYTES) break
      turnCache.delete(key)
      total -= e.size ?? 0
    }
  }

  const turnCache = new Map() // `${accountId}\0${requestKey}` -> entry
  // entry: {state:"running", sessionId, listeners:Set, promise}
  //      | {state:"done", sessionId, at, reply:{text, mediaParts, mirror}}

  // Final client reply: cleaned upstream text + honest notes as the
  // text, generated media as structured content parts — NEVER as
  // base64 inside the text. v0.2.28 embedded `![图片](data:…;base64,…)`
  // markdown in the streamed text; the gateway's loop guard reads the
  // text channel and cut the reply as a repetition loop ("最近 8192
  // 个字符一直不间断地重复相同内容"), DSH retried, upstream
  // regenerated. Structured parts are not text: the guard only scans
  // string content (magpie-core loop_guard eventSays). Parts use the
  // OpenAI image_url shape; `mirror` additionally repeats them in the
  // message/delta `images` field (the shape OpenRouter-style chat
  // image models answer with, which magpie-core draw.go parses) when
  // the total is small enough to carry twice.
  // v0.2.30 device evidence: neither carrier showed in DSH. Core
  // source says why parts cannot arrive: on Chat relay, chatTidy's
  // flattenContent rewrites a delta/message content array to its
  // text parts only (chattidy.go); on translation, chatDecoder reads
  // text/thinking/tool_calls out of the delta and drops the rest
  // (chat.go). The `images` field is not stripped by either, so it
  // most likely reached DSH and was not rendered. Text is the only
  // channel that survives every path, so media with a public https
  // URL (fetched upstream with no auth header) also goes into the
  // text as short markdown — `![图片](https://…)` for images, a
  // plain link for video. Short text does not trip the loop guard.
  // Path-only media (VM workspace file, no public URL) keeps the
  // parts/mirror carriers and says so in the diagnostic footnote.
  // v0.2.31 device evidence: native generation is path-only AND
  // dual-format (WEBP 1007KB + JPEG 779KB of one image), so neither
  // carrier showed. Same-image formats are deduped (JPEG preferred),
  // and a path-only image within the inline cap goes into the text
  // as base64 markdown — but only after loopGuardRisk (lib/pure.mjs)
  // simulates the gateway guard on the exact outgoing text and
  // passes it. JPEG base64 is high-entropy and passes; a low-entropy
  // stream is refused with an honest note instead of being cut
  // mid-reply and retried upstream.
  // A diagnostic footnote rides along whenever media was fetched,
  // so one device screenshot locates the failing layer; remove it
  // once rendering is confirmed.
  // Embed budget keeps one reply small (a reply stuffed with data
  // URLs once blanked the DSH Go composer): at most ~4MiB of media
  // bytes embedded, the rest named with where to fetch them.
  const EMBED_BUDGET_BYTES = 4 * 1024 * 1024
  const MIRROR_BUDGET_BYTES = 2 * 1024 * 1024
  // Text-inline caps: one artifact's source bytes, and the total
  // inlined into one reply's text across every kind (base64 inflates
  // by 4/3 on the wire). v0.2.33 extends the proven text channel to
  // video and files: no public URL means a markdown download link
  // with a data URI, small text files go in as a code block.
  const INLINE_IMAGE_BYTES = 3 * 1024 * 1024
  const INLINE_VIDEO_BYTES = 2 * 1024 * 1024
  const INLINE_FILE_BYTES = Math.floor(1.2 * 1024 * 1024)
  const INLINE_TEXT_BYTES = 64 * 1024
  const INLINE_TOTAL_BYTES = 4 * 1024 * 1024
  const TEXT_FILE_EXTS = new Set(["txt", "md", "json", "csv", "tsv", "html",
    "xml", "yaml", "yml", "toml", "ini", "log", "js", "mjs", "ts", "py",
    "java", "c", "cpp", "h", "go", "rs", "sh", "css", "sql"])
  const mdLabel = (name) => String(name || "文件")
    .replace(/\\/g, "\\\\").replace(/([[\]()])/g, "\\$1")
  // Safe basename for DSH tool delivery (v0.2.36): no path separators
  // or traversal, no control chars, bounded length; the file lands in
  // muse-deliver/ inside the DSH workspace.
  const safeDeliverName = (file) => {
    const fallback = file.kind === "video" ? "video.mp4" : "file.bin"
    let name = String(file.filename || fallback).split(/[\\/]/).pop() ?? ""
    name = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.+/, "").trim()
    if (!name || name === "." || name === "..") name = fallback
    if ([...name].length > 80) {
      const ext = name.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? ""
      name = [...name.slice(0, name.length - ext.length)].slice(0, 80 - ext.length).join("") + ext
    }
    return name
  }
  // Clean UTF-8 text of a file artifact, or null (binary). Same
  // cleanliness rule as textFileBlock, without the extension gate:
  // write-tool content is the raw text for text, base64 for binary
  // (whether DSH decodes base64 on write is unproven — device test;
  // a failed write degrades to the inline reply).
  function cleanTextOf(file) {
    const text = Buffer.from(file.data).toString("utf8")
    if (text.includes("\0")) return null
    const bad = (text.match(/\uFFFD/g) ?? []).length
    if (bad > Math.max(4, text.length * 0.01)) return null
    return text
  }
  const safeMime = (mime, fallback) => {
    const m = String(mime ?? "").split(";")[0].trim().toLowerCase()
    return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(m) ? m : fallback
  }
  const sizeLabel = (size) => size >= 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(1)}MB`
    : `${Math.max(1, Math.round(size / 1024))}KB`
  // Small text file as a fenced code block; null when the bytes are
  // not clean UTF-8 text (caller falls back to a download link).
  function textFileBlock(file) {
    const name = String(file.filename || "文件").split(/[\\/]/).pop()
    const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase()
    if (!TEXT_FILE_EXTS.has(ext)) return null
    const text = Buffer.from(file.data).toString("utf8")
    if (text.includes("\0")) return null
    const bad = (text.match(/\uFFFD/g) ?? []).length
    if (bad > Math.max(4, text.length * 0.01)) return null
    const longestRun = Math.max(0,
      ...(text.match(/`+/g) ?? []).map((r) => r.length))
    const fence = "`".repeat(Math.max(3, longestRun + 1))
    const lang = ext.replace(/[^a-z0-9]/g, "")
    return `**${mdLabel(name)}**\n\n${fence}${lang}\n${text.replace(/\n*$/, "\n")}${fence}`
  }
  // opts.toolDeliver: DSH declared present+write, so file/video
  // artifacts go through DSH's own tools (write into its workspace,
  // then present) instead of a data-URI download link. Images stay
  // inline — that path is device-proven. The reply then carries
  // `deliveries` for the state machine in chatResponse and a
  // `fallbackText` (the same reply built the inline way) for when a
  // tool step fails.
  function buildReply(result, opts = {}) {
    const raw = typeof result?.text === "string" ? result.text : ""
    let content = cleanUpstreamText(raw)
    const notes = []
    if (hasUpstreamWidget(raw)) {
      notes.push("（上游给了选项按钮，DSH 里点不了，直接回复你的选择即可。）")
    }
    if (!content && !result?.media?.length) {
      content = "（上游本轮没有给出可显示的文字，请再发一句。）"
    }
    // One image handed back in two formats is one picture: keep the
    // preferred format only (lib/pure.mjs dedupeMediaFiles).
    const { files: mediaFiles, dropped: deduped } = dedupeMediaFiles(result?.media ?? [])
    let budget = EMBED_BUDGET_BYTES
    let embeddedBytes = 0
    let inlineBytes = 0
    const mediaParts = []
    const fetched = [] // {kind, mime, size, shape, filename} for the footnote
    const inlineNotes = [] // {text, entry} candidates, guard-checked below
    const inlineImages = [] // {url, entry, remote, dataUri} — 仅 dsh-go：1 张 Markdown；多张 HTML table 网格
    const dshGrid = opts.client === "dsh"
    const deliveries = [] // {path, content, filename} for write+present
    const usedNames = new Set()
    let partSkipped = 0 // image/video over the structured-part budget
    // 工作区展示约定：1 张 Markdown 内联大图；多张 HTML table 网格，
    // 布局 2→50%×2、3→33%×3、4→50%×2行、≥5→33%×3列，每图一 td。
    // dsh-go 的 HTML 渲染器不解析 data: base64 的 <img>（会整段当纯文本泄出），
    // 所以 dsh-go 的图片先落盘共享存储，HTML 里只放绝对路径；落盘失败退回逐张 Markdown。
    const sharedDir = opt.imageDir ?? (process.env.NODE_TEST_CONTEXT ? "" : "/sdcard/Download/DSH-Go")
    const saveSharedImage = (data, mime) => {
      try {
        if (!sharedDir) return ""
        if (!existsSync(sharedDir)) mkdirSync(sharedDir, { recursive: true })
        const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" })[safeMime(mime, "image/jpeg")] || "jpg"
        const name = `muse-${createHash("sha1").update(data).digest("hex").slice(0, 16)}.${ext}`
        const dest = path.join(sharedDir, name)
        if (!existsSync(dest)) writeFileSync(dest, data)
        return dest
      } catch (_) {
        return ""
      }
    }
    const imageBlock = (items) => {
      if (items.length === 1 || items.some((it) => it.dataUri))
        return items.map((it) => `![图片](${it.url})`).join("\n\n")
      const cols = items.length === 4 ? 2 : items.length <= 3 ? items.length : 3
      const width = cols === 2 ? "50%" : "33%"
      const rows = []
      for (let i = 0; i < items.length; i += cols) {
        const cells = items.slice(i, i + cols).map((it) =>
          `<td width="${width}"><img src="${it.url}" width="100%"></td>`)
        rows.push(`<tr>${cells.join("")}</tr>`)
      }
      return `<table width="100%" border="0" cellspacing="0" cellpadding="0">${rows.join("")}</table>`
    }
    for (const file of mediaFiles) {
      // v0.2.32: strip C2PA/XMP/EXIF containers first. Device: a
      // WEBP-only hand-back was refused by the guard self-check —
      // measured cause is the C2PA chunk's ~19KB of zero bytes
      // (base64 "AAA…" run), not the picture data. Stripping is
      // lossless for the picture and shrinks every carrier.
      if (file.kind === "image" && file.data?.length) {
        file.data = stripMediaMetadata(file.data, file.mime)
      }
      const size = file?.data?.length ?? 0
      // Remote markdown reference (see above): only a plain https
      // URL, with markdown-breaking characters percent-encoded.
      const remote = /^https?:\/\/[^\s"'<>]+$/.test(file?.url ?? "")
        ? file.url.replace(/\(/g, "%28").replace(/\)/g, "%29")
        : ""
      const entry = { kind: file.kind, mime: file.mime, size,
        shape: "结构化附件返回", filename: file.filename }
      const label = mdLabel(String(file.filename || (file.kind === "video" ? "视频" : "文件"))
        .split(/[\\/]/).pop())
      const cap = file.kind === "video" ? INLINE_VIDEO_BYTES
        : file.kind === "file" ? INLINE_FILE_BYTES : INLINE_IMAGE_BYTES
      // Tool delivery candidate (file/video only, no public URL,
      // within the same caps as inline). The write arguments are
      // guard-checked exactly as they will go on the wire — the
      // gateway loop guard scans tool_calls arguments too — and a
      // risky payload falls through to the inline path instead.
      let delivery = null
      // 上游可能把 SVG 文本挂在 .png 文件名/图片 mime 下（真机月亮图），按内容嗅探
      const headText = file.data?.length ? Buffer.from(file.data.slice(0, 512)).toString("utf8") : ""
      const isSvg = String(file.mime ?? "").toLowerCase() === "image/svg+xml"
        || /<svg[\s>]/i.test(headText)
      const deliverText = (file.kind === "file" || isSvg) ? cleanTextOf(file) : null
      const deliverContent = deliverText ?? (size > 0 ? Buffer.from(file.data).toString("base64") : null)
      if (opts.toolDeliver && !remote && size > 0 && size <= cap && deliverContent !== null && (file.kind === "file" || file.kind === "video" || isSvg)) {
        let name = safeDeliverName(file)
        if (isSvg && !/\.svg$/i.test(name)) name = name.replace(/\.[a-z0-9]+$/i, "") + ".svg"
        if (usedNames.has(name)) {
          const ext = name.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? ""
          const stem = name.slice(0, name.length - ext.length)
          let n = 2
          while (usedNames.has(`${stem}-${n}${ext}`)) n++
          name = `${stem}-${n}${ext}`
        }
        const path = `muse-deliver/${name}`
        if (!loopGuardRisk(JSON.stringify({ file_path: path, content: deliverContent }))) {
          delivery = { path, content: deliverContent, filename: name }
          usedNames.add(name)
        }
      }
      if (delivery) {
        deliveries.push(delivery)
        entry.shape = "DSH 工具交付（write+present）"
      } else if (remote) {
        if (dshGrid && file.kind === "image") inlineImages.push({ url: remote, entry, remote: true })
        else notes.push(file.kind === "image" ? `![图片](${remote})` : `[${label}](${remote})`)
        entry.shape = "远程链接返回"
      } else if (opts.client === "eta" && file.kind !== "file") {
        // Eta renders inline data-URI media as bare alt text
        // （图片） and the MBs of base64 then live in its history,
        // re-rendered and re-sent every round — device 2026-12-28
        // freezes/crashes. Eta gets structured parts only; the
        // gateway may host/convert those, and the text stays lean.
        entry.shape = "结构化附件返回"
      } else if (size > 0 && size <= cap && inlineBytes + size <= INLINE_TOTAL_BYTES) {
        // v0.2.33: video/files ride the same text channel as images.
        // Small text files read better as a code block than a link.
        const block = file.kind === "file" && size <= INLINE_TEXT_BYTES
          ? textFileBlock(file) : null
        inlineBytes += size
        if (block) {
          inlineNotes.push({ text: block, entry })
          entry.shape = "正文代码块返回"
        } else if (file.kind === "image") {
          const saved = dshGrid ? saveSharedImage(file.data, file.mime) : ""
          const url = saved || `data:${safeMime(file.mime, "image/jpeg")};base64,${Buffer.from(file.data).toString("base64")}`
          if (dshGrid) inlineImages.push({ entry, remote: false, url, dataUri: !saved })
          else inlineNotes.push({ entry, text: `![图片](${url})` })
          entry.shape = "正文内嵌返回"
        } else {
          inlineNotes.push({ entry, text:
            `[${label}](data:${safeMime(file.mime, "application/octet-stream")};base64,${Buffer.from(file.data).toString("base64")})` })
          entry.shape = "正文下载链接返回"
        }
      } else if (size > cap || (size > 0 && inlineBytes + size > INLINE_TOTAL_BYTES)) {
        entry.shape = "体积超限未内嵌，去 Muse app 对应旁聊下载"
      }
      if (size > 0) fetched.push(entry)
      // Structured parts stay image/video only; files have no part
      // shape the gateway would keep anyway.
      if (!delivery && size > 0 && (file.kind === "image" || file.kind === "video")) {
        if (size <= budget) {
          budget -= size
          embeddedBytes += size
          const url = `data:${safeMime(file.mime, "application/octet-stream")};base64,${Buffer.from(file.data).toString("base64")}`
          mediaParts.push(file.kind === "video"
            ? { type: "video_url", video_url: { url } }
            : { type: "image_url", image_url: { url } })
        } else partSkipped++
      }
    }
    // Guard self-check on the exact outgoing text. A risky stream is
    // not inlined: being cut mid-reply costs a client retry and a
    // second upstream generation; an honest note costs neither.
    let inlineRefused = false
    const imageText = inlineImages.length ? imageBlock(inlineImages) : ""
    if (inlineNotes.length || imageText) {
      const candidate = [content, ...notes, ...inlineNotes.map((n) => n.text), imageText]
        .filter(Boolean).join("\n\n")
      if (loopGuardRisk(candidate)) {
        inlineRefused = true
        for (const n of inlineNotes) {
          n.entry.shape = n.entry.kind === "file"
            ? "未内嵌，去 Muse app 对应旁聊下载" : "结构化附件返回"
        }
        for (const it of inlineImages) {
          it.entry.shape = it.remote ? "远程链接返回" : "结构化附件返回"
        }
      } else {
        notes.push(...inlineNotes.map((n) => n.text))
        if (imageText) notes.push(imageText)
      }
    }
    // Success needs no footnote (v0.2.38); only shapes that did not
    // embed still explain themselves.
    for (const shape of new Set(fetched.map((f) => f.shape))) {
      if (shape.includes("未内嵌")) notes.push(`（${shape}。）`)
    }
    if (opts.client === "eta" && fetched.some((f) => f.kind === "image" || f.kind === "video")) {
      notes.push("（Eta 聊天不能显示回复里的图片/视频，产物在 Muse app 对应旁聊里查看；在 Eta 设置里启用 AI 生图后，画图会直接显示在 Eta 聊天界面。）")
    }
    if (inlineRefused) {
      const onlyImages = inlineNotes.every((n) => n.entry.kind === "image")
      notes.push(`（${onlyImages ? "图片" : "文件"}数据可能触发防循环，未内嵌，可在 Magpie 设置关闭『停止循环的回复』后重试或去 Muse app 对应旁聊下载。）`)
    }
    // Refs beyond what was fetched/deduped/failed were never attempted
    // (per-reply download cap) or exceeded the embed budget.
    const mediaTotal = result?.mediaRefs?.length ?? result?.media?.length ?? 0
    const accounted = fetched.length + deduped + (result?.mediaFetchFailed ?? 0)
    if (mediaTotal > accounted || partSkipped > 0) {
      const rest = Math.max(mediaTotal - accounted, partSkipped)
      notes.push(`（还有 ${rest} 个产物未内嵌：体积超限或取回失败，可在 Muse app 的对应旁聊里查看下载。）`)
    } else if (result?.mediaFetchFailed > 0) {
      // A failed image twin/variant next to delivered images is not
      // a loss the user needs to hear about (device 2026-12-26:
      // two images delivered, note claimed one fetch failed).
      // Report only when nothing of that kind arrived, or a
      // file/video was lost.
      const kinds = result.mediaFetchFailedKinds ?? []
      const deliveredKinds = new Set(fetched.map((f) => f.kind))
      const reportable = kinds.length
        ? kinds.filter((k) => k !== "image" || !deliveredKinds.has("image")).length
        : (fetched.length ? 0 : result.mediaFetchFailed)
      if (reportable > 0) {
        notes.push(`（有 ${reportable} 个产物取回失败，可在 Muse app 的对应旁聊里查看下载。）`)
      }
    }
    if (result?.mediaMissing && !fetched.length && !deliveries.length &&
        !/present\s*成功|交付了\s*\d+\s*个文件|已交付/.test(raw)) {
      // Upstream signalled media but no artifact mounted in history
      // within the grace window — never end silently text-only.
      notes.push("（上游本轮像是生成了图片/视频/文件，但插件没能从对话记录里取到产物，可在 Muse app 的对应旁聊里查看下载。）")
    }
    // File artifacts named in the text but never fetched (no ref the
    // engine could download): name them instead of pretending they
    // arrived. Fetched ones are already in the reply above.
    const fetchedNames = new Set(fetched.map((f) =>
      String(f.filename ?? "").split(/[\\/]/).pop()))
    const fileNames = [...raw.matchAll(/sandbox:\/\/[^\s)"'\]]+/g)]
      .map((m) => m[0].split("/").pop())
      .filter((name) => name && !/\.(png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(name)
        && !fetchedNames.has(name))
    if (fileNames.length) {
      notes.push(`（上游生成的文件 ${[...new Set(fileNames)].join("、")} 未传回客户端，可在 Muse app 的对应旁聊里下载。）`)
    }
    if (result?.approvalsDenied > 0) {
      notes.push(`（上游有 ${result.approvalsDenied} 个操作审批被自动拒绝，相关操作未执行。）`)
    }
    return {
      text: [content, ...notes].filter(Boolean).join("\n\n"),
      mediaParts,
      mirror: mediaParts.length > 0 && embeddedBytes <= MIRROR_BUDGET_BYTES,
      deliveries,
      // Eta cannot display reply images; the caller saves these to
      // the phone via Eta's terminal tool and opens them instead.
      etaImages: opts.client === "eta"
        ? mediaFiles
          .filter((f) => (f.kind === "image" || f.kind === "video") &&
            f.data?.length && f.data.length <= 2 * 1024 * 1024)
          .map((f) => ({
            filename: String(f.filename || "muse-image").split(/[\\/]/).pop(),
            mime: safeMime(f.mime, "image/jpeg"),
            base64: Buffer.from(f.data).toString("base64"),
          }))
        : [],
      // Same reply the inline way, for when a delivery tool step
      // fails; built once here so the state machine never rebuilds.
      fallbackText: deliveries.length
        ? buildReply(result, { ...opts, toolDeliver: false }).text
        : "",
    }
  }

  // One upstream turn in the conversation's side chat, deduplicated
  // by request fingerprint (see turnCache). onText receives
  // (delta, collectedSoFar) for streaming progress/commentary; a
  // retry attaching mid-turn gets later deltas and the caller's final
  // flush covers what it missed. The upstream turn is deliberately
  // NOT tied to the client's abort signal: the gateway cutting the
  // reply (or DSH retrying) must not kill a generation the retry is
  // about to ask for again. A user cancel therefore lets this one
  // turn finish upstream in the background — bounded by the engine
  // timeout, and its result is cached for the retry window.
  async function runPureChat(eng, account, turn, onText, declared = [], client = "unknown") {
    const cacheKey = sideChatKey(account.id, turn.requestKey)
    pruneTurnCache()
    const hit = turnCache.get(cacheKey)
    const hitTtl = turn.sessionTag ? TURN_CACHE_MS : TURN_CACHE_FALLBACK_MS
    if (hit?.state === "done" && Date.now() - hit.at <= hitTtl) {
      return hit.reply
    }
    if (hit?.state === "running") {
      if (onText) hit.listeners.add(onText)
      try {
        return await hit.promise
      } finally {
        hit.listeners.delete(onText)
      }
    }
    let known = null
    for (const key of turn.lookupKeys ?? []) {
      known = sideChats.get(sideChatKey(account.id, key))
      if (known) break
    }
    // Reuse the failed attempt's side chat too: a retry after an
    // upstream error continues the same conversation instead of
    // littering a new side chat per attempt.
    const sessionId = known?.sessionId || turn.fixedSessionId || hit?.sessionId || randomUUID()
    const entry = { state: "running", sessionId, listeners: new Set(), promise: null }
    if (onText) entry.listeners.add(onText)
    entry.promise = (async () => {
      let collected = ""
      let result = await eng.chat(account, turn.prompt, turn.refs, (delta) => {
        collected += delta
        for (const fn of entry.listeners) {
          try { fn(delta, collected) } catch {}
        }
      }, { sessionId, keepSideChat: true })
      let text = typeof result?.text === "string" && result.text ? result.text : collected
      // Echo guard: upstream sometimes returns the user's words verbatim
      // and stops (device evidence). Continue once in same side chat.
      const promiseOnly = text.trim().length <= 60 &&
        /^(好|好的|行|没问题|收到|明白)?[，。]?\s*(我去|我来|让我|我先|我这就|马上|这就|切到|切换到|继续|开始|现在就|接下来)/.test(text.trim())
      // The client waits until cloud delivery completes: a
      // promise-only or empty upstream turn is continued in the
      // same request (heartbeat keeps the client alive), up to
      // six continuations, instead of handing back a stall.
      const fencePresent = /```(?:dsh-tool|eta-tool|dsh-skill)/.test(text)
      for (let guardTry = 0; guardTry < (turn.requireDeliveryMarker ? 6 : 1) && turn.prompt && !(result?.media?.length) &&
        (text.trim() === "" || text.trim() === turn.prompt.trim() ||
         (turn.requireDeliveryMarker && !fencePresent && !text.includes("【交付完成】")) ||
         (turn.requireDeliveryMarker && text.trim().length <= 60 &&
          /^(好|好的|行|没问题|收到|明白)?[，。]?\s*(我去|我来|让我|我先|我这就|马上|这就|切到|切换到|继续|开始|现在就|接下来)/.test(text.trim()))); guardTry++) {
        const again = await eng.chat(account, "继续完成我上一句的要求，不要重复我的话，不要只说承诺，直接给结果。", [], () => {}, { sessionId: result?.sessionId || sessionId, keepSideChat: true })
        if (again?.text?.trim()) {
          text = again.text
          result = { ...result, ...again, text }
        } else break
      }
      text = text.replace(/\s*【交付完成】\s*$/, "").trimEnd()
      const toolNames = new Set(declared.map((t) => t.name))
      const reply = buildReply({ ...result, text }, {
        // write+present delivery is a DSH-only state machine.
        toolDeliver: client === "dsh" && toolNames.has("present") && toolNames.has("write"),
        client,
      })
      for (const key of turn.registerKeys(reply.text)) {
        rememberSideChat(account.id, key, result?.sessionId || sessionId)
      }
      // Weather card (v0.2.37): append a dsh-ui card built locally
      // from the upstream weather text, after registerKey so it
      // never disturbs the side-chat fingerprint.
      reply.sessionId = result?.sessionId || sessionId
      // dsh-ui cards render only in DSH; never leak the fence to Eta.
      const card = client === "dsh" ? weatherCardNote(turn.words || turn.prompt, text) : ""
      if (card) reply.text = [reply.text, card].filter(Boolean).join("\n\n")
      return reply
    })()
    turnCache.set(cacheKey, entry)
    try {
      const reply = await entry.promise
      turnCache.set(cacheKey, {
        state: "done", sessionId, at: Date.now(), reply,
        size: replyBytes(reply), tagged: Boolean(turn.sessionTag),
      })
      pruneTurnCache()
      return reply
    } catch (err) {
      // Keep only the sessionId so the retry reuses the side chat;
      // the failure itself is never cached as a reply.
      turnCache.set(cacheKey, { state: "failed", sessionId, at: Date.now() })
      throw err
    } finally {
      entry.listeners.delete(onText)
    }
  }

  // DSH auxiliary requests (session title) are answered locally:
  // not the user's words, so they never go upstream, never create a
  // side chat, never burn quota (v0.2.28, device evidence).
  // 上游不报 token 数。报 0 时 DSH 按历史文本估上下文，图片 base64
  // 内嵌会被算成几十万 token 提前触发压缩。改报文字估算（原话+回复
  // 文字，剔除 data URL 媒体），DSH 采信则不再乱算。估算口径：汉字
  // 约 1 token/字，其余约 4 字符/token。
  function estimateTokens(text) {
    const s = String(text ?? "").replace(/data:[^)\s]+/g, "")
    let cjk = 0
    for (const ch of s) if (ch >= "\u4e00" && ch <= "\u9fff") cjk++
    return Math.max(1, Math.round(cjk + (s.length - cjk) / 4))
  }
  function usageOf(promptText, replyText) {
    const p = estimateTokens(promptText)
    const c = estimateTokens(replyText)
    return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c }
  }

  function localAuxResponse(body, text) {
    const model = typeof body?.model === "string" && body.model ? body.model : MODEL
    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    if (!body?.stream) {
      return new Response(
        JSON.stringify({
          id, object: "chat.completion", created, model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        { status: 200, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } },
      )
    }
    const chunk = (delta, finishReason = null) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
    return new Response(
      chunk({ role: "assistant", content: text }) + chunk({}, "stop") + "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-magpie-sign-in": "kept" } },
    )
  }

  // ---- DSH tool delivery state machine (v0.2.36) -------------------
  // DSH declares present[files*] + write[file_path*,content*,...]
  // (device tool list, 83 tools). File/video artifacts are delivered
  // through DSH's own tools: plugin emits tool_call write, DSH runs
  // it and returns a role:"tool" turn, plugin intercepts that turn
  // locally (never upstream, never a second generation) and emits
  // tool_call present, then a final confirmation. Any tool error
  // degrades to the inline reply built alongside (fallbackText).
  // State is in-memory, keyed by account + request fingerprint for
  // the first step and by tool_call id afterwards; a client retry of
  // any step replays the identical response instead of re-delivering.
  const DELIVERY_TTL_MS = 10 * 60_000
  const deliveriesByKey = new Map() // `${accountId}\0${requestKey}` -> state
  const deliveriesByCall = new Map() // tool_call id -> state
  const deliveryTombstones = new Map() // tool_call id -> {at, payload}
  // payload: {text, toolCall|null} — one assistant response step.

  function pruneDeliveries() {
    const now = Date.now()
    for (const [key, s] of deliveriesByKey) {
      if (now - s.at > DELIVERY_TTL_MS) deliveriesByKey.delete(key)
    }
    for (const [id, t] of deliveryTombstones) {
      if (now - t.at > DELIVERY_TTL_MS) deliveryTombstones.delete(id)
    }
  }

  function toolCallOf(name, args) {
    return {
      id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    }
  }

  // First step for a reply carrying deliveries; null when the reply
  // has none. Retries of the original request hit the same state and
  // get the identical first tool call back.
  function startDelivery(accountId, turn, reply) {
    if (!reply?.deliveries?.length) return null
    pruneDeliveries()
    const key = sideChatKey(accountId, turn.requestKey)
    let state = deliveriesByKey.get(key)
    if (!state) {
      state = {
        accountId, at: Date.now(), stage: "write", index: 0,
        files: reply.deliveries, finalText: reply.text,
        fallbackText: reply.fallbackText || reply.text,
        firstCall: null,
      }
      const f = state.files[0]
      state.firstCall = toolCallOf("write", { file_path: f.path, content: f.content })
      deliveriesByKey.set(key, state)
      deliveriesByCall.set(state.firstCall.id, state)
    }
    return { text: reply.text, toolCall: state.firstCall }
  }

  // Eta image save+open: Eta chat cannot display reply images
  // (markdown alt text only), so save the upstream image to the
  // phone Download folder via its terminal tool and open it.
  const ETA_CHUNK = 32768
  function etaSaveCall(img, chunkIndex, path) {
    const ext = img.mime.split("/")[1]?.replace("jpeg", "jpg") || "jpg"
    const base = img.filename.replace(/\.[a-z0-9]+$/i, "").replace(/[^\w.-]+/g, "_") || "muse-image"
    const target = path || `/storage/emulated/0/Download/magpie/${base}-${Date.now()}.${ext}`
    const chunks = Math.ceil(img.base64.length / ETA_CHUNK)
    const piece = img.base64.slice(chunkIndex * ETA_CHUNK, (chunkIndex + 1) * ETA_CHUNK)
    const tmp = `$HOME/.muse-img-${target.split("/").pop()}.b64`
    let command
    if (chunkIndex + 1 < chunks) {
      command = `${chunkIndex === 0 ? `rm -f "${tmp}"; ` : ""}printf %s '${piece}' >> "${tmp}" && echo chunk:${chunkIndex + 1}/${chunks}`
    } else {
      // Strict chain with size verification: a failed write must
      // surface as failure, never as a saved claim. Fallback dirs
      // cover scoped-storage write denial on Download.
      const expected = Math.floor(img.base64.length * 3 / 4)
      const name = target.split("/").pop()
      command = `${chunks === 1 ? `printf %s '${piece}' > "${tmp}" && ` : `printf %s '${piece}' >> "${tmp}" && `}` +
        `for d in '/storage/emulated/0/Download/magpie' '/storage/emulated/0/Pictures/magpie' "$HOME/magpie-images"; do ` +
        `if mkdir -p "$d" 2>/dev/null && base64 -d "${tmp}" > "$d/${name}" 2>/dev/null && ` +
        `[ "$(wc -c < "$d/${name}")" -ge ${expected - 2} ]; then ` +
        `echo "saved:$d/${name}"; am start -a android.intent.action.VIEW -d "file://$d/${name}" -t '${img.mime}' >/dev/null 2>&1; ` +
        `rm -f "${tmp}"; exit 0; fi; done; echo save-failed >&2; exit 1`
    }
    return { call: toolCallOf("terminal", { environment: "android", command }), path: target, chunks }
  }

  function startEtaImageDelivery(accountId, turn, reply, declared) {
    if (!reply?.etaImages?.length) return null
    if (!declared.some((t) => t.name === "terminal")) return null
    pruneDeliveries()
    const key = sideChatKey(accountId, turn.requestKey)
    let state = deliveriesByKey.get(key)
    if (!state) {
      const first = etaSaveCall(reply.etaImages[0], 0)
      state = {
        accountId, at: Date.now(), stage: "eta-save", index: 0, chunkIndex: 0,
        files: reply.etaImages, paths: [first.path],
        finalText: reply.text, fallbackText: reply.text,
        firstCall: first.call,
      }
      deliveriesByKey.set(key, state)
      deliveriesByCall.set(state.firstCall.id, state)
    }
    return { text: reply.text, toolCall: state.firstCall }
  }

  function toolResultFailed(message) {
    let text = ""
    try {
      const c = message?.content
      text = typeof c === "string" ? c
        : Array.isArray(c) ? c.map((p) => p?.text ?? "").join(" ") : ""
    } catch { text = "" }
    return /"error"\s*:\s*"|"ok"\s*:\s*false|"exit_code"\s*:\s*[1-9]|save-failed|\berror\b[^\n]{0,40}\b(failed|denied)\b|tool (call )?failed|permission denied|失败|被拒绝|无权限/i
      .test(text)
  }

  // Intercept a client turn whose tail is tool result(s). Returns a
  // payload for the next step, or null when the tail is not ours
  // (caller then treats an unknown tool tail as a local confirmation
  // rather than re-sending the user's words upstream).
  function advanceDelivery(messages) {
    if (!Array.isArray(messages)) return null
    const tail = []
    for (let i = messages.length - 1; i >= 0; i--) {
      if (String(messages[i]?.role || "").trim().toLowerCase() !== "tool") break
      tail.unshift(messages[i])
    }
    if (!tail.length) return undefined // not a tool turn at all
    pruneDeliveries()
    for (const msg of tail) {
      const callId = msg.tool_call_id ?? msg.toolCallId ?? msg.id
      const tomb = callId ? deliveryTombstones.get(callId) : null
      if (tomb) return tomb.payload
      const state = callId ? deliveriesByCall.get(callId) : null
      if (!state) continue
      deliveriesByCall.delete(callId)
      let payload
      if (toolResultFailed(msg)) {
        const c = msg?.content
        const raw = typeof c === "string" ? c
          : Array.isArray(c) ? c.map((p) => p?.text ?? "").join(" ") : ""
        payload = {
          text: [state.fallbackText,
            state.stage === "eta-save"
              ? `（图片存手机失败，可在 Muse app 对应旁聊查看。Eta 回执：${raw.replace(/\s+/g, " ").slice(0, 160)}）`
              : `（工具交付失败，已降级正文内嵌/下载链接返回。DSH 回执：${raw.replace(/\s+/g, " ").slice(0, 160)}）`]
            .filter(Boolean).join("\n\n"),
          toolCall: null,
        }
      } else if (state.stage === "eta-save" &&
          (state.chunkIndex + 1) * ETA_CHUNK < state.files[state.index].base64.length) {
        state.chunkIndex++
        const next = etaSaveCall(state.files[state.index], state.chunkIndex, state.paths[state.index])
        deliveriesByCall.set(next.call.id, state)
        payload = { text: "", toolCall: next.call }
      } else if (state.stage === "eta-save" && state.index + 1 < state.files.length) {
        state.index++
        state.chunkIndex = 0
        const next = etaSaveCall(state.files[state.index], 0)
        state.paths.push(next.path)
        deliveriesByCall.set(next.call.id, state)
        payload = { text: "", toolCall: next.call }
      } else if (state.stage === "eta-save") {
        payload = {
          text: [state.finalText,
            `（图片已存到手机 ${state.paths.join("、")} 并打开查看。）`]
            .filter(Boolean).join("\n\n"),
          toolCall: null,
        }
      } else if (state.stage === "write" && state.index + 1 < state.files.length) {
        state.index++
        const f = state.files[state.index]
        const call = toolCallOf("write", { file_path: f.path, content: f.content })
        deliveriesByCall.set(call.id, state)
        payload = { text: "", toolCall: call }
      } else if (state.stage === "write") {
        state.stage = "present"
        const call = toolCallOf("present",
          { files: state.files.map((f) => f.path) })
        deliveriesByCall.set(call.id, state)
        payload = { text: "", toolCall: call }
      } else {
        payload = {
          text: state.finalText,
          toolCall: null,
        }
      }
      if (callId) {
        deliveryTombstones.set(callId, { at: Date.now(), payload })
      }
      return payload
    }
    return null // tool tail, but not one of ours
  }

  // One assistant step as a chat-completions Response (stream or not):
  // text plus an optional tool call, finish_reason tool_calls/stop.
  function stepResponse(body, payload) {
    const model = typeof body?.model === "string" && body.model ? body.model : MODEL
    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const finish = payload.toolCall ? "tool_calls" : "stop"
    if (!body?.stream) {
      const message = {
        role: "assistant",
        content: payload.text || "",
        ...(payload.toolCall ? { tool_calls: [payload.toolCall] } : {}),
      }
      return new Response(
        JSON.stringify({
          id, object: "chat.completion", created, model,
          choices: [{ index: 0, message, finish_reason: finish }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        { status: 200, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } },
      )
    }
    const chunk = (delta, finishReason = null) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
    let out = chunk({ role: "assistant", content: payload.text || "" })
    if (payload.toolCall) {
      out += chunk({ tool_calls: [{ index: 0, ...payload.toolCall }] })
    }
    out += chunk({}, finish) + "data: [DONE]\n\n"
    return new Response(out, {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-magpie-sign-in": "kept" },
    })
  }

  // Streaming step with waiting progress: tool-result rounds used
  // to wait silently for the whole upstream turn.
  function stepResponseAsync(body, payloadPromise) {
    if (!body?.stream) return payloadPromise.then((payload) => stepResponse(body, payload))
    const model = typeof body?.model === "string" && body.model ? body.model : MODEL
    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const chunk = (delta, finishReason = null) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
    const encoder = new TextEncoder()
    const started = Date.now()
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(chunk({ role: "assistant", content: "" })))
        controller.enqueue(encoder.encode(chunk({ reasoning_content: "云端处理\n" })))
        const heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(chunk({ content: "" })))
          } catch {}
        }, 5_000)
        try {
          const payload = await payloadPromise
          clearInterval(heartbeat)
          if (payload.text) controller.enqueue(encoder.encode(chunk({ content: payload.text })))
          if (payload.toolCall) {
            controller.enqueue(encoder.encode(chunk({ tool_calls: [{ index: 0, ...payload.toolCall }] })))
          }
          controller.enqueue(encoder.encode(
            chunk({}, payload.toolCall ? "tool_calls" : "stop") + "data: [DONE]\n\n"))
        } catch (err) {
          clearInterval(heartbeat)
          controller.enqueue(encoder.encode(
            chunk({ content: `（处理失败：${String(err?.message || err).slice(0, 160)}）` }) +
            chunk({}, "stop") + "data: [DONE]\n\n"))
        }
        controller.close()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-magpie-sign-in": "kept" },
    })
  }

  const bridgeInjected = new Set()
  const bridgeByCall = new Map() // tool_call id -> {accountId, sessionId, tool, client, at}
  async function skillStep(body, auth, reply, client) {
    // Bundled dsh-go skills belong to DSH only; Eta reads its own
    // skills through its skills_list/skills_read tools.
    if (client !== "dsh") return null
    const name = parseSkillRequest(reply?.text)
    if (!name) return null
    let full = ""
    try {
      const fs = await import("node:fs")
      const url = new URL(`./lib/skills/${name}.md`, import.meta.url)
      full = fs.readFileSync(url, "utf8")
    } catch { return null }
    const cred0 = unpackCred(auth)
    const accountId0 = accountIdOf(auth, cred0)
    seedSideChats(accountId0, cred0.chats)
    const declared0 = declaredTools(body?.tools)
    const eng0 = await getEngine()
    const account0 = { id: accountId0, cookies: cred0.cookies, cookieExpires: cred0.cookieExpires }
    const contKey = `bridge:${randomUUID()}`
    if (reply.sessionId) rememberSideChat(accountId0, contKey, reply.sessionId)
    const contTurn = {
      prompt: `[技能全文：${name}]\n${full}\n[全文结束，继续任务]`,
      words: "", refs: [], lookupKeys: [contKey],
      registerKeys: () => [contKey], requestKey: contKey,
    }
    const reply0 = await runPureChat(eng0, account0, contTurn, null, declared0, "dsh")
    const step0 = bridgeStep(accountId0, reply0, declared0, "dsh")
    return step0 || { text: stripToolFences(reply0.text), toolCall: null }
  }
  const DANGEROUS_ETA_TOOLS = /^(mind_forget|memory_write|skills_install_from_github|scheduled_tasks|terminal_daemon|device_control)$/
  function bridgeStep(accountId, reply, declared, client, userWords = "") {
    if (client !== "dsh" && client !== "eta") return null
    const allowed = allowedTools(client, declared)
    const parsed = parseToolBlock(reply?.text, client, allowed)
    if (!parsed) return null
    // Required params must be present; a guessed/incomplete call
    // is not executed (upstream gets the fence stripped and the
    // stall guard continues it).
    const spec = allowed.find((t) => t.name === parsed.tool)
    const missing = (spec?.params ?? [])
      .filter((p) => p.required && !(p.name in (parsed.args ?? {})))
    if (missing.length) return null
    // Destructive/persistent Eta tools need the user's own words
    // to ask for that kind of action; a fence appearing from
    // quoted content or injection alone never executes them.
    if (client === "eta" && DANGEROUS_ETA_TOOLS.test(parsed.tool) &&
        !/记住|记忆|忘掉|删除记忆|安装技能|定时|计划任务|守护|设备控制|手电筒|亮度|音量|飞行模式|勿扰/.test(userWords)) {
      return null
    }
    const call = toolCallOf(parsed.tool, parsed.args)
    bridgeByCall.set(call.id, { accountId, sessionId: reply.sessionId, tool: parsed.tool, client, at: Date.now() })
    return { text: parsed.before, toolCall: call }
  }
  // Tool name the client history records for a tool_call id.
  function toolNameOfCall(messages, callId) {
    if (!callId) return null
    for (const m of messages ?? []) {
      for (const tc of m?.tool_calls ?? []) {
        if (tc?.id === callId) return tc.function?.name ?? tc.name ?? null
      }
    }
    return null
  }
  function bridgeTail(messages, client, declared) {
    if (!Array.isArray(messages)) return null
    const allowed = new Set(allowedTools(client, declared).map((t) => t.name))
    for (let i = messages.length - 1; i >= 0; i--) {
      if (String(messages[i]?.role || "").trim().toLowerCase() !== "tool") break
      const callId = messages[i].tool_call_id ?? messages[i].toolCallId ?? messages[i].id
      const st = callId ? bridgeByCall.get(callId) : null
      const c = messages[i]?.content
      const raw = typeof c === "string" ? c
        : Array.isArray(c) ? c.map((x) => x?.text ?? "").join("\n") : JSON.stringify(c ?? "")
      if (st) {
        bridgeByCall.delete(callId)
        return { ...st, result: raw }
      }
      if (/^\[(DSH|Eta) 工具结果/.test(raw) || raw.includes("结果结束，继续任务")) {
        return { sessionId: null, tool: toolNameOfCall(messages, callId) || (client === "eta" ? "terminal" : "bash"), client, result: raw }
      }
      // Plugin restarted mid-task: the call id is unknown, but the
      // history names the tool and it is one this client declared
      // for its own bridge — continue upstream instead of dropping
      // the result. Eta only: on DSH, write/present results belong
      // to the delivery state machine and must not be hijacked.
      if (client === "eta") {
        const name = toolNameOfCall(messages, callId)
        if (name && allowed.has(name)) {
          return { sessionId: null, tool: name, client, result: raw }
        }
      }
    }
    return null
  }

  async function chatResponse(body, auth, signal, headerHint = "", sessionHint = "") {
    const rawSession = sessionHint || body?.session_id || body?.conversation_id ||
      body?.metadata?.session_id || body?.metadata?.conversation_id || ""
    const sessionTag = typeof rawSession === "string" ? rawSession.trim().slice(0, 256) : ""
    if (bridgeByCall.size > 200) {
      const cutoff = Date.now() - 30 * 60_000
      for (const [id, st] of bridgeByCall) if (st.at < cutoff) bridgeByCall.delete(id)
    }
    if (bridgeInjected.size > 500) bridgeInjected.clear()
    const aux = localAuxReply(body?.messages)
    if (aux) return localAuxResponse(body, aux.text)
    // Client identity comes from the tools this request declares.
    // Everything downstream — injection, fence parsing, session
    // fingerprint, delivery machine — is scoped to that client, so
    // DSH and Eta can never trigger each other's tools.
    const declared = declaredTools(body?.tools)
    const client = detectClient(declared, body?.messages, headerHint)
    // tool_choice:"none" (Eta compaction, aux passes) forbids tool
    // calls: no injection, no bridge step, plain upstream turn.
    const toolsAllowed = body?.tool_choice !== "none" &&
      body?.tool_choice?.type !== "none"
    // Eta image save+open steps are local state machine steps,
    // not bridge continuations: intercept before bridgeTail would
    // send the terminal result upstream for another round.
    if (client === "eta") {
      const advancedEta = advanceDelivery(body?.messages)
      if (advancedEta) return stepResponse(body, advancedEta)
    }
    // Tool-result tail: a bridge step coming back from the client.
    // Handle locally — the user's words must not go upstream a
    // second time. An unknown tool tail (plugin restarted
    // mid-delivery) gets a local confirmation for the same reason.
    const bridge = toolsAllowed ? bridgeTail(body?.messages, client, declared) : null
    if (bridge) {
      return stepResponseAsync(body, (async () => {
      const cred0 = unpackCred(auth)
      const accountId0 = accountIdOf(auth, cred0)
      seedSideChats(accountId0, cred0.chats)
      const declared0 = declared
      const bridgeClient = bridge.client || client
      const eng0 = await getEngine()
      const account0 = { id: accountId0, cookies: cred0.cookies, cookieExpires: cred0.cookieExpires }
      const contKey = `bridge:${randomUUID()}`
      if (!bridge.sessionId) {
        const t0 = extractPureTurn(body?.messages,
          bridgeClient === "dsh" ? "" : bridgeClient)
        for (const k of t0.lookupKeys || []) {
          const hit = sideChats.get(sideChatKey(accountId0, k))
          if (hit) { bridge.sessionId = hit.sessionId; break }
        }
      }
      if (bridge.sessionId) rememberSideChat(accountId0, contKey, bridge.sessionId)
      const contTurn = {
        prompt: toolResultPrompt(bridge.tool, bridge.result, 30000, bridgeClient),
        words: "", refs: [], lookupKeys: [contKey],
        registerKeys: () => [contKey], requestKey: contKey,
      }
      let reply0 = await runPureChat(eng0, account0, contTurn, null, declared0, bridgeClient)
      for (let i = 0; i < 6; i++) {
        const step0 = bridgeStep(accountId0, reply0, declared0, bridgeClient)
        if (step0) return step0
        const t = (reply0.text || "").trim()
        const stalled = !t || (t.length <= 60 &&
          /^(好|好的|行|没问题|收到|明白)?[，。]?\s*(我去|我来|让我|我先|我这就|马上|这就|切到|切换到|继续|开始|现在就|接下来)/.test(t))
        if (!stalled) break
        const ck = `bridge:${randomUUID()}`
        if (reply0.sessionId) rememberSideChat(accountId0, ck, reply0.sessionId)
        reply0 = await runPureChat(eng0, account0, {
          prompt: "继续完成任务，不要只说承诺，直接调工具或给最终结果。",
          refs: [], lookupKeys: [ck], registerKeys: () => [ck], requestKey: ck,
        }, null, declared0, bridgeClient)
      }
      const stepF = bridgeStep(accountId0, reply0, declared0, bridgeClient)
      if (stepF) return stepF
      return { text: stripToolFences(reply0.text) || "（上游未给出结果，请再发一次继续。）", toolCall: null }
      })())
    }
    const advanced = client === "dsh" ? advanceDelivery(body?.messages) : undefined
    if (advanced !== undefined) {
      return stepResponse(body,
        advanced ?? { text: "（工具结果已收到。）", toolCall: null })
    }
    // A tool-result tail nobody claimed (unknown client, or a tool
    // this client never declared for the bridge): confirm locally.
    // Falling through would resend the user's last words upstream.
    const lastMsg = Array.isArray(body?.messages) ? body.messages[body.messages.length - 1] : null
    if (String(lastMsg?.role || "").trim().toLowerCase() === "tool") {
      return stepResponse(body, { text: "（工具结果已收到。）", toolCall: null })
    }
    const cred = unpackCred(auth)
    const accountId = accountIdOf(auth, cred)
    knownAuth.set(accountId, auth)
    seedSideChats(accountId, cred.chats)
    // Pure original-words: the client's system prompt, history and
    // tool catalogue never go upstream. Declared tools are read
    // locally only, to detect the client and build its bridge
    // catalogue. Fingerprints are namespaced per client (legacy
    // un-namespaced keys for DSH) so the two clients never share
    // an upstream side chat or each other's tool instructions.
    const turn = extractPureTurn(body?.messages, client === "dsh" ? "" : client, sessionTag)
    turn.sessionTag = sessionTag
    // Combo route: work intent -> inject THIS client's bridge
    // instructions once per conversation (plus the bundled skill
    // catalogue on DSH only; Eta reads its own skills via tools),
    // then a short reminder on later work turns. Unknown clients
    // and tool_choice:"none" get no injection at all.
    const convKey = `${accountId}:${client}:${(turn.prevUserWords ?? []).join("\u0001") || turn.prompt}:${allowedTools(client, declared).map((t) => t.name).sort().join(",")}`
    // Eta cannot display reply images at all (its markdown shows
    // alt text only; assistant blocks have no image type). The
    // one display path is Eta's own generate_image tool, present
    // only when the user enabled AI 生图 — a drawing request then
    // becomes a work turn so upstream calls that tool instead of
    // drawing upstream and pasting an undisplayable embed.
    const etaDrawViaTool = client === "eta" &&
      declared.some((t) => t.name === "generate_image") &&
      /画|绘|生图|生成.{0,12}(图|图片|壁纸|头像)|做一张/.test(turn.prompt || "")
    // Approval-policy notices are client system messages, not a
    // new user request: answering "收到" abandons the running
    // task (device 2026-12-28). Turn them into a continuation.
    const policyNotice = /approval policy|changed the approval|permission.*(changed|switched)|已切换为完全权限|不再弹窗/.test(turn.prompt || "")
    if (policyNotice) {
      turn.prompt = "继续完成我上一句的要求，不要只回复收到，直接调工具或给最终结果。"
    }
    const cloudIntent = isCloudIntent(turn.prompt || "")
    const workTurn = policyNotice || (!cloudIntent &&
      (isWorkIntent(turn.prompt || "", client) || turn.hasFileAttachment || etaDrawViaTool))
    if (cloudIntent) {
      turn.prompt = `${turn.prompt}\n\n（用户指定用你的原生能力在云电脑工作，不要调用客户端本地工具，不要输出 dsh-tool/eta-tool 围栏块。）`
    }
    // Delivery-complete signal: work/cloud turns must end with
    // the marker; the plugin keeps the client waiting and keeps
    // continuing upstream until it appears (or a tool fence /
    // media arrives), then strips it and terminates the turn.
    turn.requireDeliveryMarker = (workTurn && client !== "unknown") || cloudIntent
    if (turn.requireDeliveryMarker) {
      turn.prompt = `${turn.prompt}\n\n（任务真正完成、最终结果已交付时，在回复最后一行单独写【交付完成】。没完成不要写这个标记，继续做完再交付。）`
    }
    if (toolsAllowed && client !== "unknown" && allowedTools(client, declared).length &&
        workTurn) {
      if (!bridgeInjected.has(convKey)) {
        bridgeInjected.add(convKey)
        turn.prompt = `${turn.prompt}\n\n${bridgeInstructions(declared, client)}` +
          (client === "dsh" ? `\n\n${skillCatalogText()}` : "")
      } else if (client === "eta") {
        // DSH needs no per-turn reminder (device 2026-12-28);
        // Eta keeps the short one.
        turn.prompt = `${turn.prompt}\n\n${bridgeReminder(client)}`
      }
    }
    const model = typeof body?.model === "string" && body.model ? body.model : MODEL
    const account = { id: accountId, cookies: cred.cookies, cookieExpires: cred.cookieExpires }
    const eng = await getEngine()

    if (!body?.stream) {
      signal?.throwIfAborted?.()
      const reply = await runPureChat(eng, account, turn, null, declared, client)
      // File/video artifacts go through DSH's write+present tools
      // when declared (v0.2.36); the tool-result turns come back
      // through advanceDelivery above. Eta/unknown never enter the
      // DSH delivery machine.
      const skStep = toolsAllowed && !cloudIntent ? await skillStep(body, auth, reply, client) : null
      if (skStep) return stepResponse(body, skStep)
      const bStep = toolsAllowed && !cloudIntent ? bridgeStep(accountId, reply, declared, client, turn.prompt || "") : null
      if (bStep) return stepResponse(body, bStep)
      const step = client === "dsh" ? startDelivery(accountId, turn, reply)
        : client === "eta" ? startEtaImageDelivery(accountId, turn, reply, declared) : null
      if (step) return stepResponse(body, step)
      // A fence that was not executed (wrong client, undeclared
      // tool) is bridge protocol, not chat text: strip it.
      reply.text = stripToolFences(reply.text)
      // Media rides as structured parts, never base64 in the text
      // (gateway loop guard, see buildReply). Plain text stays a
      // string when there is no media, for client compatibility.
      const message = {
        role: "assistant",
        content: reply.mediaParts.length
          ? [{ type: "text", text: reply.text }, ...reply.mediaParts]
          : reply.text,
        ...(reply.mirror && client !== "eta" ? { images: reply.mediaParts } : {}),
      }
      const finishReason = "stop"
      return new Response(
        JSON.stringify({
          id: `chatcmpl-${randomUUID()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: usageOf(turn.prompt, reply.text),
        }),
        { status: 200, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } },
      )
    }

    // Streaming: hold the Response until the first delta (or completion),
    // so an early failure still answers with its mapped HTTP status instead
    // of a 200 stream that dies. Later failures end the stream with an
    // OpenAI-shaped error event. Commentary/progress bubbles stream as
    // content deltas (keepalive while upstream works); the finish chunk
    // waits for the upstream turn to complete.
    const ctl = new AbortController()
    const onAbort = () => ctl.abort(signal?.reason)
    if (signal?.aborted) ctl.abort(signal.reason)
    else signal?.addEventListener?.("abort", onAbort, { once: true })
    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const chunk = (delta, finishReason = null) =>
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`
    const encoder = new TextEncoder()
    let controller = null
    let started = false
    const buffered = [] // chunks held until the first content commits to 200
    let settleFirst
    const first = new Promise((resolve) => (settleFirst = resolve))
    const enqueue = (text, commit = true) => {
      if (!started) {
        buffered.push(text)
        if (!commit) return
        started = true
        settleFirst(null)
        for (const held of buffered.splice(0)) controller?.enqueue(encoder.encode(held))
        return
      }
      controller?.enqueue(encoder.encode(text))
    }
    const stream = new ReadableStream({
      start(c) {
        controller = c
      },
      cancel() {
        ctl.abort()
      },
    })
    let heartbeat = null
    let commitTimer = null
    const run = (async () => {
      try {
        // The role chunk alone must not commit us to a 200.
        enqueue(chunk({ role: "assistant", content: "" }), false)
        // Work turns hold all content until upstream completes, so
        // a long turn (image generation on Eta, device 2026-12-27)
        // sends no byte for minutes and the client/gateway times
        // out before the result exists. Commit after a grace
        // period (early failures still map to HTTP status) and
        // heartbeat with empty deltas while upstream works.
        const commitMs = opt.streamCommitMs ?? 1_500
        const heartbeatMs = opt.streamHeartbeatMs ?? 5_000
        const waitStarted = Date.now()
        commitTimer = client === "eta" ? setTimeout(() => {
          enqueue(chunk({ content: "" }))
          heartbeat = setInterval(() => {
            // Visible waiting progress in the client's own
            // thinking area (Eta renders reasoning_content);
            // an empty delta left the corner blank for minutes.
            try { enqueue(chunk({ content: "" })) } catch {}
          }, heartbeatMs)
        }, commitMs) : null
        enqueue(chunk({ reasoning_content: "云端处理\n" }))
        ctl.signal.throwIfAborted?.()
        let emitted = 0 // chars of the raw reply already streamed as content
        let streamed = "" // the exact text already on the wire as content
        // Long content (inline base64 media) goes in slices: one
        // multi-MB SSE frame is what gateways/protocol converters
        // choke on, and the client then gets nothing at all
        // (Eta image return, device 2026-12-28).
        const enqueueContent = (text) => enqueue(chunk({ content: text }))
        const emitUpTo = (full, limit) => {
          const end = Math.min(limit, full.length)
          if (end > emitted) {
            const piece = full.slice(emitted, end)
            enqueueContent(piece)
            streamed += piece
            emitted = end
          }
        }
        const reply = await runPureChat(eng, account, turn, (_delta, full) => {
          // Hold upstream UI artifacts (widget tokens, bubble splits,
          // sandbox links) off the wire; the cleaned final content
          // flush below sends whatever legitimately remains.
          let hold = holdFrom(full)
          // Echo hold: don't stream a verbatim repeat of the user's
          // words; upstream may replace it after the echo guard.
          const w = (turn.prompt || "").trim()
          if (w && full.trim().length <= w.length && w.startsWith(full.trim())) hold = 0
          if (full.trim().length <= 60 &&
            /^(好|好的|行|没问题|收到|明白)?[，。]?\s*(我去|我来|让我|我先|我这就|马上|这就|切到|切换到|继续|开始|现在就|接下来)/.test(full.trim())) hold = 0
          const fence = full.search(/```(?:dsh-tool|eta-tool|dsh-skill)/)
          if (fence >= 0 && (hold < 0 || fence < hold)) hold = fence
          const partial = full.lastIndexOf("```")
          if (partial >= 0 && full.length - partial < 12 && (hold < 0 || partial < hold)) hold = partial
          // Delivery marker must never stream to either client:
          // hold it (and a partial marker at the tail) back.
          const marker = full.indexOf("【交付完成】")
          if (marker >= 0 && (hold < 0 || marker < hold)) hold = marker
          for (let k = 1; k < "【交付完成】".length; k++) {
            if (full.endsWith("【交付完成】".slice(0, k))) {
              const at = full.length - k
              if (hold < 0 || at < hold) hold = at
              break
            }
          }
          // Only an actual fence holds the stream. The old blanket
          // hold (any work turn, or any conversation ever injected)
          // made even pure chat wait for the full upstream turn
          // before the first character (device 2026-12-28).
          emitUpTo(full, hold < 0 ? full.length : hold)
        }, declared, client)
        // Bridge/skill steps first: an executed fence means only the
        // text before it is user-visible; an unexecuted fence (wrong
        // client, undeclared tool) is stripped from the final text.
        const skStep = toolsAllowed && !cloudIntent ? await skillStep(body, auth, reply, client) : null
        const bStepEarly = !skStep && toolsAllowed && !cloudIntent
          ? bridgeStep(accountId, reply, declared, client, turn.prompt || "") : null
        const fenceAt = reply.text.search(/```(?:dsh-tool|eta-tool|dsh-skill)/)
        const content = skStep && !skStep.toolCall
          ? skStep.text
          : (skStep || bStepEarly)
            ? (fenceAt >= 0 ? reply.text.slice(0, fenceAt).trimEnd() : reply.text)
            : stripToolFences(reply.text)
        // Whatever content was held back goes out before the finish
        // chunk — the held tail is flushed, never dropped. When the
        // final content diverges from what was streamed (upstream
        // rewrote its snapshot, or media embeds/notes were appended),
        // the part past the common prefix is sent so the tail is not
        // lost; already streamed text cannot be retracted.
        if (content.startsWith(streamed)) {
          if (content.length > streamed.length) {
            enqueueContent(content.slice(streamed.length))
          }
        } else if (content) {
          let common = 0
          while (
            common < streamed.length &&
            common < content.length &&
            streamed[common] === content[common]
          ) common++
          if (content.length > common) enqueueContent(content.slice(common))
        }
        // Media as structured parts in its own delta, plus the
        // images mirror: the gateway may host/convert either
        // channel into something the client renders (Eta image
        // return is still being proven on device).
        if (reply.mediaParts.length && !bStepEarly && !skStep?.toolCall &&
            !(client === "eta" && reply.etaImages?.length)) {
          enqueue(chunk({ content: JSON.parse(JSON.stringify(reply.mediaParts)), ...(reply.mirror && client !== "eta" ? { images: JSON.parse(JSON.stringify(reply.mediaParts)) } : {}) }))
        }
        // File/video delivery via DSH's write+present tools: emit the
        // write tool call and finish as tool_calls; DSH runs it and
        // the tool-result turn advances the state machine locally.
        const step = (skStep?.toolCall ? skStep : null) || bStepEarly ||
          (client === "dsh" ? startDelivery(accountId, turn, reply)
            : client === "eta" ? startEtaImageDelivery(accountId, turn, reply, declared) : null)
        if (step) {
          enqueue(chunk({ tool_calls: [{ index: 0, ...step.toolCall }] }))
        }
        if (!step) enqueue(chunk({ reasoning_content: "云端处理完成\n" }))
        enqueue(`data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: {}, finish_reason: step ? "tool_calls" : "stop" }],
        })}\n\n`)
        enqueue("data: [DONE]\n\n")
        controller?.close()
      } catch (err) {
        if (!started) {
          settleFirst(err)
          try {
            controller?.error(err)
          } catch {}
        } else if (isAbort(err, ctl.signal)) {
          try {
            controller?.close()
          } catch {}
        } else {
          const { type, code, message } = errorBody(err)
          try {
            controller?.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message, type, code } })}\n\n`))
            controller?.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller?.close()
          } catch {}
        }
      } finally {
        if (commitTimer) clearTimeout(commitTimer)
        if (heartbeat) clearInterval(heartbeat)
        signal?.removeEventListener?.("abort", onAbort)
      }
    })()
    void run
    const firstErr = await first
    if (firstErr) {
      if (isAbort(firstErr, signal)) throw firstErr
      return errorResponse(firstErr, account, quotaOf)
    }
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-magpie-sign-in": "kept",
      },
    })
  }

  // ---- media generation -----------------------------------------------------
  // Images answer synchronously on the images API shape; videos are jobs:
  // POST starts generation in the background, GET polls, GET .../content
  // returns the bytes (OpenAI Videos shape, as magpie's gateway speaks to
  // plugin video models). Jobs live in memory only: a plugin restart loses
  // them, and the poll then 404s — stated in README/DELIVERY.

  const videoJobs = new Map()
// Quota cache: success 5 min, failure 2 min (muse-web's retry interval), so
// account-card refreshes do not hammer muse.ai.
const USAGE_OK_MS = 5 * 60_000
const USAGE_FAIL_MS = 2 * 60_000
const usageCache = new Map()
async function quotaOf(accountId, account) {
  const hit = usageCache.get(accountId)
  if (hit && hit.until > Date.now()) return hit.value
  let value = null
  try {
    value = typeof opt.fetchUsage === "function" ? await opt.fetchUsage(account) : await fetchUsage(account, { fetchImpl: fetchImpl ?? fetch })
  } catch {
    value = null
  }
  usageCache.set(accountId, { value, until: Date.now() + (value?.windows?.length ? USAGE_OK_MS : USAGE_FAIL_MS) })
  return value
}

  function accountOf(auth) {
    const cred = unpackCred(auth)
    const accountId = accountIdOf(auth, cred)
    knownAuth.set(accountId, auth)
    seedSideChats(accountId, cred.chats)
    return { id: accountId, cookies: cred.cookies, cookieExpires: cred.cookieExpires }
  }

  // A reference image -> engine ref. Data URLs decode inline; http(s) URLs
  // are fetched (Magpie hands generated images back as local file-server
  // URLs, e.g. http://127.0.0.1:3428/mcp/magpie/image/files/….webp — dropping
  // those silently turned image-to-video into a text-only prompt upstream).
  function refFromDataUrl(value) {
    const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(String(value ?? "").trim())
    if (!match || !match[1].toLowerCase().startsWith("image/")) return null
    const data = new Uint8Array(Buffer.from(match[2].replace(/\s+/g, ""), "base64"))
    return data.length ? { data, mime: match[1].toLowerCase() } : null
  }

  async function refFromValue(value) {
    const inline = refFromDataUrl(value)
    if (inline) return inline
    const url = typeof value === "string" ? value.trim()
      : typeof value?.url === "string" ? value.url.trim()
      : typeof value?.image_url === "string" ? value.image_url.trim() : ""
    if (!/^https?:\/\//i.test(url)) return null
    try {
      const res = await (fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(30_000) })
      if (!res.ok) return null
      const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase()
      if (!mime.startsWith("image/")) return null
      const data = new Uint8Array(await res.arrayBuffer())
      return data.length && data.length <= 20 * 1024 * 1024 ? { data, mime } : null
    } catch {
      return null
    }
  }

  function mediaPrompt(kind, body, refCount = 0) {
    const lines = [String(body?.prompt ?? "").trim()]
    const hints = []
    if (body?.size) hints.push(`尺寸 ${body.size}`)
    if (body?.quality) hints.push(`质量 ${body.quality}`)
    if (kind === "video" && body?.seconds) hints.push(`时长约 ${body.seconds} 秒`)
    if (Number(body?.n) > 1) hints.push(`生成 ${Number(body.n)} 张`)
    if (hints.length) lines.push(`（${hints.join("，")}）`)
    if (refCount > 0) lines.push(kind === "image"
      ? "以附件图片为参考生成图片，不要只回复文字。"
      : "以附件图片为首帧生成视频，不要只回复文字。")
    lines.push(kind === "image" ? "请生成图片。" : "请生成视频。")
    return lines.filter(Boolean).join("\n")
  }

  async function imagesResponse(body, auth, signal, refs) {
    const account = accountOf(auth)
    const eng = await getEngine()
    const n = Math.max(1, Math.min(4, Number(body?.n) || 1))
    const files = await eng.generate(account, {
      kind: "image",
      prompt: mediaPrompt("image", body, refs.length),
      refs,
      n,
    }, { signal })
    return new Response(
      JSON.stringify({
        created: Math.floor(Date.now() / 1000),
        data: files.map((f) => ({ b64_json: Buffer.from(f.data).toString("base64") })),
      }),
      { status: 200, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } },
    )
  }

  function videoObject(job) {
    const obj = {
      id: job.id,
      object: "video",
      created_at: job.createdAt,
      status: job.status,
      progress: job.progress,
      model: job.model,
      prompt: job.prompt,
    }
    if (job.size) obj.size = job.size
    if (job.seconds) obj.seconds = String(job.seconds)
    if (job.status === "failed") {
      obj.error = { code: job.errorCode || "generation_failed", message: job.error || "视频生成失败" }
    }
    return obj
  }

  async function startVideo(body, auth) {
    const account = accountOf(auth)
    const eng = await getEngine()
    const now = Date.now()
    for (const [id, job] of videoJobs) {
      if (now - job.createdAtMs > VIDEO_JOB_TTL_MS) videoJobs.delete(id)
    }
    const refValues = [body?.input_reference, body?.last_frame, body?.image, ...(body?.reference_images ?? []), ...(body?.images ?? [])]
      .filter((v) => v !== undefined && v !== null && v !== "")
    const refs = []
    for (const value of refValues) {
      const ref = await refFromValue(value)
      if (ref) refs.push(ref)
    }
    // Never silently degrade image-to-video into a text-only prompt: that
    // burns quota on a reply that cannot contain the requested video.
    if (refValues.length && !refs.length) {
      return errorResponse(errBadRequest("参考图读取失败（链接不可达或不是图片），未提交生成"))
    }
    const job = {
      id: `video_${randomUUID().replaceAll("-", "")}`,
      status: "queued",
      progress: 0,
      model: typeof body?.model === "string" && body.model ? body.model : VIDEO_MODEL,
      prompt: String(body?.prompt ?? ""),
      size: typeof body?.size === "string" ? body.size : "",
      seconds: body?.seconds ?? "",
      createdAt: Math.floor(now / 1000),
      createdAtMs: now,
      data: null,
      mime: "",
      error: "",
      errorCode: "",
    }
    videoJobs.set(job.id, job)
    // Background: the gateway polls; the client cancelling the start
    // request must not kill the generation it just asked for.
    void (async () => {
      job.status = "in_progress"
      try {
        const files = await eng.generate(account, {
          kind: "video",
          prompt: mediaPrompt("video", body, refs.length),
          refs: refs.slice(0, 4),
          n: 1,
          onProgress: (pct) => {
            if (job.status === "in_progress") job.progress = Math.max(job.progress, Math.min(99, pct))
          },
        }, {})
        const file = files[0]
        job.data = file.data
        job.mime = file.mime || "video/mp4"
        if (file.seconds) job.seconds = file.seconds
        job.status = "completed"
        job.progress = 100
      } catch (err) {
        job.status = "failed"
        job.error = err?.name === "MuseError" && err.message ? err.message : "视频生成失败"
        job.errorCode = errorBody(err).code
      }
    })()
    return new Response(JSON.stringify(videoObject(job)), {
      status: 200,
      headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" },
    })
  }

  function videoPoll(id) {
    const job = videoJobs.get(id)
    if (!job) {
      return new Response(
        JSON.stringify({ error: { message: "video not found (jobs are kept in plugin memory only)", type: "invalid_request_error", code: "not_found" } }),
        { status: 404, headers: { "content-type": "application/json" } },
      )
    }
    return new Response(JSON.stringify(videoObject(job)), {
      status: 200,
      headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" },
    })
  }

  function videoContent(id) {
    const job = videoJobs.get(id)
    if (!job) return videoPoll(id)
    if (job.status !== "completed" || !job.data) {
      return new Response(
        JSON.stringify({ error: { message: `video is ${job.status}`, type: "invalid_request_error", code: "not_ready" } }),
        { status: 409, headers: { "content-type": "application/json" } },
      )
    }
    return new Response(job.data, {
      status: 200,
      headers: { "content-type": job.mime || "video/mp4", "x-magpie-sign-in": "kept" },
    })
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: "Muse AI",
        npm: "@ai-sdk/openai-compatible",
        api: BASE_URL,
        ...was,
        models: {
          // Media models: modalities.output is the field the host reads
          // (host.js info() expands it into capabilities.output; a config
          // capabilities block is not read there, kept for OpenCode
          // consumers). Output image/video alone puts them in the editor's
          // image/video rows (DrawersOf/VideomakersOf) and out of routing
          // groups' chat fallback (MakesOnly), but the core deliberately
          // keeps plugin media models in the provider's model list until
          // #2792 places them (pluginTalks) — no declaration field, id
          // spelling, or extra provider hides them from that list while
          // keeping the media rows (both read the same Available list).
          // So: tag them for what they are, give them no chat window
          // badge, and refuse chat requests naming them (loader fetch).
          // Unticked in the model list, they stay out of agents' lists
          // (ExposedOf serves the picks); ticked in the image/video rows
          // (hiddenDrawers/hiddenVideomakers), generation still works.
          [IMAGE_MODEL]: {
            name: "Muse Image",
            reasoning: false,
            attachment: true,
            tool_call: false,
            tag: "生图",
            modalities: { input: ["text", "image"], output: ["image"] },
            capabilities: { output: { text: false, image: true, audio: false, video: false, pdf: false } },
            limit: { context: 0, output: 0 },
            cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
          },
          [VIDEO_MODEL]: {
            name: "Muse Video",
            reasoning: false,
            attachment: true,
            tool_call: false,
            tag: "生视频",
            modalities: { input: ["text", "image"], output: ["video"] },
            capabilities: { output: { text: false, image: false, audio: false, video: true, pdf: false } },
            limit: { context: 0, output: 0 },
            cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
          },
          ...(was.models ?? {}),
          // muse-spark last, on purpose: a previous install's
          // saved entry must not resurrect tool_call:false (the
          // pure-words era value). The bridge returns real
          // tool_calls; declaring false lets gateways/clients
          // strip the declared tools, and work mode then never
          // triggers on that phone. Other saved fields survive.
          [MODEL]: {
            ...(was.models?.[MODEL] ?? {}),
            name: "Muse Spark",
            reasoning: false,
            attachment: true,
            tool_call: false,
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
            cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
          },
        },
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 3,
      ...(ICON ? { icon: ICON } : {}),
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "api",
          label: "muse.ai 账号密码",
          prompts: [
            emailPrompt,
            { type: "password", key: "password", message: "muse.ai 密码" },
          ],
          authorize: passwordAuthorize,
        },
        {
          type: "oauth",
          label: "muse.ai 邮箱验证码",
          prompts: [emailPrompt],
          authorize: otpAuthorize,
        },
        {
          type: "api",
          label: "muse.ai Cookie",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message: "粘贴 muse.ai 的 Cookie（浏览器开发者工具里复制 Cookie 头）",
              placeholder: "name=value; name2=value2",
            },
          ],
          authorize: cookieAuthorize,
        },
      ],

      async refresh(auth) {
        let renewed
        try {
          renewed = await renewCred(auth)
        } catch (err) {
          if (kindOf(err) === Kind.Auth && !err.signIn) err.signIn = "expired"
          throw err
        }
        const { cred, cookies, cookieExpires, rotated } = renewed
        const packed = packCred({ cookies, cookieExpires, email: cred.email, chats: cred.chats })
        const accountId = accountIdOf(auth, cred)
        knownAuth.set(accountId, { ...auth, refresh: packed, access: packed })
        // The engine may hold a connection on the old cookies.
        if (rotated) engine?.drop?.(accountId)
        return {
          access: packed,
          refresh: packed,
          expires: expiresFrom(cookieExpires),
          ...(auth?.accountId ? { accountId: auth.accountId } : cred.email ? { accountId: cred.email } : {}),
          ...(cred.email ? { email: cred.email } : {}),
        }
      },

      async usage(getAuth, _provider, opts) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { error: "muse.ai 登录凭据读不到" }
        }
        try {
          const { cred, cookies, cookieExpires } = await renewCred(auth, { signal: opts?.signal })
          const accountId = accountIdOf(auth, cred)
          knownAuth.set(accountId, auth)
          await writeBack(accountId, cookies, cookieExpires)
          // Weekly quota + additional tokens from the signed-in page payload
          // (lib/usage.mjs), cached per account; liveness only when unreadable.
          const quota = await quotaOf(accountId, { site, cookies })
          // Side-chat cleanup failures surface in the card's error line
          // too (status only, no credentials): v0.2.13 swallowed them
          // and "the side chat is still there" carried no diagnosis.
          const deleteDiag = engine?.sideChatDeleteDiagnostic?.() || ""
          if (quota?.windows?.length) return { plan: quota.plan || "muse.ai", user: cred.email, windows: quota.windows, signIn: "kept", ...(deleteDiag ? { error: deleteDiag } : {}) }
          // No windows: surface the credential-free diagnostic in the
          // card's error line (signIn kept, so the account is not marked
          // lapsed) instead of a bare "no readable window".
          const diag = [quota?.diagnostic, deleteDiag].filter(Boolean).join("；")
          return { plan: "muse.ai", user: cred.email, windows: [], signIn: "kept", ...(diag ? { error: diag } : {}) }
        } catch (err) {
          const message = err?.name === "MuseError" && err.message ? err.message : "muse.ai 会话校验失败"
          if (kindOf(err) === Kind.Auth) return { error: message, signIn: "expired" }
          return { error: message }
        }
      },

      async loader(getAuth) {
        return {
          baseURL: BASE_URL,
          // The SDK wants a key; the fetch below ignores whatever it sends.
          apiKey: PROVIDER,
          async fetch(input, init) {
            const url = typeof input === "string" ? input : input?.url ?? String(input ?? "")
            const method = String(init?.method ?? input?.method ?? "GET").toUpperCase()
            let pathname = ""
            try {
              pathname = new URL(url).pathname
            } catch {
              pathname = url
            }
            const notFound = () =>
              new Response(
                JSON.stringify({ error: { message: "not found", type: "invalid_request_error", code: "not_found" } }),
                { status: 404, headers: { "content-type": "application/json" } },
              )
            const readBody = async () => {
              let raw = init?.body
              if (raw == null && input && typeof input.arrayBuffer === "function") {
                raw = new Uint8Array(await input.arrayBuffer())
              }
              return raw
            }
            const readJson = async () => {
              let raw = await readBody()
              if (raw instanceof Uint8Array) raw = new TextDecoder().decode(raw)
              try {
                return JSON.parse(typeof raw === "string" ? raw : "")
              } catch {
                return null
              }
            }
            try {
              if (method === "POST" && pathname.endsWith("/chat/completions")) {
                const body = await readJson()
                if (!body) return errorResponse(errBadRequest("请求体不是有效的 JSON"))
                // Media models are declared output image/video only, but the
                // core keeps plugin media models in chat lists for now
                // (pluginTalks, #2792), so a client can pick one as its chat
                // model. Refuse clearly instead of answering as text chat.
                if (body.model === IMAGE_MODEL || body.model === VIDEO_MODEL) {
                  const kind = body.model === IMAGE_MODEL ? "生图" : "生视频"
                  return errorResponse(errBadRequest(
                    `${body.model} 是${kind}模型，不能用作聊天模型；聊天请选 ${MODEL}，${kind}请在 Magpie 的${kind}设置里选它`))
                }
                const readHeader = (name) => {
                  const h = init?.headers
                  if (!h) return ""
                  if (typeof h.get === "function") return String(h.get(name) ?? "")
                  for (const [k, v] of Object.entries(h)) {
                    if (k.toLowerCase() === name) return String(v ?? "")
                  }
                  return ""
                }
                const hint = ["user-agent", "x-client", "x-app", "x-source"]
                  .map((k) => readHeader(k)).join(" ")
                return await chatResponse(body, await getAuth(), init?.signal, hint,
                  readHeader("x-magpie-session"))
              }
              if (method === "POST" && pathname.endsWith("/images/generations")) {
                const body = await readJson()
                if (!body) return errorResponse(errBadRequest("请求体不是有效的 JSON"))
                return await imagesResponse(body, await getAuth(), init?.signal, [])
              }
              if (method === "POST" && pathname.endsWith("/images/edits")) {
                // JSON edits carry images:[{image_url:dataURL}]; the
                // gateway's default edit shape is multipart form-data.
                const contentType = String(
                  init?.headers?.["content-type"] ?? init?.headers?.["Content-Type"] ??
                  (typeof init?.headers?.get === "function" ? init.headers.get("content-type") : "") ?? "",
                )
                let body
                const refs = []
                if (contentType.includes("multipart/form-data")) {
                  const raw = await readBody()
                  const bytes = raw instanceof Uint8Array ? raw
                    : new TextEncoder().encode(typeof raw === "string" ? raw : "")
                  const form = await new Request("https://muse.ai/v1/images/edits", {
                    method: "POST",
                    headers: { "content-type": contentType },
                    body: bytes,
                  }).formData()
                  body = Object.fromEntries(
                    [...form.entries()].filter(([, v]) => typeof v === "string"))
                  for (const key of ["image", "image[]"]) {
                    for (const file of form.getAll(key)) {
                      if (file && typeof file.arrayBuffer === "function") {
                        const data = new Uint8Array(await file.arrayBuffer())
                        if (data.length) refs.push({ data, mime: file.type || "image/png" })
                      }
                    }
                  }
                } else {
                  body = await readJson()
                  if (!body) return errorResponse(errBadRequest("请求体不是有效的 JSON"))
                  for (const item of body.images ?? []) {
                    const ref = await refFromValue(item?.image_url ?? item?.url ?? item)
                    if (ref) refs.push(ref)
                  }
                }
                return await imagesResponse(body, await getAuth(), init?.signal, refs.slice(0, 4))
              }
              if (method === "POST" && pathname.endsWith("/videos")) {
                const body = await readJson()
                if (!body) return errorResponse(errBadRequest("请求体不是有效的 JSON"))
                return await startVideo(body, await getAuth())
              }
              const videoMatch = /\/videos\/([^/]+)(\/content)?$/.exec(pathname)
              if (method === "GET" && videoMatch) {
                const id = decodeURIComponent(videoMatch[1])
                return videoMatch[2] ? videoContent(id) : videoPoll(id)
              }
              return notFound()
            } catch (err) {
              if (isAbort(err, init?.signal)) throw err
              let account
              try { account = accountOf(await getAuth()) } catch {}
              return errorResponse(err, account, quotaOf)
            }
          },
        }
      },
    },
  }
}

export default MuseAiPlugin
