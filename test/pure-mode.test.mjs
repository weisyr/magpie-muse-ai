// 离线测试：纯原话模式（v0.2.27）。只发用户原话、旁聊复用、
// 上游状态判结束。全部 mock，不访问网络。
// 运行：node --test test/ 或 bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import { extractPureTurn, stripInjectedText } from "../lib/pure.mjs";
import { chatTurnSettled, mediaHistoryInProgress } from "../lib/engine.mjs";
import { MuseAiPlugin } from "../index.mjs";

const INJECTION = `<system-reminder>
<available_skills>
- \`some-skill\`: 一大段技能说明……
</available_skills>
环境提醒一大段……
</system-reminder>`;

test("带技能目录/system-reminder 的 DSH 样本只剩原话", () => {
  const turn = extractPureTurn([
    { role: "system", content: "你是 DSH 助手，工具目录一大段……" },
    { role: "user", content: `帮我画一只黑猫\n${INJECTION}` },
  ]);
  assert.equal(turn.prompt, "帮我画一只黑猫");
  assert.equal(turn.isFirstTurn, true);
  assert.equal(turn.lookupKey, null);
});

test("注入拼在原话前面同样剥掉，纯原话不变", () => {
  assert.equal(stripInjectedText(`${INJECTION}\n你是什么模型`), "你是什么模型");
  assert.equal(stripInjectedText("你是什么模型"), "你是什么模型");
  assert.equal(stripInjectedText("a < b 且 c > d"), "a < b 且 c > d");
  assert.equal(stripInjectedText("画只猫\n<system-reminder>没闭合的注入"), "画只猫");
});

test("带图附件保留，文字只剩原话", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const turn = extractPureTurn([
    {
      role: "user",
      content: [
        { type: "text", text: `照这张图画\n${INJECTION}` },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      ],
    },
  ]);
  assert.equal(turn.prompt, "照这张图画");
  assert.equal(turn.refs.length, 1);
  assert.equal(turn.refs[0].mime, "image/png");
});

test("指纹：第二轮能对上第一轮登记，编辑/新对话对不上", () => {
  const t1 = extractPureTurn([{ role: "user", content: "帮我画一只黑猫" }]);
  const registered = t1.registerKey("好，给你画一只黑猫。\n\n画好了，一只黑猫。");
  const t2 = extractPureTurn([
    { role: "user", content: "帮我画一只黑猫" },
    { role: "assistant", content: "好，给你画一只黑猫。\n\n画好了，一只黑猫。\n\n![图片](data:image/png;base64,AAAA)" },
    { role: "user", content: "再画一只白的" },
  ]);
  assert.equal(t2.lookupKey, registered);
  assert.equal(t2.prompt, "再画一只白的");
  const edited = extractPureTurn([
    { role: "user", content: "帮我画一只白猫" },
    { role: "assistant", content: "好，给你画一只黑猫。\n\n画好了，一只黑猫。" },
    { role: "user", content: "再画一只白的" },
  ]);
  assert.notEqual(edited.lookupKey, registered);
});

test("别名钥匙：DSH 历史回复文本变样也能对上原旁聊", () => {
  const t1 = extractPureTurn([{ role: "user", content: "帮我画一只黑猫" }]);
  const registered = t1.registerKeys("画好了，一只黑猫。");
  // DSH 历史里回复被合并 commentary / 截断，全指纹对不上
  const t2 = extractPureTurn([
    { role: "user", content: "帮我画一只黑猫" },
    { role: "assistant", content: "好，给你画。画好了，一只黑猫。(图片)" },
    { role: "user", content: "再画一只白的" },
  ]);
  assert.ok(!registered.includes(t2.lookupKeys[0]));
  assert.ok(t2.lookupKeys.some((k) => registered.includes(k)));
});

test("别名钥匙：首轮不登记查找钥匙，新对话不继承", () => {
  const t = extractPureTurn([{ role: "user", content: "你好" }]);
  assert.deepEqual(t.lookupKeys, []);
});

// 真机回归样本：commentary「好，给你画一只黑猫。」status=completed
// 出现在媒体之前，不能误判结束；等到媒体完成+turn.completed 才结束。
test("commentary 承诺句不结束回合，等媒体与 turn.completed", () => {
  const working = [
    { event_name: "tool.call", payload: { status: "in_progress", id: "img1" } },
    {
      event_name: "message.assistant",
      payload: {
        text: "好，给你画一只黑猫。",
        status: "completed",
        recipient: "commentary",
        metadata: { message_kind: "commentary" },
      },
    },
  ];
  assert.equal(mediaHistoryInProgress(working), true);
  assert.equal(chatTurnSettled({
    text: "好，给你画一只黑猫。",
    inProgress: false,
    historyInProgress: mediaHistoryInProgress(working),
    turnCompleted: false,
    streamEnded: false,
    quietMs: 60_000,
  }), false);
  // turn.completed 但媒体还没落稳，也不结束
  assert.equal(chatTurnSettled({
    text: "画好了，一只黑猫。",
    inProgress: false, historyInProgress: false,
    turnCompleted: true, streamEnded: false, quietMs: 0,
    mediaCount: 1, mediaStableMs: 100,
  }), false);
  assert.equal(chatTurnSettled({
    text: "画好了，一只黑猫。",
    inProgress: false, historyInProgress: false,
    turnCompleted: true, streamEnded: false, quietMs: 0,
    mediaCount: 1, mediaStableMs: 5_000,
  }), true);
});

test("普通问答一轮结束（turn.completed 即结束）", () => {
  assert.equal(chatTurnSettled({
    text: "我是 Muse，由 Meta 的 Muse Spark 1.3 模型驱动。",
    inProgress: false, historyInProgress: false,
    turnCompleted: true, streamEnded: false, quietMs: 0,
  }), true);
});

// ---- 假引擎全链路 ----

function fakeEngine(replies) {
  const calls = [];
  return {
    calls,
    async chat(account, prompt, refs, onDelta, opts) {
      calls.push({ accountId: account.id, prompt, refs, ...opts });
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
  const loader = await plugin.auth.loader(async () => AUTH);
  return { plugin, loader };
}

const post = (loader, body) => loader.fetch("https://muse.ai/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("全链路：只发原话、不返回 tool_calls、finish 恒 stop、旁聊复用", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const engine = fakeEngine([
    {
      text: "好，给你画一只黑猫。\n\n画好了，一只黑猫。",
      pieces: ["好，给你画一只黑猫。", "\n\n画好了，一只黑猫。"],
      media: [{ kind: "image", mime: "image/png", data: png, filename: "cat.png" }],
      mediaRefs: [{ kind: "image", id: "cat.png" }],
    },
    { text: "白的也画好了。" },
    { text: "我是 Muse。" },
  ]);
  const { plugin, loader } = await makeLoader(engine);

  const cfg = {};
  await plugin.config(cfg);
  assert.equal(cfg.provider["muse-ai"].models["muse-spark"].tool_call, false);

  const res1 = await post(loader, {
    model: "muse-spark",
    stream: false,
    tools: [{ type: "function", function: { name: "bash", parameters: {} } }],
    messages: [
      { role: "system", content: "DSH 系统提示+工具目录……" },
      { role: "user", content: `帮我画一只黑猫\n${INJECTION}` },
    ],
  });
  const body1 = await res1.json();
  assert.ok(engine.calls[0].prompt.startsWith("帮我画一只黑猫"));
  assert.equal(engine.calls[0].keepSideChat, true);
  assert.equal(body1.choices[0].finish_reason, "stop");
  assert.equal(body1.choices[0].message.tool_calls, undefined);
  // v0.2.31: path-only media inlines as base64 markdown after the
  // loop-guard self-check; the structured part rides along too.
  const parts1 = body1.choices[0].message.content;
  assert.equal(parts1[0].type, "text");
  assert.match(parts1[0].text, /画好了/);
  assert.match(parts1[0].text, /!\[图片\]\(data:image\/png;base64,/);
  assert.equal(parts1[1].type, "image_url");
  assert.match(parts1[1].image_url.url, /^data:image\/png;base64,/);

  // 第二轮：同一对话复用同一旁聊
  const res2 = await post(loader, {
    model: "muse-spark",
    stream: false,
    messages: [
      { role: "system", content: "DSH 系统提示……" },
      { role: "user", content: "帮我画一只黑猫" },
      { role: "assistant", content: body1.choices[0].message.content },
      { role: "user", content: `再画一只白的\n${INJECTION}` },
    ],
  });
  await res2.json();
  assert.ok(engine.calls[1].prompt.startsWith("再画一只白的"));
  assert.equal(engine.calls[1].sessionId, engine.calls[0].sessionId);

  // 新对话哪怕首句相同也新开旁聊
  // (An identical first sentence within the retry window is served
  // from the turn cache instead — see test/retry-dedupe.test.mjs.)
  const res3 = await post(loader, {
    model: "muse-spark",
    stream: false,
    messages: [{ role: "user", content: "你是什么模型" }],
  });
  await res3.json();
  assert.notEqual(engine.calls[2].sessionId, engine.calls[0].sessionId);
});

test("流式：commentary 先到、最终答复后到，只结束一次", async () => {
  const engine = fakeEngine([{
    text: "好，给你画一只黑猫。\n\n画好了，一只黑猫。",
    pieces: ["好，给你画一只黑猫。", "\n\n画好了，一只黑猫。"],
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark",
    stream: true,
    messages: [{ role: "user", content: "帮我画一只黑猫" }],
  });
  const wire = await res.text();
  assert.match(wire, /好，给你画一只黑猫/);
  assert.match(wire, /画好了/);
  assert.equal((wire.match(/"finish_reason":"stop"/g) || []).length, 1);
  assert.ok(!wire.includes("tool_calls"));
  assert.ok(wire.includes("[DONE]"));
});

test("重启持久化：绑定存凭据包，新实例复用原旁聊", async () => {
  const sessions = [];
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      sessions.push(opts.sessionId);
      const text = prompt.includes("黑猫") ? "画好了，一只黑猫。" : "画好了，白的。";
      onDelta?.(text);
      return { text, media: [], mediaRefs: [], mediaMissing: false, mediaFetchFailed: 0, approvalsDenied: 0, sessionId: opts.sessionId };
    },
  };
  let savedBody = null;
  const client = { auth: { async set({ body }) { savedBody = body; } } };
  const baseRefresh = JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@example.com" });
  const makeLoader = async (refresh) => {
    const plugin = await MuseAiPlugin({ client }, { engine });
    return plugin.auth.loader(async () => ({ refresh, accountId: "a@example.com" }));
  };
  const post = (loader, messages) => loader.fetch("https://muse.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "muse-spark", stream: false, messages }),
  });
  const loader1 = await makeLoader(baseRefresh);
  await (await post(loader1, [{ role: "user", content: "帮我画一只黑猫" }])).json();
  await new Promise((r) => setTimeout(r, 700)); // persist debounce
  assert.ok(savedBody?.refresh, "绑定已写回凭据包");
  assert.ok(JSON.parse(savedBody.refresh).chats, "凭据包含 chats");
  // Simulate restart: fresh plugin instance, only the saved credential.
  const loader2 = await makeLoader(savedBody.refresh);
  await (await post(loader2, [
    { role: "user", content: "帮我画一只黑猫" },
    { role: "assistant", content: "画好了，一只黑猫。" },
    { role: "user", content: "再画一只白的" },
  ])).json();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1], sessions[0]);
});
