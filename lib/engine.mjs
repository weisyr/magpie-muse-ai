// Chat engine: HTTPS bootstrap + Hatch chat turns, one multiplexed
// connection per account while in use.
// Ported from muse-protocol-go muse/bootstrap.go (siteClient/bootstrap),
// muse/proto.go (ProtoEngine acquire/runTurn/followThread/handleApprovals/
// classifyTurnErr/Generate/fetchAll/download/describeMedia/extractMedia),
// muse/helpers.go (kindName/pickExt/randHex/isVideoURL),
// muse/mediainfo.go (probeMediaFile/webpSize/mp4Info),
// muse/upstream_errors.go (classifyHTTPError), muse/types.go (defaults,
// validateRequest). Session cookie helpers come from session.mjs (section B).
// Deviation: generated media is returned in memory (Uint8Array) instead of
// being written to a media directory, and the per-file cap is 64 MiB
// instead of Go's 512 MiB on-disk cap (Android/memory constraint).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as sessionMod from "./session.mjs";
import { connectHatch, Service } from "./hatch.mjs";
import {
  MuseError, Kind, errTransient, errAuth, errQuota, errRateLimit,
  errBadRequest, errRefusal, kindOf, noRetry,
} from "./errors.mjs";

const DEFAULT_UA =
  sessionMod.DEFAULT_UA ??
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const cookieHeader = sessionMod.cookieHeader;
const mergeSetCookies = sessionMod.mergeSetCookies;
const missingCookies = sessionMod.missingCookies;
const renewSessionFn = sessionMod.renewSession;

const CAPABILITIES = [
  "chat_cancel", "delta_stream", "custom_reactions",
  "custom_reactions_facebook_thumbs_up_v1",
]; // Go proto.go capabilities

const QUOTA_RE = /out of credits|usage limit|limit reached|token limit|weekly limit reached|额度不足|积分不足|达到上限|用量已达/i;
const REFUSAL_RE = /(could ?n.?t|can.?t|cannot|unable to|not able to|won.?t|will not|fail(ed)? to)\s+(generate|create|make|depict|fulfill)|content policy|safety (policy|guidelines)|community (standards|guidelines)|real (people|individuals)|not available (for your account|in your)|country or region|out of credits|limit reached|tool is (currently )?unavailable|无法生成|生成失败|没生成成|未生成成功|不支持/i;
const WORKING_RE = /search|looking|checking|finding|generating|creating|drawing|rendering|wait|working on|正在|生成中/i;

export const MAX_REF_IMAGES = 4;
export const MAX_REF_IMAGE_BYTES = 10 << 20;
export const MAX_REF_TOTAL_BYTES = 24 << 20;
// Go maxMediaBytes is 512 MiB to disk; in-memory on Android caps at 64 MiB.
export const MAX_MEDIA_BYTES = 64 << 20;

// Polling/completion timing (Go proto.go vars). Exported mutable object so
// tests can shrink them like Go tests shrink the package vars; production
// code must not mutate it.
export const timing = {
  textSettleMs: 2_000,
  // Bounded grace after a chat turn completes when the turn shows
  // media signals but no artifact has mounted in history yet
  // (v0.2.28, device evidence: final text completed, image attached
  // after, plugin had already returned text-only). Only paid by
  // media-ish turns; plain text turns settle immediately. Widened to
  // 20s in v0.2.29: on device the 8s grace still expired with the
  // artifact unmounted (slow upstream generation under retries).
  chatMediaGraceMs: 20_000,
  mediaSettleMs: 25_000,
  pollIntervalMs: 300,
  streamQuietPollMs: 1_500,
  streamRecentMs: 1_000,
};

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); cleanup(); reject(abortError(signal)); };
    const cleanup = () => signal?.removeEventListener?.("abort", onAbort);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// Combine caller signal with a timeout (Go context.WithTimeout).
function withTimeout(signal, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(new Error("deadline exceeded")), ms);
  t.unref?.();
  const onAbort = () => ctl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ctl.signal,
    cancel() {
      clearTimeout(t);
      signal?.removeEventListener?.("abort", onAbort);
    },
  };
}

function str(m, k) {
  if (m && typeof m === "object" && m[k] != null) return String(m[k]);
  return "";
}

function isLoopbackHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && Number(m[1]) === 127;
}

// Go types.go validateEndpoint.
function validateEndpoint(raw, gateway) {
  let u;
  try { u = new URL(raw); } catch { throw errBadRequest("invalid protocol endpoint"); }
  if (u.username || u.password || !u.hostname || u.search || u.hash) {
    throw errBadRequest("invalid protocol endpoint");
  }
  const secure = gateway ? "wss:" : "https:";
  const insecure = gateway ? "ws:" : "http:";
  if (!gateway && u.pathname !== "" && u.pathname !== "/") {
    throw errBadRequest("site URL must be an origin");
  }
  if (u.protocol === secure) return;
  if (u.protocol === insecure && isLoopbackHost(u.hostname)) return;
  throw errBadRequest("protocol endpoints require TLS except on loopback");
}

// Go upstream_errors.go classifyHTTPError. headers: [{key,value}].
export function classifyHTTPError(path, status, body, headers = []) {
  let kind = Kind.Transient;
  if (status === 401) kind = Kind.Auth;
  else if (status === 429) {
    kind = Kind.RateLimit;
    const lower = String(body ?? "").toLowerCase();
    for (const marker of ["insufficient_quota", "out of credits", "credits exhausted", "额度不足", "积分不足"]) {
      if (lower.includes(marker)) { kind = Kind.Quota; break; }
    }
  } else if (status === 400 || status === 413 || status === 422) {
    kind = Kind.BadRequest;
  }
  let retryAfterMs = 0;
  for (const h of headers) {
    if (String(h.key).toLowerCase() !== "retry-after") continue;
    const v = String(h.value).trim();
    if (/^\d+$/.test(v)) {
      const seconds = Number(v);
      if (seconds > 0) retryAfterMs = Math.min(seconds, 24 * 60 * 60) * 1000;
    } else {
      const deadline = Date.parse(v);
      if (!Number.isNaN(deadline)) {
        retryAfterMs = Math.min(Math.max(deadline - Date.now(), 0), 24 * 3600 * 1000);
      }
    }
  }
  return new MuseError(kind, `${path} HTTP ${status}`, { retryAfterMs, httpStatus: status });
}

function responseHeaders(headers) {
  const out = [];
  if (!headers) return out;
  if (typeof headers.forEach === "function") {
    headers.forEach((value, key) => out.push({ key, value }));
  } else if (Array.isArray(headers)) {
    for (const h of headers) out.push({ key: h.key ?? h.Key ?? "", value: h.value ?? h.Value ?? "" });
  }
  return out;
}

// Go proto.go classifyTurnErr.
export function classifyTurnErr(text) {
  const runeLen = [...text].length;
  if (runeLen < 400) {
    const lower = text.toLowerCase();
    for (const marker of ["rate limit", "too many requests", "请求过于频繁", "频率限制"]) {
      if (lower.includes(marker)) return errRateLimit("上游限流");
    }
  }
  if (QUOTA_RE.test(text) && runeLen < 400) return errQuota("账号额度不足");
  return null;
}

export function isRefusal(s) { return REFUSAL_RE.test(s); }
export function isWorking(s) { return WORKING_RE.test(s); }

// Go types.go validateRequest.
function validateRequest(prompt, refs) {
  if ((!prompt || String(prompt).trim() === "") && !(refs?.length)) throw errBadRequest("prompt is required");
  if ((refs?.length ?? 0) > MAX_REF_IMAGES) throw errBadRequest("too many reference images");
  let total = 0;
  for (const r of refs ?? []) {
    const len = r.data?.length ?? 0;
    if (len === 0 || len > MAX_REF_IMAGE_BYTES || !String(r.mime ?? "").startsWith("image/")) {
      throw errBadRequest("invalid reference image MIME type or size");
    }
    total += len;
  }
  if (total > MAX_REF_TOTAL_BYTES) throw errBadRequest("reference images exceed total size limit");
}

function pickExt(mime) {
  const m = String(mime).toLowerCase();
  for (const [needle, ext] of [["mp4", "mp4"], ["webm", "webm"], ["quicktime", "mov"],
    ["png", "png"], ["jpeg", "jpg"], ["jpg", "jpg"], ["webp", "webp"], ["gif", "gif"]]) {
    if (m.includes(needle)) return ext;
  }
  return "png";
}

function imageItem(ref, i) {
  return {
    type: "image",
    mime_type: ref.mime,
    data_base64: Buffer.from(ref.data).toString("base64"),
    filename: `reference_${i + 1}.${pickExt(ref.mime)}`,
  };
}

// ------------------------------------------------------------ site client

// Go bootstrap.go siteClient: authenticated muse.ai requests for one
// account, tracking cookies the site rotates through Set-Cookie.
class SiteClient {
  constructor(site, cookies, fetchImpl) {
    this.site = site;
    this.fetchImpl = fetchImpl;
    this.cookies = { ...(cookies ?? {}) };
    this.expires = {};
    this.changed = false;
  }

  // Go siteClient.Rotated
  rotated() {
    if (!this.changed) return null;
    this.changed = false;
    return { cookies: { ...this.cookies }, cookieExpires: { ...this.expires } };
  }

  // Go siteClient.do
  async do(method, path, body, { signal } = {}) {
    const headers = {
      "User-Agent": DEFAULT_UA,
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      Origin: this.site,
      Referer: `${this.site}/`,
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
      Cookie: cookieHeader(this.cookies),
    };
    const init = { method, headers, redirect: "manual", signal };
    if (body != null) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let resp;
    try {
      resp = await this.fetchImpl(this.site + path, init);
    } catch (e) {
      if (signal?.aborted) throw abortError(signal);
      throw errTransient(`${method} ${path} 网络错误`, { cause: e });
    }
    const before = cookieHeader(this.cookies);
    mergeSetCookies(resp.headers, this.cookies, this.expires);
    const setCookies = typeof resp.headers.getSetCookie === "function"
      ? resp.headers.getSetCookie()
      : (resp.headers.get?.("set-cookie") ? [resp.headers.get("set-cookie")] : []);
    if (cookieHeader(this.cookies) !== before || setCookies.length > 0) {
      this.changed = true;
    }
    const raw = await resp.text().catch(() => "");
    let out = null;
    try { out = JSON.parse(raw.slice(0, 1 << 20)); } catch { out = null; }
    if (resp.status === 401) {
      const e = errAuth(`会话已失效 (${path} HTTP 401)，请重新导入 Cookie`, { httpStatus: 401 });
      e.body = out; e.status = resp.status;
      throw e;
    }
    if (resp.status >= 400) {
      const e = classifyHTTPError(path, resp.status, raw, responseHeaders(resp.headers));
      e.body = out; e.status = resp.status;
      throw e;
    }
    return { body: out, status: resp.status };
  }

  // Go siteClient.sessionInfo
  async sessionInfo({ signal } = {}) {
    const { body } = await this.do("GET", "/api/session?vm_state=live", null, { signal });
    const info = {
      ok: false,
      status: str(body, "status"),
      vmId: str(body, "vm_id"),
      vmState: str(body, "vm_state"),
    };
    info.ok = info.status === "assigned";
    return { info, body };
  }

  // Go siteClient.bootstrap: resolve the VM (waking it when needed) and
  // fetch the short-lived gateway tokens. Returns {session, info};
  // on failure throws, with err.info set when Go returned info alongside.
  async bootstrap({ signal, wakeTimeoutMs = 60_000 } = {}) {
    let { info, body } = await this.sessionInfo({ signal });
    let endpoint = str(body, "endpoint_url");
    if (!info.vmId) {
      const fail = (e) => { e.info = info; throw e; };
      if (str(body, "vm_resolution_issue")) fail(errTransient("muse.ai 未分配 VM"));
      if (info.status === "" || info.status.toLowerCase().includes("unauth")) {
        fail(errAuth("会话未登录"));
      }
      fail(errTransient("muse.ai 未分配 VM"));
    }
    if (info.vmState.toUpperCase() !== "RUNNING") {
      // Diagnostic build (v0.1.1): Go swallows the wake result and reports
      // only "VM 未能启动"; on-device that hides whether the wake was
      // rejected or the VM is in a state that never starts. Record the
      // wake outcome and the state trail, re-wake periodically, and put
      // both in the error. No ids or cookies in the message.
      const initialState = info.vmState || "(empty)";
      if (info.vmState.toUpperCase() === "DISABLED") {
        const e = errTransient("VM 已被禁用 (vm_state=DISABLED)，请在 muse.ai 官方端确认账号状态");
        e.info = info; throw e;
      }
      let wakeNote = "";
      const wake = async (retryCount) => {
        try {
          const r = await this.do("POST", "/api/hatch/vm/wake", {
            vm_id: info.vmId, retry_count: retryCount, connect_attempt_id: randomUUID(),
          }, { signal });
          wakeNote = `wake HTTP ${r.status}`;
        } catch (e) {
          if (signal?.aborted) throw abortError(signal);
          wakeNote = `wake 失败: ${e.message ?? e}`;
        }
      };
      await wake(1);
      // v0.1.2 (on-device finding): an OTP/native-login session reports
      // vm_state=UNKNOWN forever even while the account VM is running and
      // serving the official app. UNKNOWN means "state probe unavailable",
      // not "VM down" — muse2api likewise treats an unconfirmed wake as
      // non-blocking for chat. So: poll briefly, then proceed to token +
      // WS and let the connection itself be the judge (connect retries
      // with a fresh bootstrap). Only DISABLED hard-fails.
      const unknownState = ["UNKNOWN", ""].includes(info.vmState.toUpperCase());
      const waitMs = unknownState ? Math.min(wakeTimeoutMs, 8_000) : wakeTimeoutMs;
      const deadline = Date.now() + waitMs;
      let lastWakeAt = Date.now();
      let retryCount = 1;
      while (info.vmState.toUpperCase() !== "RUNNING") {
        if (Date.now() > deadline) {
          info.wakeNote = `vm_state=${initialState}→${info.vmState || "(empty)"}, ${wakeNote}`;
          break;
        }
        await sleep(1500, signal);
        if (Date.now() - lastWakeAt >= 20_000) {
          lastWakeAt = Date.now();
          await wake(++retryCount);
        }
        try {
          const next = await this.sessionInfo({ signal });
          info = next.info; body = next.body;
          const e2 = str(body, "endpoint_url");
          if (e2) endpoint = e2;
        } catch (e) {
          if (kindOf(e) === Kind.Auth) { e.info = info; throw e; }
          if (signal?.aborted) throw abortError(signal);
        }
      }
      // Let the VM's noise listener bind before the upgrade.
      await sleep(1500, signal);
    }
    const tokenReq = { vmAddress: endpoint, vmName: info.vmId };
    let tok;
    try {
      tok = (await this.do("POST", "/api/hatch/token", tokenReq, { signal })).body;
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        // A stale hatch_vml is the usual cause; refreshing fixes it.
        let refreshed = true;
        try { await this.sessionInfo({ signal }); } catch { refreshed = false; }
        if (refreshed) {
          try {
            tok = (await this.do("POST", "/api/hatch/token", tokenReq, { signal })).body;
          } catch (e2) { e2.info = info; throw e2; }
        } else { e.info = info; throw e; }
      } else { e.info = info; throw e; }
    }
    const sess = { vmId: info.vmId, endpoint, authToken: str(tok, "token"), notaryToken: "" };
    if (!sess.authToken) {
      const e = errTransient("/api/hatch/token 未返回 token"); e.info = info; throw e;
    }
    // The notary token is optional for standard VMs.
    try {
      const n = (await this.do("POST", "/api/hatch/noise-notary-token",
        { vmName: info.vmId }, { signal })).body;
      sess.notaryToken = str(n, "notaryToken").trim();
    } catch { /* optional */ }
    return { session: sess, info };
  }
}

// ------------------------------------------------------- history parsing

function eventName(ev) {
  return str(ev, "event_name") || str(ev, "event");
}

function asText(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(asText).join("");
  if (v && typeof v === "object") {
    for (const k of ["text", "display_text", "content"]) {
      if (k in v) return asText(v[k]);
    }
  }
  return "";
}

function eventText(ev) {
  for (const k of ["display_text", "text"]) {
    const t = asText(ev?.[k]);
    if (t) return t;
  }
  const p = ev?.payload;
  if (p && typeof p === "object") {
    for (const k of ["display_text", "text", "content", "delta"]) {
      const t = asText(p[k]);
      if (t) return t;
    }
  }
  return "";
}

function historyEvents(data) {
  let m = data;
  if (!m || typeof m !== "object" || Array.isArray(m)) return [];
  if (m.result && typeof m.result === "object" && !Array.isArray(m.result)) m = m.result;
  for (const k of ["chat_events", "events", "history"]) {
    if (Array.isArray(m[k])) return m[k].filter((it) => it && typeof it === "object");
  }
  return [];
}

function assistantFinished(p) {
  if (p?.metadata?.streaming === true) return false;
  const st = str(p, "status");
  return st !== "" && st !== "streaming" && st !== "pending" && st !== "in_progress";
}

function assistantInProgress(p) {
  if (p?.metadata?.streaming === true) return true;
  return ["streaming", "pending", "in_progress"].includes(str(p, "status"));
}

// Go mediaLifecycle: explicit lifecycle fields only; unknown status is not
// proof of completion.
export function mediaLifecycle(payload) {
  if (payload?.metadata?.streaming === true) return { active: true, completed: false };
  let state = str(payload, "status");
  if (!state) state = str(payload, "state");
  if (["pending", "queued", "running", "in_progress", "streaming"].includes(state)) {
    return { active: true, completed: false };
  }
  if (["completed", "done", "failed", "cancelled", "canceled", "error", "success", "succeeded"].includes(state)) {
    return { active: false, completed: true };
  }
  return { active: false, completed: false };
}

// Go mediaHistoryInProgress.
export function mediaHistoryInProgress(events) {
  const active = new Set();
  for (const ev of events) {
    const name = eventName(ev);
    if (name === "turn.completed") { active.clear(); continue; }
    const p = (ev.payload && typeof ev.payload === "object") ? ev.payload : null;
    const { active: inProgress, completed } = mediaLifecycle(p);
    if (name === "message.assistant") {
      const text = eventText(ev);
      // A commentary bubble ("好，给你画一只黑猫。") completes BEFORE the
      // media it announces; it is progress narration, never proof the
      // turn or the generation finished, so it must not clear the
      // in-progress set (upstream issue / cicioln fork pitfall).
      const commentary = str(p?.metadata, "message_kind") === "commentary" ||
        str(p, "recipient") === "commentary" ||
        str(ev, "recipient") === "commentary";
      if (!commentary && completed && !inProgress && text !== "" &&
          isRefusal(text) &&
          str(ev, "reply_to_message_id") === "" && str(p, "reply_to_message_id") === "") {
        active.clear();
      }
      continue;
    }
    if (name === "message.done" || name === "delta.message_done") continue;
    let key = `type:${name}`;
    for (const field of ["tool_call_id", "call_id", "message_id", "id"]) {
      const id = str(ev, field) || str(p, field);
      if (id) { key = `id:${field}:${id}`; break; }
    }
    if (inProgress) active.add(key);
    else if (completed) active.delete(key);
  }
  return active.size !== 0;
}

// Collect a chat turn's assistant messages from history events after the
// user anchor: every bubble in order (snapshots of one message deduped by
// id, or by prefix growth when no id is present), whether any message is
// still streaming, and whether the turn itself completed. A single
// message finishing (message.done) is not the turn finishing.
export function collectAssistantMessages(events) {
  const byKey = new Map();
  const order = [];
  let turnCompleted = false;
  let messageDone = false;
  for (const ev of events ?? []) {
    const name = eventName(ev);
    if (name === "turn.completed") { turnCompleted = true; continue; }
    if (name === "delta.message_done" || name === "message.done") { messageDone = true; continue; }
    if (name !== "message.assistant") continue;
    const p = (ev.payload && typeof ev.payload === "object") ? ev.payload : null;
    if (str(ev, "reply_to_message_id") !== "" || str(p, "reply_to_message_id") !== "") continue;
    const t = eventText(ev);
    if (t === "") continue;
    let key = str(ev, "message_id") || str(p, "message_id") || str(ev, "id") || str(p, "id");
    if (!key) {
      const lastKey = order.at(-1);
      const lastText = lastKey ? byKey.get(lastKey).text : "";
      key = lastKey && (t.startsWith(lastText) || lastText.startsWith(t))
        ? lastKey
        : `seq:${order.length}`;
    }
    // Commentary and final bubbles often carry the identical sentence
    // (device: two "画好了，一只黑猫。" bubbles upstream, one shown in
    // DSH). Consecutive exact duplicates collapse to one; distinct
    // progress + final text is kept whole.
    const prevKey = order.at(-1);
    if (!byKey.has(key) && prevKey && prevKey !== key &&
        byKey.get(prevKey).text.trim() === t.trim()) {
      key = prevKey;
    }
    if (!byKey.has(key)) order.push(key);
    byKey.set(key, {
      text: t,
      finished: assistantFinished(p),
      active: assistantInProgress(p),
    });
  }
  return {
    text: order.map((k) => byKey.get(k).text).filter(Boolean).join("\n\n"),
    inProgress: order.some((k) => byKey.get(k).active),
    allFinished: order.length > 0 && order.every((k) => byKey.get(k).finished),
    turnCompleted,
    messageDone,
    count: order.length,
  };
}

// Does this chat turn look like it produced (or is producing) media?
// Signals: media/attachment/artifact events, attachment-ish payload
// keys, a media-shaped reference inside a generic tool/presentation
// payload, or completion narration naming an image/video/file. Used
// only to decide whether a completed text-only snapshot must wait a
// bounded grace for a late-mounting attachment — never to invent
// media. v0.2.35: a bare tool/presentation event is NOT a signal —
// device evidence: a weather turn (upstream search/weather tool +
// widget presentation, final text only) was reported mediaMissing
// and held for the grace. Generic events count only when their
// payload actually references a media/file artifact.
const MEDIA_TEXT_RE = /画好|画完|生成好|生成完|图片已|视频已|图已|(图片|视频|文件|附件).{0,6}(已|好了|生成|保存|就绪)|已(生成|保存|写好).{0,10}(图片|视频|文件)|done.*(image|picture|video)|(image|picture|video|file).*(done|ready|generated|saved)/i;
const MEDIA_KEY_RE = /^(attachments?|artifacts?|media|images?|videos?|files?)$/i;
const MEDIA_REF_RE = /sandbox:\/\/|\.(png|jpe?g|webp|gif|mp4|webm|mov|pdf|zip|docx?|xlsx?|pptx?)(\?|#|$)|generate_(image|video)|image_generation|video_generation/i;
// Promise narration ("好，给你画两张…", device 2026-12-26: the turn
// settled in 0.8s on the promise bubble before any media event, and
// DSH ended the step with no image). A promise to draw/generate is a
// media signal too, so the turn waits for the artifact (or the
// bounded grace) instead of settling on stream-end/quiet.
const MEDIA_PROMISE_RE = /(给你|帮你|我来|马上|这就|现在).{0,16}(画|生成|制作|绘制)|^好[，,、].{0,24}(画|生成|绘制)|^画.{0,24}。?$/;
// The user's own words are the strongest media signal (device
// 2026-12-26, v0.2.39: "画两张图…" final text was just
// "画两张，喜鹊和黑猫玩耍的。" — no promise wording, no media event
// yet at turn.completed, images mounted late and were missed with
// no note). If the prompt asks to draw/generate media, the turn
// waits the grace for the artifact regardless of narration.
const PROMPT_MEDIA_RE = /画|绘|生图|生视频|生成.{0,16}(图|图片|视频|文件|附件|美女|帅哥|人物|猫|狗|壁纸|头像)|做一张|写个.{0,12}文件|导出.{0,8}(图|文件)/;
export function promptExpectsMedia(prompt) {
  return PROMPT_MEDIA_RE.test(String(prompt || ""));
}

export function mediaExpected(events, text = "") {
  if (MEDIA_TEXT_RE.test(String(text || ""))) return true;
  if (MEDIA_PROMISE_RE.test(String(text || ""))) return true;
  const hasMediaKey = (v, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 4) return false;
    if (Array.isArray(v)) return v.some((x) => hasMediaKey(x, depth + 1));
    return Object.entries(v).some(([k, x]) =>
      (MEDIA_KEY_RE.test(k) && x != null && x !== "" &&
        !(Array.isArray(x) && x.length === 0)) ||
      hasMediaKey(x, depth + 1));
  };
  const hasMediaRef = (v, depth = 0) => {
    if (typeof v === "string") return MEDIA_REF_RE.test(v);
    if (!v || typeof v !== "object" || depth > 4) return false;
    if (Array.isArray(v)) return v.some((x) => hasMediaRef(x, depth + 1));
    return Object.entries(v).some(([k, x]) =>
      (/^(mime|mime_type|content_type|kind|type)$/i.test(k) &&
        typeof x === "string" && /^(image|video|audio|application)\//i.test(x)) ||
      hasMediaRef(x, depth + 1));
  };
  for (const ev of events ?? []) {
    const name = eventName(ev);
    if (/media|attachment|artifact|image|video|file|document/i.test(name)) return true;
    const p = (ev?.payload && typeof ev.payload === "object") ? ev.payload : null;
    if (p && hasMediaKey(p)) return true;
    // Generic tool/presentation/widget events (weather card, web
    // search, …) only signal media when the payload references an
    // actual artifact; the event existing is not enough.
    if (/tool|presentation|widget/i.test(name) && p && hasMediaRef(p)) return true;
    if (ev?.resources != null && hasMediaRef(ev.resources)) return true;
  }
  return false;
}

// Whether a chat turn may be returned to the client: the turn completed,
// the stream ended and went quiet, or a long quiet stretch with nothing
// in progress upstream and no "still working" narration.
export function chatTurnSettled({ text, inProgress, historyInProgress, turnCompleted, streamEnded, quietMs, mediaCount = 0, mediaStableMs = 0, mediaExpected: expectMedia = false, completedAgeMs = 0 }) {
  if ((!text && mediaCount === 0) || inProgress) return false;
  // Tool work still running upstream blocks settling — unless the
  // turn itself completed (then a stale running event must not hang
  // the client forever) or everything has been quiet a long time.
  if (historyInProgress && !turnCompleted && quietMs <= 30_000) return false;
  // A bridge tool fence ends the turn: the client executes it and
  // sends the result back. It is never a media turn — but tool
  // results mentioning .zip/.png made expectMedia true and every
  // tool round paid the 20s media grace (Eta device 2026-12-28).
  if (/```(?:dsh-tool|eta-tool|operit-tool|dsh-skill)/.test(text)) {
    return turnCompleted || (streamEnded && quietMs > timing.textSettleMs) || quietMs > 30_000;
  }
  // Pure original-words mode: the upstream turn state ends the client
  // turn, not a narration-wording guess. Media must also have settled
  // (no new artifact for textSettleMs) so a late-mounting media card
  // is not cut off. v0.2.27 settled a media turn the instant
  // turn.completed landed with mediaCount still 0 — on device the
  // image mounted after the final text and never reached the client.
  // A media-signalling turn with no artifact yet waits the bounded
  // grace first; the caller then reports the artifact as missing
  // instead of silently returning text-only.
  if (turnCompleted) {
    if (mediaCount > 0) return mediaStableMs >= timing.textSettleMs;
    if (expectMedia) return completedAgeMs >= timing.chatMediaGraceMs;
    // Short text-only reply: upstream sometimes marks completed after
    // an echo/promise bubble, then keeps working. Grace-wait 15s for a
    // following bubble before ending the client turn.
    if (text.trim().length <= 120 &&
      (/^(好|好的|行|没问题|收到|明白)?[，。]?\s*(我去|我来|让我|我先|我这就|我在|马上|这就|画|开始|继续)/.test(text.trim()) ||
       /(先[^。]{0,40}(再|然后)|接下来|动手)/.test(text.trim())))
      return completedAgeMs >= 15_000;
    return true;
  }
  if (streamEnded && quietMs > timing.textSettleMs) {
    return mediaCount > 0 || !expectMedia || quietMs >= timing.chatMediaGraceMs;
  }
  // Fallback for turns whose completion event never arrives: a long
  // quiet stretch with nothing in progress upstream. 30s, not 15s —
  // silent upstream tool work must not be cut on a promise sentence.
  return quietMs > 30_000;
}

// Go mediaTextOnlySettled.
export function mediaTextOnlySettled(text, done, assistantActive, historyActive, turnCompleted, quietMs) {
  if (text === "" || !done || assistantActive || historyActive || quietMs < timing.textSettleMs) {
    return false;
  }
  if (turnCompleted || isRefusal(text)) return true;
  return !isWorking(text) && quietMs > 15_000;
}

// Go backoff.
export function backoff(baseMs, idleMs) {
  if (idleMs < 10_000) return baseMs;
  return Math.min(baseMs + (idleMs - 10_000) / 10, 2_000);
}

// Go eventsFingerprint: sha256 of the JSON events (tool payload changes and
// same-length text updates count as activity).
export function eventsFingerprint(events) {
  return createHash("sha256").update(JSON.stringify(events)).digest("hex");
}

// Go streamSignal + pollDelay + waitPoll.
export class StreamSignal {
  constructor() {
    this.last = 0; // ms epoch of latest record; 0 before the first
    this.ended = false;
    this._waiters = new Set();
    this._pendingWake = false; // Go wake channel is buffered (cap 1)
  }
  record() {
    this.last = Date.now();
    if (this._waiters.size === 0) {
      this._pendingWake = true;
      return;
    }
    const waiters = [...this._waiters];
    this._waiters.clear();
    for (const w of waiters) w();
  }
  end() { this.ended = true; }
  // Resolves true when woken by record() (including a buffered wake),
  // false on timeout/abort.
  waitWake(ms, signal) {
    if (this._pendingWake) {
      this._pendingWake = false;
      return Promise.resolve(true);
    }
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const wake = () => { cleanup(); resolve(true); };
      const onAbort = () => { cleanup(); resolve(false); };
      const t = setTimeout(() => { cleanup(); resolve(false); }, ms);
      const cleanup = () => {
        clearTimeout(t);
        this._waiters.delete(wake);
        signal?.removeEventListener?.("abort", onAbort);
      };
      this._waiters.add(wake);
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }
}

export function pollDelay(idleMs, sig) {
  const d = backoff(timing.pollIntervalMs, idleMs);
  if (!sig || sig.ended) return d;
  if (!sig.last) return d; // stream has not proven it carries updates
  if (Date.now() - sig.last < timing.streamRecentMs) return timing.pollIntervalMs;
  return Math.max(d, timing.streamQuietPollMs);
}

export async function waitPoll(signal, delayMs, polledAt, sig) {
  if (sig) {
    // Wake early on stream activity, but no sooner than pollInterval
    // after the previous poll (Go waitPoll).
    const woke = await sig.waitWake(delayMs, signal);
    if (woke && !signal?.aborted) {
      const gap = timing.pollIntervalMs - (Date.now() - polledAt);
      if (gap > 0) await sleep(gap, signal).catch(() => {});
    }
  } else {
    await sleep(delayMs, signal).catch(() => {});
  }
}

// Go pickDecision.
export function pickDecision(rec, policy) {
  const offered = new Set();
  if (Array.isArray(rec?.decision_options)) {
    for (const o of rec.decision_options) {
      if (typeof o === "string") offered.add(o);
      else if (o && typeof o === "object") offered.add(str(o, "kind"));
    }
  }
  const prefs = policy === "allow"
    ? ["allow_once", "allow", "allow_for_this_task", "allow_session"]
    : ["deny", "deny_for_this_task"];
  for (const p of prefs) {
    if (offered.size === 0 || offered.has(p)) return p;
  }
  return "";
}

function cookieFingerprint(account) {
  // Go helpers.go cookieFingerprint: hatch_sess + "|" + proxy. The plugin
  // has one engine-wide wsProxy, so the proxy part is constant here.
  return `${account.cookies?.hatch_sess ?? ""}|`;
}

// ---------------------------------------------------------------- Engine

export class Engine {
  constructor({
    site = "https://muse.ai",
    gatewayUrl = "wss://hatch.metaaivm.com/v1/noise",
    timezone = "UTC",
    approvalPolicy = "deny",
    chatTimeoutMs = 3 * 60_000, // Go default 3 minutes
    generateTimeoutMs = 10 * 60_000, // Go GenerateTimeout default 10 minutes
    idleCloseMs = 10 * 60_000, // Go default IdleClose
    vmWakeTimeoutMs = 60_000,
    autoDeleteSideChats = true,
    fetchImpl,
    webSocketImpl,
    wsProxy,
  } = {}) {
    this.site = String(site).replace(/\/+$/, "");
    this.gatewayUrl = gatewayUrl;
    this.timezone = timezone;
    this.approvalPolicy = approvalPolicy || "deny";
    this.chatTimeoutMs = chatTimeoutMs > 0 ? chatTimeoutMs : 3 * 60_000;
    this.generateTimeoutMs = generateTimeoutMs > 0 ? generateTimeoutMs : 10 * 60_000;
    this.idleCloseMs = idleCloseMs > 0 ? idleCloseMs : 10 * 60_000;
    this.vmWakeTimeoutMs = vmWakeTimeoutMs > 0 ? vmWakeTimeoutMs : 60_000;
    // Each turn runs in a fresh server-side side chat (random session_id);
    // delete it after the turn so the user's side-chat list doesn't pile
    // up. Best effort only; never affects the reply or token usage.
    this.autoDeleteSideChats = autoDeleteSideChats !== false;
    // Last side-chat cleanup outcome, credential-free, for the usage
    // card's diagnostic line: v0.2.13 swallowed failures and the user
    // could only report "the side chat is still there" with no status.
    this.lastSideChatDelete = null;
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
    this.webSocketImpl = webSocketImpl;
    this.wsProxy = wsProxy;
    this._accts = new Map();
    this._closed = false;
    this._onCookies = null;
    this._onSession = null;
    // Go Janitor(ctx) as a self-running unref timer (contract).
    this._janitor = setInterval(() => this._evictIdle(), 60_000);
    this._janitor.unref?.();
  }

  setHooks({ onCookies, onSession } = {}) {
    this._onCookies = onCookies ?? null;
    this._onSession = onSession ?? null;
  }

  close() {
    this._closed = true;
    if (this._janitor) { clearInterval(this._janitor); this._janitor = null; }
    for (const a of this._accts.values()) a.conn?.close();
    this._accts.clear();
  }

  drop(accountId) {
    const a = this._accts.get(accountId);
    this._accts.delete(accountId);
    a?.conn?.close();
  }

  isWarm(accountId) {
    const a = this._accts.get(accountId);
    return Boolean(a?.conn?.alive());
  }

  _evictIdle() {
    const now = Date.now();
    for (const [id, a] of this._accts) {
      if (a.active === 0 && now - a.lastUsed > this.idleCloseMs) {
        a.conn?.close();
        this._accts.delete(id);
      }
    }
  }

  _validateConfig() {
    validateEndpoint(this.site, false);
    validateEndpoint(this.gatewayUrl, true);
    if (!["deny", "allow", "off"].includes(this.approvalPolicy)) {
      throw errBadRequest("invalid approval policy");
    }
  }

  // Go ProtoEngine.persist: publish rotations/session info to hooks.
  _persist(id, acct, info) {
    if (this._accts.get(id) !== acct || this._closed) return;
    if (info && this._onSession) {
      try { this._onSession(id, info); } catch { /* hook errors must not break chat */ }
    }
    const rotated = acct.site.rotated();
    if (rotated && this._onCookies) {
      // Publish the fingerprint before the hook makes the new cookie visible.
      acct.previousFP = acct.cookieFP;
      const proxyPart = acct.cookieFP.split("|").slice(1).join("|");
      acct.cookieFP = `${rotated.cookies.hatch_sess ?? ""}|${proxyPart}`;
      try { this._onCookies(id, rotated.cookies, rotated.cookieExpires); } catch { /* see above */ }
    }
  }

  // Go ProtoEngine.acquire: live connection for the account, reconnecting
  // lazily; serialised per account with cancellable waiting.
  async _acquire(account, { signal } = {}) {
    this._validateConfig();
    if (!account?.id) throw errBadRequest("account ID is required");
    if (signal?.aborted) throw abortError(signal);
    const miss = missingCookies(account.cookies ?? {});
    if (miss.length > 0) throw errAuth(`账号缺少必要 Cookie: ${miss.join(", ")}`);
    const fp = cookieFingerprint(account);
    let acct = this._accts.get(account.id);
    if (this._closed) throw errTransient("hatch: connection closed");
    if (acct && acct.cookieFP !== fp && !(acct.active > 0 && acct.previousFP === fp)) {
      acct.conn?.close();
      acct = null;
      this._accts.delete(account.id);
    }
    if (!acct) {
      acct = {
        conn: null,
        site: new SiteClient(this.site, account.cookies, this.fetchImpl),
        sess: null,
        sessAt: 0,
        nodeId: randomUUID(),
        cookieFP: fp,
        previousFP: "",
        lastUsed: Date.now(),
        active: 0,
        gate: Promise.resolve(),
      };
      this._accts.set(account.id, acct);
    }
    acct.active++;
    acct.lastUsed = Date.now();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      acct.active--;
      acct.lastUsed = Date.now();
    };
    // Serialise connect (Go connectGate), cancellable while waiting.
    let unlock;
    const gateWait = new Promise((resolve) => { unlock = resolve; });
    const prevGate = acct.gate;
    acct.gate = prevGate.then(() => gateWait);
    try {
      await Promise.race([
        prevGate,
        new Promise((_, reject) => {
          if (signal?.aborted) reject(abortError(signal));
          else signal?.addEventListener?.("abort", () => reject(abortError(signal)), { once: true });
        }),
      ]);
    } catch (e) {
      unlock();
      release();
      throw e;
    }
    try {
      if (signal?.aborted) throw abortError(signal);
      const valid = () => this._accts.get(account.id) === acct && !this._closed;
      if (!valid()) throw errTransient("hatch: connection closed");
      if (acct.conn?.alive()) {
        return { acct, conn: acct.conn, sess: acct.sess, release };
      }
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!acct.sess || attempt > 0 || Date.now() - acct.sessAt > 3 * 60_000) {
          let boot;
          try {
            boot = await acct.site.bootstrap({ signal, wakeTimeoutMs: this.vmWakeTimeoutMs });
          } catch (e) {
            this._persist(account.id, acct, e.info ?? null);
            throw e;
          }
          this._persist(account.id, acct, boot.info);
          acct.sess = boot.session;
          acct.sessAt = Date.now();
        }
        if (!valid()) throw errTransient("hatch: connection closed");
        let conn;
        try {
          conn = await connectHatch({
            url: this.gatewayUrl,
            session: acct.sess,
            origin: this.site,
            userAgent: DEFAULT_UA,
            proxy: this.wsProxy,
            signal,
            webSocketImpl: this.webSocketImpl,
          });
        } catch (e) {
          if (signal?.aborted) throw abortError(signal);
          lastErr = e;
          continue;
        }
        if (!valid()) {
          conn.close();
          throw errTransient("hatch: connection closed");
        }
        acct.conn = conn;
        const lease = { acct, conn, sess: acct.sess, release };
        await this._registerNode(lease, { signal });
        if (signal?.aborted) throw abortError(signal);
        return lease;
      }
      throw errTransient("无法建立 hatch 加密连接", { cause: lastErr ?? undefined });
    } catch (e) {
      release();
      throw e;
    } finally {
      unlock();
    }
  }

  // Go ProtoEngine.registerNode (best effort).
  async _registerNode(lease, { signal } = {}) {
    const { signal: s, cancel } = withTimeout(signal, 15_000);
    try {
      await lease.conn.doJson(Service.Daemon, "POST", "/api/nodes/register", {
        node_id: lease.acct.nodeId,
        display_name: "Web",
        platform: "web",
        commands_v2: { ping: { description: "Connection liveness check" } },
      }, { signal: s });
    } catch { /* ignorable, as in Go */ } finally { cancel(); }
  }

  // Go ProtoEngine.handleApprovals.
  // Returns how many approvals were denied this pass (pure mode reports
  // them in the reply instead of pretending the action ran).
  async _handleApprovals(conn, sessionId, { signal } = {}) {
    const { signal: s, cancel } = withTimeout(signal, 10_000);
    let denied = 0;
    try {
      let resp;
      try {
        resp = await conn.do({ method: "GET", path: "/approvals", service: Service.Sentinel }, { signal: s });
      } catch { return 0; }
      if (resp.status >= 400) return 0;
      let data = null;
      try { data = JSON.parse(new TextDecoder().decode(resp.body)); } catch { return 0; }
      let list = [];
      if (Array.isArray(data)) list = data;
      else if (data && typeof data === "object") {
        for (const k of ["approvals", "items", "pending", "result"]) {
          if (Array.isArray(data[k])) { list = data[k]; break; }
        }
      }
      for (const rec of list) {
        if (!rec || typeof rec !== "object") continue;
        const status = str(rec, "status");
        if (status !== "" && status !== "pending") continue;
        const scope = (rec.scope && typeof rec.scope === "object") ? rec.scope : rec;
        if (str(scope, "thread_id") !== sessionId && str(scope, "session_scope_id") !== sessionId) {
          continue;
        }
        const id = str(rec, "approval_id") || str(rec, "id");
        const decision = pickDecision(rec, this.approvalPolicy);
        if (!id || !decision) continue;
        try {
          await conn.doJson(Service.Sentinel, "POST",
            `/approvals/${encodeURIComponent(id)}/decide`,
            { approval_id: id, decision }, { signal: s });
          if (decision.startsWith("deny")) denied++;
        } catch { /* best effort, as in Go */ }
      }
    } finally { cancel(); }
    return denied;
  }

  // Go ProtoEngine.runTurn. want="" for chat, "image"/"video" for
  // generate; progress(pct) is Go's progress callback (20/35/70 here,
  // 10/80/100 in generate).
  async _runTurn(lease, prompt, refs, onDelta, { signal, want = "", progress, sessionId: givenSessionId } = {}) {
    const conn = lease.conn;
    const items = refs.map((r, i) => imageItem(r, i));
    items.push({ type: "text", text: prompt });
    // Pure mode reuses one side chat per client conversation; generate
    // and legacy turns still get a fresh one.
    const sessionId = givenSessionId || randomUUID();
    const body = new TextEncoder().encode(JSON.stringify({
      items,
      message: prompt,
      node_id: lease.acct.nodeId,
      capabilities: CAPABILITIES,
      session_id: sessionId,
      timezone: this.timezone,
      metadata: { thread_is_dictation_used: false },
    }));
    let stream;
    try {
      stream = conn.open({ method: "POST", path: "/chat/stream", body, service: Service.Daemon }, { signal });
    } catch (e) {
      throw noRetry(errTransient("发送消息失败，送达状态未知", { cause: e }));
    }
    try {
      let messageId = "";
      const ackWait = withTimeout(signal, 25_000);
      let ack = null, ackErr = null;
      try {
        ack = await stream.nextJson({ signal: ackWait.signal });
      } catch (e) { ackErr = e; } finally { ackWait.cancel(); }
      if (stream.status >= 400) {
        throw classifyHTTPError("/chat/stream", stream.status,
          ack ? JSON.stringify(ack) : "", stream.headers);
      }
      if (!ackErr && ack && typeof ack === "object") {
        messageId = str(ack, "message_id") || str(ack, "id");
      }
      // Drain the rest of the stream; its records wake the poller early.
      const sig = new StreamSignal();
      (async () => {
        try {
          for (;;) {
            const rec = await stream.nextJson({ signal });
            if (rec === null) break;
            sig.record();
          }
        } catch { /* stream ended / aborted */ } finally { sig.end(); }
      })();
      try {
        const res = await this._followThread(conn, sessionId, messageId, prompt, want, onDelta, sig, { signal, progress });
        res.sessionId = sessionId;
        return res;
      } catch (e) {
        throw noRetry(e);
      }
    } finally {
      stream.close();
    }
  }

  // Go ProtoEngine.followThread. want is "" for chat, the media kind for
  // generate; progress rides in opts so existing positional callers keep
  // working.
  async _followThread(conn, sessionId, messageId, prompt, want, onDelta, sig, { signal, progress } = {}) {
    const report = typeof progress === "function"
      ? (p) => { try { progress(p); } catch { /* consumer error */ } }
      : () => {};
    let sent = "", last = "";
    let textStableAt = 0;
    let mediaSig = "", mediaStableAt = 0;
    let nextApproval = 0;
    const res = { text: "", media: [], events: [], approvalsDenied: 0 };
    const start = Date.now();
    let found = false;
    let consecutiveErr = 0;
    let activitySig = "";
    let lastActivity = Date.now();
    let lastBody = null;
    let polledAt = 0;
    let cur = "", done = false, inProgress = false, turnCompleted = false;
    let historyInProgress = false;
    let turnCompletedAt = 0; // first poll that saw turn.completed
    let expectMedia = false;
    const needleFull = String(prompt).trim();
    // Go truncates to 80 bytes; JS strings are UTF-16, so truncate by code
    // points to 80 chars (deviation only for multibyte prompt anchoring).
    const needle = [...needleFull].slice(0, 80).join("");
    for (;;) {
      if (signal?.aborted) throw errTransient("等待回复中断", { cause: abortError(signal) });
      if (this.approvalPolicy !== "off" && Date.now() > nextApproval) {
        nextApproval = Date.now() + 4_000;
        res.approvalsDenied += await this._handleApprovals(conn, sessionId, { signal }) || 0;
      }
      polledAt = Date.now();
      const hWait = withTimeout(signal, 20_000);
      let resp, err = null;
      try {
        const qs = new URLSearchParams({ limit: "60", session_id: sessionId });
        resp = await conn.do(
          { method: "GET", path: `/chat/history?${qs.toString()}`, service: Service.Daemon },
          { signal: hWait.signal },
        );
      } catch (e) { err = e; } finally { hWait.cancel(); }
      if (err) {
        if (!conn.alive()) throw errTransient("hatch 连接中断", { cause: err });
        if (++consecutiveErr > 10) throw errTransient("读取对话历史失败", { cause: err });
        await sleep(1_000, signal).catch(() => {});
        continue;
      }
      if (resp.status >= 400) {
        throw classifyHTTPError("/chat/history", resp.status,
          new TextDecoder().decode(resp.body), resp.headers);
      }
      consecutiveErr = 0;
      const bodyText = new TextDecoder().decode(resp.body);
      if (!found || bodyText !== lastBody) {
        let data = null;
        try { data = JSON.parse(bodyText); } catch { data = null; }
        const events = historyEvents(data);
        let userIdx = -1;
        if (messageId) {
          userIdx = events.findIndex((ev) => str(ev, "message_id") === messageId);
        }
        if (userIdx < 0) {
          for (let i = 0; i < events.length; i++) {
            if (eventName(events[i]) === "message.user" && eventText(events[i]).includes(needle)) {
              userIdx = i;
            }
          }
        }
        if (userIdx < 0) {
          if (!found && Date.now() - start > 60_000) {
            throw errTransient("消息未出现在对话记录中（可能未送达 VM）");
          }
          await waitPoll(signal, timing.pollIntervalMs, polledAt, sig);
          continue;
        }
        if (!found) report(20); // the VM accepted the message (Go)
        found = true;
        // Only cache a body whose anchor was found.
        lastBody = bodyText;
        const after = events.slice(userIdx + 1);
        const act = `${after.length}|${eventsFingerprint(after)}`;
        if (act !== activitySig) {
          activitySig = act;
          lastActivity = Date.now();
        }
        res.events = after;
        cur = ""; done = false; inProgress = false; turnCompleted = false;
        historyInProgress = mediaHistoryInProgress(after);
        // A muse.ai turn is an agent turn, not one message: it can hold
        // several assistant messages (bubbles) with tool work between
        // them. For chat, accumulate every assistant message in order and
        // treat only turn.completed (or a quiet, idle history) as the end
        // — a single message finishing must not end the client's step,
        // or the reply arrives one bubble at a time and work stalls
        // between bubbles.
        if (want === "") {
          const collected = collectAssistantMessages(after);
          cur = collected.text;
          inProgress = collected.inProgress;
          turnCompleted = collected.turnCompleted;
          done = collected.turnCompleted || collected.messageDone || collected.allFinished;
        } else {
          for (const ev of after) {
            const name = eventName(ev);
            if (name === "message.assistant") {
              const p = (ev.payload && typeof ev.payload === "object") ? ev.payload : null;
              if (str(ev, "reply_to_message_id") !== "" || str(p, "reply_to_message_id") !== "") {
                continue;
              }
              cur = eventText(ev); turnCompleted = false;
              const lc = mediaLifecycle(p);
              inProgress = lc.active; done = lc.completed;
            } else if (name === "turn.completed") {
              done = true; inProgress = false; turnCompleted = true;
            } else if (name === "delta.message_done" || name === "message.done") {
              done = true; inProgress = false;
            }
          }
        }
        // Chat (pure mode) also collects generated media: upstream
        // Muse makes images/videos with its own tools and the client
        // reply embeds them. filterMedia("") keeps every kind.
        res.media = filterMedia(extractMedia(after), want);
        if (want === "") {
          expectMedia = mediaExpected(after, cur) || promptExpectsMedia(prompt);
          if (turnCompleted && !turnCompletedAt) turnCompletedAt = Date.now();
          if (!turnCompleted) turnCompletedAt = 0;
        }
        if (want !== "") res.text = cur;
        if (res.media.length > 0) report(70);
        else if (cur !== "") report(35);
        if (cur !== "") {
          res.text = cur;
          if (onDelta && cur.startsWith(sent) && cur.length > sent.length) {
            try { onDelta(cur.slice(sent.length)); } catch { /* consumer error */ }
            sent = cur;
          }
          if (cur !== last) {
            last = cur;
            textStableAt = Date.now();
          }
        }
      }
      const textSettled = cur !== "" &&
        (done || (!inProgress && Date.now() - textStableAt > timing.textSettleMs));
      if (want === "") {
        // Chat settles on the whole turn, not one message: turn.completed,
        // or the stream ended, or a long quiet stretch with nothing in
        // progress upstream and no "still working" narration. The quiet
        // fallback covers turns whose completion event never arrives.
        const quietMs = Date.now() - Math.max(lastActivity, sig?.last ?? 0);
        const mediaKey = res.media.map((m) => `${m.id};`).join("");
        if (mediaKey !== mediaSig) {
          mediaSig = mediaKey;
          mediaStableAt = Date.now();
        }
        if (chatTurnSettled({
          text: cur, inProgress, historyInProgress, turnCompleted,
          streamEnded: Boolean(sig?.ended), quietMs,
          mediaCount: res.media.length,
          mediaStableMs: mediaKey ? Date.now() - mediaStableAt : 0,
          mediaExpected: expectMedia,
          completedAgeMs: turnCompletedAt ? Date.now() - turnCompletedAt : 0,
        })) {
          // Media-signalling turn, grace expired, still no artifact:
          // say so in the reply instead of silently returning text.
          res.mediaMissing = expectMedia && res.media.length === 0;
          return res;
        }
      } else {
        let quietSince = lastActivity;
        if (sig?.last && sig.last > quietSince) quietSince = sig.last;
        if (res.media.length === 0 &&
            mediaTextOnlySettled(cur, done, inProgress, historyInProgress,
              turnCompleted, Date.now() - quietSince)) {
          return res;
        }
        const key = res.media.map((m) => `${m.id};`).join("");
        if (key !== "") {
          if (key !== mediaSig) {
            mediaSig = key;
            mediaStableAt = Date.now();
          }
          if (textSettled || Date.now() - mediaStableAt > timing.mediaSettleMs) {
            return res;
          }
        }
      }
      await waitPoll(signal, pollDelay(Date.now() - lastActivity, sig), polledAt, sig);
    }
  }

  // Delete the side chat a turn created. Wire shape per nikships/
  // muse-cli (routes.json extracted from the web bundle + cli.py
  // session_op, verified live upstream): the daemon route is
  // POST /session/delete and the JSON body carries the RPC-style
  // method name: {method: "/api/session/delete", session_id}.
  // v0.2.13 sent POST /api/session/delete {session_id} — wrong path
  // and missing method field — so the side chat survived on device.
  // sessionId is the randomUUID this engine put in /chat/stream's
  // session_id, the same id chat.history scopes to.
  // Pure cleanup: failure never breaks the reply, but the outcome
  // (status only, no ids or credentials) is recorded on
  // lastSideChatDelete so the usage card can show it. Short
  // independent timeout, not tied to the caller's signal.
  async _deleteSideChat(conn, sessionId) {
    if (!this.autoDeleteSideChats || !sessionId) return null;
    const { signal, cancel } = withTimeout(null, 5_000);
    let outcome;
    try {
      const resp = await conn.doJson(Service.Daemon, "POST", "/session/delete",
        { method: "/api/session/delete", session_id: sessionId }, { signal });
      const status = resp?.status ?? 0;
      let ok = status >= 200 && status < 300;
      if (ok && resp?.body?.length) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(resp.body));
          if (parsed && parsed.ok === false) ok = false;
        } catch { /* non-JSON 2xx still counts as deleted */ }
      }
      outcome = { ok, status, at: Date.now() };
    } catch (e) {
      outcome = { ok: false, status: 0, error: e?.name || "Error", at: Date.now() };
    } finally { cancel(); }
    this.lastSideChatDelete = outcome;
    if (!outcome.ok) {
      console.warn(`[muse-ai] side chat auto-delete failed: ${outcome.status ? `HTTP ${outcome.status}` : outcome.error}`);
    }
    return outcome;
  }

  // Credential-free diagnostic for the usage card, "" when the last
  // cleanup succeeded or none has run yet.
  sideChatDeleteDiagnostic() {
    const last = this.lastSideChatDelete;
    if (!last || last.ok) return "";
    return `旁聊自动删除失败（${last.status ? `HTTP ${last.status}` : last.error || "连接错误"}），旁聊会留在列表里，聊天不受影响`;
  }

  // Go ProtoEngine.Chat. account: {id, cookies, cookieExpires};
  // refs: [{data:Uint8Array, mime}]; onDelta(text) streaming callback.
  // Pure original-words chat: sessionId reuses the conversation's side
  // chat (kept, not deleted), generated media is downloaded and
  // returned for embedding. Without sessionId the legacy fresh-side-
  // chat behaviour applies.
  async chat(account, prompt, refs = [], onDelta, { signal, sessionId, keepSideChat = false } = {}) {
    validateRequest(prompt, refs ?? []);
    const lease = await this._acquire(account, { signal });
    try {
      const { signal: turnSignal, cancel } = withTimeout(signal, this.chatTimeoutMs);
      let turn;
      let media = [];
      let mediaFetchFailed = 0;
      let mediaFetchFailedKinds = [];
      try {
        turn = await this._runTurn(lease, prompt, refs ?? [], onDelta, { signal: turnSignal, sessionId });
        if (turn.media?.length) {
          // Cap downloads per reply; the rest are named by the caller
          // from mediaRefs instead of bloating one client message.
          // Failures are counted and reported, never swallowed.
          const attempted = turn.media.slice(0, 4);
          const { out, failed } = await this._fetchAll(lease.conn, attempted, { signal: turnSignal });
          media = out;
          mediaFetchFailed = attempted.length - out.length;
          mediaFetchFailedKinds = (failed ?? []).map((m) => m.kind);
        }
      } finally {
        cancel();
        this._persist(account.id, lease.acct, null);
      }
      if (!keepSideChat) await this._deleteSideChat(lease.conn, turn.sessionId);
      if (turn.text === "" && media.length === 0) throw errTransient("muse 返回了空回复");
      const classified = media.length === 0 ? classifyTurnErr(turn.text) : null;
      if (classified) throw classified;
      return {
        text: turn.text,
        media,
        mediaRefs: turn.media ?? [],
        mediaMissing: Boolean(turn.mediaMissing),
        mediaFetchFailed,
        mediaFetchFailedKinds,
        sessionId: turn.sessionId,
        approvalsDenied: turn.approvalsDenied ?? 0,
      };
    } finally {
      lease.release();
    }
  }

  // Go ProtoEngine.Generate. Returns in-memory files:
  // [{kind, mime, data:Uint8Array, filename, width?, height?, seconds?}]
  // (Go returns Media records pointing at files on disk).
  async generate(account, { kind, prompt, refs = [], n = 1, onProgress } = {}, { signal } = {}) {
    validateRequest(prompt, refs ?? []);
    if (kind !== "image" && kind !== "video") {
      throw errBadRequest("kind must be image or video");
    }
    const count = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
    const progress = typeof onProgress === "function"
      ? (p) => { try { onProgress(p); } catch { /* consumer error */ } }
      : () => {};
    const lease = await this._acquire(account, { signal });
    try {
      progress(10);
      const { signal: turnSignal, cancel } = withTimeout(signal, this.generateTimeoutMs);
      const sideChats = [];
      try {
        let turn;
        for (let attempt = 0; ; attempt++) {
          const ask = attempt === 0 ? prompt
            : `${prompt}\n\n请直接生成${kindName(kind)}文件，不要只回复文字说明。`;
          try {
            turn = await this._runTurn(lease, ask, refs ?? [], null,
              { signal: turnSignal, want: kind, progress });
          } finally {
            this._persist(account.id, lease.acct, null);
          }
          if (turn.sessionId) sideChats.push(turn.sessionId);
          if (turn.media.length > 0) break;
          const classified = classifyTurnErr(turn.text);
          if (classified) throw classified;
          if (turn.text === "") {
            throw noRetry(errTransient(`等待生成超时，未出现新的${kindName(kind)}`));
          }
          // Text-only reply: one retry with an explicit instruction, then
          // fail with the upstream wording attached for diagnosis.
          if (attempt === 0) continue;
          throw errRefusal(`模型未生成${kindName(kind)}，仅返回文本：${turn.text.slice(0, 200)}`);
        }
        progress(80);
        const list = turn.media.length > count
          ? turn.media.slice(turn.media.length - count)
          : turn.media;
        const { out, lastErr } = await this._fetchAll(lease.conn, list, { signal: turnSignal });
        if (out.length === 0) {
          throw noRetry(errTransient("已生成但未能取回文件", { cause: lastErr ?? undefined }));
        }
        progress(100);
        return out;
      } finally {
        cancel();
        // Media bytes are already downloaded above; now remove the
        // side chat(s) this generation created (incl. text-only retry).
        for (const sid of sideChats) await this._deleteSideChat(lease.conn, sid);
      }
    } finally {
      lease.release();
    }
  }

  // Go fetchAll: download a few at a time (cap 4), keeping order; partial
  // success returns what succeeded plus the last error.
  async _fetchAll(conn, list, { signal } = {}) {
    const saved = new Array(list.length).fill(null);
    const errs = new Array(list.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        try {
          saved[i] = await this._fetchMedia(conn, list[i], { signal });
        } catch (e) {
          errs[i] = e;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, list.length) }, () => worker()),
    );
    const out = [];
    const failed = [];
    let lastErr = null;
    for (let i = 0; i < list.length; i++) {
      if (errs[i]) { lastErr = errs[i]; failed.push(list[i]); continue; }
      out.push(saved[i]);
    }
    return { out, lastErr, failed };
  }

  // Go fetchMedia, minus the temp file: download into memory and describe.
  async _fetchMedia(conn, m, { signal } = {}) {
    const { mime, data } = await this._download(conn, m, { signal });
    const described = describeMedia(data, mime, m);
    const out = {
      kind: described.kind,
      mime: described.mime,
      data,
      filename: described.filename,
    };
    // v0.2.30: keep the upstream https URL when the ref carried one.
    // _download fetched it with no auth header (User-Agent only), so
    // it is publicly fetchable as-is (signed CDN URL or plain); the
    // chat reply can reference it as short markdown text, the only
    // media shape that survives the gateway (see index buildReply).
    // A VM workspace path has no public URL and stays path-only.
    if (/^https?:\/\//.test(m?.url ?? "")) out.url = m.url;
    if (described.width > 0) out.width = described.width;
    if (described.height > 0) out.height = described.height;
    if (described.seconds > 0) out.seconds = described.seconds;
    return out;
  }

  // Go download: VM workspace file over the gateway (try /media/raw/ then
  // /fs/raw/), else a plain http(s) URL. Returns {mime, data} in memory.
  async _download(conn, m, { signal } = {}) {
    let lastErr = null;
    if (m.path) {
      const esc = m.path.split("/").map(encodeURIComponent).join("/");
      for (const prefix of ["/media/raw/", "/fs/raw/"]) {
        const wait = withTimeout(signal, 5 * 60_000);
        try {
          const got = await this._copyGatewayFile(conn, prefix + esc, { signal: wait.signal });
          if (got.data.length > 0) return got;
          lastErr = new Error(`${prefix}${m.path} -> empty body`);
        } catch (e) {
          lastErr = e;
        } finally {
          wait.cancel();
        }
      }
    }
    if (/^https?:\/\//.test(m.url ?? "")) {
      const wait = withTimeout(signal, 5 * 60_000);
      try {
        const resp = await this.fetchImpl(m.url, {
          method: "GET",
          headers: { "User-Agent": DEFAULT_UA },
          signal: wait.signal,
        });
        if (resp.status !== 200) throw new Error(`HTTP ${resp.status}`);
        const data = await readBodyCapped(resp, MAX_MEDIA_BYTES);
        return { mime: resp.headers?.get?.("content-type") ?? "", data };
      } catch (e) {
        // Go returns the copy/limit error directly once a 200 body starts;
        // an over-cap body is not a "try something else" failure either.
        if (e?.message === "media file exceeds 64 MiB") throw e;
        lastErr = e;
      } finally {
        wait.cancel();
      }
    }
    throw lastErr ?? new Error("no path or url");
  }

  // Go copyGatewayFile: stream one gateway response body into memory.
  async _copyGatewayFile(conn, path, { signal } = {}) {
    const stream = conn.open({ method: "GET", path, service: Service.Daemon }, { signal });
    try {
      const parts = [];
      let total = 0;
      for (;;) {
        const chunk = await stream.nextChunk({ signal });
        if (stream.status >= 300) {
          throw new Error(`${path} -> HTTP ${stream.status}`);
        }
        if (chunk === null) break;
        total += chunk.length;
        if (total > MAX_MEDIA_BYTES) throw new Error("media file exceeds 64 MiB");
        parts.push(chunk);
      }
      const data = new Uint8Array(total);
      let off = 0;
      for (const part of parts) { data.set(part, off); off += part.length; }
      let mime = "";
      for (const h of stream.headers) {
        if (String(h.key).toLowerCase() === "content-type") mime = h.value;
      }
      return { mime, data };
    } finally {
      stream.close();
    }
  }

  // Contract renew: session.mjs renewSession + rotation notification.
  // Returns sessionInfo {status, vmId, endpoint, cookies, cookieExpires, rotated, ...}.
  async renew(account, { signal, wake } = {}) {
    if (!account?.id) throw errBadRequest("account ID is required");
    if (typeof renewSessionFn !== "function") {
      throw errTransient("session.mjs renewSession is not available");
    }
    const info = await renewSessionFn({
      site: this.site,
      cookies: { ...(account.cookies ?? {}) },
      fetchImpl: this.fetchImpl,
      signal,
      wake,
    });
    // If this account has a live site client, fold the rotation into it so
    // the next bootstrap uses fresh cookies, then notify hooks.
    const acct = this._accts.get(account.id);
    if (acct && info?.cookies) {
      const before = cookieHeader(acct.site.cookies);
      acct.site.cookies = { ...acct.site.cookies, ...info.cookies };
      acct.site.expires = { ...acct.site.expires, ...(info.cookieExpires ?? {}) };
      if (cookieHeader(acct.site.cookies) !== before || info.rotated) {
        acct.site.changed = true;
      }
      this._persist(account.id, acct, {
        ok: info.status === "assigned",
        status: info.status ?? "",
        vmId: info.vmId ?? "",
        vmState: info.vmState ?? "",
      });
    } else if (info?.rotated && this._onCookies) {
      try { this._onCookies(account.id, info.cookies, info.cookieExpires ?? {}); } catch { /* hook */ }
    }
    return info;
  }
}

// ------------------------------------------------------------ media refs

const SANDBOX_RE = /sandbox:\/\/[^\s)"'\]]+/g;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)(\?|$)/;
// v0.2.33: non-media file artifacts (documents, archives, text/code)
// are downloaded and returned like media, kind "file". Before this
// they were either misread as images (media-context default) or only
// named in the reply. Extension table doubles as the mime fallback.
const FILE_MIME_BY_EXT = {
  ".pdf": "application/pdf", ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json",
  ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".html": "text/html", ".xml": "application/xml", ".yaml": "text/yaml",
  ".yml": "text/yaml", ".toml": "text/plain", ".ini": "text/plain",
  ".log": "text/plain", ".js": "text/javascript", ".mjs": "text/javascript",
  ".ts": "text/typescript", ".py": "text/x-python", ".java": "text/x-java",
  ".c": "text/x-c", ".cpp": "text/x-c++", ".h": "text/x-c",
  ".go": "text/x-go", ".rs": "text/rust", ".sh": "text/x-shellscript",
  ".css": "text/css", ".sql": "text/x-sql",
  ".gz": "application/gzip", ".tar": "application/x-tar",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
  ".ogg": "audio/ogg", ".flac": "audio/flac",
};
const FILE_EXT_RE = new RegExp(
  `(${Object.keys(FILE_MIME_BY_EXT).map((e) => e.replace(".", "\\.")).join("|")})(\\?|$)`);
function fileExtOf(s) {
  const p = String(s ?? "").toLowerCase().split("?")[0];
  const m = p.match(/(\.[a-z0-9]{1,8})$/);
  return m ? m[1] : "";
}
function baseNameOf(s) {
  const p = String(s ?? "").split("?")[0].replace(/\\/g, "/");
  const name = p.split("/").pop() ?? "";
  try { return decodeURIComponent(name); } catch { return name; }
}

// Go helpers.go kindName.
function kindName(k) {
  return k === "video" ? "视频" : "图片";
}

// Go helpers.go isVideoURL.
function isVideoURL(s) {
  const p = String(s).toLowerCase().split("?")[0];
  return p.endsWith(".mp4") || p.endsWith(".webm") || p.endsWith(".mov");
}

function normPath(p) {
  return String(p ?? "").trim().replace(/^sandbox:\/\//, "")
    .replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+/, "");
}

// Based on Go proto.go extractMedia, widened in v0.2.28 for native
// chat media shapes (see inside). Returns mediaRefs
// [{kind, path, url, mime, id}] deduplicated by id, first-seen order.
export function extractMedia(events) {
  const seen = new Set();
  const out = [];
  const add = (m) => {
    if (m.id && !seen.has(m.id)) {
      seen.add(m.id);
      out.push(m);
    }
  };
  // v0.2.28: native image/video tool artifacts do not necessarily
  // arrive as delta.presentation / payload.images / resources (the
  // only shapes v0.2.27 walked) — on device the generated image sat
  // in the side chat while extractMedia returned []. Walk every
  // non-user event payload, but only accept a node as media when it
  // is media-shaped: explicit kind/type/mime, a media-context key
  // (attachments/artifacts/media/images/videos/files/outputs/...),
  // an explicit path/url field with a media extension, or a
  // sandbox:// link. Generic urls in narration/tool text stay out.
  const PATH_FIELDS = ["path", "image_path", "video_path", "file_path",
    "workspace_path", "sandbox_path", "local_path"];
  const URL_FIELDS = ["url", "image_url", "video_url", "download_url",
    "media_url", "file_url", "src", "href", "original_url"];
  const MIME_FIELDS = ["mime", "mime_type", "mimeType", "content_type", "contentType"];
  const SKIP_KEYS = new Set([...PATH_FIELDS, ...URL_FIELDS, ...MIME_FIELDS,
    "variants", "kind", "type", "media_type", "mediaType"]);
  const kindOf = (v, hint) => {
    for (const f of ["kind", "type", "media_type", "mediaType"]) {
      const k = str(v, f).toLowerCase();
      if (k === "image" || k === "video" || k === "file" || k === "document") {
        return k === "document" ? "file" : k;
      }
      if (k.startsWith("image/")) return "image";
      if (k.startsWith("video/")) return "video";
    }
    return hint || "";
  };
  const walk = (v, hint, inMediaCtx, depth = 0) => {
    if (depth > 8 || v == null) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, hint, inMediaCtx, depth + 1); return; }
    if (typeof v === "string") {
      for (const m of v.matchAll(SANDBOX_RE)) walk({ path: m[0] }, hint, true, depth + 1);
      return;
    }
    if (typeof v !== "object") return;
    const kind = kindOf(v, hint);
    let path = "";
    for (const f of PATH_FIELDS) { path = str(v, f); if (path) break; }
    if (!path && typeof v.filename === "string" && v.filename.includes("/")) path = v.filename;
    if (!path && typeof v.name === "string" && v.name.includes("/") &&
        (IMAGE_EXT_RE.test(v.name.toLowerCase()) || isVideoURL(v.name) ||
         FILE_EXT_RE.test(v.name.toLowerCase()))) path = v.name;
    let url = "";
    if (v.variants && typeof v.variants === "object" && !Array.isArray(v.variants)) {
      url = str(v.variants, "original") || str(v.variants, "url") || str(v.variants, "src");
    }
    if (!url) for (const f of URL_FIELDS) { url = str(v, f); if (url) break; }
    if (url.startsWith("sandbox://")) { if (!path) path = url; url = ""; }
    let mime = "";
    for (const f of MIME_FIELDS) { mime = str(v, f); if (mime) break; }
    let mk = kind;
    if (mime.startsWith("video/")) mk = "video";
    else if (mime.startsWith("image/")) mk = "image";
    else if (mime && mime !== "application/octet-stream") mk = "file";
    if (!mk || mk === "file") {
      // Extension decides when mime/kind did not: a .txt in an
      // attachments array is a file, not an image (v0.2.33; the old
      // media-context default misread every non-media artifact).
      const pth = (path + url).toLowerCase();
      if (isVideoURL(pth)) mk = "video";
      else if (IMAGE_EXT_RE.test(pth)) mk = "image";
      else if (FILE_EXT_RE.test(pth)) mk = "file";
      else if (!mk && inMediaCtx && (path || url)) mk = "image";
    }
    const explicit = kind !== "" || mime !== "";
    if ((path || url) && (mk === "image" || mk === "video" || mk === "file") &&
        (inMediaCtx || explicit || IMAGE_EXT_RE.test((path + url).toLowerCase()) ||
         isVideoURL(path + url) || FILE_EXT_RE.test((path + url).toLowerCase()))) {
      const norm = normPath(path);
      add({ kind: mk, path: norm, url, mime, id: norm || url,
        filename: baseNameOf(path || url) });
    } else if (!path && !url && inMediaCtx &&
        (mk === "image" || mk === "video" || mk === "file")) {
      // Attachment known only by id/filename: keep a ref so the reply
      // honestly reports it could not be fetched, never silent.
      const refId = str(v, "id") || str(v, "attachment_id") || str(v, "file_id") ||
        str(v, "filename") || str(v, "name");
      if (refId) add({ kind: mk, path: "", url: "", mime, id: `attachment:${refId}`,
        filename: baseNameOf(refId) });
    }
    for (const [key, x] of Object.entries(v)) {
      if (SKIP_KEYS.has(key)) continue;
      if (/^(avatar|avatar_url|icon|icon_url|profile|profile_image|user|author|sender)$/i.test(key)) continue;
      const keyHint = /video/i.test(key) ? "video" : /image|photo|picture/i.test(key) ? "image" : kind;
      walk(x, keyHint, inMediaCtx || MEDIA_KEY_RE.test(key), depth + 1);
    }
  };
  for (const ev of events ?? []) {
    const name = eventName(ev);
    if (name === "message.user") continue; // user uploads are not output
    const p = (ev?.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload))
      ? ev.payload : null;
    const hint = kindOf(p ?? {}, "");
    const ctx = /presentation|attachment|artifact|media|image|video|file|document/i.test(name);
    if (p) walk(p, hint, ctx);
    if (ev?.resources != null) walk(ev.resources, hint, true);
    if (ev?.attachments != null) walk(ev.attachments, hint, true);
    if (name === "message.assistant") walk(eventText(ev), hint, false);
  }
  return out;
}

// Go proto.go filterMedia.
function filterMedia(list, kind) {
  return list.filter((m) => kind === "" || m.kind === kind);
}

// Read a fetch Response body into memory, refusing anything over cap
// (Go io.Copy with io.LimitReader(maxMediaBytes+1)).
async function readBodyCapped(resp, cap) {
  const reader = resp.body?.getReader?.();
  if (!reader) {
    const data = new Uint8Array(await resp.arrayBuffer());
    if (data.length > cap) throw new Error("media file exceeds 64 MiB");
    return data;
  }
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw new Error("media file exceeds 64 MiB");
    }
    parts.push(value);
  }
  const data = new Uint8Array(total);
  let off = 0;
  for (const part of parts) { data.set(part, off); off += part.length; }
  return data;
}

// ------------------------------------------------------- describe / probe

// Go helpers.go pickExt (media variant: dotted extension). The ref-image
// pickExt above is the same table without the dot.
function pickMediaExt(mime, src, expect) {
  const m = String(mime ?? "").toLowerCase();
  for (const [needle, ext] of [["mp4", ".mp4"], ["webm", ".webm"],
    ["quicktime", ".mov"], ["png", ".png"], ["jpeg", ".jpg"], ["jpg", ".jpg"],
    ["webp", ".webp"], ["gif", ".gif"]]) {
    if (m.includes(needle)) return ext;
  }
  const s = String(src ?? "").toLowerCase().split("?")[0];
  for (const ext of [".mp4", ".webm", ".mov", ".png", ".jpg", ".jpeg", ".webp", ".gif"]) {
    if (s.endsWith(ext)) return ext === ".jpeg" ? ".jpg" : ext;
  }
  return expect === "video" ? ".mp4" : ".png";
}

// Go helpers.go randHex.
function randHex(n) {
  return randomBytes(n).toString("hex");
}

// Magic-number sniff of the first bytes, standing in for Go
// http.DetectContentType (which knows PNG/JPEG/GIF/WebP/MP4 among these)
// plus the video containers describeMedia maps to extensions.
function sniffMime(head) {
  const starts = (bytes, off = 0) =>
    head.length >= off + bytes.length &&
    bytes.every((b, i) => head[off + i] === b);
  const ascii = (s, off = 0) =>
    starts([...s].map((c) => c.charCodeAt(0)), off);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii("GIF87a") || ascii("GIF89a")) return "image/gif";
  if (ascii("RIFF") && ascii("WEBP", 8)) return "image/webp";
  if (ascii("ftyp", 4)) {
    const brand = String.fromCharCode(...head.subarray(8, 12));
    if (brand.startsWith("qt")) return "video/quicktime";
    return "video/mp4";
  }
  if (starts([0x1a, 0x45, 0xdf, 0xa3])) return "video/webm"; // EBML (WebM/Matroska)
  return "application/octet-stream";
}

// Go proto.go describeMedia, on in-memory bytes: name and measure a
// downloaded file from its content. m is the mediaRef it came from.
export function describeMedia(data, mime, m) {
  const head = data.subarray(0, Math.min(data.length, 512));
  const sniff = sniffMime(head);
  // v0.2.33: non-media files keep their real name and mime; forcing
  // them through the image/video table renamed hello.txt to a random
  // .png and lost the type the reply needs for a download link.
  const srcName = baseNameOf(m?.filename || m?.path || m?.url || "");
  const srcExt = fileExtOf(srcName);
  if (m?.kind === "file" || FILE_MIME_BY_EXT[srcExt]) {
    let outMime = String(mime ?? "").split(";")[0].trim().toLowerCase();
    if (!outMime || outMime === "application/octet-stream") {
      outMime = String(m?.mime ?? "").split(";")[0].trim().toLowerCase();
    }
    if (!outMime || outMime === "application/octet-stream") {
      outMime = FILE_MIME_BY_EXT[srcExt] ?? "application/octet-stream";
    }
    return {
      filename: srcName || randHex(16) + (srcExt || ".bin"),
      kind: "file", mime: outMime, width: 0, height: 0, seconds: 0,
    };
  }
  let outMime = mime ?? "";
  if (sniff !== "application/octet-stream" &&
      !outMime.startsWith("image/") && !outMime.startsWith("video/")) {
    outMime = sniff;
  }
  if (!outMime) outMime = m?.mime ?? "";
  const ext = pickMediaExt(outMime, `${m?.path ?? ""}${m?.url ?? ""}`, m?.kind);
  const kind = [".mp4", ".webm", ".mov"].includes(ext) ? "video" : "image";
  if (!outMime || outMime === "application/octet-stream") {
    outMime = {
      ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp",
      ".gif": "image/gif", ".mp4": "video/mp4", ".webm": "video/webm",
      ".mov": "video/quicktime",
    }[ext];
  }
  const { width, height, seconds } = probeMedia(data);
  return {
    // Video keeps its upstream name for the download link label;
    // images keep the random name the generate routes already use.
    filename: kind === "video" && srcName ? srcName : randHex(16) + ext,
    kind, mime: outMime, width, height, seconds,
  };
}

// Go mediainfo.go probeMediaFile, on in-memory bytes: image dimensions
// from PNG/JPEG/GIF/WebP headers (Go image.DecodeConfig + webpSize),
// MP4 duration/size from the moov box wherever it sits.
function probeMedia(data) {
  const img = imageSize(data);
  if (img) return { width: img.width, height: img.height, seconds: 0 };
  const webp = webpSize(data.subarray(0, Math.min(data.length, 32)));
  if (webp) return { width: webp.width, height: webp.height, seconds: 0 };
  const size = data.length;
  const be32 = (off) =>
    ((data[off] << 24) | (data[off + 1] << 16) | (data[off + 2] << 8) | data[off + 3]) >>> 0;
  for (let off = 0; off + 8 <= size;) {
    let boxSize = be32(off);
    let hdrLen = 8;
    if (boxSize === 1) {
      if (off + 16 > size) break;
      boxSize = Number((BigInt(be32(off + 8)) << 32n) | BigInt(be32(off + 12)));
      hdrLen = 16;
    } else if (boxSize === 0) {
      boxSize = size - off;
    }
    if (boxSize < hdrLen || boxSize > size - off) break;
    const typ = String.fromCharCode(...data.subarray(off + 4, off + 8));
    if (typ === "moov") {
      if (boxSize > 64 << 20) break;
      return mp4Info(data.subarray(off, off + boxSize));
    }
    off += boxSize;
  }
  return { width: 0, height: 0, seconds: 0 };
}

function imageSize(data) {
  const be32 = (off) =>
    ((data[off] << 24) | (data[off + 1] << 16) | (data[off + 2] << 8) | data[off + 3]) >>> 0;
  const be16 = (off) => (data[off] << 8) | data[off + 1];
  const le16 = (off) => data[off] | (data[off + 1] << 8);
  // PNG: IHDR width/height are the first fields after the signature.
  if (data.length >= 24 &&
      data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
      String.fromCharCode(...data.subarray(12, 16)) === "IHDR") {
    const width = be32(16), height = be32(20);
    if (width > 0 && height > 0) return { width, height };
    return null;
  }
  // GIF: logical screen size, little-endian.
  if (data.length >= 10 &&
      (String.fromCharCode(...data.subarray(0, 6)) === "GIF87a" ||
       String.fromCharCode(...data.subarray(0, 6)) === "GIF89a")) {
    const width = le16(6), height = le16(8);
    if (width > 0 && height > 0) return { width, height };
    return null;
  }
  // JPEG: walk segments to a start-of-frame marker.
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let off = 2;
    while (off + 4 <= data.length) {
      if (data[off] !== 0xff) { off++; continue; }
      let marker = data[off + 1];
      while (marker === 0xff && off + 2 < data.length) { off++; marker = data[off + 1]; }
      // Standalone markers carry no length (SOI/EOI/RSTn/TEM).
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 ||
          (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const segLen = be16(off + 2);
      if (segLen < 2 || off + 2 + segLen > data.length) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf &&
        marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (segLen < 7) return null;
        const height = be16(off + 5), width = be16(off + 7);
        if (width > 0 && height > 0) return { width, height };
        return null;
      }
      if (marker === 0xda) return null; // start of scan: no SOF seen
      off += 2 + segLen;
    }
  }
  return null;
}

// Go mediainfo.go webpSize.
function webpSize(b) {
  if (b.length < 30 ||
      String.fromCharCode(...b.subarray(0, 4)) !== "RIFF" ||
      String.fromCharCode(...b.subarray(8, 12)) !== "WEBP") {
    return null;
  }
  const u24 = (off) => b[off] | (b[off + 1] << 8) | (b[off + 2] << 16);
  const le16 = (off) => b[off] | (b[off + 1] << 8);
  const le32 = (off) =>
    (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
  switch (String.fromCharCode(...b.subarray(12, 16))) {
    case "VP8X":
      return { width: u24(24) + 1, height: u24(27) + 1 };
    case "VP8 ":
      return { width: le16(26) & 0x3fff, height: le16(28) & 0x3fff };
    case "VP8L": {
      const v = le32(21);
      return { width: (v & 0x3fff) + 1, height: ((v >>> 14) & 0x3fff) + 1 };
    }
    default:
      return null;
  }
}

// Go mediainfo.go mp4Info: walk moov -> mvhd (duration) and
// trak -> tkhd (video size).
function mp4Info(b) {
  let width = 0, height = 0, seconds = 0;
  const be32 = (buf, off) =>
    ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
  const walk = (buf) => {
    let rest = buf;
    while (rest.length >= 8) {
      let size = be32(rest, 0);
      const typ = String.fromCharCode(...rest.subarray(4, 8));
      let hdr = 8;
      if (size === 1 && rest.length >= 16) {
        size = Number((BigInt(be32(rest, 8)) << 32n) | BigInt(be32(rest, 12)));
        hdr = 16;
      } else if (size === 0) {
        size = rest.length;
      }
      if (size < hdr || size > rest.length) return;
      const body = rest.subarray(hdr, size);
      if (typ === "moov" || typ === "trak") {
        walk(body);
      } else if (typ === "mvhd") {
        if (body.length >= 32 && body[0] === 1) {
          const ts = be32(body, 20);
          if (ts > 0) {
            const dur = (BigInt(be32(body, 24)) << 32n) | BigInt(be32(body, 28));
            seconds = Number(dur) / ts;
          }
        } else if (body.length >= 20) {
          const ts = be32(body, 12);
          if (ts > 0) seconds = be32(body, 16) / ts;
        }
      } else if (typ === "tkhd") {
        // Width and height are the last two 16.16 fixed-point fields.
        if (body.length >= 8 && width === 0) {
          const tw = be32(body, body.length - 8) >>> 16;
          const th = be32(body, body.length - 4) >>> 16;
          if (tw > 0 && th > 0) { width = tw; height = th; }
        }
      }
      rest = rest.subarray(size);
    }
  };
  walk(b);
  return { width, height, seconds };
}
