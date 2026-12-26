// 离线回归：多账号/第二账号登录链路。
// - AYMH 引导必须带齐 Chrome Client Hints（缺了会被 auth.muse.ai 判 400，
//   跳过跨 App 引导 Cookie，protocol 回退在 307→AYMH 也会失败）。
// - 两次登录各自独立 Cookie，不串用上一个账号的会话。
// - 初始化阶段 network_error、会话级 hatchAdmissionInvalidated 换序列重试；
//   密码错误/未激活直接给出明确原因，不重放。
//
// 运行：node --test test/  或   bun test

import { test } from "node:test";
import assert from "node:assert/strict";

import { login } from "../lib/login.mjs";

const CSRF_NAME = "hatch_native_auth_csrf";
const TOKEN = "tok_multiacct_1234567890";
const SIGNATURE = "sig_multiacct_abcdefghijklmnopqrstuvwxyz";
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

function makeResponse({ status, pairs = [], body = "", location = "" }) {
  const withLocation = location && status >= 300 && status < 400
    ? [...pairs, ["Location", location, ""]]
    : pairs;
  return {
    status,
    headers: {
      ...makeHeaders(withLocation),
      get: (name) => {
        if (name.toLowerCase() === "location" && location) return location;
        const hit = withLocation.filter(([n]) => n.toLowerCase() === name.toLowerCase());
        return hit.length ? hit.map(([, v]) => v).join(", ") : null;
      },
    },
    text: async () => body,
    arrayBuffer: async () => Buffer.from(body),
  };
}

const hasCookie = (cookie, name, value) =>
  new RegExp(`(?:^|;\\s*)${name}=${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:;|$)`).test(cookie);

function makeUpstream(opts = {}) {
  const calls = [];
  const state = {
    restarts: 0,
    sendOtp: 0,
    confirms: 0,
    networkFailures: opts.networkFailures ?? 0,
    admissionSessionFirst: opts.admissionSessionFirst ?? false,
    confirm400: opts.confirm400 || null,
    check403: opts.check403 || null,
    aymhNeedsHints: opts.aymhNeedsHints !== false,
  };
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const path = new URL(u).pathname;
    const headers = new Headers(init.headers || {});
    const cookie = headers.get("cookie") || "";
    const csrf = headers.get("x-hatch-csrf-token") || "";
    calls.push({ url: u, method: init.method, path, cookie, csrf, headers });

    // AYMH 入口：真实上游对「Chrome UA 但没有 Client Hints」返回 400。
    if (u.startsWith("https://auth.muse.ai/aymh/")) {
      if (state.aymhNeedsHints && !headers.get("sec-ch-ua")) {
        return makeResponse({ status: 400, body: "<html>Error</html>" });
      }
      return makeResponse({
        status: 302,
        pairs: [["datr", "datr-handoff", "Path=/; Domain=.muse.ai"]],
        location: "https://muse.ai/?aymh_complete=1",
        body: "",
      });
    }
    if (u.startsWith("https://www.facebook.com/aymh/redirect-cycle/")) {
      return makeResponse({ status: 302, location: "https://muse.ai/", body: "" });
    }

    if (path === "/api/auth/native/restart") {
      state.restarts++;
      if (state.networkFailures > 0) {
        state.networkFailures--;
        throw new TypeError("fetch failed: network down");
      }
      // 每次登录都必须是全新会话：不允许沿用上一个账号的 hatch_sess。
      if (hasCookie(cookie, "hatch_sess", "sess-old")) {
        return makeResponse({ status: 403, body: JSON.stringify({ type: "csrfFailed" }) });
      }
      return makeResponse({
        status: 201,
        pairs: [
          [CSRF_NAME, "", "Max-Age=0; Path=/"],
          [CSRF_NAME, COOKIE_VALUE, "Path=/; Domain=.muse.ai"],
          ["hatch_native_auth_temp", "temp-" + Math.random().toString(36).slice(2), "Path=/; Domain=.muse.ai"],
        ],
        body: JSON.stringify({
          csrf_token: TOKEN,
          flow_state: "started",
          password_encryption: { key_id: 1, public_key: "00".repeat(32) },
        }),
      });
    }

    if (path === "/api/auth/native/start") {
      return makeResponse({
        status: 201,
        body: JSON.stringify({ csrf_token: TOKEN, flow_state: "started" }),
      });
    }

    if (path === "/api/auth/native/send-otp") {
      state.sendOtp++;
      if (!hasCookie(cookie, CSRF_NAME, COOKIE_VALUE) || csrf !== TOKEN) {
        return makeResponse({
          status: 403,
          body: JSON.stringify({ type: "csrfFailed", title: "Request blocked", status: 403 }),
        });
      }
      return makeResponse({
        status: 201,
        body: JSON.stringify({ registration_state: "password_required", flow_state: "started" }),
      });
    }

    if (path === "/api/auth/native/confirm-password") {
      state.confirms++;
      if (!hasCookie(cookie, CSRF_NAME, COOKIE_VALUE) || csrf !== TOKEN) {
        return makeResponse({ status: 403, body: JSON.stringify({ type: "csrfFailed" }) });
      }
      if (state.admissionSessionFirst) {
        state.admissionSessionFirst = false;
        return makeResponse({
          status: 400,
          body: JSON.stringify({ type: "hatchAdmissionInvalidated", reason: "session", status: 400 }),
        });
      }
      if (state.confirm400) {
        return makeResponse({ status: 400, body: JSON.stringify(state.confirm400) });
      }
      return makeResponse({
        status: 200,
        pairs: [["hatch_sess", "sess-new", "Path=/; HttpOnly"]],
        body: JSON.stringify({ redirect_to: "/", account_id: "acc-2" }),
      });
    }

    if (path === "/api/auth/save-account") {
      return makeResponse({
        status: 200,
        pairs: [["hatch_sess", "sess-new", "Path=/; HttpOnly"]],
        body: JSON.stringify({ saved: true }),
      });
    }

    if (path === "/api/auth/check") {
      if (state.check403) {
        return makeResponse({ status: 403, body: JSON.stringify(state.check403) });
      }
      return makeResponse({
        status: 200,
        pairs: [["hatch_sess", "sess-new", "Path=/; HttpOnly"]],
        body: JSON.stringify({ authenticated: true, account_id: "acc-2" }),
      });
    }

    if (path === "/api/session") {
      return makeResponse({
        status: 200,
        pairs: [["hatch_sess", "sess-new", "Path=/; HttpOnly"]],
        body: JSON.stringify({ status: "assigned", vm_id: "vm-1", account_id: "acc-2" }),
      });
    }

    return makeResponse({ status: 200, body: "{}" });
  };
  return { fetchImpl, calls, state };
}

const fakeReadEnc = () => ({ keyId: 1, publicKey: new Uint8Array(32) });
const fakeEncrypt = async () => "#PWD_BROWSER:5:test";

async function runPasswordLogin(fetchImpl, email = "second@example.com") {
  const stages = [];
  try {
    const result = await login({
      email,
      password: "correct horse",
      fetchImpl,
      onStage: (s) => stages.push(s),
      timeoutMs: 20_000,
      requestTimeoutMs: 5_000,
      readPasswordEncryptionImpl: fakeReadEnc,
      encryptPasswordImpl: fakeEncrypt,
    });
    return { ok: true, result, stages };
  } catch (err) {
    return { ok: false, err, stages };
  }
}

test("AYMH 引导带 Client Hints 正常走完并下发引导 Cookie", async () => {
  const { fetchImpl, calls } = makeUpstream({ aymhNeedsHints: true });
  const out = await runPasswordLogin(fetchImpl);
  assert.equal(out.ok, true, `登录应成功，实际：${out.err?.message}`);

  const aymh = calls.filter((c) => c.url.includes("auth.muse.ai/aymh/"));
  assert.ok(aymh.length >= 1, "应访问 AYMH 入口");
  for (const c of aymh) {
    assert.ok(c.headers.get("sec-ch-ua"), "AYMH 引导必须带 Sec-CH-UA");
    assert.ok(c.headers.get("sec-ch-ua-mobile"), "AYMH 引导必须带 Sec-CH-UA-Mobile");
    assert.ok(c.headers.get("sec-ch-ua-platform"), "AYMH 引导必须带 Sec-CH-UA-Platform");
  }

  const firstSend = calls.find((c) => c.path === "/api/auth/native/send-otp");
  assert.ok(firstSend, "应到达 send-otp");
  assert.match(firstSend.cookie, /datr=datr-handoff/, "引导下发的 datr 应带入后续请求");
  assert.ok(
    calls.some((c) => c.url.includes("aymh_complete=1")),
    "应跟完 AYMH 302 引导链",
  );
});

test("连续登录两个账号各自使用全新会话，不串用上一次的 Cookie", async () => {
  const { fetchImpl, calls } = makeUpstream();
  const first = await runPasswordLogin(fetchImpl, "first@example.com");
  assert.equal(first.ok, true, `第一个账号应成功，实际：${first.err?.message}`);
  // 模拟旧会话 Cookie 仍在外部环境中；新登录不得把它带进 restart。
  const second = await runPasswordLogin(fetchImpl, "second@example.com");
  assert.equal(second.ok, true, `第二个账号应成功，实际：${second.err?.message}`);

  const restarts = calls.filter((c) => c.path === "/api/auth/native/restart");
  assert.ok(restarts.length >= 2, "两个账号各自应有 restart");
  for (const c of restarts) {
    assert.ok(!/hatch_sess=/.test(c.cookie), "新登录的 restart 不应携带任何已有 hatch_sess");
  }
});

test("初始化阶段 network_error 自动换序列重试并成功", async () => {
  const { fetchImpl, state } = makeUpstream({ networkFailures: 1 });
  const out = await runPasswordLogin(fetchImpl);
  assert.equal(out.ok, true, `网络抖动一次后应登录成功，实际：${out.err?.message}`);
  assert.ok(state.restarts >= 2, "应至少重试过一次 restart");
});

test("confirm-password 400 invalidPassword 明确提示密码错误且不重放", async () => {
  const { fetchImpl, state } = makeUpstream({ confirm400: { type: "invalidPassword", status: 400 } });
  const out = await runPasswordLogin(fetchImpl);
  assert.equal(out.ok, false, "密码错误应失败");
  assert.match(out.err.message, /邮箱或密码不正确/, "应给出明确中文提示");
  assert.equal(state.confirms, 1, "密码错误不应反复重放");
  assert.equal(state.restarts, 1, "密码错误不应换序列重试");
});

test("confirm-password 400 会话级 hatchAdmissionInvalidated 换序列重试并成功", async () => {
  const { fetchImpl, state } = makeUpstream({ admissionSessionFirst: true });
  const out = await runPasswordLogin(fetchImpl);
  assert.equal(out.ok, true, `会话级准入失效应重试成功，实际：${out.err?.message}`);
  assert.equal(state.confirms, 2, "应在第二种序列里重新提交密码");
});

test("auth/check 403 activation 直接说明未激活/地区受限，不重放", async () => {
  const { fetchImpl, state } = makeUpstream({
    check403: { type: "hatchAdmissionInvalidated", reason: "activation", status: 403 },
  });
  const out = await runPasswordLogin(fetchImpl);
  assert.equal(out.ok, false, "未激活账号应失败");
  assert.match(out.err.message, /激活|年龄验证|地区受限/, "应说明需完成激活/准入");
  assert.equal(state.restarts, 1, "激活拒绝不应重放整个登录");
});
