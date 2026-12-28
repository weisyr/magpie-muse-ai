// 离线测试：v0.2.36 DSH 工具交付文件（write+present 状态机）
// + dsh-ui 规范片段提取诊断。全部 mock，上游只应被调一次。
// 运行：node --test test/ 或 bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import { dshUiSpecNote } from "../lib/pure.mjs";
import { MuseAiPlugin } from "../index.mjs";

const AUTH = {
  refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@example.com" }),
  accountId: "a@example.com",
};

const TOOLS = [
  { type: "function", function: { name: "write", parameters: {
    type: "object",
    properties: { file_path: {}, content: {} },
    required: ["file_path", "content"],
  } } },
  { type: "function", function: { name: "present", parameters: {
    type: "object", properties: { files: {} }, required: ["files"],
  } } },
];

function fileEngine(media) {
  const calls = [];
  return {
    calls,
    async chat(account, prompt, refs, onDelta, opts) {
      calls.push(prompt);
      onDelta?.("写好了。");
      return {
        text: "写好了。", media,
        mediaRefs: media.map((m) => ({ filename: m.filename })),
        mediaMissing: false, mediaFetchFailed: 0, approvalsDenied: 0,
        sessionId: opts.sessionId,
      };
    },
  };
}

async function makeLoader(engine) {
  const plugin = await MuseAiPlugin({}, { engine });
  return plugin.auth.loader(async () => AUTH);
}

const post = (loader, body) => loader.fetch("https://muse.ai/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const helloMedia = [{
  kind: "file", filename: "hello.txt", mime: "text/plain",
  data: Buffer.from("hello dsh\n"),
}];

test("write→present 状态机：tool 回合本地拦截，上游只调一次", async () => {
  const engine = fileEngine(helloMedia);
  const loader = await makeLoader(engine);
  const base = [
    { role: "system", content: "你是 DSH。dsh-ui 视图规范：输出 {\"v\":2,\"type\":\"stack\"} JSON。" },
    { role: "user", content: "写个 hello.txt 给我" },
  ];
  const res1 = await post(loader, {
    model: "muse-spark", stream: false, tools: TOOLS, messages: base,
  });
  const body1 = await res1.json();
  const choice1 = body1.choices[0];
  assert.equal(choice1.finish_reason, "tool_calls");
  const writeCall = choice1.message.tool_calls[0];
  assert.equal(writeCall.function.name, "write");
  const writeArgs = JSON.parse(writeCall.function.arguments);
  assert.equal(writeArgs.file_path, "muse-deliver/hello.txt");
  assert.equal(writeArgs.content, "hello dsh\n");
  assert.ok(!choice1.message.content.includes("诊断"));
  assert.ok(!choice1.message.content.includes("规范片段"));
  assert.equal(engine.calls.length, 1);
  assert.ok(engine.calls[0].startsWith("写个 hello.txt 给我")); // 干活触发词注入工具桥说明

  const withWrite = [...base,
    { role: "assistant", content: choice1.message.content, tool_calls: [writeCall] },
    { role: "tool", tool_call_id: writeCall.id, content: "written ok" },
  ];
  const res2 = await post(loader, {
    model: "muse-spark", stream: false, tools: TOOLS, messages: withWrite,
  });
  const body2 = await res2.json();
  const choice2 = body2.choices[0];
  assert.equal(choice2.finish_reason, "tool_calls");
  const presentCall = choice2.message.tool_calls[0];
  assert.equal(presentCall.function.name, "present");
  assert.deepEqual(JSON.parse(presentCall.function.arguments),
    { files: ["muse-deliver/hello.txt"] });
  assert.equal(engine.calls.length, 1);

  // 同一 tool 结果重试：回放同一 present 调用，不重复推进
  const res2b = await post(loader, {
    model: "muse-spark", stream: false, tools: TOOLS, messages: withWrite,
  });
  const body2b = await res2b.json();
  assert.equal(body2b.choices[0].message.tool_calls[0].id, presentCall.id);
  assert.equal(engine.calls.length, 1);

  const withPresent = [...withWrite,
    { role: "assistant", content: "", tool_calls: [presentCall] },
    { role: "tool", tool_call_id: presentCall.id, content: "presented" },
  ];
  const res3 = await post(loader, {
    model: "muse-spark", stream: false, tools: TOOLS, messages: withPresent,
  });
  const body3 = await res3.json();
  assert.equal(body3.choices[0].finish_reason, "stop");
  assert.ok(!body3.choices[0].message.content.includes("诊断"));
  assert.equal(engine.calls.length, 1);
});

test("write 失败降级正文内嵌，不再发 present", async () => {
  const engine = fileEngine(helloMedia);
  const loader = await makeLoader(engine);
  const base = [{ role: "user", content: "写个 hello.txt 给我" }];
  const res1 = await post(loader, {
    model: "muse-spark", stream: false, tools: TOOLS, messages: base,
  });
  const writeCall = (await res1.json()).choices[0].message.tool_calls[0];
  const res2 = await post(loader, {
    model: "muse-spark", stream: false, tools: TOOLS,
    messages: [...base,
      { role: "assistant", content: "", tool_calls: [writeCall] },
      { role: "tool", tool_call_id: writeCall.id, content: "error: permission denied" },
    ],
  });
  const body2 = await res2.json();
  assert.equal(body2.choices[0].finish_reason, "stop");
  assert.ok(!body2.choices[0].message.tool_calls);
  assert.match(body2.choices[0].message.content, /hello dsh/);
  assert.match(body2.choices[0].message.content, /工具交付失败，已降级/);
  assert.equal(engine.calls.length, 1);
});

test("无 present/write 工具走旧路：正文代码块，无 tool_calls", async () => {
  const engine = fileEngine(helloMedia);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false,
    messages: [{ role: "user", content: "写个 hello.txt 给我" }],
  });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.ok(!body.choices[0].message.tool_calls);
  assert.match(body.choices[0].message.content, /hello dsh/);
});

test("视频二进制走 write base64；流式形状 finish=tool_calls", async () => {
  const media = [{
    kind: "video", filename: "clip.mp4", mime: "video/mp4",
    data: Buffer.from([0, 1, 2, 3, 250, 251, 252]),
  }];
  const engine = fileEngine(media);
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: true, tools: TOOLS,
    messages: [{ role: "user", content: "生成一段视频" }],
  });
  const text = await res.text();
  assert.match(text, /"name":"write"/);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /muse-deliver\/clip\.mp4/);
});

test("dsh-ui 片段提取：system/工具 description/找不到", () => {
  const fromSystem = dshUiSpecNote(
    [{ role: "system", content: "前文。dsh-ui 视图：{\"v\":2,\"type\":\"stack\",\"title\":\"…\"} 后文。" }],
    [],
  );
  assert.match(fromSystem, /规范片段·来源 system/);
  assert.match(fromSystem, /"type":"stack"/);

  const fromTool = dshUiSpecNote([], [
    { type: "function", function: { name: "present",
      description: "呈现文件。另见 dsh-ui 视图协议说明。", parameters: {} } },
  ]);
  assert.match(fromTool, /来源 工具 present description/);

  const none = dshUiSpecNote(
    [{ role: "system", content: "没有视图规范。" }],
    [{ name: "bash", description: "跑命令" }],
  );
  assert.match(none, /未在系统提示\/工具描述中找到 dsh-ui 规范/);
});
