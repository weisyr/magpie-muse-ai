import assert from "node:assert"
import { chatTurnSettled, mediaHistoryInProgress } from "../lib/engine.mjs"

const PROMISE = "好，我在云电脑上先找到插件源码，再去看 Operit2 项目的真实工具协议，然后动手修。"

// Device 2026-12-30: commentary bubble completed while cloud tools
// were still running; Eta turn ended at 10.4s on the promise.
const events = [
  { name: "message.assistant", payload: { status: "completed", text: PROMISE } },
  { name: "tool.call", payload: { status: "running", tool_call_id: "t1" } },
  { name: "message.assistant", payload: { status: "completed", text: PROMISE } },
]
assert.equal(mediaHistoryInProgress(events), true,
  "completed narration bubble must not clear running tool work")

const base = { text: PROMISE, inProgress: false, historyInProgress: true,
  turnCompleted: false, streamEnded: true, quietMs: 5_000, completedAgeMs: 0 }
assert.equal(chatTurnSettled(base), false, "running tools block settling")
assert.equal(chatTurnSettled({ ...base, historyInProgress: false, turnCompleted: true }), false,
  "sequence promise narration grace-waits after turn.completed")
assert.equal(chatTurnSettled({ ...base, historyInProgress: false, turnCompleted: true, completedAgeMs: 16_000 }), true,
  "grace expires, short reply may settle")
assert.equal(chatTurnSettled({ ...base, text: "今天晴，最高 12 度。", historyInProgress: false, turnCompleted: true }), true,
  "plain final answer settles immediately")
assert.equal(chatTurnSettled({ ...base, text: "最终结果在这里，全部做完了。", turnCompleted: true }), true,
  "turn.completed overrides a stale running event")
assert.equal(chatTurnSettled({ ...base, quietMs: 31_000 }), true,
  "long quiet overrides stale running event")

console.log("SETTLE TESTS PASS")

// DSH shares the same settle path, and its long cloud turns now
// heartbeat like Eta/Operit instead of going silent after reasoning.
{
  const { MuseAiPlugin } = await import("../index.mjs")
  const auth = { accountId: "a@b.c", refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@b.c" }) }
  const engine = { setHooks() {}, async chat() {
    await new Promise((r) => setTimeout(r, 300))
    return { text: "云端做完了，结果在这里。", sessionId: "s1" } } }
  const plugin = await MuseAiPlugin({}, { engine, etaImageDirs: [], streamCommitMs: 20, streamHeartbeatMs: 30 })
  const loader = await plugin.auth.loader(async () => auth)
  const tool = (name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } })
  const res = await loader.fetch("https://muse.ai/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "muse-spark", stream: true,
      tools: ["read", "write", "present", "bash"].map(tool),
      messages: [{ role: "system", content: "DSH Go dsh-ui" },
        { role: "user", content: "用你的原生能力在云电脑看下项目" }] }) })
  const sse = await res.text()
  const heartbeats = (sse.match(/"content":""/g) ?? []).length
  assert.ok(heartbeats >= 3, `DSH heartbeat chunks: ${heartbeats}`)
  assert.ok(sse.includes("云端做完了"), "final text delivered")
  console.log("DSH heartbeat ok", heartbeats)
}
