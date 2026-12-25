// 离线测试：v0.2.28 真机回归。DSH 发「画一直黑猫」，上游旁聊里
// 有两条相同「画好了，一只黑猫。」+ 生成图片，但 DSH 只收到文字、
// 没有图片也没有失败说明；DSH 标题生成请求被当原话发上游建旁聊。
// 全部 mock，不访问网络。运行：node --test test/ 或 bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  Engine, timing, extractMedia, collectAssistantMessages,
  chatTurnSettled, mediaExpected, promptExpectsMedia,
} from "../lib/engine.mjs";
import { localAuxReply } from "../lib/pure.mjs";
import { MuseAiPlugin } from "../index.mjs";

const userEv = { event_name: "message.user", message_id: "u1", payload: { text: "画一直黑猫" } };
const commentaryEv = {
  event_name: "message.assistant", message_id: "a1",
  payload: {
    text: "画好了，一只黑猫。", status: "completed",
    recipient: "commentary", metadata: { message_kind: "commentary" },
  },
};
const finalEv = {
  event_name: "message.assistant", message_id: "a2",
  payload: { text: "画好了，一只黑猫。", status: "completed" },
};
const turnDoneEv = { event_name: "turn.completed", payload: {} };
// Native-tool attachment shape v0.2.27 never walked: on the assistant
// payload, url without a media extension.
const imageEv = {
  event_name: "message.assistant", message_id: "a3",
  payload: {
    text: "", status: "completed",
    attachments: [{ type: "image", mime_type: "image/png", url: "https://cdn.example/media/abc123" }],
  },
};

test("天气/widget 回合不误报媒体；真媒体信号仍报", () => {
  // 真机 0.2.34：长沙天气回合上游用了搜索/天气工具 + widget 呈现，
  // final 只有文字，却被报 mediaMissing 并白等宽限。
  const weatherEvents = [
    { event_name: "tool.call", payload: { name: "web_search", query: "长沙明天天气" } },
    { event_name: "delta.presentation", payload: { widget: { kind: "weather", city: "长沙", temp: 11 } } },
    { event_name: "message.assistant", message_id: "w1",
      payload: { text: "明天长沙晴天，最高 11°C。", status: "completed" } },
  ];
  assert.equal(mediaExpected(weatherEvents, "明天长沙晴天，最高 11°C。"), false);
  // 泛型工具/呈现事件带真产物引用时仍是媒体信号。
  assert.equal(mediaExpected([
    { event_name: "tool.call", payload: { name: "generate_image", prompt: "黑猫" } },
  ], "好。"), true);
  assert.equal(mediaExpected([
    { event_name: "delta.presentation", payload: { url: "https://cdn.example/cat.webp" } },
  ], "好。"), true);
  assert.equal(mediaExpected([commentaryEv, finalEv], "画好了，一只黑猫。"), true);
});

test("extractMedia 认原生附件/工具产物形状，不认普通链接和用户上传", () => {
  assert.deepEqual(
    extractMedia([commentaryEv, finalEv, imageEv]).map((m) => [m.kind, m.url]),
    [["image", "https://cdn.example/media/abc123"]],
  );
  const toolEv = {
    event_name: "tool.result",
    payload: { artifacts: [{ kind: "image", path: "workspace/cat.png" }] },
  };
  assert.equal(extractMedia([toolEv])[0].path, "workspace/cat.png");
  const idOnly = {
    event_name: "message.assistant",
    payload: { attachments: [{ type: "image", mime: "image/jpeg", file_id: "f9", filename: "cat.jpg" }] },
  };
  assert.equal(extractMedia([idOnly])[0].id, "attachment:f9");
  const plain = {
    event_name: "message.assistant",
    payload: { text: "看这个 https://example.com/page", url: "https://example.com/page" },
  };
  assert.deepEqual(extractMedia([plain]), []);
  const upload = {
    event_name: "message.user",
    payload: { attachments: [{ type: "image", url: "https://cdn.example/up.png" }] },
  };
  assert.deepEqual(extractMedia([upload]), []);
});

test("commentary 与 final 同文只显示一条", () => {
  const collected = collectAssistantMessages([commentaryEv, finalEv, turnDoneEv]);
  assert.equal(collected.text, "画好了，一只黑猫。");
  const distinct = collectAssistantMessages([
    { event_name: "message.assistant", message_id: "a1", payload: { text: "好，给你画。", status: "completed" } },
    finalEv, turnDoneEv,
  ]);
  assert.equal(distinct.text, "好，给你画。\n\n画好了，一只黑猫。");
});

test("媒体回合 turn.completed 后无产物不立即结束，普通问答立即结束", () => {
  const base = {
    inProgress: false, historyInProgress: false, turnCompleted: true,
    streamEnded: false, quietMs: 0, mediaCount: 0,
  };
  assert.equal(mediaExpected([commentaryEv, finalEv], "画好了，一只黑猫。"), true);
  assert.equal(chatTurnSettled({
    ...base, text: "画好了，一只黑猫。", mediaExpected: true, completedAgeMs: 100,
  }), false);
  assert.equal(chatTurnSettled({
    ...base, text: "画好了，一只黑猫。", mediaExpected: true,
    completedAgeMs: timing.chatMediaGraceMs,
  }), true);
  assert.equal(chatTurnSettled({
    ...base, text: "我是 Muse。", mediaExpected: false, completedAgeMs: 0,
  }), true);
});

test("承诺句算媒体信号：流停也不在 0.8 秒结束（真机 0.2.38）", () => {
  const promise = "好，给你画两张喜鹊和黑猫玩耍的图。";
  assert.equal(mediaExpected([], promise), true);
  assert.equal(chatTurnSettled({
    text: promise, inProgress: false, historyInProgress: false,
    turnCompleted: false, streamEnded: true, quietMs: 800,
    mediaCount: 0, mediaExpected: true, completedAgeMs: 0,
  }), false);
  assert.equal(mediaExpected([], "好的，我来帮你生成一张图。"), true);
  assert.equal(mediaExpected([], "明天长沙晴天，最高 11°C。"), false);
});

test("用户原话算媒体信号：画两张图回合等产物（真机 0.2.39）", () => {
  assert.equal(promptExpectsMedia("画两张图，一只喜鹊和一只黑猫在玩耍"), true);
  assert.equal(promptExpectsMedia("生成一段视频"), true);
  assert.equal(promptExpectsMedia("长沙明天天气"), false);
  // final 文本无承诺词、turn.completed 刚到、无产物：不结束
  assert.equal(chatTurnSettled({
    text: "画两张，喜鹊和黑猫玩耍的。", inProgress: false,
    historyInProgress: false, turnCompleted: true, streamEnded: false,
    quietMs: 0, mediaCount: 0, mediaExpected: true, completedAgeMs: 100,
  }), false);
});

// 真机形状全链路：commentary → final completed + turn.completed
// （图片还没挂上）→ 图片附件随后出现。插件必须等到图片。
test("_followThread 等迟到的图片附件，不提前文字结束", async () => {
  const saved = { ...timing };
  Object.assign(timing, { textSettleMs: 40, chatMediaGraceMs: 2_000, pollIntervalMs: 10 });
  try {
    const snapshots = [
      [userEv, commentaryEv],
      [userEv, commentaryEv, finalEv, turnDoneEv],
      [userEv, commentaryEv, finalEv, turnDoneEv],
      [userEv, commentaryEv, finalEv, imageEv, turnDoneEv],
    ];
    let polls = 0;
    const conn = {
      alive: () => true,
      async do() {
        const events = snapshots[Math.min(polls++, snapshots.length - 1)];
        return {
          status: 200, headers: {},
          body: new TextEncoder().encode(JSON.stringify({ chat_events: events })),
        };
      },
    };
    const eng = new Engine({ approvalPolicy: "off" });
    const deltas = [];
    const res = await eng._followThread(
      conn, "s1", "u1", "画一直黑猫", "", (d) => deltas.push(d), null, {},
    );
    eng.close();
    assert.equal(res.text, "画好了，一只黑猫。");
    assert.equal(res.media.length, 1);
    assert.equal(res.media[0].url, "https://cdn.example/media/abc123");
    assert.equal(res.mediaMissing, false);
    assert.ok(polls >= 4, `应在图片出现前继续轮询，实际 polls=${polls}`);
    assert.equal(deltas.join(""), "画好了，一只黑猫。");
  } finally {
    Object.assign(timing, saved);
  }
});

// 宽限到期仍无产物：mediaMissing 标记，回复带如实说明，不静默。
test("媒体迟迟不出现时回复带未取到说明；下载失败同样说明", async () => {
  const replies = [
    { text: "画好了，一只黑猫。", mediaMissing: true },
    {
      text: "画好了，一只黑猫。",
      mediaRefs: [{ kind: "image", id: "attachment:f9" }],
      mediaFetchFailed: 1,
    },
  ];
  let calls = 0;
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      const reply = replies[calls++];
      onDelta?.(reply.text);
      return { media: [], mediaRefs: [], approvalsDenied: 0, ...reply, sessionId: opts.sessionId };
    },
  };
  const plugin = await MuseAiPlugin({}, { engine });
  const loader = await plugin.auth.loader(async () => ({
    refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@example.com" }),
    accountId: "a@example.com",
  }));
  const post = (content) => loader.fetch("https://muse.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "muse-spark", stream: false,
      messages: [{ role: "user", content }],
    }),
  });
  const body1 = await (await post("画一直黑猫")).json();
  assert.match(body1.choices[0].message.content, /没能从对话记录里取到产物/);
  assert.match(body1.choices[0].message.content, /Muse app 的对应旁聊/);
  const body2 = await (await post("再画一只")).json();
  assert.match(body2.choices[0].message.content, /未内嵌|取回失败/);
});

test("图已交付时孪生引用取回失败不再提示（真机 0.2.40）", async () => {
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      onDelta?.("画好了，两张。");
      return {
        text: "画好了，两张。",
        media: [
          { kind: "image", mime: "image/webp", url: "https://cdn.example/a.webp", data: new Uint8Array(10) },
          { kind: "image", mime: "image/webp", url: "https://cdn.example/b.webp", data: new Uint8Array(10) },
        ],
        mediaRefs: [{ kind: "image" }, { kind: "image" }, { kind: "image" }],
        mediaMissing: false, mediaFetchFailed: 1,
        mediaFetchFailedKinds: ["image"],
        approvalsDenied: 0, sessionId: opts.sessionId,
      };
    },
  };
  const plugin = await MuseAiPlugin({}, { engine });
  const loader = await plugin.auth.loader(async () => ({
    refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@example.com" }),
    accountId: "a@example.com",
  }));
  const res = await loader.fetch("https://muse.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "muse-spark", stream: false,
      messages: [{ role: "user", content: "画两张图" }],
    }),
  });
  const body = await res.json();
  const content = body.choices[0].message.content;
  const text = Array.isArray(content)
    ? content.filter((c) => c.type === "text").map((c) => c.text).join("")
    : content;
  assert.ok(!text.includes("取回失败"), text);
});

test("DSH 标题请求本地返回，不调上游；正常原话不误拦", async () => {
  const titleReq = 'Generate the session title from this JSON array of human messages: [{"seq":8,"text":"画一直黑猫"}]';
  assert.deepEqual(
    localAuxReply([{ role: "user", content: titleReq }]),
    { kind: "title", text: "画一直黑猫" },
  );
  assert.equal(localAuxReply([{ role: "user", content: "画一直黑猫" }]), null);
  assert.equal(localAuxReply([{
    role: "user",
    content: "Generate the session title from this JSON array of human messages: 不是JSON",
  }]), null);
  assert.equal(localAuxReply([{
    role: "user",
    content: '帮我翻译：Generate the session title from this JSON array of human messages: [{"text":"x"}]',
  }]), null);

  let upstreamCalls = 0;
  const engine = {
    async chat() { upstreamCalls++; return { text: "不该被调用", media: [], mediaRefs: [] }; },
  };
  const plugin = await MuseAiPlugin({}, { engine });
  const loader = await plugin.auth.loader(async () => ({
    refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@example.com" }),
    accountId: "a@example.com",
  }));
  for (const stream of [false, true]) {
    const res = await loader.fetch("https://muse.ai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark", stream,
        messages: [
          { role: "system", content: "DSH 系统提示……" },
          { role: "user", content: titleReq },
        ],
      }),
    });
    const wire = await res.text();
    assert.match(wire, /画一直黑猫/);
    assert.ok(!wire.includes("tool_calls"));
  }
  assert.equal(upstreamCalls, 0);
});
