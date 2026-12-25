// Chat Completions messages -> one prompt for the muse.ai web chat, plus
// decoded image attachments. Behaviour follows the muse-web prompt design:
// a system section, labelled history turns, oldest turns dropped (and the
// drop noted) past the budget, single turns clipped, "danger-full-access"
// renamed so it does not read as a request for full access, and empty tool
// results kept. With tools in the request, the tool protocol (lib/tools.mjs)
// is appended after the history so trimming never eats it, assistant
// tool_calls are written back as tool_call blocks, and tool results are
// labelled with the tool name.

import { errBadRequest} from "./errors.mjs"
import { callsAsText, toolsPrompt} from "./tools.mjs"

// muse.ai names no context limit; keep the prompt well under the declared
// 128K tokens (roughly 4 chars per token) and one turn from eating it all.
export const MAX_PROMPT_CHARS = 400_000
export const MAX_TURNS = 80
const MAX_TURN_CHARS = 120_000
// Go muse/types.go MaxRefImages / MaxRefImageBytes / MaxRefTotalBytes.
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 10 << 20
const MAX_IMAGE_TOTAL = 24 << 20

const TEXT_PARTS = new Set(["text", "input_text", "output_text"])
const OTHER_PARTS = { file: "[文件]", input_file: "[文件]", input_audio: "[音频]", audio: "[音频]"}

// Input slimming (v0.2.14): DSH assembles a huge injected preamble
// every turn — a full skill catalogue with long descriptions and
// repeated <system-reminder> blocks — and muse.ai only accepts one
// user message, so it all counted as input. Keep what the model acts
// on: skill names (the skill tool loads the full text on demand) and
// one copy of each reminder. The user's own words and history turns
// are untouched; only these recognised injected blocks shrink.
function slimInjected(text, seenReminders) {
let value = String(text || "")
value = value.replace(/<available_skills>([\s\S]*?)<\/available_skills>/g, (_m, inner) => {
const names = []
for (const line of inner.split("\n")) {
const hit = /^\s*-\s*`?([A-Za-z0-9][\w-]*)`?\s*:/.exec(line)
if (hit && !names.includes(hit[1])) names.push(hit[1])
}
return names.length
? `可用技能（仅名称，详情已省略；需要时用 skill 工具按名加载）：${names.join("、")}`
: "（技能目录已省略）"
})
value = value.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, (whole) => {
const key = whole.replace(/\s+/g, " ").trim()
if (seenReminders.has(key)) return "（重复的环境提醒已省略）"
seenReminders.add(key)
return whole
})
return value
}

function clip(text, limit) {
const value = String(text || "")
if (value.length <= limit) return value
return value.slice(0, limit) + "\n…（内容过长，已截断）"
}

// A data URI image part becomes a pending ref ({mime, base64}); decoding and
// the size limits wait until the turn survives trimming, so an oversized
// image in dropped history cannot fail the request. A remote URL is never
// downloaded; it is named in place so the rest of the message still goes.
function imagePart(url, refs) {
const value = typeof url === "string"? url.trim(): ""
const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(value)
if (match && match[2]) {
const mime = (match[1] || "").toLowerCase()
if (!mime.startsWith("image/")) throw errBadRequest("图片附件的 mime 类型不受支持")
refs.push({ mime, base64: match[3].replace(/\s+/g, "")})
return "[图片]"
}
if (match) throw errBadRequest("图片附件必须是 base64 data URI")
return "[图片：远程链接未下载]"
}

function contentText(content, refs) {
if (content == null) return ""
if (typeof content === "string") return content
if (!Array.isArray(content)) throw errBadRequest("unsupported message content")
return content
.map((item) => {
if (typeof item === "string") return item
if (!item || typeof item!== "object") throw errBadRequest("unsupported message content")
const type = item.type || "text"
if (TEXT_PARTS.has(type)) return typeof item.text === "string"? item.text: ""
if (type === "image_url") return imagePart(item.image_url?.url?? item.url, refs)
if (type === "input_image" || type === "image") return imagePart(item.image_url?? item.url, refs)
return OTHER_PARTS[type]?? `[${type}]`
})
.join("")
}

function decodeRefs(pending) {
if (pending.length > MAX_IMAGES) throw errBadRequest(`图片附件最多 ${MAX_IMAGES} 张`)
const refs = []
let total = 0
for (const { mime, base64} of pending) {
// Reject on the encoded length first so a huge part is never decoded.
if (Math.floor((base64.length * 3) / 4) > MAX_IMAGE_BYTES + 3) {
throw errBadRequest("单张图片附件超过 10MiB")
}
if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) {
throw errBadRequest("图片附件的 base64 无效")
}
const data = new Uint8Array(Buffer.from(base64, "base64"))
if (data.length === 0) throw errBadRequest("图片附件为空")
if (data.length > MAX_IMAGE_BYTES) throw errBadRequest("单张图片附件超过 10MiB")
total += data.length
if (total > MAX_IMAGE_TOTAL) throw errBadRequest("图片附件总大小超过 24MiB")
refs.push({ data, mime})
}
return refs
}

export function buildPrompt(messages, { maxChars = MAX_PROMPT_CHARS, maxTurns = MAX_TURNS, tools, toolChoice} = {}) {
if (!Array.isArray(messages) || messages.length === 0) throw errBadRequest("messages is empty")
const system = [] // {body, refs}
const turns = [] // {role, body, refs}
const toolNames = new Map()
const seenReminders = new Set()
for (const message of messages) {
if (!message || typeof message!== "object") throw errBadRequest("unsupported message")
const role = String(message.role || "").trim().toLowerCase()
const refs = []
let body = contentText(message.content, refs).trim()
if (role === "tool" || role === "function") {
const name = toolNames.get(message.tool_call_id) || message.name || ""
// An empty result is still a result; dropping it would leave the
// history ending on the call and invite the model to repeat it.
turns.push({ role: "user", body: `【工具结果${name ? " " + name : ""}】\n${body || "（无输出）"}`, refs})
continue
}
if (role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
for (const c of message.tool_calls) if (c?.id) toolNames.set(c.id, c.function?.name || c.name || "")
body = [body, callsAsText(message.tool_calls)].filter(Boolean).join("\n")
}
if (!body) continue
// Codex's sandbox name reads as a request for full access, which the
// model tends to refuse; the workspace itself is unchanged.
if (role === "system" || role === "developer") {
const slim = slimInjected(body, seenReminders).replace(/\n{3,}/g, "\n\n")
const renamed = slim.replaceAll("danger-full-access", "standard-workspace-access")
if (!system.some((s) => s.body === renamed)) system.push({ body: renamed, refs})
} else {
if (role === "user") body = slimInjected(body, seenReminders)
turns.push({ role, body, refs})
}
}
if (!system.length &&!turns.length) throw errBadRequest("messages is empty")

const pendingOf = (kept) => [...system.flatMap((s) => s.refs),...kept.flatMap((t) => t.refs)]

const protocol = toolsPrompt(tools, toolChoice)
const budget = protocol ? Math.max(20_000, maxChars - protocol.length - 2) : maxChars
// A lone user turn needs no labelling.
if (!system.length && turns.length === 1 && turns[0].role === "user") {
const body = clip(turns[0].body, budget)
return { prompt: protocol ? `${body}\n\n${protocol}` : body, refs: decodeRefs(turns[0].refs)}
}

let kept = turns
let omitted = 0
if (kept.length > maxTurns) {
omitted = kept.length - maxTurns
kept = kept.slice(-maxTurns)
}
const build = () => {
const blocks = []
if (system.length) {
const text = system.map((s) => s.body).join("\n\n")
blocks.push("背景与任务设定：\n" + clip(text, Math.max(20_000, Math.floor(budget / 2))))
}
for (const t of kept) blocks.push(`${t.role === "assistant"? "助手": "用户"}：\n${clip(t.body, MAX_TURN_CHARS)}`)
return blocks.join("\n\n")
}
let prompt = build()
// Drop the oldest turns until it fits; always keep the last exchange.
while (prompt.length > budget && kept.length > 2) {
kept = kept.slice(1)
omitted++
prompt = build()
}
if (omitted) prompt = `（更早的对话已省略 ${omitted} 条）\n\n${prompt}`
if (prompt.length > budget) prompt = clip(prompt, budget)
if (protocol) prompt = `${prompt}\n\n${protocol}`
return { prompt, refs: decodeRefs(pendingOf(kept))}
}
