// 离线测试：v0.2.33 非图片文件回传。图片正文内嵌已真机跑通；
// 视频/文档走 markdown 下载链接（data URI），小文本走代码块，
// 全部过防循环自检与总量封顶。引擎侧认 file 产物并保留原名。
// 全部 mock。

import { test } from "node:test";
import assert from "node:assert/strict";

import { extractMedia, describeMedia, mediaExpected } from "../lib/engine.mjs";
import { MuseAiPlugin } from "../index.mjs";

function noisyBytes(n, seed = 42) {
  let a = seed >>> 0;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return out;
}

async function postWithMedia(media, mediaRefs, text = "好了。") {
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      onDelta?.(text);
      return {
        text, media, mediaRefs,
        mediaMissing: false, mediaFetchFailed: 0, approvalsDenied: 0,
        sessionId: opts.sessionId,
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
      messages: [{ role: "user", content: "生成文件" }],
    }),
  });
  const body = await res.json();
  const content = body.choices[0].message.content;
  return Array.isArray(content) ? content[0].text : content;
}

test("引擎认 file 产物：附件 txt/pdf 不误判图片，原名保留", () => {
  const ev = {
    name: "message.assistant",
    payload: {
      attachments: [
        { path: "workspace/out/hello.txt", mime: "text/plain" },
        { path: "workspace/out/report.pdf" },
        { path: "workspace/out/cat.png" },
      ],
      text: "文件已生成 [hello.txt](sandbox://workspace/out/hello.txt)",
    },
  };
  const refs = extractMedia([ev]);
  assert.deepEqual(refs.map((r) => [r.kind, r.filename]), [
    ["file", "hello.txt"], ["file", "report.pdf"], ["image", "cat.png"],
  ]);
  const described = describeMedia(new TextEncoder().encode("hi"), "",
    { kind: "file", path: "workspace/out/hello.txt", filename: "hello.txt" });
  assert.deepEqual([described.kind, described.filename, described.mime],
    ["file", "hello.txt", "text/plain"]);
  assert.equal(mediaExpected([], "文件已生成好了"), true);
  assert.equal(mediaExpected([], "今天天气不错"), false);
});

test("视频无公开链接：正文下载链接 + 脚注", async () => {
  const text = await postWithMedia([{
    kind: "video", mime: "video/mp4", data: noisyBytes(1800 * 1024, 3),
    filename: "cat.mp4",
  }], [{ kind: "video", id: "cat.mp4" }], "视频生成好了。");
  assert.match(text, /\[cat\.mp4\]\(data:video\/mp4;base64,/);
  assert.ok(!text.includes("诊断"), "no diagnostic footnote");
});

test("文档下载链接：文件名转义、mime 正确", async () => {
  const text = await postWithMedia([{
    kind: "file", mime: "application/pdf", data: noisyBytes(300 * 1024, 4),
    filename: "报告 [终版].pdf",
  }], [{ kind: "file", id: "报告 [终版].pdf" }], "文件已生成。");
  assert.match(text, /\[报告 \\\[终版\\\]\.pdf\]\(data:application\/pdf;base64,/);
  assert.ok(!text.includes("诊断"), "no diagnostic footnote");
});

test("小文本代码块：带文件名、三反引号不破块", async () => {
  const body = "hello\n```js\ncode\n```\nworld\n";
  const text = await postWithMedia([{
    kind: "file", mime: "text/plain",
    data: new TextEncoder().encode(body), filename: "hello.txt",
  }], [{ kind: "file", id: "hello.txt" }], "写好了。");
  assert.match(text, /\*\*hello\.txt\*\*/);
  assert.ok(text.includes("````txt\n" + body + "````"), "围栏长于内容反引号串");
  assert.ok(!text.includes("data:text/plain"), "小文本不走下载链接");
  assert.ok(!text.includes("诊断"));
});

test("大文本走下载链接；超限视频/文档不内嵌并说明", async () => {
  const bigText = await postWithMedia([{
    kind: "file", mime: "text/plain", data: noisyBytes(100 * 1024, 5),
    filename: "big.txt",
  }], [{ kind: "file", id: "big.txt" }]);
  assert.match(bigText, /\[big\.txt\]\(data:text\/plain;base64,/);

  const bigVideo = await postWithMedia([{
    kind: "video", mime: "video/mp4", data: noisyBytes(2100 * 1024, 6),
    filename: "long.mp4",
  }], [{ kind: "video", id: "long.mp4" }]);
  assert.ok(!bigVideo.includes("data:video/mp4"), "超 2MB 视频不内嵌");
  assert.match(bigVideo, /体积超限未内嵌，去 Muse app 对应旁聊下载/);

  const bigDoc = await postWithMedia([{
    kind: "file", mime: "application/zip", data: noisyBytes(1300 * 1024, 7),
    filename: "pack.zip",
  }], [{ kind: "file", id: "pack.zip" }]);
  assert.ok(!bigDoc.includes("data:application/zip"), "超 1.2MB 文档不内嵌");
  assert.match(bigDoc, /体积超限未内嵌/);
});

test("低熵文件自检拦截，不内嵌并如实说明", async () => {
  const text = await postWithMedia([{
    kind: "file", mime: "application/zip",
    data: new Uint8Array(200 * 1024), filename: "flat.zip",
  }], [{ kind: "file", id: "flat.zip" }]);
  assert.ok(!text.includes("data:application/zip"));
  assert.match(text, /文件数据可能触发防循环，未内嵌/);
});

test("总量封顶：图片+视频合并计算，超出的不内嵌", async () => {
  const text = await postWithMedia([
    { kind: "image", mime: "image/jpeg", data: noisyBytes(1100 * 1024, 8),
      filename: "a.jpg", width: 1024, height: 1024 },
    { kind: "video", mime: "video/mp4", data: noisyBytes(1500 * 1024, 9),
      filename: "b.mp4" },
  ], [{ kind: "image", id: "a.jpg" }, { kind: "video", id: "b.mp4" }]);
  assert.match(text, /!\[图片\]\(data:image\/jpeg;base64,/);
  assert.ok(!text.includes("[b.mp4](data:"), "总量超 2.4MB 的视频不内嵌");
  assert.match(text, /体积超限未内嵌/);
});
