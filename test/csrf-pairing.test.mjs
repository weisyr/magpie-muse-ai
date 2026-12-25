// 离线测试：Muse 原生认证要求 hatch_native_auth_csrf Cookie（token.签名）
// 与 X-Hatch-CSRF-Token 头（token）成对出现。只发头、伪造 Cookie、Cookie 为空
// 都会被上游 403 csrfFailed 拒绝。这些用例用假 fetch 复刻真实上游的判定，
// 不访问网络。
//
// 运行：node --test test/   或   bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import { login } from "../lib/login.mjs";

const CSRF_NAME = "hatch_native_auth_csrf";
const TOKEN = "tok_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab";
const SIGNATURE = "sig_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const COOKIE_VALUE = `${TOKEN}.${SIGNATURE}`;

function makeHeaders(pairs) {
  return {
    getSetCookie: () => pairs.map(([n, v, attrs]) => `${n}=${v}; ${attrs || "Path=/; HttpOnly"}`),
    get: (name) => {
      const hit = pairs.filter(([n]) => n.toLowerCase() === name.toLowerCase());
      return hit.length ? hit.map(([, v]) => v).join(", ") : null;
    },
  };
}

function makeResponse({ status, pairs = [], body = "" }) {
  return {
    status,
    headers: makeHeaders(pairs),
    text: async () => body,
    arrayBuffer: async () => Buffer.from(body),
  };
}

const hasCookie = (cookie, value) =>
  new RegExp(`(?:^|;\\s*)${CSRF_NAME}=${value.replace(/\./g, "\\.")}(?:;|$)`).test(cookie);

// 假上游：只有 Cookie == token.签名 且 头 == token 时放行 send-otp。
function makeUpstream({ reorderClearLast = false, omitCsrfCookie = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const headers = new Headers(opts.headers || {});
    const cookie = headers.get("cookie") || "";
    const csrf = headers.get("x-hatch-csrf-token") || "";
    calls.push({ url: u, method: opts.method, cookie, csrf, body: opts.body });

    if (u.includes("auth.muse.ai")) {
      return makeResponse({ status: 200, body: "<html>handoff</html>" });
    }

    if (u.endsWith("/api/auth/native/restart")) {
      const clear = [CSRF_NAME, "", "Max-Age=0; Path=/"];
      const set = [CSRF_NAME, COOKIE_VALUE, "Path=/; Domain=.muse.ai"];
      let pairs = [clear, set];
      // 上游同名的清理行可能排到设置行之后；旧实现会让 jar 停在空值，
      // 于是 send-otp 变成 header_only 并被 403 拒绝。
      if (reorderClearLast) pairs = [set, clear];
      if (omitCsrfCookie) pairs = [];
      return makeResponse({
        status: 201,
        pairs,
        body: JSON.stringify({ csrf_token: TOKEN, flow_state: "started" }),
      });
    }

    if (u.endsWith("/api/auth/native/send-otp")) {
      if (!hasCookie(cookie, COOKIE_VALUE) || csrf !== TOKEN) {
        return makeResponse({
          status: 403,
          body: JSON.stringify({ type: "csrfFailed", title: "Request blocked", status: 403 }),
        });
      }
      return makeResponse({
        status: 201,
        pairs: [["hatch_sess", "sess-value", "Path=/; HttpOnly"]],
        body: JSON.stringify({ registration_state: "otp_sent", flow_state: "started" }),
      });
    }

    if (u.endsWith("/api/auth/native/confirm-otp")) {
      return makeResponse({
        status: 201,
        pairs: [["hatch_sess", "sess-value", "Path=/; HttpOnly"]],
        body: JSON.stringify({ registration_state: "logged_in", hatch_sess: "sess-value" }),
      });
    }

    // CSRF 之后是标准会话链路：save-account -> check -> /api/session。
    if (u.endsWith("/api/auth/save-account")) {
      return makeResponse({ status: 201, body: JSON.stringify({ ok: true }) });
    }
    if (u.endsWith("/api/auth/check")) {
      return makeResponse({
        status: 200,
        pairs: [["hatch_sess", "sess-value", "Path=/; HttpOnly"]],
        body: JSON.stringify({ authenticated: true, account_id: "acc-1" }),
      });
    }
    if (u.endsWith("/api/session")) {
      return makeResponse({
        status: 200,
        pairs: [["hatch_sess", "sess-value", "Path=/; HttpOnly"]],
        body: JSON.stringify({ status: "assigned", vm_id: "vm-1", account_id: "acc-1" }),
      });
    }

    return makeResponse({ status: 404, body: "{}" });
  };
  return { fetchImpl, calls };
}

async function runLogin(fetchImpl) {
  const stages = [];
  try {
    const result = await login({
      email: "user@example.com",
      getOtp: async () => "123456",
      fetchImpl,
      onStage: (s) => stages.push(s),
      timeoutMs: 20_000,
      requestTimeoutMs: 5_000,
    });
    return { ok: true, result, stages };
  } catch (err) {
    return { ok: false, err, stages };
  }
}

test("成对发送 Cookie 与请求头时登录通过", async () => {
  const { fetchImpl, calls } = makeUpstream();
  const out = await runLogin(fetchImpl);
  assert.equal(out.ok, true, `登录应成功，实际：${out.err?.message}`);
  assert.ok(out.stages.includes("waiting_otp"), "应走到等待验证码阶段");

  const send = calls.find((c) => c.url.endsWith("/send-otp"));
  assert.ok(send, "应发出 send-otp");
  assert.ok(hasCookie(send.cookie, COOKIE_VALUE), "Cookie 必须带上服务端签名的完整值");
  assert.equal(send.csrf, TOKEN, "请求头只带点号前的 token");
});

test("清理行排在设置行之后时仍能恢复出配对值", async () => {
  const { fetchImpl, calls } = makeUpstream({ reorderClearLast: true });
  const out = await runLogin(fetchImpl);
  assert.equal(out.ok, true, `应在 Cookie 被清空后恢复，实际：${out.err?.message}`);

  const send = calls.find((c) => c.url.endsWith("/send-otp"));
  assert.ok(hasCookie(send.cookie, COOKIE_VALUE), "必须带上服务端签名的完整 Cookie 值");
});

test("上游完全不下发 CSRF Cookie 时不得把 body token 伪造成 Cookie", async () => {
  const { fetchImpl, calls } = makeUpstream({ omitCsrfCookie: true });
  const out = await runLogin(fetchImpl);
  assert.equal(out.ok, false, "缺 Cookie 时不能假装成功");

  const send = calls.find((c) => c.url.endsWith("/send-otp"));
  assert.ok(send, "应尝试过 send-otp");
  // 没有签名的值无法通过校验，凭空补造只会得到另一种失败。
  assert.ok(!hasCookie(send.cookie, TOKEN), "不得把 body token 直接当作 Cookie 值");
});
