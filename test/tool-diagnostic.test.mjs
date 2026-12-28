// 离线测试：DSH 声明工具诊断脚注（v0.2.34，临时诊断）。
// 工具名只回显到本地回复脚注，绝不进上游原话。全部 mock。
// 运行：node --test test/ 或 bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import { declaredToolNames, declaredTools, toolDiagnosticNote } from "../lib/pure.mjs";
import { MuseAiPlugin } from "../index.mjs";

test("declaredToolNames 认 OpenAI/扁平/Anthropic 三种形状并去重", () => {
  const names = declaredToolNames([
    { type: "function", function: { name: "present_file", parameters: {} } },
    { name: "weather_card" },
    { name: "bash", input_schema: { type: "object" } },
    { type: "function", function: { name: "bash" } },
    { type: "function", function: {} },
    null,
    "junk",
  ]);
  assert.deepEqual(names, ["present_file", "weather_card", "bash"]);
  assert.deepEqual(declaredToolNames(undefined), []);
  assert.deepEqual(declaredToolNames("nope"), []);
});

test("脚注列全全部工具名（真机 83 个不截断）；无工具不加", () => {
  const many = Array.from({ length: 83 }, (_, i) => `tool_${i}`);
  const note = toolDiagnosticNote(many);
  assert.match(note, /DSH 声明工具 83 个/);
  assert.match(note, /tool_0/);
  assert.match(note, /tool_82/);
  assert.equal(toolDiagnosticNote([]), "");
});

test("候选工具追加参数摘要：只列参数名与必填标记", () => {
  const declared = declaredTools([
    { type: "function", function: { name: "present_file", parameters: {
      type: "object",
      properties: { path: { type: "string" }, title: { type: "string" } },
      required: ["path"],
    } } },
    { name: "weather_card", input_schema: {
      type: "object", properties: { city: {}, date: {} }, required: ["city"],
    } },
    { type: "function", function: { name: "bash", parameters: {
      type: "object", properties: { command: {} }, required: ["command"],
    } } },
    { name: "read_file", parameters: { properties: {}, required: [] } },
  ]);
  const note = toolDiagnosticNote(declared);
  assert.match(note, /DSH 声明工具 4 个：present_file、weather_card、bash、read_file/);
  assert.match(note, /候选工具参数（\*为必填）：present_file\[path\*,title\]、weather_card\[city\*,date\]、read_file\[无参数\]/);
  assert.ok(!note.includes("bash["));
  assert.ok(!note.includes("type"));
});

function fakeEngine() {
  const calls = [];
  return {
    calls,
    async chat(account, prompt, refs, onDelta, opts) {
      calls.push({ prompt, ...opts });
      onDelta?.("好。");
      return { text: "好。", media: [], mediaRefs: [], approvalsDenied: 0, sessionId: opts.sessionId };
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

test("带 tools 请求不再加诊断脚注，工具名不进上游原话", async () => {
  const engine = fakeEngine();
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark",
    stream: false,
    tools: [
      { type: "function", function: { name: "present_file", parameters: {} } },
      { type: "function", function: { name: "weather_card", parameters: {} } },
    ],
    messages: [{ role: "user", content: "画一只猫" }],
  });
  const body = await res.json();
  assert.ok(engine.calls[0].prompt.startsWith("画一只猫"));
  assert.ok(!engine.calls[0].prompt.includes("present_file"));
  assert.ok(!body.choices[0].message.content.includes("声明工具"));
});

test("无 tools 不加脚注；标题拦截本地回复不加", async () => {
  const engine = fakeEngine();
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark",
    stream: false,
    messages: [{ role: "user", content: "你好" }],
  });
  const body = await res.json();
  assert.ok(!body.choices[0].message.content.includes("声明工具"));

  const title = await post(loader, {
    model: "muse-spark",
    stream: false,
    tools: [{ type: "function", function: { name: "present_file" } }],
    messages: [{
      role: "user",
      content: 'Generate the session title from this JSON array of human messages: [{"seq":1,"text":"画一只猫"}]',
    }],
  });
  const titleBody = await title.json();
  assert.equal(titleBody.choices[0].message.content, "画一只猫");
  assert.equal(engine.calls.length, 1); // 标题请求没调上游
});
