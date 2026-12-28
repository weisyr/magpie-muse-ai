// 离线测试：DSH / Eta 双端工具桥兼容与防误触。
// 客户端按本请求声明的工具识别；各用各的围栏、各注入各的目录、
// 会话指纹隔离。全部 mock，不访问网络。
// 运行：node --test test/ 或 bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  allowedTools, bridgeInstructions, detectClient, isWorkIntent,
  parseToolBlock, stripToolFences,
} from "../lib/bridge.mjs";
import { declaredTools, extractPureTurn, localAuxReply } from "../lib/pure.mjs";
import { MuseAiPlugin } from "../index.mjs";
import { chatTurnSettled } from "../lib/engine.mjs";

const fn = (name, properties = {}, required = [], description = "") => ({
  type: "function",
  function: {
    name, description,
    parameters: { type: "object", properties, required },
  },
});

// Eta 形状（Mangi-11/Eta 工具目录）：整合工具带 action 枚举。
const ETA_TOOLS = [
  fn("terminal", { command: { type: "string" } }, ["command"], "在终端执行命令"),
  fn("read_file", { path: { type: "string" } }, ["path"], "读取 UTF-8 文本"),
  fn("write_file", { path: {}, content: {} }, ["path", "content"], "写入文件"),
  fn("edit_file", { path: {}, old_text: {}, new_text: {} }, ["path", "old_text", "new_text"]),
  fn("alarm", {
    action: { type: "string", enum: ["create", "list", "delete"] },
    time: { type: "string" },
  }, ["action"], "闹钟管理"),
  fn("calendar", {
    action: { type: "string", enum: ["list", "create", "delete"] },
  }, ["action"], "日历管理"),
  fn("get_current_context", {}, [], "获取当前时间位置等上下文"),
  fn("present_to_user", { reason: {} }, [], "将后台虚拟屏画面移交主屏"),
  fn("skills_list", {}, [], "列出技能"),
  fn("skills_read", { name: {} }, ["name"], "读取技能全文"),
  fn("observe_screen", {}, [], "观察屏幕"),
  fn("memory_get", { section: {} }, [], "读取长期记忆"),
];
const ETA_SYSTEM = "运行载体：Eta，开源第三方 Android 系统级 AI Agent。<phone_context>……</phone_context>";

// DSH 形状：8 个桥工具 + 其它声明工具。
const DSH_TOOLS = [
  fn("read", { file_path: {} }, ["file_path"]),
  fn("grep", { pattern: {} }, ["pattern"]),
  fn("glob", { pattern: {} }, ["pattern"]),
  fn("edit", { file_path: {}, old_string: {}, new_string: {} }, ["file_path"]),
  fn("write", { file_path: {}, content: {} }, ["file_path", "content"]),
  fn("bash", { command: {}, description: {} }, ["command"]),
  fn("apply_patch", { patch: {} }, ["patch"]),
  fn("present", { files: {} }, ["files"]),
  fn("web_search", { query: {} }, ["query"]),
];
const DSH_SYSTEM = "你是 DSH Go 助手。dsh-ui 视图规范……";

test("客户端识别：按声明工具分 DSH / Eta，未知不猜", () => {
  assert.equal(detectClient(declaredTools(ETA_TOOLS),
    [{ role: "system", content: ETA_SYSTEM }]), "eta");
  assert.equal(detectClient(declaredTools(DSH_TOOLS),
    [{ role: "system", content: DSH_SYSTEM }]), "dsh");
  // 无工具轮次靠系统标记认亲（指纹不断链），无标记是未知
  assert.equal(detectClient([], [{ role: "system", content: ETA_SYSTEM }]), "eta");
  assert.equal(detectClient([], [{ role: "system", content: DSH_SYSTEM }]), "dsh");
  assert.equal(detectClient([], [{ role: "user", content: "你好" }]), "unknown");
  // OpenCode 工具集像 DSH，但系统提示自报家门 -> 未知，不注入
  assert.equal(detectClient(declaredTools(DSH_TOOLS),
    [{ role: "system", content: "You are opencode, a coding agent." }]), "unknown");
  // 两边签名打平 -> 未知，宁可不注入也不误触
  const tie = declaredTools([fn("terminal"), fn("read_file"), fn("read"), fn("bash")]);
  assert.equal(detectClient(tie, []), "unknown");
});

test("允许清单：只含本端已声明工具", () => {
  const etaAllowed = allowedTools("eta", declaredTools(ETA_TOOLS)).map((t) => t.name);
  assert.ok(etaAllowed.includes("alarm") && etaAllowed.includes("terminal"));
  assert.ok(!etaAllowed.includes("read") && !etaAllowed.includes("bash"));
  const dshAllowed = allowedTools("dsh", declaredTools(DSH_TOOLS)).map((t) => t.name);
  assert.deepEqual(dshAllowed,
    ["read", "grep", "glob", "edit", "write", "bash", "apply_patch", "present"]);
  assert.deepEqual(allowedTools("unknown", declaredTools(ETA_TOOLS)), []);
});

test("围栏解析：错端围栏与未声明工具一律不执行", () => {
  const etaAllowed = allowedTools("eta", declaredTools(ETA_TOOLS));
  const dshAllowed = allowedTools("dsh", declaredTools(DSH_TOOLS));
  const etaBlock = '好。\n```eta-tool\n{"tool":"alarm","args":{"action":"create","time":"07:00"}}\n```';
  const dshBlock = '好。\n```dsh-tool\n{"tool":"read","args":{"file_path":"a.txt"}}\n```';
  assert.equal(parseToolBlock(etaBlock, "eta", etaAllowed)?.tool, "alarm");
  assert.equal(parseToolBlock(etaBlock, "dsh", dshAllowed), null);
  assert.equal(parseToolBlock(dshBlock, "dsh", dshAllowed)?.tool, "read");
  assert.equal(parseToolBlock(dshBlock, "eta", etaAllowed), null);
  // 本端围栏但工具没声明 -> 不执行
  const undeclared = '```eta-tool\n{"tool":"launch_app","args":{"package":"x"}}\n```';
  assert.equal(parseToolBlock(undeclared, "eta", etaAllowed), null);
  // 坏 JSON 容错：Eta 参数也能救回
  const broken = '```eta-tool\n{"tool":"alarm","args":{"action":"create","time":"07:00",}}\n```';
  assert.deepEqual(parseToolBlock(broken, "eta", etaAllowed)?.args,
    { action: "create", time: "07:00" });
  // 未执行的围栏从正文剥掉
  assert.equal(stripToolFences(etaBlock), "好。");
  assert.equal(stripToolFences(dshBlock), "好。");
});

test("注入目录：Eta 只见 Eta 工具与枚举，DSH 只见 DSH 工具", () => {
  const etaText = bridgeInstructions(declaredTools(ETA_TOOLS), "eta");
  assert.match(etaText, /\[Eta 工具桥说明/);
  assert.match(etaText, /alarm\(action\*=create\|list\|delete,time\)/);
  assert.match(etaText, /```eta-tool/);
  assert.ok(!etaText.includes("dsh-go") && !etaText.includes("DSH 自带技能"));
  assert.ok(!/- read\(/.test(etaText) && !/- bash\(/.test(etaText));
  const dshText = bridgeInstructions(declaredTools(DSH_TOOLS), "dsh");
  assert.match(dshText, /\[DSH 工具桥说明/);
  assert.match(dshText, /- read\(file_path\*\)/);
  assert.ok(!dshText.includes("eta-tool") && !dshText.includes("alarm"));
  // 目录预算：80 个工具也不爆，工具一个不少
  const many = declaredTools(Array.from({ length: 80 }, (_, i) =>
    fn(`tool_${i}`, { a: {}, b: {} }, ["a"], "一段比较长的工具说明文字".repeat(10))));
  const big = bridgeInstructions(many, "eta");
  assert.ok(big.length < 14000, `目录过长 ${big.length}`);
  assert.match(big, /tool_79\(/);
});

test("指纹隔离：同开场白 DSH 与 Eta 不共用旁聊", () => {
  const msgs = (second) => [
    { role: "user", content: "帮我看看这个" },
    { role: "assistant", content: "好的。" },
    { role: "user", content: second },
  ];
  const dsh1 = extractPureTurn([{ role: "user", content: "帮我看看这个" }], "");
  const eta1 = extractPureTurn([{ role: "user", content: "帮我看看这个" }], "eta");
  const dshKeys = dsh1.registerKeys("好的。");
  const etaKeys = eta1.registerKeys("好的。");
  assert.ok(!dshKeys.some((k) => etaKeys.includes(k)));
  const dsh2 = extractPureTurn(msgs("继续"), "");
  const eta2 = extractPureTurn(msgs("继续"), "eta");
  assert.ok(dsh2.lookupKeys.some((k) => dshKeys.includes(k)));
  assert.ok(!dsh2.lookupKeys.some((k) => etaKeys.includes(k)));
  assert.ok(eta2.lookupKeys.some((k) => etaKeys.includes(k)));
  assert.ok(!eta2.lookupKeys.some((k) => dshKeys.includes(k)));
});

test("Eta 压缩提示不进指纹、不重绑；标题本地拦截", () => {
  const compact = extractPureTurn([
    { role: "user", content: "定个闹钟" },
    { role: "assistant", content: "定好了。" },
    { role: "user", content: "请仅根据以上对话历史生成上下文交接摘要，不要调用任何工具。" },
  ], "eta");
  assert.equal(compact.isCompaction, true);
  assert.deepEqual(compact.registerKeys("摘要……"), []);
  const after = extractPureTurn([
    { role: "user", content: "定个闹钟" },
    { role: "assistant", content: "定好了。" },
    { role: "user", content: "请仅根据以上对话历史生成上下文交接摘要，不要调用任何工具。" },
    { role: "assistant", content: "摘要……" },
    { role: "user", content: "再定一个" },
  ], "eta");
  assert.ok(!after.prevUserWords.some((w) => w.includes("交接摘要")));

  const title = localAuxReply([
    { role: "system", content: "你是对话标题生成器，负责总结标题。" },
    { role: "user", content: "<conversation_turn>\nUser: 明天七点叫我起床\nAssistant: 好的，已定闹钟。\n</conversation_turn>" },
  ]);
  assert.equal(title?.text, "明天七点叫我起床");
});

// ---- 假引擎全链路 ----

function fakeEngine(replies) {
  const calls = [];
  return {
    calls,
    async chat(account, prompt, refs, onDelta, opts) {
      calls.push({ prompt, ...opts });
      const reply = replies[calls.length - 1] || { text: "好。" };
      for (const piece of reply.pieces || [reply.text]) onDelta?.(piece);
      return { media: [], mediaRefs: [], approvalsDenied: 0, ...reply, sessionId: opts.sessionId };
    },
  };
}
const AUTH = {
  refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@example.com" }),
  accountId: "a@example.com",
};
async function makeLoader(engine) {
  const plugin = await MuseAiPlugin({}, { engine });
  return plugin.auth.loader(async () => AUTH);
}
const post = (loader, body) => loader.fetch("https://muse.ai/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("Eta 全链路：首轮注入 Eta 目录，eta-tool 转真调用，结果回传续跑", async () => {
  const engine = fakeEngine([
    { text: '我来定。\n```eta-tool\n{"tool":"alarm","args":{"action":"create","time":"07:00"}}\n```' },
    { text: "闹钟定好了，明天 7 点。" },
  ]);
  const loader = await makeLoader(engine);
  const base = [
    { role: "system", content: ETA_SYSTEM },
    { role: "user", content: "定个明天7点的闹钟" },
  ];
  const res1 = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto", messages: base,
  });
  const body1 = await res1.json();
  // 注入的是 Eta 目录，不是 DSH 的
  assert.match(engine.calls[0].prompt, /\[Eta 工具桥说明/);
  assert.match(engine.calls[0].prompt, /alarm\(action\*=create\|list\|delete/);
  assert.ok(!engine.calls[0].prompt.includes("DSH 自带技能"));
  assert.ok(!engine.calls[0].prompt.includes("```dsh-tool"));
  const choice1 = body1.choices[0];
  assert.equal(choice1.finish_reason, "tool_calls");
  const call = choice1.message.tool_calls[0];
  assert.equal(call.function.name, "alarm");
  assert.deepEqual(JSON.parse(call.function.arguments), { action: "create", time: "07:00" });
  assert.ok(!choice1.message.content.includes("eta-tool"));

  const res2 = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [...base,
      { role: "assistant", content: choice1.message.content, tool_calls: [call] },
      { role: "tool", tool_call_id: call.id, content: '{"ok":true,"id":3}' },
    ],
  });
  const body2 = await res2.json();
  assert.match(engine.calls[1].prompt, /^\[Eta 工具结果：alarm\]/);
  assert.equal(engine.calls[1].sessionId, engine.calls[0].sessionId);
  assert.equal(body2.choices[0].finish_reason, "stop");
  assert.match(body2.choices[0].message.content, /闹钟定好了/);
});

test("误触防护：Eta 会话出 dsh-tool、DSH 会话出 eta-tool，都不执行", async () => {
  const engine = fakeEngine([
    { text: '看文件。\n```dsh-tool\n{"tool":"read","args":{"file_path":"a.txt"}}\n```' },
    { text: '看屏幕。\n```eta-tool\n{"tool":"observe_screen","args":{}}\n```' },
  ]);
  const loader = await makeLoader(engine);
  const etaRes = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS,
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "看看这个文件" },
    ],
  });
  const etaBody = await etaRes.json();
  assert.equal(etaBody.choices[0].finish_reason, "stop");
  assert.equal(etaBody.choices[0].message.tool_calls, undefined);
  assert.ok(!etaBody.choices[0].message.content.includes("dsh-tool"));

  const dshRes = await post(loader, {
    model: "muse-spark", stream: false, tools: DSH_TOOLS,
    messages: [
      { role: "system", content: DSH_SYSTEM },
      { role: "user", content: "改代码看看屏幕" },
    ],
  });
  const dshBody = await dshRes.json();
  assert.match(engine.calls[1].prompt, /\[DSH 工具桥说明/);
  assert.match(engine.calls[1].prompt, /DSH 自带技能目录/);
  assert.ok(!engine.calls[1].prompt.includes("Eta 工具桥"));
  assert.equal(dshBody.choices[0].finish_reason, "stop");
  assert.equal(dshBody.choices[0].message.tool_calls, undefined);
  assert.ok(!dshBody.choices[0].message.content.includes("eta-tool"));
  // 两端同账号也不同旁聊
  assert.notEqual(engine.calls[0].sessionId, engine.calls[1].sessionId);
});

test("tool_choice none 不注入不执行；未知客户端不注入", async () => {
  const engine = fakeEngine([
    { text: '摘要。\n```eta-tool\n{"tool":"alarm","args":{"action":"list"}}\n```' },
    { text: "好的。" },
  ]);
  const loader = await makeLoader(engine);
  const compactRes = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "none",
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "定个闹钟" },
      { role: "assistant", content: "定好了。" },
      { role: "user", content: "请仅根据以上对话历史生成上下文交接摘要，不要调用任何工具。" },
    ],
  });
  const compactBody = await compactRes.json();
  assert.ok(!engine.calls[0].prompt.includes("工具桥说明"));
  assert.equal(compactBody.choices[0].message.tool_calls, undefined);
  assert.ok(!compactBody.choices[0].message.content.includes("eta-tool"));

  const unknownRes = await post(loader, {
    model: "muse-spark", stream: false,
    tools: [fn("web_search", { query: {} }, ["query"])],
    messages: [{ role: "user", content: "改代码，读文件" }],
  });
  await unknownRes.json();
  assert.equal(engine.calls[1].prompt, "改代码，读文件");
});

test("Eta 流式：eta-tool 转 tool_calls 分片，围栏不上屏", async () => {
  const engine = fakeEngine([
    { text: '我来查。\n```eta-tool\n{"tool":"calendar","args":{"action":"list"}}\n```' },
  ]);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: true, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "明天有什么安排" },
    ],
  });
  const wire = await res.text();
  assert.match(wire, /"name":"calendar"/);
  assert.match(wire, /"finish_reason":"tool_calls"/);
  assert.ok(!wire.includes("eta-tool"));
});

test("Eta 标题请求本地拦截，不上游", async () => {
  const engine = fakeEngine([{ text: "不该被调" }]);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false,
    messages: [
      { role: "system", content: "你是对话标题生成器，负责总结标题。" },
      { role: "user", content: "<conversation_turn>\nUser: 明天七点叫我起床\nAssistant: 好的。\n</conversation_turn>" },
    ],
  });
  const body = await res.json();
  assert.equal(body.choices[0].message.content, "明天七点叫我起床");
  assert.equal(engine.calls.length, 0);
});

test("别人手机：系统标记定性、自然说法触发、旧配置 tool_call:false 保持", async () => {
  // 工具名与签名表对不上（别的版本），系统标记仍能定性
  const oddEta = declaredTools([fn("shell"), fn("file_read"), fn("calendar_event")]);
  assert.equal(detectClient(oddEta, [{ role: "system", content: ETA_SYSTEM }]), "eta");
  const oddDsh = declaredTools([fn("exec"), fn("open_file")]);
  assert.equal(detectClient(oddDsh, [{ role: "system", content: DSH_SYSTEM }]), "dsh");
  // 自然说法触发 DSH 工作模式
  for (const phrase of ["帮我修一下这个bug", "看看这个项目", "写个脚本",
    "这个文件有什么问题", "运行一下测试", "看看 Main.java", "读 /storage/emulated/0/a.txt"]) {
    assert.equal(isWorkIntent(phrase, "dsh"), true, phrase);
  }
  assert.equal(isWorkIntent("今天天气怎么样", "dsh"), false);
  // 旧版保存的模型条目 tool_call:false 不能覆盖新声明
  const plugin = await MuseAiPlugin({}, { engine: fakeEngine([]) });
  const cfg = { provider: { "muse-ai": { models: {
    "muse-spark": { tool_call: false, custom: 1 },
  } } } };
  await plugin.config(cfg);
  assert.equal(cfg.provider["muse-ai"].models["muse-spark"].tool_call, false);
  assert.equal(cfg.provider["muse-ai"].models["muse-spark"].custom, 1);
});

test("截图回归：优化这个插件 + tgz 附件触发 DSH 工作模式", async () => {
  const words = "优化这个插件\n[File: /root/.dsh/attachments/magpie-qwen2api-0.5.1.tgz]";
  assert.equal(isWorkIntent(words, "dsh"), true);
  const engine = fakeEngine([
    { text: '我先解压看。\n```dsh-tool\n{"tool":"bash","args":{"command":"tar -tzf /root/.dsh/attachments/magpie-qwen2api-0.5.1.tgz","description":"列压缩包内容"}}\n```' },
  ]);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: DSH_TOOLS,
    messages: [
      { role: "system", content: DSH_SYSTEM },
      { role: "user", content: words },
    ],
  });
  const body = await res.json();
  assert.match(engine.calls[0].prompt, /\[DSH 工具桥说明/);
  assert.match(engine.calls[0].prompt, /压缩包（tgz\/zip\/tar\.gz）先用 bash/);
  assert.equal(body.choices[0].finish_reason, "tool_calls");
  assert.equal(body.choices[0].message.tool_calls[0].function.name, "bash");
});

test("附件不在 .dsh 下也触发：各种路径与无路径附件", async () => {
  for (const words of [
    "看看这个\n[File: /storage/emulated/0/Download/magpie-0.5.1.tgz]",
    "看看这个\n附件：/sdcard/Download/a.zip",
    "看看这个\ncontent://com.android.providers.downloads.documents/document/123",
    "看看这个\nattachments/magpie-0.5.1.tgz",
    "看看这个\n[文件：magpie-0.5.1.tgz]",
  ]) assert.equal(isWorkIntent(words, "dsh"), true, words);
  // 结构化文件附件、没有任何路径文字：靠请求本身触发
  const engine = fakeEngine([{ text: "好，我来看。" }]);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: DSH_TOOLS,
    messages: [
      { role: "system", content: DSH_SYSTEM },
      { role: "user", content: [
        { type: "text", text: "看看这个" },
        { type: "input_file", filename: "magpie-0.5.1.tgz" },
      ] },
    ],
  });
  await res.json();
  assert.match(engine.calls[0].prompt, /\[文件：magpie-0\.5\.1\.tgz\]/);
  assert.match(engine.calls[0].prompt, /\[DSH 工具桥说明/);
});

test("Eta 长回合心跳：上游没完成先提交流，不让客户端超时", async () => {
  let release;
  const engine = {
    calls: [],
    chat(account, prompt, refs, onDelta, opts) {
      this.calls.push({ prompt, ...opts });
      return new Promise((resolve) => {
        release = () => resolve({
          text: "画好了。", media: [], mediaParts: [], mediaRefs: [],
          approvalsDenied: 0, sessionId: opts.sessionId,
        });
      });
    },
  };
  const plugin = await MuseAiPlugin({}, { engine, streamCommitMs: 30, streamHeartbeatMs: 30 });
  const loader = await plugin.auth.loader(async () => AUTH);
  const res = await post(loader, {
    model: "muse-spark", stream: true, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "画一只黑猫" },
    ],
  });
  // 响应头在上游完成前就回来了（旧行为：扣到全部完成）
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /chat\.completion\.chunk/);
  release();
  let wire = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    wire += new TextDecoder().decode(value);
  }
  assert.match(wire, /画好了/);
  assert.match(wire, /\[DONE\]/);
});

test("Eta 常规聊天纯原话：画图不注入，手机动作才注入", async () => {
  assert.equal(isWorkIntent("画一只喜鹊", "eta"), false);
  assert.equal(isWorkIntent("定个明天7点的闹钟", "eta"), true);
  assert.equal(isWorkIntent("打开微信", "eta"), true);
  const engine = fakeEngine([{ text: "画好了。" }, { text: "好的。" }]);
  const loader = await makeLoader(engine);
  const chat = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "画一只喜鹊" },
    ],
  });
  await chat.json();
  assert.ok(engine.calls[0].prompt.startsWith("画一只喜鹊"));
  const work = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "画一只喜鹊" },
      { role: "assistant", content: "画好了。" },
      { role: "user", content: "定个明天7点的闹钟" },
    ],
  });
  await work.json();
  assert.match(engine.calls[1].prompt, /\[Eta 工具桥说明/);
  assert.equal(engine.calls[1].sessionId, engine.calls[0].sessionId);
});

test("工具围栏回合不等媒体宽限（每轮白等20秒回归）", () => {
  const fence = '```eta-tool\n{"tool":"terminal","args":{"command":"unzip -l a.zip"}}\n```';
  assert.equal(chatTurnSettled({
    text: fence, inProgress: false, historyInProgress: false,
    turnCompleted: true, streamEnded: false, quietMs: 0,
    mediaCount: 0, mediaExpected: true, completedAgeMs: 0,
  }), true);
});

test("Eta 图片不内嵌 base64：正文干净，只走结构化附件", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const engine = fakeEngine([{
    text: "画好了。",
    media: [{ kind: "image", mime: "image/png", data: png, filename: "cat.png" }],
  }]);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: true, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "画一只黑猫" },
    ],
  });
  const wire = await res.text();
  assert.ok(!wire.includes("![图片](data:"), "正文不应内嵌 base64 图");
  assert.match(wire, /画好了/);
  assert.ok(!wire.includes("image_url"), "存图时不发结构化大附件");
  assert.match(wire, /"name":"terminal"/);
  assert.ok(!wire.includes('"images"'), "Eta 不发镜像副本");
});

test("Eta 声明 generate_image 时画图走工具桥", async () => {
  const tools = [...ETA_TOOLS, fn("generate_image", { prompt: {} }, ["prompt"], "生成图片")];
  const engine = fakeEngine([
    { text: '```eta-tool\n{"tool":"generate_image","args":{"prompt":"一只黑猫"}}\n```' },
  ]);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools, tool_choice: "auto",
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "画一只黑猫" },
    ],
  });
  const body = await res.json();
  assert.match(engine.calls[0].prompt, /必须调用 generate_image/);
  assert.equal(body.choices[0].message.tool_calls[0].function.name, "generate_image");
});

test("Eta 图片自动存手机并打开", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const engine = fakeEngine([{
    text: "画好了。",
    media: [{ kind: "image", mime: "image/png", data: png, filename: "cat.png" }],
  }]);
  const loader = await makeLoader(engine);
  const base = [
    { role: "system", content: ETA_SYSTEM },
    { role: "user", content: "画一只黑猫" },
  ];
  const res1 = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto", messages: base,
  });
  const body1 = await res1.json();
  const call = body1.choices[0].message.tool_calls[0];
  assert.equal(body1.choices[0].finish_reason, "tool_calls");
  assert.equal(call.function.name, "terminal");
  const args = JSON.parse(call.function.arguments);
  assert.match(args.command, /Download\/magpie'/); assert.match(args.command, /cat-\d+\.png/);
  assert.match(args.command, /base64 -d/);
  assert.match(args.command, /android\.intent\.action\.VIEW/);
  const res2 = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [...base,
      { role: "assistant", content: "", tool_calls: [call] },
      { role: "tool", tool_call_id: call.id, content: '{"ok":true}' },
    ],
  });
  const body2 = await res2.json();
  assert.match(body2.choices[0].message.content, /图片已存到手机/);
  assert.equal(engine.calls.length, 1);
});

test("指定云电脑原生能力时不走来源侧工具流", async () => {
  const engine = fakeEngine([
    { text: "好的，闹钟已定。\n【交付完成】" },
    { text: '```eta-tool\n{"tool":"terminal","args":{"command":"ls"}}\n```\n云端处理完成。\n【交付完成】' },
  ]);
  const loader = await makeLoader(engine);
  const base = [{ role: "system", content: ETA_SYSTEM }];
  await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [...base, { role: "user", content: "定个明天7点的闹钟" }],
  });
  assert.match(engine.calls[0].prompt, /Eta 工具桥说明/);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_TOOLS, tool_choice: "auto",
    messages: [...base,
      { role: "user", content: "定个明天7点的闹钟" },
      { role: "assistant", content: "好的，闹钟已定。" },
      { role: "user", content: "这个用你的原生能力在云电脑上做，不要用Eta工具" },
    ],
  });
  const body = await res.json();
  assert.ok(!engine.calls[1].prompt.includes("工具桥"), "云端轮不注入目录/提醒");
  assert.match(engine.calls[1].prompt, /原生能力在云电脑/);
  assert.equal(body.choices[0].message.tool_calls, undefined);
  assert.match(body.choices[0].message.content, /云端处理完成/);
  assert.ok(!body.choices[0].message.content.includes("eta-tool"));
});
