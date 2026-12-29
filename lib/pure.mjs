// Pure original-words mode (v0.2.27): muse-spark no longer forwards the
// client's system prompt, tool catalogue or history upstream, and no
// longer simulates tool calls. Only the user's own latest words (plus
// image attachments) go to the muse.ai side chat; upstream Muse does
// the work with its own tools, and the plugin waits for the upstream
// turn state to complete before ending the client turn.
//
// DSH Go splices injected blocks (system-reminder, skill catalogue, …)
// into user messages — device screenshots proved it — so those blocks
// are stripped whole. The tag list follows the Today~DSH pure-chat
// experience; anything not recognised stays, because mangling the
// user's own words is worse than forwarding an unknown block.

import { createHash } from "node:crypto"
import { errBadRequest } from "./errors.mjs"

const INJECTED_TAGS = [
  "system-reminder", "system_reminder", "available_skills", "available-skills",
  "available_tools", "available-tools", "skill-catalog", "skills-catalog",
  "tool-catalog", "tools-catalog", "system", "system-prompt", "system_prompt",
  "developer", "developer-message", "reminder", "tool-reminder",
  "context", "injected-context", "instructions", "system-instructions",
  // Eta system-prompt sections, in case a build splices them into
  // the user message the way DSH Go splices its reminders.
  "phone_context", "tool_routing", "terminal_and_files",
  "web_and_browser", "roleplay_boundary", "memory_core",
  "memory_headings",
]

// Strip injected blocks (paired tags whole, unclosed to end of text,
// orphan closing tags), leaving only the user's words.
export function stripInjectedText(text) {
  let s = typeof text === "string" ? text : ""
  for (const tag of INJECTED_TAGS) {
    s = s.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}\\s*>`, "gi"), "")
    if (new RegExp(`<${tag}(?:\\s[^>]*)?>`, "i").test(s)) {
      s = s.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*$`, "i"), "")
    }
    s = s.replace(new RegExp(`</${tag}\\s*>`, "gi"), "")
  }
  return s.replace(/\n{3,}/g, "\n\n").trim()
}

const TEXT_PARTS = new Set(["text", "input_text", "output_text"])
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 10 << 20
const MAX_IMAGE_TOTAL = 24 << 20

// One message's content -> {text, pendingRefs, otherParts}. Image parts
// become pending refs (decoded later, same limits as lib/prompt.mjs);
// they add no placeholder text, so the words sent upstream stay the
// user's own. Non-image attachments cannot ride the protocol, so they
// are named in place ([文件]/[音频]) instead of silently dropped.
function contentParts(content) {
  if (content == null) return { text: "", pendingRefs: [], otherParts: 0, fileParts: 0 }
  if (typeof content === "string") return { text: content, pendingRefs: [], otherParts: 0, fileParts: 0 }
  if (!Array.isArray(content)) throw errBadRequest("unsupported message content")
  const texts = []
  const pendingRefs = []
  let otherParts = 0
  let fileParts = 0
  for (const item of content) {
    if (typeof item === "string") { texts.push(item); continue }
    if (!item || typeof item !== "object") throw errBadRequest("unsupported message content")
    const type = item.type || "text"
    if (TEXT_PARTS.has(type)) {
      if (typeof item.text === "string") texts.push(item.text)
      continue
    }
    if (type === "image_url" || type === "input_image" || type === "image") {
      const url = String(item.image_url?.url ?? item.image_url ?? item.url ?? "").trim()
      const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(url)
      if (match && match[2]) {
        const mime = (match[1] || "").toLowerCase()
        if (!mime.startsWith("image/")) throw errBadRequest("图片附件的 mime 类型不受支持")
        pendingRefs.push({ mime, base64: match[3].replace(/\s+/g, "") })
      } else if (match) {
        throw errBadRequest("图片附件必须是 base64 data URI")
      } else {
        // Remote URLs are never downloaded; name it so the rest still goes.
        texts.push("[图片：远程链接未下载]")
        otherParts++
      }
      continue
    }
    if (type === "input_audio" || type === "audio") {
      const name = String(item.filename ?? item.file_name ?? item.name ?? "").trim()
      texts.push(name ? `[音频：${name}]` : "[音频]")
      fileParts++
    } else {
      // Name the file when the part carries one: upstream needs
      // the name to find it on the device via bridge tools, and
      // the caller forces work mode for file attachments whatever
      // path (or no path) the client sent.
      const name = String(item.filename ?? item.file_name ?? item.name ??
        item.file?.filename ?? item.file?.name ?? "").trim()
      texts.push(name ? `[文件：${name}]` : "[文件]")
      fileParts++
    }
    otherParts++
  }
  return { text: texts.join(""), pendingRefs, otherParts, fileParts }
}

function decodeRefs(pending) {
  // Degrade, never kill the whole turn: extra/oversize/invalid
  // attachments are dropped and counted, the words still go upstream
  // with a note (extractPureTurn appends it).
  const refs = []
  let total = 0
  let dropped = 0
  for (const { mime, base64 } of pending) {
    if (refs.length >= MAX_IMAGES) { dropped++; continue }
    if (Math.floor((base64.length * 3) / 4) > MAX_IMAGE_BYTES + 3) { dropped++; continue }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) { dropped++; continue }
    const data = new Uint8Array(Buffer.from(base64, "base64"))
    if (data.length === 0 || data.length > MAX_IMAGE_BYTES) { dropped++; continue }
    if (total + data.length > MAX_IMAGE_TOTAL) { dropped++; continue }
    total += data.length
    refs.push({ data, mime })
  }
  return { refs, dropped }
}

// The user's original words from one message, injected blocks stripped.
export function originalWordsOf(message) {
  if (!message || typeof message !== "object") return ""
  try {
    return stripInjectedText(contentParts(message.content).text)
  } catch {
    return ""
  }
}

// DSH Go auxiliary requests that are not the user's words and must
// never go upstream (device evidence 2026-12-26: the session-title
// request created its own side chat and burned a turn). Only shapes
// seen verbatim on device are intercepted; unknown compaction/summary
// shapes are deliberately NOT guessed at. Returns {kind, text} for a
// locally generated reply, or null for a real user turn.
const TITLE_REQUEST_RE =
  /^Generate the session title from this JSON array of human messages:\s*(\[[\s\S]*\])\s*$/

export function localAuxReply(messages) {
  if (!Array.isArray(messages)) return null
  // Last user message carrying words, same picking rule as the turn.
  let words = ""
  for (let i = messages.length - 1; i >= 0; i--) {
    if (String(messages[i]?.role || "").trim().toLowerCase() !== "user") continue
    words = originalWordsOf(messages[i])
    if (words) break
  }
  // Muse 后台 Timeline/JSON 修复任务会混进 DSH 历史当 user 消息，
  // 发上游会开新旁聊并污染指纹（真机 2026-12-26）。本地回一句，
  // 不上游、不建旁聊。
  if (/^(Write a Timeline report for |Repair the draft to meet the format|You are performing a CONTEXT CHECKPOINT|This is an automatically generated c)/.test(words)) {
    return { kind: "aux", text: "（后台汇总任务，插件已本地拦截，未发送上游。）" }
  }
  // Eta title generation (ConversationTitleGenerator): no tools,
  // system prompt names itself, user snippet wraps the first turn
  // in <conversation_turn>. Answer locally from the user's own
  // words, same as the DSH title path — never upstream, never a
  // side chat, never quota.
  // Eta background maintenance (silent focus/rapport/signals,
  // voice/reply rewrite): not user words, never upstream, never
  // a side chat, never a tool trigger.
  const sysOnly = (messages ?? [])
    .filter((m) => ["system", "developer"].includes(String(m?.role || "").trim().toLowerCase()))
    .map((m) => typeof m?.content === "string" ? m.content : Array.isArray(m?.content)
      ? m.content.map((p) => p?.text ?? "").join("\n") : "").join("\n")
  const bgHit = (s) => (s.match(/后台静默维护|<current_focus_md>|<current_rapport_md>|<incremental_signals>|<reply_to_rewrite>|你是语音识别后处理器|你是对话标题生成器/g) ?? []).length
  if ((bgHit(words) >= 2 && /^(?:后台静默维护|你是语音识别后处理器|你是对话标题生成器|<)/.test(words)) || /^(?:后台静默维护|你是语音识别后处理器|你是对话标题生成器|<(?:current_focus_md|current_rapport_md|incremental_signals|reply_to_rewrite)>)/.test(words) ||
      /后台静默维护|<current_focus_md>|<current_rapport_md>|<incremental_signals>/.test(sysOnly)) {
    return { kind: "aux", text: "（后台维护任务，插件已本地拦截，未发送上游。）" }
  }
  // Operit2 title generation (FunctionalPrompts): system prompt
  // names itself, user payload wraps the first message. Same local
  // answer as DSH/Eta — never upstream, never a side chat.
  if (/你负责生成简短的对话标题|You generate short conversation titles/.test(sysOnly)) {
    const m2 = /^(?:用户第一条消息：|First user message:)\s*\n?([\s\S]*?)\n(?:附件文件名：|Attachment filenames:)/.exec(words)
    const first = (m2?.[1] ?? "").replace(/\s+/g, " ").trim()
    if (first && first !== "（无文本）" && first !== "(empty text)") {
      return { kind: "title", text: [...first].slice(0, 40).join("") }
    }
    return { kind: "title", text: "新对话" }
  }
  const etaTitle = /^<conversation_turn>\s*\nUser:\s*([^\n]+)/.exec(words)
  if (etaTitle) {
    const first = etaTitle[1].replace(/\s+/g, " ").trim()
    if (first && first !== "[Sent image attachment]") {
      return { kind: "title", text: [...first].slice(0, 40).join("") }
    }
    return { kind: "title", text: "新对话" }
  }
  const m = TITLE_REQUEST_RE.exec(words)
  if (!m) return null
  let arr
  try { arr = JSON.parse(m[1]) } catch { return null }
  if (!Array.isArray(arr) || arr.length === 0) return null
  if (!arr.every((it) => it && typeof it === "object" && typeof it.text === "string")) {
    return null
  }
  const first = arr.map((it) => it.text.replace(/\s+/g, " ").trim()).find(Boolean)
  if (!first) return null
  // The user's own first sentence, verbatim, truncated — no rewriting.
  return { kind: "title", text: [...first].slice(0, 40).join("") }
}

// Temporary diagnostic (v0.2.34, widened v0.2.35): which tools does
// the client declare in body.tools? The pure-words path strips them
// before upstream, but the plugin can still read them locally.
// Echoing them back in the reply footnote (local display only, never
// sent upstream) tells us whether DSH declares file-presentation /
// UI tools the plugin could later map upstream artifacts onto.
// Shapes covered: OpenAI {type:"function", function:{name,
// parameters}}, flat {name, parameters}, Anthropic {name,
// input_schema}. v0.2.35 lists every name (device showed 83, the
// interesting ones may sit past the old 30 cap) and, for candidate
// file/UI-ish tools, a parameter-name summary (required marked *)
// so a later mapping round knows the argument shape without dumping
// full schemas into the reply.
const cleanToolName = (raw) =>
  typeof raw === "string"
    ? raw.replace(/[\s()（）]+/g, " ").trim().slice(0, 80)
    : ""

export function declaredTools(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  const seen = new Set()
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue
    const name = cleanToolName(tool.function?.name ?? tool.name)
    if (!name || seen.has(name)) continue
    seen.add(name)
    const schema = tool.function?.parameters ?? tool.parameters ??
      tool.input_schema ?? null
    const props = (schema && typeof schema === "object" &&
      schema.properties && typeof schema.properties === "object")
      ? schema.properties : {}
    const required = new Set(Array.isArray(schema?.required)
      ? schema.required.filter((r) => typeof r === "string") : [])
    const params = Object.keys(props)
      .map((p) => cleanToolName(p))
      .filter(Boolean)
      .slice(0, 24)
      .map((p) => {
        const spec = props[p] && typeof props[p] === "object" ? props[p] : {}
        // Enum values are load-bearing for consolidated tools
        // (Eta calendar/alarm/note take an `action` enum); without
        // them upstream guesses and the client rejects the call.
        const values = Array.isArray(spec.enum)
          ? spec.enum.filter((v) => typeof v === "string" || typeof v === "number")
            .map((v) => String(v).slice(0, 40)).slice(0, 16)
          : []
        const type = typeof spec.type === "string" ? spec.type : ""
        const keys = spec.properties && typeof spec.properties === "object"
          ? Object.keys(spec.properties).slice(0, 8) : []
        const itemType = spec.items && typeof spec.items === "object" &&
          typeof spec.items.type === "string" ? spec.items.type : ""
        return { name: p, required: required.has(p),
          ...(values.length ? { enum: values } : {}),
          ...(type ? { type } : {}),
          ...(keys.length ? { keys } : {}),
          ...(itemType ? { itemType } : {}) }
      })
    const description = tool.function?.description ?? tool.description
    out.push({ name, params,
      description: typeof description === "string" ? description : "" })
  }
  return out
}

export function declaredToolNames(tools) {
  return declaredTools(tools).map((t) => t.name)
}

const CANDIDATE_TOOL_RE =
  /file|present|weather|ui|render|share|download|write|read|artifact|display|show|image|media/i

// Accepts declaredTools() entries (or bare name strings, older tests).
export function toolDiagnosticNote(tools) {
  const list = (tools ?? []).map((t) =>
    typeof t === "string" ? { name: t, params: [] } : t)
    .filter((t) => t?.name)
  if (!list.length) return ""
  const lines = [
    `（诊断：DSH 声明工具 ${list.length} 个：${list.map((t) => t.name).join("、")}。）`,
  ]
  const candidates = list.filter((t) => CANDIDATE_TOOL_RE.test(t.name))
  if (candidates.length) {
    const summary = candidates.map((t) => {
      const params = t.params?.length
        ? t.params.map((p) => p.required ? `${p.name}*` : p.name).join(",")
        : "无参数"
      return `${t.name}[${params}]`
    }).join("、")
    lines.push(`（诊断：候选工具参数（*为必填）：${summary}。）`)
  }
  return lines.join("\n")
}

// Temporary diagnostic (v0.2.36): DSH's UI is a text protocol — the
// model emits a dsh-ui JSON view ({"v":2,"type":"stack",...}) and DSH
// renders it as a card (device screenshot 2026-12-26: a weather card,
// with DSH feeding JSON errors back for correction). There is no
// weather/UI tool among the 83 declared; the view spec most likely
// lives in the client system prompt, which the pure-words path strips
// before upstream but can read locally. Echo the spec-bearing context
// back in the footnote (local display only, never sent upstream) so
// one screenshot hands us the format; the weather-card mapping waits
// for that evidence. Returns the footnote text, or a plain
// not-found line so absence is also a finding.
const DSH_UI_RE = /dsh-ui/i
const DSH_UI_BUDGET = 1500

function specSnippet(text, budget) {
  const s = String(text ?? "")
  const m = DSH_UI_RE.exec(s)
  if (!m || budget <= 0) return ""
  // Centre the window on the first hit, keeping more of what follows
  // (the spec body) than what precedes it (the heading).
  const start = Math.max(0, m.index - Math.floor(budget * 0.25))
  return s.slice(start, start + budget).trim()
}

export function dshUiSpecNote(messages, tools) {
  const parts = []
  let budget = DSH_UI_BUDGET
  for (const msg of messages ?? []) {
    const role = String(msg?.role || "").trim().toLowerCase()
    if (role !== "system" && role !== "developer") continue
    let text = ""
    try { text = contentParts(msg.content).text } catch { continue }
    const snippet = specSnippet(text, budget)
    if (snippet) {
      parts.push(`【诊断 dsh-ui 规范片段·来源 ${role}】\n${snippet}\n【片段完】`)
      budget -= snippet.length
      if (budget <= 0) break
    }
  }
  if (budget > 0) {
    for (const tool of declaredTools(tools)) {
      const snippet = specSnippet(tool.description, budget)
      if (!snippet) continue
      parts.push(`【诊断 dsh-ui 规范片段·来源 工具 ${tool.name} description】\n${snippet}\n【片段完】`)
      budget -= snippet.length
      if (budget <= 0) break
    }
  }
  if (!parts.length) {
    return "（诊断：未在系统提示/工具描述中找到 dsh-ui 规范。）"
  }
  return parts.join("\n")
}

// Weather card (v0.2.37): DSH renders ```dsh-ui JSON fences as native
// cards (public spec: ccch1mneyyy/dsh-Go docs/plugins/en/components.md;
// root {"v":2,"type":"stack","title":...,"children":[...]}, metric
// components in a row; ≤4KiB, ≤40 nodes). The spec is not in the
// client system prompt (device-verified v0.2.36), so the plugin
// builds the card locally from the upstream weather text. Parsing is
// conservative: fields that are not in the text are left out, never
// invented; too few fields means no card, plain text only.
const WEATHER_INTENT_RE = /天气|气温|温度|下雨|下雪|降雨|刮风|台风/
const WEATHER_CONDITION_RE =
  /雷阵雨|晴转多云|多云转晴|晴转阴|阴转多云|多云转阴|小到中雨|中到大雨|大到暴雨|阵雨|小雨|中雨|大雨|暴雨|雨夹雪|小雪|中雪|大雪|暴雪|晴天|多云|阴天|晴|阴|雾|霾/

function weatherTemp(text, label) {
  const m = new RegExp(
    `${label}(?:气温)?\\s*(?:约|大约|为)?\\s*(-?\\d+(?:\\.\\d+)?)\\s*(?:°C|℃|度)`,
  ).exec(text)
  return m ? Number(m[1]) : null
}

export function weatherCardNote(prompt, text) {
  const ask = String(prompt ?? "")
  const body = String(text ?? "")
  if (!WEATHER_INTENT_RE.test(ask) || !body) return ""
  const when = /后天/.test(ask) ? "后天" : /明天/.test(ask) ? "明天" : /今天/.test(ask) ? "今天" : ""
  // Keep the numbers from the day the user asked about. A multi-day
  // reply (今天…明天…后天…) is split at day markers and only the
  // matching segment feeds the card; without a matching day there is
  // no card rather than another day's numbers under the wrong title.
  const dayMarks = [...body.matchAll(/(今天|明天|后天)/g)]
  let picked = body
  if (dayMarks.length) {
    const segments = dayMarks.map((m, i) => ({
      day: m[1],
      text: body.slice(m.index, i + 1 < dayMarks.length ? dayMarks[i + 1].index : body.length),
    }))
    picked = when
      ? (segments.find((s) => s.day === when)?.text ?? "")
      : segments[0].text
    if (!picked) return ""
  }
  let high = weatherTemp(picked, "最高")
  let low = weatherTemp(picked, "最低")
  if (high === null || low === null) {
    const range = /(-?\d+(?:\.\d+)?)\s*[~～]\s*(-?\d+(?:\.\d+)?)\s*(?:°C|℃)/.exec(picked)
    if (range) {
      low = low ?? Number(range[1])
      high = high ?? Number(range[2])
    }
  }
  const condition = WEATHER_CONDITION_RE.exec(picked)?.[0] ?? ""
  if (!((high !== null && low !== null) || condition)) return ""
  const rain = /降雨概率\s*(\d+(?:\.\d+)?)\s*%/.exec(picked)?.[1]
  const dateM = /(\d{1,2})月(\d{1,2})日/.exec(picked)
  const date = dateM ? `${dateM[1]}/${dateM[2]}` : ""
  const cleanedAsk = ask.trim()
    .replace(/^(?:请问|帮我查一下|查一下|查一查|麻烦查一下|看看|看下|请)\s*/, "")
  let place = /^(.{0,12}?)(?:(?:今天|明天|后天)(?:的)?|的)?(?:天气|气温)/.exec(cleanedAsk)?.[1] ?? ""
  place = place.replace(/[，。,.!?！？\s]+$/, "").trim()
  if (place === when) place = ""
  const titleParts = [
    [place, when].filter(Boolean).join(""),
    date,
    condition,
    high !== null && low !== null ? `${low}~${high}°C` : "",
  ].filter(Boolean)
  const metrics = []
  if (high !== null) metrics.push({ type: "metric", label: "最高", value: `${high}°C` })
  if (low !== null) metrics.push({ type: "metric", label: "最低", value: `${low}°C` })
  if (condition) metrics.push({ type: "metric", label: "天气", value: condition })
  if (high !== null && low !== null) {
    metrics.push({ type: "metric", label: "温差", value: `${Math.round((high - low) * 10) / 10}°` })
  }
  if (rain !== undefined) metrics.push({ type: "metric", label: "降雨概率", value: `${rain}%` })
  if (!metrics.length) return ""
  const view = {
    v: 2,
    type: "stack",
    title: titleParts.join(" ") || "天气",
    children: [{ type: "row", children: metrics }],
  }
  const json = JSON.stringify(view)
  if (json.length > 4096) return ""
  try { JSON.parse(json) } catch { return "" }
  return "```dsh-ui\n" + json + "\n```"
}

// Operit2 HTML Cards: reuse the weather metrics parsed above, wrap in
// the `<html>` tag registered by com.operit.html_cards.
export function operitWeatherCardNote(prompt, text) {
  const fence = weatherCardNote(prompt, text)
  if (!fence) return ""
  const m = /```dsh-ui\n([\s\S]*?)```/.exec(fence)
  if (!m) return ""
  let view
  try { view = JSON.parse(m[1]) } catch { return "" }
  const esc = (s) => String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;")
  const title = view?.title ? `<h3>${esc(view.title)}</h3>` : ""
  const metrics = (view?.children?.[0]?.children ?? [])
    .map((c) => `<metric label="${esc(c.label)}" value="${esc(c.value)}"/>`)
    .join("")
  return metrics ? `<html class="status-card">${title}${metrics}</html>` : ""
}

// Normalise an assistant reply for conversation fingerprinting: the
// client history may carry our media embeds / notes, so strip markdown
// images and data URLs and collapse whitespace; compare a prefix only.
export function normalizeReply(text) {
  return String(text || "")
    .replace(/【交付完成】/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<html\b[\s\S]*?<\/html>/gi, "")
    .replace(/data:[^\s)]+/g, "")
    // Diagnostic footnotes are plugin-added, not upstream words; the
    // client history carries them back next turn, so both sides of
    // the fingerprint must drop them or the side chat breaks.
    .replace(/（诊断：[^）]*）/g, "")
    .replace(/【诊断 dsh-ui 规范片段[\s\S]*?【片段完】/g, "")
    .replace(/```dsh-ui[\s\S]*?```/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300)
}

const hashOf = (parts) =>
  createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32)

// Extract the pure turn from a Chat Completions request:
// - prompt: the last user message's original words, nothing added
// - refs: its image attachments
// - lookupKey: fingerprint of the conversation so far (previous user
//   originals + last assistant reply), computed locally only; null on
//   the first turn (always a fresh side chat, so a new conversation
//   starting with the same sentence never inherits an old one)
// - registerKey(replyText): fingerprint the NEXT request will present,
//   so the caller can bind it to the same upstream side chat
// Eta context-compaction prompt (AgentContextSummarizer) and
// Operit2 summary directive (SummaryPrompt::instruction): the
// summary request itself must reach the bound side chat (only it
// holds the history), but it is not a user turn — it must not
// enter fingerprints or rebind the conversation to the summary.
export const COMPACTION_PROMPT_RE =
  /^(?:请仅根据以上对话历史生成上下文交接摘要|请按下方要求总结本条消息之前的对话|Summarize the conversation before this message)/

// clientTag namespaces every fingerprint ("eta" / "unknown";
// "" keeps the legacy DSH keys so existing DSH conversations keep
// their side chat). Without it, the same opening words in DSH and
// Eta would alias onto one upstream side chat and each client
// would inherit the other's tool instructions.
export function extractPureTurn(messages, clientTag = "", sessionTag = "") {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw errBadRequest("messages is empty")
  }
  const userIdx = []
  for (let i = 0; i < messages.length; i++) {
    const role = String(messages[i]?.role || "").trim().toLowerCase()
    if (role === "user") userIdx.push(i)
  }
  // Last user message that actually carries words or attachments; a
  // trailing pure-injection message is skipped, as in Today~DSH.
  let picked = null
  for (let k = userIdx.length - 1; k >= 0; k--) {
    const parts = contentParts(messages[userIdx[k]].content)
    const words = stripInjectedText(parts.text)
    if (words || parts.pendingRefs.length) {
      picked = { index: userIdx[k], words, pendingRefs: parts.pendingRefs, fileParts: parts.fileParts }
      break
    }
  }
  if (!picked) throw errBadRequest("没有可发送的用户原话")
  // Only the last assistant reply feeds the fingerprint; scanning
  // every assistant message (tool args, base64) each turn made
  // long mixed conversations slower every round.
  let lastAssistant = ""
  for (let i = picked.index - 1; i >= 0; i--) {
    if (String(messages[i]?.role || "").trim().toLowerCase() !== "assistant") continue
    const t = originalWordsOf(messages[i])
    if (t) { lastAssistant = t; break }
  }
  const prevUserWords = userIdx
    .filter((i) => i < picked.index)
    .map((i) => originalWordsOf(messages[i]))
    .filter(Boolean)
    .filter((w) => !/^(Write a Timeline report for |Repair the draft to meet the format|You are performing a CONTEXT CHECKPOINT|This is an automatically generated c)/.test(w)
      && !TITLE_REQUEST_RE.test(w) && !COMPACTION_PROMPT_RE.test(w))
  const isCompaction = COMPACTION_PROMPT_RE.test(picked.words)
  const sess = typeof sessionTag === "string" ? sessionTag.trim() : ""
  const tag = [...(clientTag ? [clientTag] : []), ...(sess ? [`session:${sess}`] : [])]
  const legacyTag = clientTag ? [clientTag] : []
  const isFirstTurn = prevUserWords.length === 0 && !lastAssistant
  const lookupKey = isFirstTurn
    ? null
    : hashOf([...tag, ...prevUserWords, normalizeReply(lastAssistant)])
  const registerKey = (replyText) =>
    hashOf([...tag, ...prevUserWords, picked.words, normalizeReply(replyText)])
  // Alias keys (v0.2.44): the full fingerprint breaks whenever DSH's
  // history copy of the last reply differs from what the plugin
  // registered (commentary merged in, media markdown, truncation),
  // and the same DSH conversation then opens a fresh side chat and
  // loses memory. Register/lookup also by user-words-only and by
  // last-pair, tried in order after the full key. Same user-word
  // sequence in two DSH chats would merge — accepted: that sequence
  // is the conversation identity the client actually presents.
  const lookupKeysWith = (t) => isFirstTurn ? [] : [
    hashOf([...t, ...prevUserWords, normalizeReply(lastAssistant)]),
    ...(prevUserWords.length ? [hashOf([...t, ...prevUserWords])] : []),
    ...(prevUserWords.length
      ? [hashOf([...t, prevUserWords[prevUserWords.length - 1], normalizeReply(lastAssistant)])]
      : []),
  ]
  const lookupKeys = sess
    ? [...new Set([...lookupKeysWith(tag), ...lookupKeysWith(legacyTag)])]
    : lookupKeysWith(tag)
  // A compaction turn registers nothing: the binding stays on the
  // last real turn, so the next user message (Eta history now
  // carries a summary instead of the folded turns) still resolves
  // through the user-words alias keys.
  const registerKeys = isCompaction ? () => [] : (replyText) => [
    registerKey(replyText),
    hashOf([...tag, ...prevUserWords, picked.words]),
    hashOf([...tag, picked.words, normalizeReply(replyText)]),
  ]
  const { refs, dropped: droppedRefs } = decodeRefs(picked.pendingRefs)
  if (droppedRefs) {
    picked.words = `${picked.words}\n（有 ${droppedRefs} 张图片附件超过数量/大小限制，未发送。）`.trim()
  }
  // requestKey identifies THIS request as the client sent it: history
  // so far + this turn's words + attachment bytes. A client retry
  // (device evidence 2026-12-26: the gateway loop guard cut a reply
  // carrying a base64 image and DSH retried twice, each retry
  // generating upstream again) resends the identical history, so it
  // presents the identical requestKey; a genuine follow-up repeating
  // the same words has grown history (previous words + last reply),
  // so its key differs. The caller uses it to serve retries from the
  // completed turn instead of re-running upstream.
  const refHash = createHash("sha256")
  for (const ref of refs) { refHash.update(ref.mime); refHash.update(ref.data) }
  const requestKey = hashOf([
    ...tag, ...prevUserWords, normalizeReply(lastAssistant), picked.words,
    refs.length ? refHash.digest("hex") : "",
  ])
  return {
    prompt: picked.words,
    words: picked.words,
    refs,
    // A non-image file rode along: the turn is work regardless of
    // wording or attachment path shape (device evidence 2026-12-27).
    hasFileAttachment: picked.fileParts > 0,
    isFirstTurn,
    isCompaction,
    lookupKey,
    lookupKeys,
    registerKey,
    registerKeys,
    requestKey,
    prevUserWords,
  }
}

// ------------------------------------------------------------ media return
// v0.2.31: upstream native image generation hands back the same image
// in two formats (device: WEBP 1007KB + JPEG 779KB, path-only, no
// public URL). Structured parts are flattened away by the gateway and
// the `images` mirror is not rendered by DSH, so text is the only
// channel that arrives; with no public URL the image goes into the
// text as base64 markdown. That is what the gateway loop guard cut in
// v0.2.28 — but it cut a low-entropy stream (long "AAA" runs from
// zero-heavy bytes). JPEG base64 is high-entropy and does not look
// like a loop to the guard; loopGuardRisk below simulates the guard
// (magpie-core loop_guard.go) plus conservative margins, and the
// caller inlines only when it passes. Never rely on luck.

// Same-image multi-format dedupe, images only (video untouched).
// Signals, strongest first: identical filename stem (cat.webp /
// cat.jpg), or identical pixel dimensions with a different format
// (the dual-format hand-back). Same dimensions + same format is NOT
// merged — that is two different pictures of the same size. Each kept
// image absorbs at most one file per other format, so two pictures
// each handed back as WEBP+JPEG keep both JPEGs. Preference:
// public URL first (remote markdown always arrives), then
// JPEG > PNG > WEBP > GIF > other (JPEG base64 is the loop-safe one).
const FORMAT_RANK = { "image/svg+xml": -1, "image/jpeg": 0, "image/png": 1, "image/webp": 2, "image/gif": 3 }
function mediaStem(file) {
  const name = String(file?.filename ?? "").split(/[\\/]/).pop() ?? ""
  const stem = name.replace(/\.[a-z0-9]+$/i, "").trim().toLowerCase()
  return stem.length >= 3 ? stem : ""
}
export function dedupeMediaFiles(files) {
  const list = [...(files ?? [])]
  const rank = (f) => (/^https?:\/\//.test(f?.url ?? "") ? -10 : 0)
    + (FORMAT_RANK[String(f?.mime ?? "").toLowerCase()] ?? 4)
  const order = list.map((f, i) => i).sort((a, b) => rank(list[a]) - rank(list[b]) || a - b)
  const kept = [] // {file, index, absorbed:Set<mime>}
  let dropped = 0
  for (const i of order) {
    const f = list[i]
    if (f?.kind !== "image") { kept.push({ file: f, index: i, absorbed: new Set() }); continue }
    const stem = mediaStem(f)
    const mime = String(f.mime ?? "").toLowerCase()
    const host = kept.find((k) => {
      if (k.file?.kind !== "image" || k.absorbed.has(mime)) return false
      if (stem && stem === mediaStem(k.file)) return true
      return f.width > 0 && f.height > 0
        && f.width === k.file.width && f.height === k.file.height
        && mime !== String(k.file.mime ?? "").toLowerCase()
    })
    if (host) { host.absorbed.add(mime); dropped++; continue }
    kept.push({ file: f, index: i, absorbed: new Set() })
  }
  kept.sort((a, b) => a.index - b.index)
  return { files: kept.map((k) => k.file), dropped }
}

// Strip provenance/metadata containers before inlining (v0.2.32).
// Device evidence: upstream native generation sometimes hands back
// WEBP only (no JPEG twin), and its base64 tripped loopGuardRisk.
// Measured on 39 real Muse-generated WEBP files: every one carries a
// C2PA chunk (~19KB, mostly zero bytes — the signature placeholder),
// whose base64 is a ~21,879-char "AAA…" run. That run, not the
// picture data, is what both the faithful guard simulation and the
// conservative margins reject; the VP8 picture chunk is high-entropy
// like JPEG. Removing C2PA/XMP/EXIF containers (lossless: picture
// chunks untouched) made all 39 pass. Same treatment for JPEG APP1/
// APP11 segments and PNG caBX/text chunks, whose C2PA payloads have
// the same zero-heavy shape. Unknown/corrupt containers are returned
// untouched — loopGuardRisk still has the final say.
export function stripMediaMetadata(data, mime = "") {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  const type = String(mime).toLowerCase();
  try {
    if (type === "image/webp" || buf.toString("ascii", 8, 12) === "WEBP") {
      if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF") return data;
      const parts = [buf.subarray(0, 12)];
      let off = 12, total = 4, dropped = false;
      while (off + 8 <= buf.length) {
        const tag = buf.toString("ascii", off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        const end = off + 8 + size + (size & 1);
        if (end > buf.length) return data; // truncated: don't guess
        if (tag === "C2PA" || tag === "XMP " || tag === "EXIF") {
          dropped = true;
        } else {
          const chunk = Buffer.from(buf.subarray(off, end));
          // VP8X feature flags: clear EXIF (0x08) / XMP (0x04) bits so
          // the header does not promise chunks that are gone.
          if (tag === "VP8X" && chunk.length > 8) chunk[8] &= ~0x0c;
          parts.push(chunk);
          total += end - off;
        }
        off = end;
      }
      if (!dropped || off !== buf.length) return data;
      const out = Buffer.concat(parts);
      out.writeUInt32LE(total, 4);
      return out;
    }
    if (type === "image/jpeg" || (buf[0] === 0xff && buf[1] === 0xd8)) {
      if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return data;
      const parts = [buf.subarray(0, 2)];
      let off = 2, dropped = false;
      while (off + 4 <= buf.length && buf[off] === 0xff) {
        const marker = buf[off + 1];
        if (marker === 0xda) break; // SOS: scan data follows verbatim
        if (marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          parts.push(buf.subarray(off, off + 2)); off += 2; continue;
        }
        const size = buf.readUInt16BE(off + 2);
        const end = off + 2 + size;
        if (size < 2 || end > buf.length) return data;
        // APP1 = EXIF/XMP, APP11 = C2PA (JUMBF). APP0/APP2(ICC)/
        // APP14(Adobe colour transform) stay: decoders use them.
        if (marker === 0xe1 || marker === 0xeb) dropped = true;
        else parts.push(buf.subarray(off, end));
        off = end;
      }
      if (!dropped) return data;
      parts.push(buf.subarray(off));
      return Buffer.concat(parts);
    }
    if (type === "image/png" || buf.toString("ascii", 1, 4) === "PNG") {
      if (buf.length < 8 || buf.toString("ascii", 1, 4) !== "PNG") return data;
      const parts = [buf.subarray(0, 8)];
      let off = 8, dropped = false;
      while (off + 12 <= buf.length) {
        const size = buf.readUInt32BE(off);
        const tag = buf.toString("ascii", off + 4, off + 8);
        const end = off + 12 + size;
        if (end > buf.length) return data;
        if (["caBX", "eXIf", "iTXt", "zTXt", "tEXt"].includes(tag)) dropped = true;
        else parts.push(buf.subarray(off, end));
        off = end;
        if (tag === "IEND") break;
      }
      if (!dropped) return data;
      if (off < buf.length) parts.push(buf.subarray(off));
      return Buffer.concat(parts);
    }
  } catch { return data; }
  return data;
}

// Would magpie-core's loop guard cut this text? Faithful core
// (loop_guard.go): text is cut into units at newlines, sentence stops
// and every 4096 bytes; a unit with no break that is one piece
// repeated exactly (>= 4 rounds) or <= 8 different words over and
// over counts as run-on, and 2 run-on units in a row (8192 chars)
// trips; separately, 256 units holding <= 24 different ones trips.
// Conservative margins on top, because the exact unit alignment
// depends on what streamed before: any same-character run >= 128, or
// any 8192-char window where one character is > 30% of it, is risk.
// Normal JPEG base64 (near-uniform alphabet, no long runs) passes
// with a wide margin; an "AAA…" stream trips every check.
const GUARD_UNIT = 4096
const GUARD_WINDOW = 8192
function minPeriod(s) {
  const pi = new Int32Array(s.length)
  let j = 0
  for (let i = 1; i < s.length; i++) {
    while (j > 0 && s[i] !== s[j]) j = pi[j - 1]
    if (s[i] === s[j]) j++
    pi[i] = j
  }
  return s.length - j
}
function runOnWords(s) {
  if (!/[A-Za-z\u4e00-\u9fff]/.test(s)) return false
  if (s.length >= 4 && 4 * minPeriod(s) <= s.length) return true
  const words = s.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean)
  if (words.length * 32 < s.length) return false
  return new Set(words).size <= 8
}
export function loopGuardRisk(text) {
  const s = String(text ?? "")
  if (s.length < GUARD_UNIT) return false
  // Conservative margins: long same-char run / skewed window.
  let run = 1
  for (let i = 1; i < s.length; i++) {
    run = s[i] === s[i - 1] ? run + 1 : 1
    if (run >= 128) return true
  }
  if (s.length >= GUARD_WINDOW) {
    const counts = new Int32Array(128)
    let max = 0
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c < 128) max = Math.max(max, ++counts[c])
      if (i >= GUARD_WINDOW) {
        const out = s.charCodeAt(i - GUARD_WINDOW)
        if (out < 128) counts[out]--
      }
      if (i >= GUARD_WINDOW - 1 && max > GUARD_WINDOW * 0.3) {
        // max may be stale after decrements; recompute before judging
        let real = 0
        for (let k = 0; k < 128; k++) real = Math.max(real, counts[k])
        if (real > GUARD_WINDOW * 0.3) return true
        max = real
      }
    }
  }
  // Guard simulation: units, run-on pairs, low-diversity window.
  const units = []
  let cur = ""
  let stop = false
  let lettered = false
  const endUnit = () => { if (cur) units.push(cur); cur = ""; stop = false; lettered = false }
  for (const ch of s) {
    if (ch === "\n") { endUnit(); continue }
    if (stop && (ch === " " || ch === "\t" || ch === "\r")) { endUnit(); continue }
    cur += ch
    if ("。！？".includes(ch)) { endUnit(); continue }
    if (".!?".includes(ch)) stop = lettered
    else {
      stop = false
      if (/[A-Za-z\u4e00-\u9fff]/.test(ch)) lettered = true
    }
    if (cur.length >= GUARD_UNIT) endUnit()
  }
  endUnit()
  let runOn = 0
  const ring = []
  const distinct = new Map()
  for (const unit of units) {
    if (unit.length >= GUARD_UNIT && runOnWords(unit)) {
      if (++runOn >= 2) return true
    } else if (unit.length < GUARD_UNIT / 8 || !runOnWords(unit)) {
      runOn = 0
    }
    const key = unit.trim().replace(/[.!?。！？,，;；:：…]+$/, "").slice(0, 256).toLowerCase()
    if (!/[a-z]{2,}|[\u4e00-\u9fff]/.test(key)) continue
    ring.push(key)
    distinct.set(key, (distinct.get(key) ?? 0) + 1)
    if (ring.length > 256) {
      const old = ring.shift()
      const n = distinct.get(old) - 1
      if (n <= 0) distinct.delete(old); else distinct.set(old, n)
    }
    if (ring.length >= 256 && distinct.size <= 24) return true
  }
  return false
}
