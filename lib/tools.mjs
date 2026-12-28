// Upstream text cleanup + stream hold-back for the pure original-words
// path. The old prompt-protocol tool calling helpers are gone: v1.x
// never forwards OpenAI tool schemas upstream (the bridge in bridge.mjs
// teaches the upstream model a fenced JSON block instead).

// Upstream muse.ai replies are written for the Muse app surface: they can
// carry [[hatch_widget:...]] option tokens, <message_break/> bubble splits
// and sandbox:// file links. None of those render in an OpenAI-shaped
// client (DSH/Magpie): strip them before the reply reaches the client.
const WIDGET_RE = /\[\[hatch_widget:[^\]]*\]\]/g
const SANDBOX_MD_RE = /!?\[[^\]]*\]\(sandbox:\/\/[^)\s]+\)/g
const MARKERS = ["```tool_call", "<tool_call>", "[[hatch_widget:", "<message_break"]

export function hasUpstreamWidget(text) {
  return /\[\[hatch_widget:/.test(typeof text === "string" ? text : "")
}

export function cleanUpstreamText(text) {
  let value = typeof text === "string" ? text : text == null ? "" : String(text)
  value = value.replace(WIDGET_RE, "")
  value = value.replace(/<message_break\s*\/?>/gi, "\n\n")
  value = value.replace(SANDBOX_MD_RE, "")
  value = value.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
  return value.trim()
}

// Streaming hold-back point: the index from which text must not be streamed
// yet, because a tool_call/widget marker starts there or the tail is a
// prefix of one that the next delta may complete. -1 when safe.
export function holdFrom(text) {
  if (typeof text !== "string" || !text) return -1
  const complete = /```tool_call|<tool_call>|\[\[hatch_widget:|<message_break|!?\[[^\]]*\]\(sandbox:/i.exec(text)
  if (complete) return complete.index
  // Unclosed markdown link at the tail may become a sandbox
  // link; hold from its '[' so it never streams (device
  // 2026-12-28, leaked despite the complete-link hold).
  const open = text.lastIndexOf("[")
  if (open >= 0 && !text.slice(open).includes(")")) return open
  let best = -1
  for (const marker of MARKERS) {
    const max = Math.min(marker.length - 1, text.length)
    for (let k = max; k >= 1; k--) {
      if (text.slice(-k).toLowerCase() === marker.slice(0, k)) {
        const at = text.length - k
        if (best < 0 || at < best) best = at
        break
      }
    }
  }
  return best
}
