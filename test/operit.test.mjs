import assert from "node:assert"
import { MuseAiPlugin } from "../index.mjs"
import { allowedTools, bridgeInstructions, detectClient, isWorkIntent, operitContextExcerpt, parseToolBlock, stripToolFences } from "../lib/bridge.mjs"
import { localAuxReply } from "../lib/pure.mjs"

const auth = { accountId: "a@b.c", refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@b.c" }) }
const S = { type: "string" }, I = { type: "integer" }, O = { type: "object" }, B = { type: "boolean" }
const tool = (name, params = {}, required = null) => ({
  type: "function",
  function: { name, description: name + " 说明", parameters: { type: "object", properties: params, required: required ?? Object.keys(params) } },
})
// Operit2 native declarations (EnhancedAIService): basic + file + package_proxy
const OPERIT = [
  tool("package_wait", { execution_id: S, timeout_ms: I }, []),
  tool("use_package", { package_name: S }),
  tool("list_core_nodes", {}, []),
  tool("switch_core", { node_id: S }),
  tool("list_files", { path: S }),
  tool("read_file", { path: S, offset: I, limit: I }, ["path"]),
  tool("write_file", { path: S, content: S, append: B }, ["path", "content"]),
  tool("edit_file", { path: S, old: S, new: S }),
  tool("delete_file", { path: S, recursive: B }, ["path"]),
  tool("visit_web", { url: S }),
  tool("package_proxy", { tool_name: S, params: O, timeout_ms: I }, ["tool_name", "params"]),
]
const SYS = { role: "system", content: [
  "你是助手。工作区：共 1 个目录，`.` 是主目录。文件和 Markdown 引用用相对路径。",
  "- `.` (共享)",
  "共享目录只放文档、图片和小脚本（同步规则见 `.operit/sync.json`）。",
  "包系统：",
  "- 要使用包，调用 use_package 函数并传入 package_name 参数",
  "- 调用包工具请使用 package_proxy：",
  "Available packages:",
  "- super_admin : 终端与系统管理",
  "- daily_life : 日常工具",
].join("\n") }

async function make(replies, opts = {}) {
  const prompts = []; let i = 0
  const engine = { setHooks() {}, async chat(a, p) { prompts.push(p)
    const r = replies[Math.min(i++, replies.length - 1)]
    return typeof r === "string" ? { text: r, sessionId: "s1" } : { sessionId: "s1", ...r } } }
  const plugin = await MuseAiPlugin({}, { engine, etaImageDirs: [], ...opts })
  const loader = await plugin.auth.loader(async () => auth)
  const call = async body => {
    const r = await loader.fetch("https://muse.ai/v1/chat/completions",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    return r.json()
  }
  const callStream = async body => {
    const r = await loader.fetch("https://muse.ai/v1/chat/completions",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, stream: true }) })
    return r.text()
  }
  return { call, callStream, prompts }
}
const base = (tools, messages) => ({ model: "muse-spark", stream: false, tools, messages })
const tc = r => r.choices[0].message.tool_calls?.[0]
const follow = (tools, msgs, prev, res) => base(tools, [...msgs,
  { role: "assistant", content: "", tool_calls: [tc(prev)] },
  { role: "tool", tool_call_id: tc(prev).id, content: res }])

// 1 detection: declared signature beats a system prompt mentioning DSH
{
  const declared = OPERIT.map(t => ({ name: t.function.name, params: [] }))
  assert.equal(detectClient(declared, [SYS]), "operit")
  assert.equal(detectClient(declared, [{ role: "system", content: "聊聊 DSH 和 dsh-ui" }]), "operit",
    "signature tools must not be stolen by DSH words in custom prompt")
  assert.equal(detectClient([], [SYS]), "operit", "XML mode: system markers alone")
  assert.equal(detectClient([], [{ role: "system", content: "运行载体：Eta phone_context" }]), "eta")
  console.log("1 detect ok")
}

// 2 allowedTools / instructions / excerpt / work intent
{
  const declared = [...OPERIT, tool("bash", { command: S }), tool("magpie_mcp", {})]
    .map(t => ({ name: t.function.name, params: [], description: "d" }))
  const allowed = allowedTools("operit", declared).map(t => t.name)
  assert.ok(allowed.includes("package_proxy") && allowed.includes("read_file"))
  assert.ok(!allowed.includes("bash") && !allowed.includes("magpie_mcp"))
  const excerpt = operitContextExcerpt([SYS])
  assert.ok(excerpt.includes("super_admin") && excerpt.includes("daily_life"), "all packages listed")
  assert.ok(excerpt.includes("工作区"), "workspace kept")
  const ins = bridgeInstructions(declared, "operit", excerpt)
  assert.ok(ins.includes("operit-tool") && ins.includes("use_package") && ins.includes("super_admin"))
  assert.ok(!ins.includes("dsh-tool\n"), "no dsh fence taught")
  assert.ok(isWorkIntent("打开应用看看通知", "operit"))
  assert.ok(isWorkIntent('<attachment path=".operit/attachments/x/report.pdf"/> 看下', "operit"))
  assert.ok(!isWorkIntent("画一只喜鹊", "operit"), "drawing stays pure chat")
  assert.equal(parseToolBlock('```operit-tool\n{"tool":"read_file","args":{"path":"a"}}\n```', "operit", allowed)?.tool, "read_file")
  assert.equal(parseToolBlock('```dsh-tool\n{"tool":"read_file","args":{"path":"a"}}\n```', "operit", allowed), null,
    "wrong-client fence never executes")
  assert.equal(stripToolFences('hi\n```operit-tool\n{"tool":"read_file"}\n```'), "hi")
  console.log("2 bridge units ok")
}

// 3 full loop: catalogue once, tool_call out, result back, package flow
{
  const fence = '```operit-tool\n{"tool":"use_package","args":{"package_name":"super_admin"}}\n```'
  const fence2 = '```operit-tool\n{"tool":"package_proxy","args":{"tool_name":"super_admin:terminal","params":{"command":"pwd"}}}\n```'
  const { call, prompts } = await make([fence, fence2, "在 /workspace，搞定【交付完成】"])
  const m1 = [SYS, { role: "user", content: "帮我看下手机工作区里有什么文件" }]
  let r = await call(base(OPERIT, m1))
  assert.ok(prompts[0].includes("Operit 工具桥说明"), "first work turn injects catalogue")
  assert.ok(prompts[0].includes("super_admin"), "package list injected")
  assert.equal(tc(r)?.function.name, "use_package")
  r = await call(follow(OPERIT, m1, r, "super_admin tools: terminal(command)"))
  assert.equal(tc(r)?.function.name, "package_proxy")
  assert.ok(prompts[1].includes("[Operit 工具结果：use_package]"), "result labelled Operit")
  assert.ok(prompts[1].includes("operit-tool"), "continuation teaches operit fence")
  const m2 = [...m1, { role: "assistant", content: "搞定" }, { role: "user", content: "再看下另一个文件" }]
  r = await call(base(OPERIT, m2))
  assert.ok(!prompts[2].includes("可用工具（*为必填"), "catalogue not re-injected")
  assert.ok(prompts[2].includes("提醒：你正在 Operit"), "short reminder instead")
  console.log("3 loop ok", prompts[0].length, "->", prompts[2].length)
}

// 4 guards: delete/switch need user words; magpie package_proxy blocked
{
  const del = '```operit-tool\n{"tool":"delete_file","args":{"path":"a.txt"}}\n```'
  let { call } = await make([del])
  let r = await call(base(OPERIT, [SYS, { role: "user", content: "帮我看下工作区文件" }]))
  assert.ok(!tc(r), "delete without user asking must not execute")
  ;({ call } = await make([del]))
  r = await call(base(OPERIT, [SYS, { role: "user", content: "把 a.txt 删除掉" }]))
  assert.equal(tc(r)?.function.name, "delete_file")
  const proxy = '```operit-tool\n{"tool":"package_proxy","args":{"tool_name":"magpie:generate_image","params":{}}}\n```'
  ;({ call } = await make([proxy]))
  r = await call(base(OPERIT, [SYS, { role: "user", content: "帮我看下工作区文件" }]))
  assert.ok(!tc(r), "magpie package tool must not recurse")
  console.log("4 guards ok")
}

// 5 restart recovery: unknown call id, history names a declared tool
{
  const { call, prompts } = await make(["读到了，内容是 x【交付完成】"])
  const msgs = [SYS, { role: "user", content: "看下文件" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_old", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
    { role: "tool", tool_call_id: "call_old", content: "file body x" }]
  const r = await call(base(OPERIT, msgs))
  assert.ok(prompts[0].includes("file body x"), "tool result reaches upstream after restart")
  assert.ok(r.choices[0].message.content.includes("读到了"))
  console.log("5 restart recovery ok")
}

// 6 title aux local; summary directive is compaction, not aux
{
  const title = localAuxReply([
    { role: "system", content: "你负责生成简短的对话标题。\n根据用户第一条消息和附件文件名，总结用户真实目的。" },
    { role: "user", content: "用户第一条消息：\n帮我整理工作区文件\n\n附件文件名：\n无\n\n现在生成对话标题。" },
  ])
  assert.equal(title?.kind, "title")
  assert.ok(title.text.includes("整理工作区"))
  console.log("6 title aux ok")
}

// 7 media: native Markdown data-URI images only (Operit2
// MarkdownImageRenderer path), no html-card grid — that WebView
// route showed nothing on device for two real images
// (2026-12-30). No structured/mirror duplicates, no footnotes.
{
  const png = new Uint8Array(2000).fill(7)
  const reply = { text: "画好了", media: [
    { kind: "image", mime: "image/png", filename: "cat1.png", data: png },
    { kind: "image", mime: "image/png", filename: "cat2.png", data: new Uint8Array(3000).fill(9) },
  ] }
  const { call } = await make([reply])
  const r = await call(base(OPERIT, [SYS, { role: "user", content: "画两只猫" }]))
  const msg = r.choices[0].message
  assert.equal(typeof msg.content, "string", "content stays string for Operit parser")
  assert.equal((msg.content.match(/!\[图片\]\(data:image\/png;base64,/g) ?? []).length, 2,
    "two markdown data-uri images")
  assert.ok(!msg.content.includes("<html"), "no html card grid")
  assert.ok(!msg.images, "no mirror duplicate")
  assert.ok(!msg.content.includes("已存到"), "no saved-path footnote")
  const { callStream } = await make([reply])
  const sse = await callStream(base(OPERIT, [SYS, { role: "user", content: "画两只猫" }]))
  assert.ok(!sse.includes('"images"'), "stream: no mirror")
  assert.ok(!/"content":\[/.test(sse), "stream: no array delta content")
  assert.ok(sse.includes("![图片](data:image/png;base64,"), "stream: markdown image in text")
  assert.ok(!sse.includes("info-card"), "stream: no html card")
  // media signalled upstream but never fetched: must say so,
  // never end silently text-only on Operit
  const { call: call2 } = await make([{ text: "画好了", media: [], mediaMissing: true }])
  const r2 = await call2(base(OPERIT, [SYS, { role: "user", content: "画一只猫" }]))
  assert.ok(r2.choices[0].message.content.includes("没能从对话记录里取到产物"),
    "mediaMissing note visible on Operit")
  console.log("7 media ok")
}

console.log("ALL OPERIT TESTS PASS")
