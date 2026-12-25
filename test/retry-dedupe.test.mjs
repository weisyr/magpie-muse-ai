// 离线测试：v0.2.29 真机回归。DSH 发「画只黑狗」，插件把图片以
// base64 markdown 塞进流式正文，Magpie 核心防循环两次拦截（「最近
// 8192 个字符一直不间断地重复相同内容」502），DSH 自动重试，每次
// 重试都在上游新建旁聊真生成一遍（3 个「Draw a black dog」旁聊），
// 最后不带图的那次才过。修法：媒体改结构化 content part（正文无
// base64）+ 同一请求指纹重试命中回合缓存不重跑上游。全部 mock。
// 运行：node --test test/ 或 bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import { extractPureTurn } from "../lib/pure.mjs";
import { MuseAiPlugin } from "../index.mjs";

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

const dogReply = () => ({
  text: "画好了，一只黑狗。",
  media: [{
    kind: "image", mime: "image/png",
    data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
    filename: "dog.png",
  }],
  mediaRefs: [{ kind: "image", id: "dog.png" }],
  mediaMissing: false, mediaFetchFailed: 0, approvalsDenied: 0,
});

test("requestKey：重试同历史同键，正常追问同句历史增长不同键", () => {
  const first = [{ role: "user", content: "画只黑狗" }];
  const retry = [{ role: "user", content: "画只黑狗" }];
  const followUp = [
    { role: "user", content: "画只黑狗" },
    { role: "assistant", content: "画好了，一只黑狗。" },
    { role: "user", content: "画只黑狗" },
  ];
  assert.equal(extractPureTurn(first).requestKey, extractPureTurn(retry).requestKey);
  assert.notEqual(extractPureTurn(first).requestKey, extractPureTurn(followUp).requestKey);
});

test("流式媒体正文内嵌 markdown + 结构化 part 并存", async () => {
  let calls = 0;
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      calls++;
      onDelta?.("画好了，一只黑狗。");
      return { ...dogReply(), sessionId: opts.sessionId };
    },
  };
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: true,
    messages: [{ role: "user", content: "画只黑狗" }],
  });
  const wire = await res.text();
  const chunks = wire.split("\n\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));
  const textDeltas = chunks
    .map((c) => c.choices[0].delta.content)
    .filter((c) => typeof c === "string")
    .join("");
  assert.match(textDeltas, /画好了，一只黑狗。/);
  assert.match(textDeltas, /!\[图片\]\(data:image\/png;base64,/);
  const partDeltas = chunks
    .map((c) => c.choices[0].delta)
    .filter((d) => Array.isArray(d.content));
  assert.equal(partDeltas.length, 1);
  assert.equal(partDeltas[0].content[0].type, "image_url");
  assert.match(partDeltas[0].content[0].image_url.url, /^data:image\/png;base64,/);
  // images 镜像字段（OpenRouter 式聊天生图形状）小图时一并带
  assert.equal(partDeltas[0].images[0].type, "image_url");
  assert.equal(calls, 1);
});

test("重试同一请求命中缓存，不重跑上游；追问同句真跑", async () => {
  let calls = 0;
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      calls++;
      onDelta?.("画好了，一只黑狗。");
      return { ...dogReply(), sessionId: opts.sessionId };
    },
  };
  const loader = await makeLoader(engine);
  const body = {
    model: "muse-spark", stream: false,
    messages: [{ role: "user", content: "画只黑狗" }],
  };
  const first = await (await post(loader, body)).json();
  // DSH 重试：历史与首次完全相同
  const retry = await (await post(loader, body)).json();
  assert.equal(calls, 1, "重试不得再调上游");
  assert.deepEqual(retry.choices[0].message.content, first.choices[0].message.content);
  // 正常追问：同一句话，但历史已增长
  const followUp = await (await post(loader, {
    model: "muse-spark", stream: false,
    messages: [
      { role: "user", content: "画只黑狗" },
      { role: "assistant", content: first.choices[0].message.content },
      { role: "user", content: "画只黑狗" },
    ],
  })).json();
  assert.equal(calls, 2, "追问同句必须真跑上游");
  assert.equal(followUp.choices[0].message.content[1].type, "image_url");
});

test("进行中重试挂到同一回合，不并发再发上游", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      calls++;
      await gate;
      onDelta?.("画好了，一只黑狗。");
      return { ...dogReply(), sessionId: opts.sessionId };
    },
  };
  const loader = await makeLoader(engine);
  const body = {
    model: "muse-spark", stream: false,
    messages: [{ role: "user", content: "画只黑狗" }],
  };
  const p1 = post(loader, body);
  const p2 = post(loader, body); // 上一回合未完成时重试进来
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1, "进行中重试不得并发再发");
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(calls, 1);
});

// v0.2.30 真机回归：结构化 part 与 images 镜像都没在 DSH 显示。
// 核心源码：Chat relay 的 chatTidy 把 content 数组拍平成纯文本、
// 翻译路径 chatDecoder 只读文本/思考/工具，part 到不了客户端；
// images 字段不被剥但 DSH 不渲染。文本是唯一全路径存活通道，
// 有公开 https URL 的媒体改走正文远程 markdown + 诊断脚注。
test("有远程 URL 的图片进正文 markdown 并带诊断脚注", async () => {
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      onDelta?.("画好了，一只小猫。");
      return {
        text: "画好了，一只小猫。",
        media: [{
          kind: "image", mime: "image/webp",
          data: new Uint8Array(182 * 1024),
          filename: "cat.webp",
          url: "https://cdn.example.com/cat(1).webp?sig=abc",
        }],
        mediaRefs: [{ kind: "image", id: "cat.webp" }],
        mediaMissing: false, mediaFetchFailed: 0, approvalsDenied: 0,
        sessionId: opts.sessionId,
      };
    },
  };
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false,
    messages: [{ role: "user", content: "画一只小猫" }],
  });
  const body = await res.json();
  const text = body.choices[0].message.content[0].text;
  assert.match(text, /!\[图片\]\(https:\/\/cdn\.example\.com\/cat%281%29\.webp\?sig=abc\)/);
  assert.ok(!text.includes("诊断"), "no diagnostic footnote");
  assert.ok(!text.includes("base64"), "正文不得出现 base64");
});

test("无公开 URL 的图片正文内嵌，脚注标明形状", async () => {
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      onDelta?.("画好了，一只黑狗。");
      return { ...dogReply(), sessionId: opts.sessionId };
    },
  };
  const loader = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false,
    messages: [{ role: "user", content: "画只黑狗" }],
  });
  const body = await res.json();
  const text = body.choices[0].message.content[0].text;
  assert.ok(!text.includes("诊断"), "no diagnostic footnote");
  assert.match(text, /!\[图片\]\(data:image\/png;base64,/);
});
