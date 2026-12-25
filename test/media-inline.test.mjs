// 离线测试：v0.2.31 真机回归。原生生图产物双格式同图（WEBP
// 1007KB + JPEG 779KB）、无公开链接、结构化附件被核心拍平，DSH
// 无图。修法：去重留 JPEG、无链接时正文内嵌 base64 markdown，
// 内嵌前用 loopGuardRisk 模拟核心防循环自检。全部 mock。

import { test } from "node:test";
import assert from "node:assert/strict";

import { dedupeMediaFiles, loopGuardRisk, stripMediaMetadata } from "../lib/pure.mjs";
import { MuseAiPlugin } from "../index.mjs";

// Deterministic high-entropy bytes, standing in for JPEG data.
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
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

test("同图双格式去重留 JPEG；同尺寸同格式不误合并", () => {
  const webp = {
    kind: "image", mime: "image/webp", data: noisyBytes(1007 * 1024, 1),
    filename: "dog.webp", width: 1024, height: 1024,
  };
  const jpeg = {
    kind: "image", mime: "image/jpeg", data: noisyBytes(779 * 1024, 2),
    filename: "dog.jpg", width: 1024, height: 1024,
  };
  const { files, dropped } = dedupeMediaFiles([webp, jpeg]);
  assert.equal(dropped, 1);
  assert.deepEqual(files.map((f) => f.mime), ["image/jpeg"]);

  // 尺寸信号单独也成立（文件名不同）
  const byDims = dedupeMediaFiles([
    { ...webp, filename: "a.webp" }, { ...jpeg, filename: "b.jpg" },
  ]);
  assert.deepEqual(byDims.files.map((f) => f.mime), ["image/jpeg"]);

  // 两张不同的同尺寸 JPEG 不合并；两图各双格式保留两张 JPEG
  const twoJpeg = dedupeMediaFiles([
    { ...jpeg, filename: "a.jpg" }, { ...jpeg, filename: "b.jpg" },
  ]);
  assert.equal(twoJpeg.files.length, 2);
  const twoPairs = dedupeMediaFiles([
    { ...webp, filename: "a.webp" }, { ...jpeg, filename: "a.jpg" },
    { ...webp, filename: "b.webp" }, { ...jpeg, filename: "b.jpg" },
  ]);
  assert.deepEqual(twoPairs.files.map((f) => f.filename), ["a.jpg", "b.jpg"]);

  // 视频不动
  const video = { kind: "video", mime: "video/mp4", data: noisyBytes(10), filename: "v.mp4" };
  assert.equal(dedupeMediaFiles([video, jpeg]).files.length, 2);
});

test("防循环自检：高熵 JPEG base64 放行，AAA 长串拦截", () => {
  const jpegText = `画好了，一只马犬。\n\n![图片](data:image/jpeg;base64,${b64(noisyBytes(779 * 1024))})`;
  assert.equal(loopGuardRisk(jpegText), false);
  const aaaText = `画好了。\n\n![图片](data:image/webp;base64,${"A".repeat(20000)})`;
  assert.equal(loopGuardRisk(aaaText), true);
  // 零字节占大半的低熵流（WebP/PNG 平坦区形状）同样拦截
  const flat = new Uint8Array(300 * 1024);
  flat.set(noisyBytes(1024), 0);
  assert.equal(loopGuardRisk(`![图片](data:image/png;base64,${b64(flat)})`), true);
  assert.equal(loopGuardRisk("画好了，一只马犬。"), false);
});

async function postWithMedia(media, mediaRefs) {
  const engine = {
    async chat(account, prompt, refs, onDelta, opts) {
      onDelta?.("画好了，一只马犬。");
      return {
        text: "画好了，一只马犬。", media, mediaRefs,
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
      messages: [{ role: "user", content: "画一只马犬" }],
    }),
  });
  const body = await res.json();
  return body.choices[0].message.content;
}

test("真机形状：双格式只内嵌 JPEG 一份，脚注标明", async () => {
  const content = await postWithMedia([
    {
      kind: "image", mime: "image/webp", data: noisyBytes(1007 * 1024, 1),
      filename: "dog.webp", width: 1024, height: 1024,
    },
    {
      kind: "image", mime: "image/jpeg", data: noisyBytes(779 * 1024, 2),
      filename: "dog.jpg", width: 1024, height: 1024,
    },
  ], [{ kind: "image", id: "dog.webp" }, { kind: "image", id: "dog.jpg" }]);
  const text = content[0].text;
  assert.equal((text.match(/!\[图片\]\(data:/g) ?? []).length, 1);
  assert.match(text, /!\[图片\]\(data:image\/jpeg;base64,/);
  assert.ok(!text.includes("data:image/webp"));
  assert.ok(!text.includes("诊断"), "no diagnostic footnote");
  assert.ok(!text.includes("未内嵌"), "去重掉的格式不算未内嵌产物");
  // 结构化 part 保留一份
  assert.equal(content.filter((p) => p.type === "image_url").length, 1);
});

test("超限图片不内嵌，脚注说明去旁聊下载", async () => {
  const content = await postWithMedia([{
    kind: "image", mime: "image/jpeg", data: noisyBytes(1300 * 1024),
    filename: "big.jpg", width: 2048, height: 2048,
  }], [{ kind: "image", id: "big.jpg" }]);
  const text = content[0].text;
  assert.ok(!text.includes("![图片](data:"));
  assert.match(text, /体积超限未内嵌，去 Muse app 对应旁聊下载/);
});

test("低熵图片自检拦截，不内嵌并如实说明", async () => {
  const flat = new Uint8Array(200 * 1024); // 全零 -> base64 全 A
  const content = await postWithMedia([{
    kind: "image", mime: "image/png", data: flat,
    filename: "flat.png", width: 1024, height: 1024,
  }], [{ kind: "image", id: "flat.png" }]);
  const text = content[0].text;
  assert.ok(!text.includes("![图片](data:"));
  assert.match(text, /图片数据可能触发防循环，未内嵌/);
  assert.match(text, /关闭『停止循环的回复』/);
});

// v0.2.32 真机回归：上游只给 WEBP 一份（505KB，无 JPEG 孪生件），
// 自检判定有风险没内嵌。实测 39 张 Muse 生成的 WEBP：每张都带
// C2PA 块（约 19KB、绝大部分零字节），base64 是约 21879 字符的
// 「AAA…」长串——触发自检的是它，不是画面数据。剥掉
// C2PA/XMP/EXIF 容器（画面块不动）后 39/39 过自检。
function webpWithC2pa(pictureBytes) {
  const chunk = (tag, payload) => {
    const head = Buffer.alloc(8);
    head.write(tag, 0, "ascii");
    head.writeUInt32LE(payload.length, 4);
    return Buffer.concat([head, payload, ...(payload.length & 1 ? [Buffer.alloc(1)] : [])]);
  };
  const vp8x = Buffer.alloc(10); vp8x[0] = 0x0c; // EXIF|XMP flags set
  const body = Buffer.concat([
    Buffer.from("WEBP", "ascii"),
    chunk("VP8X", vp8x),
    chunk("VP8 ", Buffer.from(pictureBytes)),
    chunk("XMP ", Buffer.alloc(515, 0x20)),
    chunk("C2PA", Buffer.alloc(18818)), // 零字节占位，同真机形状
  ]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

test("WEBP 剥 C2PA/XMP 后过防循环自检，画面块原样", () => {
  const picture = noisyBytes(486 * 1024, 7);
  const raw = webpWithC2pa(picture);
  const rawText = `画好了，一只喜鹊。\n\n![图片](data:image/webp;base64,${b64(raw)})`;
  assert.equal(loopGuardRisk(rawText), true, "带 C2PA 的原图应被自检拦下（真机形状）");
  const stripped = stripMediaMetadata(raw, "image/webp");
  assert.ok(stripped.length < raw.length - 18000, "C2PA+XMP 应被剥掉");
  assert.equal(stripped.readUInt32LE(4), stripped.length - 8, "RIFF 尺寸修正");
  assert.ok(!stripped.includes(Buffer.from("C2PA")), "无 C2PA 块");
  assert.ok(stripped.includes(Buffer.from(picture.subarray(0, 4096))), "画面数据原样保留");
  const text = `画好了，一只喜鹊。\n\n![图片](data:image/webp;base64,${b64(stripped)})`;
  assert.equal(loopGuardRisk(text), false, "剥完应过自检");
  // 损坏/截断容器不猜，原样返回
  const truncated = raw.subarray(0, raw.length - 100);
  assert.equal(stripMediaMetadata(truncated, "image/webp"), truncated);
});

test("JPEG 剥 APP1/APP11、PNG 剥 caBX，扫描/画面数据不动", () => {
  const seg = (marker, payload) => {
    const head = Buffer.alloc(4);
    head[0] = 0xff; head[1] = marker;
    head.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([head, payload]);
  };
  const scan = Buffer.concat([Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]),
    Buffer.from(noisyBytes(300 * 1024, 9)), Buffer.from([0xff, 0xd9])]);
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "binary")),
    seg(0xe1, Buffer.alloc(4096)),          // EXIF 零填充
    seg(0xeb, Buffer.alloc(18818)),          // C2PA JUMBF 零占位
    scan,
  ]);
  const strippedJpeg = stripMediaMetadata(jpeg, "image/jpeg");
  assert.ok(strippedJpeg.length < jpeg.length - 22000);
  assert.ok(strippedJpeg.includes(Buffer.from("JFIF")), "APP0 保留");
  assert.ok(strippedJpeg.subarray(strippedJpeg.length - scan.length).equals(scan), "扫描数据原样");

  const pngChunk = (tag, payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(payload.length, 0);
    head.write(tag, 4, "ascii");
    return Buffer.concat([head, payload, Buffer.alloc(4)]); // CRC 占位，剥离不校验
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", Buffer.alloc(13)),
    pngChunk("caBX", Buffer.alloc(18818)),
    pngChunk("IDAT", Buffer.from(noisyBytes(200 * 1024, 11))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  const strippedPng = stripMediaMetadata(png, "image/png");
  assert.ok(strippedPng.length < png.length - 18000);
  assert.ok(!strippedPng.includes(Buffer.from("caBX")));
  assert.ok(strippedPng.includes(Buffer.from("IDAT")));
});

test("真机形状：WEBP 单份剥 C2PA 后正文内嵌，脚注标明", async () => {
  const content = await postWithMedia([{
    kind: "image", mime: "image/webp",
    data: webpWithC2pa(noisyBytes(486 * 1024, 13)),
    filename: "magpie.webp", width: 1024, height: 1024,
  }], [{ kind: "image", id: "magpie.webp" }]);
  const text = content[0].text;
  assert.match(text, /!\[图片\]\(data:image\/webp;base64,/);
  assert.ok(!text.includes("诊断"), "no diagnostic footnote");
  assert.ok(!text.includes("未内嵌"), "不应再被自检拦下");
});
