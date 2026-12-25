// Prompt-protocol tool calling for the muse.ai web chat, which has no
// native function calling: the request's tools are described in the prompt,
// the model asks for one in a ```tool_call code block holding a JSON object
// {"name":..., "arguments": {...}}, and the reply is parsed back into
// OpenAI tool_calls. Design follows magpie-muse-web's engine/tools.mjs, but
// the protocol route reads the reply's raw text, so markdown fences survive
// intact and the compatibility layer can stay thin: explicit tool_call
// markers anywhere in the reply, plus whole-reply JSON shapes, nothing else.
//
// The model also has built-in tools in its own cloud VM, so the prompt must
// say plainly that the user's machine is not that VM; told only "you may
// call these tools", it answers from its own sandbox and invents results.

// Input slimming (v0.2.14): a DSH request carries ~52 tools with long
// descriptions; forwarding them verbatim made one short user sentence
// into tens of thousands of prompt chars. Tool descriptions keep the
// first sentence up to TOOL_DESC_CHARS, parameter descriptions keep a
// short gloss; names, types, required flags, enums and nesting — the
// parts argument construction actually needs — stay complete.
const TOOL_DESC_CHARS = 70
const PARAM_DESC_CHARS = 16

function shortDesc(text, limit) {
const value = String(text || "").replace(/\s+/g, " ").trim()
if (value.length <= limit) return value
const sentence = /^[^。！？.!?]{4,}?[。！？.!?]/.exec(value)?.[0]
if (sentence && sentence.length <= limit) return sentence
return value.slice(0, limit) + "…"
}

const ARGS_IN_HISTORY = 1500 // cap on arguments written back into history
const REPAIR_PREVIOUS_CHARS = 4000 // cap on the previous reply in a repair prompt
const MARKERS = ["```tool_call", "<tool_call>"]

// Upstream muse.ai replies are written for the Muse app surface: they can
// carry [[hatch_widget:...]] option tokens, <message_break/> bubble splits
// and sandbox:// file links. None of those render in an OpenAI-shaped
// client (DSH/Magpie): a widget token arrives as dead text and the client
// correctly ends the turn on it, so work stalls after one sentence.
// Strip those artifacts before the reply reaches the client, and let
// looksStalled judge the remainder.
const WIDGET_RE = /\[\[hatch_widget:[^\]]*\]\]/g
const SANDBOX_MD_RE = /!?\[[^\]]*\]\(sandbox:\/\/[^)\s]+\)/g

export function hasUpstreamWidget(text) {
  return /\[\[hatch_widget:/.test(typeof text === "string" ? text : "")
}

export function cleanUpstreamText(text) {
  let value = typeof text === "string" ? text : text == null ? "" : String(text)
  value = value.replace(WIDGET_RE, "")
  value = value.replace(/<message_break\s*\/?>/gi, "\n\n")
  value = value.replace(SANDBOX_MD_RE, "")
  value = value.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
  return value.trim()
}

// [{name, description, parameters}] from Chat Completions tools
// ({type:"function", function:{...}}) and Responses-style flat ones
// ({type:"function", name, parameters}). Unnamed and non-function tools are
// filtered out; a missing type is accepted so an already-normalized list
// can be passed back through.
export function functions(tools) {
if (!Array.isArray(tools)) return []
const out = []
for (const t of tools) {
if (!t || typeof t!== "object") continue
if (t.type!== undefined && t.type!== "function") continue
if ("function" in t && (!t.function || typeof t.function!== "object")) continue
const f = t.function && typeof t.function === "object"? t.function: t
if (typeof f.name!== "string" ||!f.name.trim()) continue
out.push({
name: f.name.trim(),
description: f.description == null? "": String(f.description).trim(),
parameters: f.parameters,
})
}
return out
}

// "none" | "required" | <tool name> | "" (auto / unspecified / a named tool
// that is not in the request: the model decides).
export function choiceOf(toolChoice, tools) {
if (toolChoice === "none" || toolChoice === "required") return toolChoice
if (!toolChoice || typeof toolChoice!== "object") return ""
if (toolChoice.type!== undefined && toolChoice.type!== "function") return ""
const name = toolChoice.function?.name?? toolChoice.name
if (typeof name!== "string") return ""
const pick = name.trim()
return functions(tools).some((f) => f.name === pick)? pick: ""
}

function typeOf(spec) {
if (!spec || typeof spec!== "object") return "any"
let base = ""
if (spec.type === "array" || (!spec.type && spec.items)) {
base = `array<${typeOf(spec.items)}>`
} else if (Array.isArray(spec.type)) {
base = spec.type.join(" | ")
} else if (typeof spec.type === "string" && spec.type) {
base = spec.type
if (typeof spec.format === "string" && spec.format) base += ` (${spec.format})`
} else if (spec.properties) {
base = "object"
} else if (Array.isArray(spec.anyOf) && spec.anyOf.length) {
base = [...new Set(spec.anyOf.map(typeOf))].join(" | ")
} else if (Array.isArray(spec.oneOf) && spec.oneOf.length) {
base = [...new Set(spec.oneOf.map(typeOf))].join(" | ")
} else if (typeof spec.$ref === "string" && spec.$ref) {
base = spec.$ref.split("/").pop()
}
if (Array.isArray(spec.enum) && spec.enum.length) {
const values = spec.enum.map((v) => JSON.stringify(v)).join("|")
return base ? `${base}[${values}]` : `[${values}]`
}
if ("const" in spec) return `常量: ${JSON.stringify(spec.const)}`
return base || "any"
}

// Compact parameter notation (v0.2.14 slimming): name:type, * = required,
// {…} = nested fields, […] = enum values, a short gloss after the type
// when the schema carries one. Depth-capped so a cyclic schema object
// cannot loop forever.
function paramList(schema, depth = 0) {
const props =
schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object"
? schema.properties
: null
if (!props || !Object.keys(props).length) return ""
const required = new Set(Array.isArray(schema.required) ? schema.required : [])
const entries = Object.entries(props)
for (const name of required) {
if (!(name in props)) entries.push([name, null])
}
const parts = entries.map(([name, spec]) => {
let out = `${name}:${typeOf(spec)}${required.has(name) ? "*" : ""}`
if (depth < 6 && spec && typeof spec === "object") {
const inner = nestedFields(spec, depth + 1)
if (inner) out += `{${inner}}`
}
// Gloss only on required params: optional ones keep name+type.
const desc =
required.has(name) && spec && typeof spec === "object" && spec.description
? shortDesc(spec.description, PARAM_DESC_CHARS)
: ""
if (desc) out += `(${desc})`
return out
})
const extra = schema.additionalProperties
if (extra && typeof extra === "object") parts.push(`...:${typeOf(extra)}`)
return parts.join(", ")
}

// Nested fields under one parameter: object properties, array item
// fields (through nested arrays), anyOf/oneOf/allOf variant fields.
function nestedFields(spec, depth) {
if (spec.properties && typeof spec.properties === "object" && Object.keys(spec.properties).length) {
return paramList(spec, depth)
}
if (spec.items && typeof spec.items === "object") {
return nestedFields(spec.items, depth)
}
for (const key of ["anyOf", "oneOf", "allOf"]) {
if (!Array.isArray(spec[key])) continue
const parts = spec[key]
.filter((v) => v && typeof v === "object")
.map((v) => nestedFields(v, depth))
.filter(Boolean)
if (parts.length) return [...new Set(parts)].join(", ")
}
return ""
}

// The tool protocol section for the prompt; "" when there are no tools or
// tool_choice is "none".
export function toolsPrompt(tools, toolChoice) {
const list = functions(tools)
const pick = choiceOf(toolChoice, tools)
if (!list.length || pick === "none") return ""
const lines = [
"",
"这段对话来自用户本机上的一个客户端。用户的文件、项目和命令行都在用户自己的电脑上，不在你的 VM 或沙箱里；你的内置工具、沙箱和虚拟机都碰不到用户电脑，所以不要用内置工具查看或修改用户文件、运行用户命令，也不要编造查看、修改或执行的结果。",
"需要操作用户电脑时，输出 tool_call 代码块请求客户端执行，客户端执行后会把结果发回给你。格式如下，块里只放一个 JSON 对象：",
"```tool_call",
'{"name": "工具名", "arguments": {"参数名": "参数值"}}',
"```",
"一次需要多个工具时，输出多个 tool_call 代码块，每个块一个调用。工具名只能用下面列出的名字；arguments 必须是合法 JSON 对象，参数按每个工具的说明填写，不要在代码块外再重复调用内容。",
"只要还有未完成的工作需要操作用户电脑，说明文字后面必须在同一轮回复里紧跟 tool_call 代码块。不要以承诺、计划或道歉结束一轮：只说“我先…/接下来…/立刻生成…”却不发工具调用，客户端会判定本轮结束，工作就此停住，用户还得再催一次。",
"只有任务已经完成、或必须等用户补充信息时，才用纯自然语言结束一轮，不要输出 tool_call 代码块。",
"不要让用户自己跑命令或把结果复制粘贴给你；需要用户电脑上的信息或操作时，直接调用工具。",
"不要使用你自己的选项组件、卡片或按钮向用户提问，也不要输出 [[hatch_widget:...]]、<message_break/> 或 sandbox:// 链接：客户端渲染不了这些，只会把它们当普通文字显示并判定本轮结束，工作就此停住。需要用户选择或补充信息时，用纯文字提问。",
"你的内置工具（生图、生视频、文件、浏览器、子智能体等）产出的文件和结果客户端都收不到，不要用内置工具完成任务。需要生成图片或文件、运行命令、读写用户文件时，一律输出 tool_call 请求客户端执行，由客户端把结果发回给你。",
]
if (pick === "required") lines.push("这一轮必须至少调用一个工具，不要只用自然语言回答。")
else if (pick) lines.push(`这一轮必须调用工具 ${pick}，不要只用自然语言回答。`)
lines.push("", "可用工具（参数记法 name:type，*必填，{}子字段，[]枚举）：")
list.forEach((f, i) => {
const ps = paramList(f.parameters)
lines.push(
`${i + 1}. ${f.name}${f.description ? ` — ${shortDesc(f.description, TOOL_DESC_CHARS)}` : ""}${ps ? ` 参数: ${ps}` : " 参数: 无"}`,
)
})
return lines.join("\n")
}

// A history assistant turn's tool_calls written back as the same tool_call
// blocks the model is asked to emit, so it can continue a tool loop.
// Arguments longer than ARGS_IN_HISTORY chars are truncated with a note:
// history only needs the record, and long arguments eat the prompt budget.
export function callsAsText(toolCalls) {
if (!Array.isArray(toolCalls)) return ""
const blocks = []
for (const c of toolCalls) {
const name = c?.function?.name || c?.name
if (typeof name!== "string" ||!name.trim()) continue
let args = c?.function?.arguments?? c?.arguments?? "{}"
if (args == null) args = "{}"
if (typeof args!== "string") {
try {
args = JSON.stringify(args)?? "{}"
} catch {
args = "{}"
}
}
if (!args.trim()) args = "{}"
if (args.length > ARGS_IN_HISTORY) args = args.slice(0, ARGS_IN_HISTORY) + "…（已截断）"
blocks.push("```tool_call\n" + `{"name": ${JSON.stringify(name.trim())}, "arguments": ${args}}` + "\n```")
}
return blocks.join("\n")
}

// One parsed JSON value -> {name, arguments} with arguments always a JSON
// string, or null when it is not a call to a tool in the request. Loose
// shapes (whole-reply JSON) must carry an argument field: {"name": "shell",
// "version": 2} quoted in an explanation is not a call. arguments may be an
// object or a JSON string encoding one; anything else is invalid.
function asCall(obj, names, requireArgs = false) {
if (!obj || typeof obj!== "object" || Array.isArray(obj)) return null
const fn = obj.function && typeof obj.function === "object"? obj.function: null
const rawName = obj.name?? obj.tool?? fn?.name
if (typeof rawName!== "string" ||!names.has(rawName.trim())) return null
const hasArgs =
"arguments" in obj || "parameters" in obj || "args" in obj || (fn!== null && "arguments" in fn)
if (requireArgs &&!hasArgs) return null
let args = obj.arguments?? obj.parameters?? obj.args?? fn?.arguments?? {}
if (typeof args === "string") {
if (!args.trim()) {
args = {}
} else {
try {
args = JSON.parse(args)
} catch {
return null
}
}
}
if (args == null) args = {}
if (typeof args!== "object" || Array.isArray(args)) return null
return { name: rawName.trim(), arguments: JSON.stringify(args)}
}

function parseJSON(raw) {
let body = String(raw).trim()
// A <tool_call> tag sometimes wraps a fenced block; unwrap one fence layer.
const fenced = /^```+[A-Za-z_]*[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```+$/.exec(body)
if (fenced) body = fenced[1].trim()
try {
return JSON.parse(body)
} catch {
return undefined
}
}

// Calls from one parsed value (single object or array of them). With
// allOrNothing every item must be a valid call, else none count.
function callsFromValue(value, names, requireArgs, allOrNothing) {
const items = Array.isArray(value)? value: [value]
if (!items.length) return { calls: [], ok: false}
const mapped = items.map((item) => asCall(item, names, requireArgs))
if (allOrNothing &&!mapped.every(Boolean)) return { calls: [], ok: false}
return { calls: mapped.filter(Boolean), ok: mapped.every(Boolean)}
}

// Explicit tool_call blocks (```tool_call fences and <tool_call> tags) as
// spans in textual order. A fence opened with more backticks needs at least
// as many to close, so arguments holding a ``` line survive a longer fence.
// An unclosed block runs to the end of the reply.
function explicitSpans(text) {
const spans = []
const marker = /(`{3,})tool_call(?![A-Za-z0-9_-])|<tool_call[ \t]*>/gi
let pos = 0
while (pos < text.length) {
marker.lastIndex = pos
const m = marker.exec(text)
if (!m) break
const start = m.index
const markerEnd = start + m[0].length
let body
let end
if (m[1]) {
const ticks = m[1].length
const rest = text.slice(markerEnd)
const newline = /^\r?\n/.exec(rest)
const inline =!newline
let bodyStart = markerEnd
if (newline) bodyStart += newline[0].length
else {
const spaces = /^[ \t]+(?=[{[])/.exec(rest)
if (spaces) bodyStart += spaces[0].length
}
// Block style (content on its own lines) closes on a fence-only line;
// inline style closes at the next fence run. Each falls back to the
// other when its own closing is absent.
const lineClose = new RegExp(`^[ \\t]*\`{${ticks},}[ \\t]*\\r?$`, "gm")
lineClose.lastIndex = bodyStart
const lineMatch = lineClose.exec(text)
const runClose = new RegExp("`{" + ticks + ",}", "g")
runClose.lastIndex = bodyStart
const runMatch = runClose.exec(text)
const close = inline? (runMatch?? lineMatch): (lineMatch?? runMatch)
if (close) {
body = text.slice(bodyStart, close.index)
end = close.index + close[0].length
} else {
body = text.slice(bodyStart)
end = text.length
}
} else {
const tagClose = /<\/tool_call[ \t]*>/gi
tagClose.lastIndex = markerEnd
const close = tagClose.exec(text)
if (close) {
body = text.slice(markerEnd, close.index)
end = close.index + close[0].length
} else {
body = text.slice(markerEnd)
end = text.length
}
}
spans.push({ start, end, body})
pos = end
}
return spans
}

// {calls: [{name, arguments}], content, malformed} from a reply. Only names
// among the request's tools count. Explicit markers are honoured anywhere;
// ```json / bare fences and bare JSON count only when the whole reply is
// that block, so a JSON example quoted while explaining is never executed.
// malformed is true when an explicit marker appeared but no legal call
// could be parsed (bad JSON, unknown tool, invalid arguments) — the signal
// to run one repair round. Ordinary text is returned trimmed, untouched.
export function parseToolCalls(text, tools) {
const source = typeof text === "string"? text: text == null? "": String(text)
const names = new Set(functions(tools).map((f) => f.name))

const spans = explicitSpans(source)
if (spans.length) {
const calls = []
for (const span of spans) {
const value = parseJSON(span.body)
if (value!== undefined) calls.push(...callsFromValue(value, names, false, false).calls)
}
let content = ""
let pos = 0
for (const span of spans) {
content += source.slice(pos, span.start)
pos = span.end
}
content += source.slice(pos)
content = cleanUpstreamText(content.replace(/\n[ \t]*(?:\n[ \t]*){2,}/g, "\n\n"))
return { calls, content, malformed: calls.length === 0}
}

const trimmed = source.trim()
let whole = null
const fence =
/^```+(json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```+[ \t]*$/i.exec(trimmed)??
/^```+(json)?[ \t]*([{\[][\s\S]*[}\]])[ \t]*```+$/i.exec(trimmed)
if (fence) whole = fence[2]
else if (trimmed.startsWith("{") || trimmed.startsWith("[")) whole = trimmed
if (whole!== null) {
const value = parseJSON(whole)
if (value!== undefined) {
const { calls, ok} = callsFromValue(value, names, true, true)
if (ok) return { calls, content: "", malformed: false}
}
}
return { calls: [], content: cleanUpstreamText(trimmed), malformed: false}
}

// Streaming hold-back point: the index from which text must not be streamed
// yet, because a tool_call marker starts there or the tail is a prefix of
// one ("``", "```tool_", "<tool_c") that the next delta may complete.
// -1 when everything so far is safe to stream.
export function holdFrom(text) {
if (typeof text!== "string" ||!text) return -1
const complete = /```tool_call|<tool_call>|\[\[hatch_widget:|<message_break/i.exec(text)
if (complete) return complete.index
let best = -1
for (const marker of [...MARKERS, "[[hatch_widget:", "<message_break"]) {
const max = Math.min(marker.length - 1, text.length)
for (let k = max; k >= 1; k--) {
if (text.slice(-k).toLowerCase() === marker.slice(0, k)) {
const at = text.length - k
if (best < 0 || at < best) best = at
break
}
}
}
return best
}

// One repair round after a malformed (or missing, when tool_choice demanded
// one) call: re-emit only legal tool_call blocks, no explanation. Carries
// the previous reply (truncated past REPAIR_PREVIOUS_CHARS) and keeps the
// required / named-tool semantics of the original choice.
export function repairPrompt(previousReply, tools, toolChoice) {
const list = functions(tools)
const pick = choiceOf(toolChoice, tools)
let previous = typeof previousReply === "string"? previousReply: String(previousReply?? "")
if (previous.length > REPAIR_PREVIOUS_CHARS) {
previous = previous.slice(0, REPAIR_PREVIOUS_CHARS) + "\n…（已截断）"
}
if (!previous.trim()) previous = "（空）"
const quoted = ["上一轮回复原文：", "", previous, ""]
if (pick === "none") {
return [
"",
"这一轮不要调用任何工具，也不要输出 tool_call 代码块，直接用自然语言回答。",
...quoted,
].join("\n")
}
const lines = [
"",
"你上一轮的回复里工具调用格式不合法，客户端没法执行。这一轮只重新输出合法的 tool_call 代码块，不要解释、不要道歉、不要输出其他文字。",
]
if (pick === "required") lines.push("这一轮必须至少调用一个工具。")
else if (pick) lines.push(`这一轮必须调用工具 ${pick}。`)
lines.push(
"格式如下，块里只放一个 JSON 对象，arguments 必须是合法 JSON 对象：",
"```tool_call",
'{"name": "工具名", "arguments": {"参数名": "参数值"}}',
"```",
list.length
? `可用工具名：${list.map((f) => f.name).join("、")}。只能用这些名字。`
: "可用工具名：（无）",
...quoted,
"现在只输出修正后的 tool_call 代码块；需要多个调用就输出多个代码块。",
)
return lines.join("\n")
}

// A narration-only reply that stalls the client: with tools available the
// model ended its turn on a promise ("我先把参考图挂到本地 HTTP…然后立刻
// 生成 2 条。"), an apology for not calling a tool, or a truncated fragment
// ("分镜看清了：藏地der"), so the client correctly ends the turn and the
// work stops until the user prods it. Conservative on purpose — a genuine
// final answer (completion summary, question to the user, explanation)
// must pass through untouched, because a false positive costs an extra
// upstream round and could talk the model into a call it did not intend.
// Only the tail is judged: an earlier "接下来" that the reply then carried
// out is not a stall.
const ACTION_VERBS =
  "生成|挂到|挂上|更新|创建|新建|写入|写好|读取|读一下|查看|检查|执行|运行|(?<!工具)调用|打开|发送|发完|发图|发给|交付|下载|上传|修改|编辑|删除|启动|继续|处理|制作|导出|保存|安装|配置|搜索|查找|提交|部署|编译|测试|修复|整理|移动|复制|重命名|做完|弄好|搞定|开始|动手|改(?!好|完|动)|看|查|读|写|跑|试|弄|做|搞|调|加|删|补|换"
const PROMISE_RE = new RegExp(
  `(我先|我来|我将|我会|我现在|我直接|我一次|我这就|这次我|这次|现在就|现在|接下来|下一步|马上|立刻|随即|然后|接着|同时|直接续上|直接|这就|开始|准备|好[，,、]?我|行[，,、]?我)[^。！？\\n]{0,30}?(${ACTION_VERBS})`,
)
// A reply that hands the next step to an upstream option widget / button
// ("要再来一张点下面就行") stalls the client just as surely as a promise:
// the widget never renders there, so nobody can tap it.
const WIDGET_HANDOFF_RE = /点(下面|下方|按钮|选项|一下|这里)|点开(下面|按钮)|tap (below|the)|click (below|the button)/i
const PROMISE_EN_RE =
  /\b(I'?ll|I will|let me|now I|next,? I|going to)\b[^.!?\n]{0,60}?\b(generate|create|read|write|run|execute|call|open|send|download|upload|update|check|fix|build|start|continue)\b/i
const APOLOGY_RE = /没(有)?(发|调用|输出)[^。！？\n]{0,12}工具|只输出了[^。！？\n]{0,12}叙述|判定本轮结束/
const QUESTION_TAIL_RE = /[？?]\s*$|请(告诉|提供|确认|补充|选择|回复)[^。！？\n]{0,30}$|需要你[^。！？\n]{0,30}$/

export function looksStalled(text) {
  const raw = typeof text === "string" ? text.trim() : ""
  if (!raw) return true
  // Judge the text the client would actually see: upstream widget tokens
  // and bubble splits stripped. A reply that was only a widget, or that
  // tells the user to tap it, is a stall even when it ends in a question.
  const body = cleanUpstreamText(raw)
  if (!body) return true
  if (hasUpstreamWidget(raw) && WIDGET_HANDOFF_RE.test(body)) return true
  if (WIDGET_HANDOFF_RE.test(body) && /(就行|即可|就可以|点下面|点下方)/.test(body)) return true
  if (hasUpstreamWidget(raw) && body.length <= 60 && /(要再|再来|换个|继续|怎么样|吗)/.test(body) && !QUESTION_TAIL_RE.test(body)) return true
  // Asking permission to continue work already asked for ("需要我继续吗？")
  // stalls the client the same way: nobody is there to say yes.
  if (/(需要|要)我(继续|接着|再(改|做|处理|往下))/.test(body)) return true
  // A question back to the user is a genuine end of turn.
  if (QUESTION_TAIL_RE.test(body)) return false
  const sentences = body.split(/(?<=[。！？.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean)
  const tail = sentences.at(-1) ?? body
  const lastTwo = sentences.slice(-2).join(" ")
  // Promise in the final sentence: the model announced work instead of
  // doing it. Completion wording earlier in the reply does not excuse it
  // ("分镜已确认…然后立刻生成 2 条。"). A tail that itself reports the
  // work done ("生成好了，点开保存就能进相册") is not a promise, unless
  // it also announces a next step.
  const completedTail = /(已生成|生成好了|做好了|已完成|完成了|已发|发好了|点开保存|保存就能|进相册)/.test(tail)
  const announcesNext = /(接下来|下一步|马上|立刻|随即|我先|我将|我会|然后|接着)/.test(tail)
  if ((!completedTail || announcesNext) && (PROMISE_RE.test(tail) || PROMISE_EN_RE.test(tail))) return true
  if (APOLOGY_RE.test(lastTwo) && (PROMISE_RE.test(lastTwo) || PROMISE_EN_RE.test(lastTwo))) {
    return true
  }
  // In-progress wording with no call behind it ("正在处理中，请稍等。"):
  // nothing is actually running client-side, so the turn just ends.
  if (!completedTail && /(正在|处理中|进行中|请稍等|稍等一下|马上就好|稍后就)/.test(tail)) return true
  // Short acknowledgement that only announces intent ("收到，我现在开始。",
  // "OK，我来改。") — the promise check above needs a verb after the
  // trigger; these end right at the announcement.
  if (body.length <= 24 && /^(好的?|行|收到|明白了?|了解|OK|嗯)[，,、。\s]*(我|这就|马上|立刻|现在)/i.test(body)) return true
  // Truncation: the reply stops mid-thought — dangling punctuation or
  // conjunction, a partial tool_call marker at the tail, or a short
  // fragment ending in a latin scrap glued to CJK ("藏地der").
  if (/[，、：；,;:（(\[【「『]$/.test(body)) return true
  if (/(然后|接着|同时|并且|以及|但是|因为|所以|正在|准备|打算|把|将)$/.test(body)) return true
  const hold = holdFrom(body)
  if (hold >= 0 && hold >= body.length - 12) return true
  if (body.length <= 40 && /[一-鿿][a-z]{1,4}$/.test(body)) return true
  return false
}

// One internal continuation round after a stalled narration-only reply (or
// a missing call when tool_choice demanded one): do the work now via a
// tool_call block, or — only if the task is truly done or blocked on the
// user — give the final answer. Never another promise. Carries the
// previous reply so the model can pick up exactly where it stopped.
export function continuationPrompt(previousReply, tools, toolChoice, round = 1) {
  const list = functions(tools)
  const pick = choiceOf(toolChoice, tools)
  let previous = typeof previousReply === "string" ? previousReply : String(previousReply ?? "")
  if (previous.length > REPAIR_PREVIOUS_CHARS) {
    previous = previous.slice(0, REPAIR_PREVIOUS_CHARS) + "\n…（已截断）"
  }
  if (!previous.trim()) previous = "（空）"
  const lines = [
    "",
    round > 1
      ? "你上一轮又只输出了叙述、没有工具调用，客户端再次判定本轮结束。这是最后一次续轮机会：不要道歉、不要承诺、不要复述计划。"
      : "你上一轮只输出了叙述、没有工具调用，客户端已判定本轮结束，工作停住了。不要道歉、不要再承诺或复述计划，现在直接把刚才说要做的事做掉。",
  ]
  if (pick === "required") lines.push("这一轮必须至少调用一个工具，不要只用自然语言回答。")
  else if (pick) lines.push(`这一轮必须调用工具 ${pick}，不要只用自然语言回答。`)
  else {
    lines.push(
      "如果还有未完成的工作需要操作用户电脑，这一轮必须输出 tool_call 代码块（可以先写一句简短说明，说明后面紧跟代码块）。只有任务已经全部完成、或必须等用户补充信息时，才用纯自然语言给出最终答复，不要再说“我先…/接下来…/立刻…”这类承诺。",
    )
  }
  lines.push(
    "不要输出选项卡片、按钮或 [[hatch_widget:...]] 这类内容，也不要说“点下面就行”：客户端渲染不了，只会再次判定本轮结束。不要用你自己的内置工具（生图、文件等）代替客户端工具，它们的产出客户端收不到。",
    "格式如下，块里只放一个 JSON 对象，arguments 必须是合法 JSON 对象；需要多个调用就输出多个代码块：",
    "```tool_call",
    '{"name": "工具名", "arguments": {"参数名": "参数值"}}',
    "```",
    list.length
      ? `可用工具名：${list.map((f) => f.name).join("、")}。只能用这些名字。`
      : "可用工具名：（无）",
    "上一轮回复原文：",
    "",
    previous,
    "",
    "现在直接续上：输出 tool_call 代码块，或者给出最终答复。",
  )
  return lines.join("\n")
}
