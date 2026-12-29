// Tool bridge for the phone clients that reach this plugin
// through Magpie: DSH Go, Eta and Operit2. Upstream Muse has no native tool
// calling channel back to the client, so the plugin teaches it a
// fenced JSON block, converts that block to a real tool_call, the
// client executes locally, and the result goes back upstream as a
// continuation message in the same side chat.
//
// Anti-crossfire rules (the whole point of the split):
// - The client is detected from the tools THIS request declares
//   (plus system-prompt markers), never assumed. Unknown clients
//   get no injection at all — pure original-words chat only.
// - Each client has its own fence (dsh-tool / eta-tool) and only
//   that fence is parsed in that client's session. A dsh-tool block
//   surfacing in an Eta session (upstream memory, user paste) is
//   stripped, never executed, and vice versa.
// - Only tools declared in this request are injected or executed.
//   DSH keeps its proven 8-tool whitelist; Eta may use every tool
//   it declared except the DSH-exclusive names, which do not exist
//   on the Eta side.
// - Conversation fingerprints are namespaced per client in
//   lib/pure.mjs, so a DSH conversation and an Eta conversation
//   never share an upstream side chat (and its tool instructions).

export const BRIDGE_TOOLS = ["read", "grep", "glob", "edit", "write", "bash", "apply_patch", "present"]

// Operit2 native tool-call declarations (AAswordman/Operit2,
// EnhancedAIService::getAvailableToolsForFunction): basic tools +
// file/http tools + package_proxy. Package tools themselves are
// never declared individually; they run through package_proxy with
// tool_name "pkg:tool" after use_package activation. Unique names
// only, so generic read_file/write_file shared with Eta never cause
// a false positive.
export const OPERIT_SIGNATURE_TOOLS = [
  "package_proxy", "use_package",
  "package_wait", "list_core_nodes", "switch_core",
]

// Eta-exclusive tool names (Mangi-11/Eta tool catalogues, checked
// 2026-12-27). Generic names Eta also declares (web_search,
// fetch_url) are deliberately not signature material: other
// clients declare those too.
export const ETA_SIGNATURE_TOOLS = [
  "terminal", "terminal_job", "terminal_daemon",
  "read_file", "write_file", "edit_file", "stat_file",
  "list_directory", "glob_files", "grep_files", "read_image", "show_image",
  "present_to_user", "observe_screen", "get_current_context",
  "search_apps", "launch_app", "release_gui", "app_functions",
  "browser_use", "skills_list", "skills_read", "skills_read_resource",
  "memory_get", "memory_write", "personal_search", "personal_activity",
  "device_info", "device_control", "calendar", "alarm", "note",
  "tap", "tap_element", "swipe", "scroll", "type_text", "press_key",
  "get_clipboard", "set_clipboard", "open_uri", "open_system_panel",
]

const DSH_EXCLUSIVE = new Set(BRIDGE_TOOLS)

function systemText(messages) {
  const parts = []
  for (const m of messages ?? []) {
    const role = String(m?.role || "").trim().toLowerCase()
    if (role !== "system" && role !== "developer") continue
    const c = m.content
    parts.push(typeof c === "string" ? c
      : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("\n") : "")
  }
  return parts.join("\n")
}

// Which client sent this request: "dsh" | "eta" | "unknown".
// Tool-name signatures decide; system markers only break near-ties
// (a user mentioning Eta/DSH in chat never reaches the system role).
// A genuine tie is unknown: injecting either catalogue risks
// teaching upstream tools this client does not have.
export function detectClient(declared, messages, headerHint = "") {
  const names = new Set((declared ?? []).map((t) => t.name))
  const sys = systemText(messages)
  // If the gateway passes client headers through, they decide
  // directly; absent that, tool signatures + system markers do.
  if (/operit/i.test(headerHint)) return "operit"
  if (/\beta\b|mangi/i.test(headerHint)) return "eta"
  if (/dsh/i.test(headerHint)) return "dsh"
  const etaSys = /phone_context|tool_routing|运行载体：Eta|Mangi-11\/Eta/.test(sys)
  const dshSys = /dsh-ui|dsh-go|\bDSH\b/.test(sys)
  // Operit2's system prompt may never say "Operit" (custom intro
  // replaces the self-introduction): its package-system guidelines,
  // workspace sync paths and attachment rules are the markers, in
  // both native tool-call and XML text-protocol modes.
  const operitSys = /operit2?|com\.operit|package_proxy|use_package|\.operit\/|\.operit-ref\.json|Available packages:/i.test(sys)
  // Declared signature tools are the strongest signal: a custom
  // system prompt mentioning DSH/Eta must not steal an Operit
  // session whose request declares package_proxy + use_package.
  const operitDeclared = names.has("package_proxy") && names.has("use_package")
  // A turn with no declared tools (gateway stripped them, aux
  // pass) still belongs to its client for fingerprinting: the
  // system marker alone decides, and no injection happens anyway
  // because the allowed list is empty.
  if (!names.size) {
    if (operitSys && !etaSys && !dshSys) return "operit"
    if (etaSys && !dshSys) return "eta"
    if (dshSys && !etaSys) return "dsh"
    return "unknown"
  }
  if (operitDeclared) return "operit"
  // OpenCode declares a DSH-like tool set (read/write/edit/bash/…)
  // but is neither client; its system prompt names itself.
  if (/\bopencode\b/i.test(sys) && !etaSys) return "unknown"
  if (operitSys && !etaSys && !dshSys) return "operit"
  // A one-sided system marker is decisive: other phones run other
  // client versions whose tool names may drift from the signature
  // lists, but Eta always names its runtime and DSH its own.
  if (etaSys && !dshSys) return "eta"
  if (dshSys && !etaSys) return "dsh"
  if (OPERIT_SIGNATURE_TOOLS.some((n) => names.has(n))) return "operit"
  let eta = ETA_SIGNATURE_TOOLS.filter((n) => names.has(n)).length
  let dsh = BRIDGE_TOOLS.filter((n) => names.has(n)).length
  if (eta >= 2 && eta > dsh) return "eta"
  if (dsh >= 2 && dsh > eta) return "dsh"
  if (eta >= 1 && dsh === 0) return "eta"
  if (dsh >= 1 && eta === 0) return "dsh"
  return "unknown"
}

// Tools upstream may call in this client's session: declared in
// this request AND belonging to this client.
// Eta tools that must never enter the catalogue: subagent spawns an
// Eta agent that can call this same plugin again (recursion + double
// quota), and Magpie's own MCP tools (mcp_*magpie* generate_image /
// web_search / run_code ...) route straight back through Magpie —
// upstream already has cloud image/search, and a second route only
// confuses delivery paths. Other MCP servers the user configured in
// Eta stay available.
const ETA_RECURSIVE = /^(subagent)$|^mcp_[^_]*_magpie/i
// Operit package tools run through package_proxy, so the declared
// list itself is small and safe; still drop anything naming Magpie
// (a Magpie MCP package would route straight back through this
// plugin) and DSH-exclusive names that do not exist on Operit.
const OPERIT_RECURSIVE = /magpie/i
export function allowedTools(client, declared) {
  const list = declared ?? []
  if (client === "dsh") return list.filter((t) => BRIDGE_TOOLS.includes(t.name))
  if (client === "eta") return list.filter((t) =>
    !DSH_EXCLUSIVE.has(t.name) && !ETA_RECURSIVE.test(t.name))
  if (client === "operit") return list.filter((t) =>
    !DSH_EXCLUSIVE.has(t.name) && !OPERIT_RECURSIVE.test(t.name))
  return []
}

export const fenceOf = (client) =>
  client === "eta" ? "eta-tool" : client === "operit" ? "operit-tool" : "dsh-tool"
export const clientLabel = (client) =>
  client === "eta" ? "Eta" : client === "operit" ? "Operit" : "DSH"

// Parse one fenced tool block for THIS client only. `allowed` is
// the allowedTools() list (or bare names); a block naming any other
// tool — including the other client's tools — returns null.
export function parseToolBlock(text, client = "dsh", allowed = null) {
  const fence = fenceOf(client)
  const s = String(text ?? "")
  const open = new RegExp("```" + fence + "\\s*\\n?", "i").exec(s)
  if (!open) return null
  const allowedNames = allowed
    ? new Set(allowed.map((t) => (typeof t === "string" ? t : t.name)))
    : new Set(client === "eta" ? [] : BRIDGE_TOOLS)
  // Args may contain nested ``` (a terminal command with a code
  // block): try each closing fence in turn, first candidate that
  // parses as a tool block wins instead of truncating at the first.
  const bodyStart = open.index + open[0].length
  let m = null
  for (let at = s.indexOf("```", bodyStart); at >= 0;
       at = s.indexOf("```", at + 3)) {
    const cand = s.slice(bodyStart, at)
    try {
      const o = JSON.parse(cand.trim())
      if (o && typeof o.tool === "string") { m = { 1: cand, index: open.index }; break }
    } catch {}
    if (!m) m = { 1: cand, index: open.index }
  }
  if (!m) return null
  try {
    const o = JSON.parse(m[1].trim())
    if (!o || typeof o.tool !== "string" || !allowedNames.has(o.tool)) return null
    return {
      tool: o.tool,
      args: o.args && typeof o.args === "object" ? o.args : {},
      before: s.slice(0, m.index).trim(),
    }
  } catch {
    // Upstream sometimes writes broken JSON (device evidence
    // 2026-12-26). Recover the tool name plus flat string/number/
    // boolean args; nested shapes (present files) get one special
    // case. Anything unrecoverable returns null, never a guess-call.
    const raw = m[1]
    const tool = raw.match(/"tool"\s*:\s*"([A-Za-z0-9_.:-]+)"/)?.[1]
    if (!tool || !allowedNames.has(tool)) return null
    const args = {}
    for (const [, key, v] of raw.matchAll(/"([A-Za-z0-9_]+)"\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
      if (key === "tool" || key in args) continue
      try { args[key] = JSON.parse(`"${v}"`) } catch { args[key] = v }
    }
    for (const [, key, v] of raw.matchAll(/"([A-Za-z0-9_]+)"\s*:\s*(-?\d+(?:\.\d+)?|true|false)\b/g)) {
      if (!(key in args)) args[key] = v === "true" ? true : v === "false" ? false : Number(v)
    }
    const files = [...raw.matchAll(/"path"\s*:\s*"((?:\\.|[^"\\])*)"/g)].map((x) => ({ path: x[1] }))
    if (tool === "present" && files.length) args.files = files
    if (!Object.keys(args).length) return null
    return { tool, args, before: String(text).slice(0, m.index).trim() }
  }
}

// Remove tool/skill fences from text shown to the client. Used for
// blocks that were not executed (wrong client, undeclared tool) so
// raw bridge protocol never leaks into either client's chat.
export function stripToolFences(text) {
  let s = String(text ?? "")
  const m = /```(?:dsh-tool|eta-tool|operit-tool|dsh-skill)\s*\n?([\s\S]*?)```/i.exec(s)
  if (m) {
    let parses = true
    try { JSON.parse(m[1].trim()) } catch { parses = false }
    // Payload with nested ``` (code inside a bash command) does
    // not parse at the first closing fence; dropping only that
    // much leaves the JSON tail on screen (device 2026-12-28).
    s = parses ? s.replace(m[0], "") : s.slice(0, m.index)
  } else {
    s = s.replace(/```(?:dsh-tool|eta-tool|operit-tool|dsh-skill)[\s\S]*$/i, "")
  }
  return s.replace(/\n{3,}/g, "\n\n").trim()
}

function paramSig(t) {
  return (t.params ?? []).map((p) => {
    let s = p.name + (p.required ? "*" : "")
    if (p.enum?.length) s += `=${p.enum.slice(0, 10).join("|")}`
    else if (p.type && p.type !== "string") {
      s += `:${p.type}`
      if (p.keys?.length) s += `{${p.keys.slice(0, 8).join(",")}}`
      if (p.itemType) s += `<${p.itemType}>`
    }
    return s
  }).join(",")
}

function dshInstructions(declared) {
  const allowed = allowedTools("dsh", declared)
  const sig = allowed.map((t) => `- ${t.name}(${paramSig(t)})`).join("\n")
  // Example must name a declared tool: a phone whose DSH subset
  // has no read must not be taught to call it.
  const exampleTool = allowed.find((t) => t.name === "read") ?? allowed[0]
  const exampleArgs = exampleTool?.name === "read"
    ? '{"file_path":"相对或绝对路径"}' : "{}"
  return [
    "[DSH 工具桥说明，只发一次]",
    "你可以通过插件远程调用用户 DSH 工作区的本地工具（在用户设备上真执行）。可用工具：",
    sig || allowed.map((t) => t.name).join(", "),
    "需要调用时，只输出一个围栏块，格式：",
    "```dsh-tool",
    `{"tool":"${exampleTool?.name ?? ""}","args":${exampleArgs}}`,
    "```",
    "一次只调一个工具。输出围栏块后立即停止，插件会把工具结果发回本对话，你再继续。每轮往返都很慢：能一条命令或一次调用做完的（列目录+解压+读文件拼一条 bash）不要拆成多轮。",
    "交付文件时：回复里每一步写【过程】同步，最后 present 时把生成文件和过程/思考文件一起交付，不要等用户提醒。生成图片用 jpg 或 png，不要 webp，客户端打不开。交付文件不要贴 sandbox:// 死链接，也不要上传生成公开链接，插件会取回文件交付。指定用 DSH 工具做的事只在 DSH 做，做不了如实报，不许改走云端。",
    "bash 只用于编译、测试、git 提交推送等用户任务明确需要的命令；不要执行删除、格式化等破坏性命令。",
    "在 DSH 里编译就用 DSH 本地环境：先 uname -m 和 java -version 确认架构与 JDK，优先用项目脚本自带的工具选择逻辑，不要手动覆盖 AAPT2/ZIPALIGN 等工具路径；SDK 自带工具可能是 x86 版，手机 arm 跑不了，仓库里有 aarch64 版就用仓库的。",
    "分工：涉及用户 DSH 工作区本地文件的读写、本地编译测试，必须用上面的 DSH 工具，不要在你自己的云电脑里重复做同一件事；查公开仓库、网页、生成媒体等云端能干的，用你自己的工具，不要调 DSH 工具。同一任务只在一头做，不要两头重复。",
    "用户消息里出现的本地路径和附件（.dsh 目录、/root/、/storage/ 等）在用户设备上，不在你的云电脑里，不要去云端工作区找、不要让用户改用别的方式上传。用 DSH 工具按原路径读；压缩包（tgz/zip/tar.gz）先用 bash 列目录并解压到工作区再读源码，不要用 read 直接读二进制包。",
    ROUTING_JUDGMENT,
    "不需要工具时正常回复，不要输出围栏块。",
  ].join("\n")
}

// Eta declares dozens of phone tools; upstream needs names, params,
// enum values and a one-line purpose for each, but the catalogue is
// injected once per conversation and quota is real — descriptions
// shrink before any tool is dropped, and no tool is ever dropped.
const ETA_CATALOG_BUDGET = 12000
function etaCatalog(allowed) {
  for (const descCap of [80, 64, 48, 32, 24, 16, 0]) {
    const lines = allowed.map((t) => {
      const desc = descCap && t.description
        ? " " + t.description.replace(/\s+/g, " ").trim().slice(0, descCap)
        : ""
      return `- ${t.name}(${paramSig(t)})${desc}`
    })
    const text = lines.join("\n")
    if (text.length <= ETA_CATALOG_BUDGET || descCap === 0) return text
  }
}

function etaInstructions(declared) {
  const allowed = allowedTools("eta", declared)
  const names = new Set(allowed.map((t) => t.name))
  const example = names.has("read_file")
    ? '{"tool":"read_file","args":{"path":"相对或绝对路径"}}'
    : names.has("get_current_context")
      ? '{"tool":"get_current_context","args":{}}'
      : `{"tool":"${allowed[0]?.name ?? ""}","args":{}}`
  const lines = [
    "[Eta 工具桥说明，只发一次]",
    "你现在通过插件在用户的 Eta（手机系统级助手）里工作。你可以通过插件远程调用 Eta 的手机本地工具（在用户设备上真执行，权限由 Eta 把关）。可用工具（*为必填，=后为可选值）：",
    etaCatalog(allowed),
    "需要调用时，只输出一个围栏块，格式：",
    "```eta-tool",
    example,
    "```",
    "一次只调一个工具。输出围栏块后立即停止，插件会把工具结果发回本对话，你再继续。每轮往返都很慢：能一条命令或一次调用做完的（列目录+解压+读文件拼一条 terminal）不要拆成多轮。参数名和可选值必须与上面清单完全一致，不要自创参数。",
    "只能用上面清单里的工具。DSH 的 read/write/edit/bash/present 等工具在 Eta 里不存在，不要输出 dsh-tool 围栏块。",
    "分工：涉及手机本机状态与操作（日历、闹钟、通知、应用、屏幕、文件、终端命令等）必须用上面的 Eta 工具，不要说你看不到手机；查公开仓库、网页、生成媒体等云端能干的，用你自己的工具，不要调 Eta 工具。同一任务只在一头做，不要两头重复。",
    "用户消息里出现的本地路径和附件在用户手机上，不在你的云电脑里，不要去云端工作区找、不要让用户改用别的方式上传。用 Eta 工具按原路径读；压缩包（tgz/zip/tar.gz）先用 terminal 列目录并解压再读源码，不要直接读二进制包。",
    "终端命令走 terminal，读文件走 read_file，改文件走 edit_file/write_file；技能先用 skills_list/skills_read，不要凭记忆编技能内容。",
  ]
  if (names.has("present_to_user")) {
    lines.push("present_to_user 是把后台虚拟屏画面移交到主屏给用户接管，不是文件交付，不要拿它交文件。")
  }
  if (names.has("show_image")) {
    // Eta v4.0.4+: show_image renders a local image as a chat card.
    // Cloud-generated media is saved to the phone and shown by the
    // plugin itself; upstream only calls show_image for a file that
    // already exists on the phone.
    lines.push("用户要画图/生图时用你自己的云端能力画，插件会把图存到手机并用 show_image 显示在 Eta 对话里；不要贴 Markdown 图片链接（Eta 不渲染，只显示替代文字），也不要为云端刚生成的图自己调 show_image（本地路径插件才知道）。手机上已有的本地图片要展示给用户看时，调 show_image(path)；read_image 只是给你自己看图，不会显示给用户。")
    if (names.has("generate_image")) {
      lines.push("generate_image 是 Eta 自己的生图工具，只在用户明确指定用 Eta 生图时才调用，平时画图走云端。")
    }
  } else if (names.has("generate_image")) {
    lines.push("用户要画图/生图时必须调用 generate_image 工具，图片会直接显示在 Eta 聊天界面；不要自己在云端画完再贴图片链接，Eta 聊天不渲染 Markdown 图片，只会显示替代文字。")
  }
  lines.push(ROUTING_JUDGMENT)
  lines.push("不需要工具时正常回复，不要输出围栏块。任务没做完不要只说承诺，要么调工具，要么给最终结果。")
  return lines.join("\n")
}

// Operit2 keeps the package list and workspace layout only in its
// system prompt, which the pure-words path strips. Extract just
// those two bounded sections so upstream knows which packages it
// can activate and where files live; the rest of the system prompt
// (persona, rules) never goes upstream.
export function operitContextExcerpt(messages, cap = 3000) {
  const sys = systemText(messages)
  if (!sys) return ""
  const keep = []
  let inPackages = false
  let inWorkspace = false
  for (const line of sys.split("\n")) {
    const t = line.trim()
    if (/^Available packages:/.test(t)) { inPackages = true; keep.push(t); continue }
    if (/^(WORKSPACE:|工作区：)/.test(t)) { inWorkspace = true; inPackages = false; keep.push(t); continue }
    if (/^(No packages are currently available\.|`.` is the conversation output area|`.` 是对话产出区域)/.test(t)) {
      keep.push(t); continue
    }
    if (inPackages && /^- /.test(t)) { keep.push(t); continue }
    if (inWorkspace && /^- `/.test(t)) { keep.push(t); continue }
    if (t) { inPackages = false; inWorkspace = false }
  }
  const text = keep.join("\n").slice(0, cap)
  return text ? `[Operit 工作区与可用包（来自客户端系统提示摘录）]\n${text}` : ""
}

function operitInstructions(declared, contextExcerpt = "") {
  const allowed = allowedTools("operit", declared)
  const names = new Set(allowed.map((t) => t.name))
  const example = names.has("read_file")
    ? '{"tool":"read_file","args":{"path":"相对或绝对路径"}}'
    : names.has("list_files")
      ? '{"tool":"list_files","args":{"path":"."}}'
      : `{"tool":"${allowed[0]?.name ?? ""}","args":{}}`
  const lines = [
    "[Operit 工具桥说明，只发一次]",
    "你现在通过插件在用户的 Operit2 里工作。你可以通过插件远程调用 Operit2 的本地工具（在用户设备上真执行，权限由 Operit2 把关）。可用工具（*为必填，=后为可选值）：",
    etaCatalog(allowed),
    "需要调用时，只输出一个围栏块，格式：",
    "```operit-tool",
    example,
    "```",
    "一次只调一个工具。输出围栏块后立即停止，插件会把工具结果发回本对话，你再继续。每轮往返都很慢：能一次调用做完的不要拆成多轮。参数名和可选值必须与上面清单完全一致，不要自创参数。",
    "只能用上面清单里的工具。DSH 的 read/write/edit/bash/present、Eta 的 terminal/show_image 等工具在 Operit 里不存在，不要输出 dsh-tool/eta-tool 围栏块，也不要输出 Operit 的 XML <tool> 标签，统一用上面的 operit-tool 围栏块。",
  ]
  if (names.has("use_package") && names.has("package_proxy")) {
    lines.push("包系统：清单之外的能力在包里。先调 use_package(package_name) 激活包，结果会给出包内工具定义；再调 package_proxy，args 为 {\"tool_name\":\"包名:工具名\",\"params\":{目标工具参数}}。没激活过的包不要直接 package_proxy。耗时操作 package_proxy 可带 timeout_ms（0-20000），返回 running/execution_id 时用 package_wait 领取结果。不要调用名字里带 magpie 的包工具，那会绕回本插件。")
  }
  if (contextExcerpt) lines.push(contextExcerpt)
  lines.push(
    "分工：涉及 Operit 工作区文件、手机本机状态与操作，必须用上面的 Operit 工具，不要说你看不到手机；查公开仓库、网页、生成媒体等云端能干的，用你自己的工具，不要调 Operit 工具。同一任务只在一头做，不要两头重复。",
    "用户消息里的 <attachment path=\"...\">、相对路径和工作区文件都在用户设备上，不在你的云电脑里，不要去云端工作区找、不要让用户改用别的方式上传。用 read_file 按原路径读（.operit-ref.json 把 source_path 原样传给 read_file）；压缩包先用包里的终端/文件工具解压再读源码，不要直接读二进制包。",
    "画图/生图用你自己的云端能力画，插件会把图显示在 Operit 对话里并存到手机；不要贴 sandbox:// 死链接，也不要为云端刚生成的图自己调工具展示。",
    ROUTING_JUDGMENT,
    "不需要工具时正常回复，不要输出围栏块。任务没做完不要只说承诺，要么调工具，要么给最终结果。",
  )
  return lines.join("\n")
}

export const ROUTING_JUDGMENT = "每轮先理解用户这句话到底要什么、在哪一头做，再决定走哪条路，不要机械套用上一轮的模式：纯聊天直接回答，不调任何工具；涉及用户设备本地状态和操作，用客户端工具；云端能做的（查资料、写代码、生成媒体、用你的原生能力在云电脑工作）用你自己的工具，不要调客户端工具。用户明确指定用哪一头时以用户指定为准。同一任务只在一头做，不要两头重复。"

export function bridgeInstructions(declared, client = "dsh", contextExcerpt = "") {
  if (client === "eta") return etaInstructions(declared)
  if (client === "operit") return operitInstructions(declared, contextExcerpt)
  return dshInstructions(declared)
}

// Short per-turn reminder after the one-time catalogue. Client
// wording stays inside its own session.
export function bridgeReminder(client) {
  if (client === "eta")
    return `[提醒：你正在 Eta 工具桥模式。${ROUTING_JUDGMENT}手机本地操作用 eta-tool 围栏块，不要用 DSH 工具名。]`
  if (client === "operit")
    return `[提醒：你正在 Operit 工具桥模式。${ROUTING_JUDGMENT}本地操作用 operit-tool 围栏块，包工具先 use_package 激活再 package_proxy，不要用 DSH/Eta 工具名，不要输出 XML <tool> 标签。]`
  return `[提醒：你正在 DSH 工具桥模式。${ROUTING_JUDGMENT}本地文件用 dsh-tool 围栏块，不要说读不到本地路径。]`
}

export const SKILL_CATALOG = [
  ["companion-adapt", "Live2D 模型适配表生成"],
  ["dsh-go-guide", "dsh-go App 使用说明"],
  ["dsh-go-plugin", "给 dsh-go 写本地原生插件"],
  ["dsh-go-support", "dsh-go 排障与反馈"],
  ["dsh-go-ui", "dsh-go 原生界面配置 ui.json"],
  ["dsh-go-visual", "dsh-ui 可视化回复手册"],
]
export const WORK_WORDS = [
  "改代码", "读文件", "编译", "提仓", "推仓", "发版", "补丁", "工作区",
  "用工具", "生成失败", "失败了", "报错", "提交", "修复", "重构",
  // Natural phrasing other users actually type (2026-12-27 audit:
  // 修一下这个bug / 看看这个项目 / 写个脚本 all missed before).
  // A false positive costs one catalogue injection per
  // conversation; upstream is told to call tools only when needed.
  "项目", "代码", "文件", "脚本", "仓库", "目录", "函数", "接口",
  "测试", "运行", "修一下", "改一下", "写个", "做个", "检查一下",
  "排查", "部署", "日志", "配置", "安装包", "源码", "程序",
  // Device evidence 2026-12-27 (another user's DSH Go): 优化这个插件
  // + a .tgz attachment missed every trigger, upstream searched its
  // own cloud workspace for the local path and gave up.
  "优化", "插件", "附件", "压缩包", "解压", "打包", "这个包",
  "GIT", "COMMIT", "PUSH", "MUSE", "BUG",
  "EDIT CODE", "READ FILE", "COMPILE", "BUILD", "RELEASE", "PATCH",
  "WORKSPACE", "USE TOOL", "GENERATION FAILED", "FAILED", "ERROR", "FIX", "REFACTOR",
]
// Eta phone-action words. Plain chat/media on Eta （画一只喜鹊，
// device 2026-12-28) must stay pure original-words like DSH chat:
// injecting the whole catalogue into a drawing request wastes
// quota and pollutes the side chat. The catalogue goes in on
// the first phone-action turn of the conversation instead.
export const ETA_WORK_WORDS = [
  "打开", "启动", "关闭", "闹钟", "日历", "提醒", "通知", "短信",
  "电话", "联系人", "应用", "屏幕", "截图", "点击", "滑动", "输入",
  "手电筒", "亮度", "音量", "定位", "位置", "起床", "安排", "日程",
  "备忘", "笔记", "记忆", "技能", "设置", "终端", "命令", "手机",
  "几点", "今天", "明天", "后天", "现在", "附近", "导航", "付款",
  "扫码", "二维码", "相册", "照片", "录音", "蓝牙", "wifi", "WIFI",
  "流量", "电量", "充电", "飞行模式", "勿扰", "壁纸", "铃声",
  "发消息", "消息", "睡眠", "健康", "步数", "心率", "订票", "机票",
  "火车票", "空调", "外卖", "打车", "快递", "转账", "付款码",
]
// Operit2 device/workspace/package actions. Same reasoning as Eta:
// plain chat and drawing stay pure original-words, the catalogue
// goes in on the first device-action turn.
export const OPERIT_WORK_WORDS = [
  ...ETA_WORK_WORDS,
  "工作区", "附件", "包", "激活", "终端", "命令", "无障碍", "自动化",
  "操作手机", "打开应用", "设备", "另一台", "切换设备",
]
export function isWorkIntent(words, client = "dsh") {
  const w = String(words || "")
  // Weather/info questions are answered cloud-side; "今天" in
  // them must not inject the phone catalogue (device 2026-12-28).
  if (/天气|气温|下雨|下雪|温度|预报/.test(w) &&
      !/打开|启动|设置|闹钟|提醒|通知|日历/.test(w)) return false
  if (/\/\.dsh\/|\[File[\s:]|# Files mentioned by the user:/.test(w)) return true
  // Attachment markers in whatever shape a client writes them:
  // the file may live in Download, on sdcard, behind a content
  // URI, at a relative path, or be named with no path at all.
  if (/\[文件[：\]]|\[附件|附件[：:]|content:\/\//.test(w)) return true
  // Operit2 attachment/workspace markup in the user message.
  if (/<attachment[\s>]|<workspace_attachment>|<image_link[\s>]|\.operit\/|\/operitapp\/|\/virtual\/android\//.test(w)) return true
  // A local path or code/archive filename in the words is work,
  // whatever verb the user chose.
  if (/(?:\/storage\/|\/sdcard\/|\/data\/|\/home\/|\/root\/|\/Download\/|[A-Za-z]:\\)[^\s]*/.test(w)) return true
  if (/(?:^|\s)(?:attachments?|workspace|Download|Documents)\/[^\s]+/.test(w)) return true
  if (/\b[\w.-]+\.(?:java|kt|kts|js|mjs|ts|tsx|py|json|xml|gradle|sh|md|html|css|c|cpp|h|go|rs|tgz|zip|tar|gz|apk|jar)\b/i.test(w)) return true
  const upper = w.toUpperCase()
  if (WORK_WORDS.some((x) => upper.includes(x.toUpperCase()))) return true
  if (client === "eta") {
    return ETA_WORK_WORDS.some((x) => upper.includes(x.toUpperCase()))
  }
  if (client === "operit") {
    return OPERIT_WORK_WORDS.some((x) => upper.includes(x.toUpperCase()))
  }
  return false
}
export function parseSkillRequest(text) {
  const m = String(text ?? "").match(/```dsh-skill\s*\n([a-z0-9-]+)\s*```/)
  return m && SKILL_CATALOG.some(([n]) => n === m[1]) ? m[1] : null
}
export function skillCatalogText() {
  return "[DSH 自带技能目录]\n" + SKILL_CATALOG.map(([n, d]) => `- ${n}: ${d}`).join("\n")
    + "\n需要某技能全文时只输出围栏块 ```dsh-skill\n技能名\n``` 后停止，插件会把全文发回。"
}
export function skillCatalogExcerpt(messages, cap = 6000) {
  const texts = []
  for (const m of messages ?? []) {
    if (m?.role !== "system" && m?.role !== "developer") continue
    const c = m.content
    texts.push(typeof c === "string" ? c
      : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("\n") : "")
  }
  const all = texts.join("\n")
  const lines = all.split("\n").filter((l) => /skill/i.test(l) && l.trim().length > 3)
  if (!lines.length) return ""
  return "[DSH 技能目录摘录]\n" + lines.join("\n").slice(0, cap)
}

export function toolResultPrompt(tool, resultText, cap = 30000, client = "dsh") {
  const body = String(resultText ?? "")
  const clipped = body.length > cap
    ? body.slice(0, cap) + `\n…（结果过长已截断，原长 ${body.length} 字符）`
    : body
  const sandboxHint = /sandbox|landlock|bubblewrap/i.test(body)
    ? "；沙箱不可用时同一工具改带 sandbox_permissions=danger-full-access 重试，不要原样重发"
    : ""
  return `[${clientLabel(client)} 工具结果：${tool}]\n${clipped}\n[结果结束，继续任务${sandboxHint}；需要再调工具仍输出 ${fenceOf(client)} 围栏块，完成后正常回复]`
}

// User explicitly asks for upstream native/cloud capability:
// no source-side tool flow this turn, even in a mixed conversation
// that already injected the client catalogue.
export const CLOUD_INTENT_RE = /原生能力|云电脑|云端(工作|执行|处理|做)|你的电脑|你自己的(工具|能力|电脑)|用你(自己)?的工具|不要(用|走|调)(Eta|DSH|Operit|eta|dsh|operit|本地|来源侧|客户端)?(的)?工具|别(用|走|调)(Eta|DSH|Operit|eta|dsh|operit|本地|来源侧|客户端)?(的)?工具|不用(本地|Eta|DSH|Operit|eta|dsh|operit)工具/
export function isCloudIntent(text) {
  return CLOUD_INTENT_RE.test(String(text || ""))
}
