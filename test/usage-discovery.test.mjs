// 离线测试：额度读取放宽（v0.2.27）。诊断实证断点：首页 200、
// chunks 96、settings模块无、action未发现、/subscriptions 200。
// 这里用贴近诊断的合成 fixture 覆盖放宽后的发现/解析形状，
// 不编造上游字段，不访问网络。

import { test } from "node:test";
import assert from "node:assert/strict";

import { chunkPaths, fetchUsage, findActionId, findActionIds, parseUsageHtml } from "../lib/usage.mjs";

const ID = "a".repeat(40);

test("action id 多种引用形状都能发现", () => {
  assert.equal(findActionId(`createServerReference("${ID}",x,"fetchSubscriptionAction")`), ID);
  assert.equal(findActionId(`'${ID}' , '${"x".repeat(300)}', 'fetchSubscriptionAction'`), ID);
  assert.equal(findActionId(`"fetchSubscriptionAction",null,"${ID}"`), ID);
  assert.equal(findActionId(`fetchSubscriptionAction = createServerReference("${ID}")`), ID);
  assert.equal(findActionId(`"${"b".repeat(40)}","someOtherAction"`), "");
});

test("候选 id 全收集：兄弟引用不挡真 id（真机空 200）", () => {
  const sibling = "b".repeat(40);
  const text = `createServerReference("${sibling}",x,"fetchSubscriptionPlansAction");`
    + `createServerReference("${ID}",callServer,void 0,findSourceMapURL,"fetchSubscriptionAction")`;
  const ids = findActionIds(text);
  assert.ok(ids.includes(ID));
  assert.equal(ids[0], ID);
});

test("chunk 路径含嵌套目录也能提取", () => {
  const html = `/_next/static/chunks/app/settings/page-abc.js /_next/static/immutable/chunks/123-xyz.js static/chunks/main.js`;
  const paths = chunkPaths(html);
  assert.ok(paths.includes("/_next/static/chunks/app/settings/page-abc.js"));
  assert.ok(paths.includes("/_next/static/immutable/chunks/123-xyz.js"));
});

test("/subscriptions RSC 载荷：转义嵌套 + 字符串数字 + unix 重置", () => {
  const flight = `1:{"success":true,"subscription":{"tier":{"name":"Free plan"},"usage":{"percentUsed":"37","resetsAt":1790000000},"topupBalance":40000000,"topupTotal":80000000}}`;
  const html = `<script>self.__next_f.push([1,${JSON.stringify(flight)}])</script>`;
  const parsed = parseUsageHtml(html);
  assert.ok(parsed);
  const weekly = parsed.windows.find((w) => w.name === "每周");
  assert.equal(weekly.used, 37);
  assert.ok(weekly.resetsAt);
  const extra = parsed.windows.find((w) => w.name === "额外额度");
  assert.equal(extra.used, 50);
});

test("页面载荷双层转义的 percentUsed 也能解析", () => {
  const html = `<script>var x="{\\"percentUsed\\":12,\\"resetsAt\\":1790000000}";</script>`;
  const parsed = parseUsageHtml(html);
  assert.equal(parsed.windows.find((w) => w.name === "每周").used, 12);
});

test("发现链：settings chunk 排在后面也能找到 action 并读到额度", async () => {
  const filler = Array.from({ length: 40 }, (_, i) => `static/chunks/filler-${i}.js`).join(" ");
  const home = `<html>${filler} static/chunks/settings-loader.js</html>`;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const reply = (status, text) => ({
      status,
      text: async () => text,
      headers: { get: () => null },
    });
    if (opts.method === "POST") {
      assert.equal(new Headers(opts.headers).get("next-action"), ID);
      return reply(200, `1:{"success":true,"subscription":{"tier":{"name":"Free plan"},"usage":{"percentUsed":37,"resetsAt":1790000000}}}`);
    }
    if (u.endsWith("/settings-loader.js")) {
      return reply(200, `x=createServerReference("${ID}",y,"fetchSubscriptionAction")`);
    }
    if (u.includes("/chunks/")) return reply(200, "/* filler */");
    if (u.endsWith("/subscriptions")) return reply(200, "<html>no quota here</html>");
    return reply(200, home);
  };
  const out = await fetchUsage(
    { site: "https://muse.ai", cookies: { hatch_sess: "x" } },
    { fetchImpl, timeoutMs: 10_000 },
  );
  assert.equal(out.windows.find((w) => w.name === "每周")?.used, 37);
});

test("读不到时诊断行带已扫块数与标记数，不造假", async () => {
  const fetchImpl = async (url) => ({
    status: 200,
    text: async () => String(url).includes("/chunks/")
      ? "/* nothing */"
      : "<html>static/chunks/a.js</html>",
    headers: { get: () => null },
  });
  // 不同 origin 避开上一个用例的 action id 缓存
  const out = await fetchUsage(
    { site: "https://muse-diag.example.com", cookies: { hatch_sess: "x" } },
    { fetchImpl, timeoutMs: 10_000 },
  );
  assert.deepEqual(out.windows, []);
  assert.match(out.diagnostic, /额度未读到/);
  assert.match(out.diagnostic, /已扫 \d+块/);
  assert.match(out.diagnostic, /标记0/);
  assert.match(out.diagnostic, /\/subscriptions 200\/\d+KB\/无percentUsed/);
});
