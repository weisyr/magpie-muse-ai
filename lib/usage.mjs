// Weekly quota + additional tokens, read without a browser.
//
// There is no documented JSON quota endpoint: the Go SDK has no quota call,
// the Hatch RPC service list has none, and every public reader (magpie-muse-web,
// muse2api, menu-bar usage tools) scrapes the rendered Settings → Usage meters.
// useapi.net reads it live and reports tier (HATCH_FREE / PRODUCT_TIER_1 /
// PRODUCT_TIER_2), percentUsed, resetsAt, quotaStatus and topupBalance /
// topupTotal / topupLabel ("0% used (1B tokens left)") — those field names are
// Muse's own, so the server-rendered page payload very likely carries them.
//
// The settings dialog's own data call is a Next.js server action
// (fetchSubscriptionAction, see below) — that is the primary read now.
// Fallback: fetch the signed-in home page (and /subscriptions) with the
// account cookie and parse, in order of reliability:
//   1. embedded JSON keys (percentUsed / tier / resetsAt / topup*),
//   2. progressbar aria meters in the SSR HTML (the same meters muse-web
//      reads after hydration, if SSR includes them),
//   3. visible text patterns ("Weekly limit resets Oct 15", "1% used (30B
//      tokens left)", 每周限额将在 10月15日重置, 额外词元 … 不过期).
// Anything not found is omitted, never invented; when nothing parses the
// caller falls back to the liveness-only usage report.

import { DEFAULT_SITE, DEFAULT_UA, cookieHeader, fetchWithTimeout, normalizeSite } from "./session.mjs";


// Muse's topup counters are not token counts: 1B tokens left reads
// topupBalance 40000000 (useapi.net, live-read), i.e. 25 tokens per unit.
const TOKENS_PER_UNIT = 25;

// "2.8B tokens left" / "500M tokens left" / "1,234 tokens left" → token count.
function tokensLeft(label) {
  const m = /([\d,.]+)\s*([BMK])?\s*tokens?\s*left/i.exec(String(label || ""));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  return n * ({ B: 1e9, M: 1e6, K: 1e3 }[m[2]?.toUpperCase()] || 1);
}

// amount/limit/unit so the card shows remaining/total tokens like other
// providers, instead of only a percent. amount is the used count.
function countOf(leftTokens, totalTokens) {
  if (!(totalTokens > 0) || !(leftTokens >= 0)) return {};
  const usedTokens = Math.max(0, totalTokens - leftTokens);
  // Large counts read in 亿 (1e8), as the user asked; small ones stay raw.
  if (totalTokens >= 1e8) {
    const yi = (n) => Math.round((n / 1e8) * 100) / 100;
    return { amount: yi(usedTokens), limit: yi(totalTokens), unit: "亿词元" };
  }
  return { amount: Math.round(usedTokens), limit: Math.round(totalTokens), unit: "词元" };
}

const clampPct = (n) => Math.max(0, Math.min(100, n));
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "10月15日" / "Oct 15" / "15 Oct" → that day's local midnight (this year, or
// next when it is already past), matching magpie-muse-web's resetDate. The page
// shows a date only; no time of day is invented beyond local midnight.
export function resetDate(text, now = Date.now()) {
  const s = String(text || "");
  let m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  let month, day;
  if (m) [month, day] = [Number(m[1]) - 1, Number(m[2])];
  else if ((m = s.match(/\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})\b/)) && MONTHS.includes(m[1].toLowerCase())) [month, day] = [MONTHS.indexOf(m[1].toLowerCase()), Number(m[2])];
  else if ((m = s.match(/\b(\d{1,2})\s+([A-Za-z]{3})[a-z]*\b/)) && MONTHS.includes(m[2].toLowerCase())) [month, day] = [MONTHS.indexOf(m[2].toLowerCase()), Number(m[1])];
  else return null;
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  const year = new Date(now).getFullYear();
  let at = new Date(year, month, day).getTime();
  if (at < now - 86_400_000) at = new Date(year + 1, month, day).getTime();
  return at;
}

const PLAN_NAMES = {
  HATCH_FREE: "Free plan",
  PRODUCT_TIER_1: "Power",
  PRODUCT_TIER_2: "Maximum",
};

// The page payload may be flight/RSC text with escaped quotes; normalize the
// common escapes once so plain key patterns match either form.
function unescapePayload(html) {
  // Flight/RSC payloads nest JSON inside strings, sometimes twice:
  // \\"percentUsed\\":37 and \\u0022percentUsed\\u0022:37 both occur in
  // the wild. Peel the common escape levels so plain key patterns match.
  return html
    .replace(/\\\\"/g, '"')
    .replace(/\\"/g, '"')
    .replace(/\\u0022/gi, '"')
    .replace(/\\u0026/gi, "&");
}

function jsonNumber(text, key) {
  // Number, numeric string, or unquoted JS-object key — same field,
  // different serialisation shapes.
  const m = new RegExp(`"?${key}"?\\s*:\\s*"?(-?\\d+(?:\\.\\d+)?)"?`).exec(text);
  return m ? Number(m[1]) : null;
}
function jsonString(text, key) {
  const m = new RegExp(`"${key}"\\s*:\\s*"([^"]{1,200})"`).exec(text);
  return m ? m[1] : "";
}

// Strip tags to visible text for the text-pattern pass.
function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

// Progressbar meters in SSR HTML: role="progressbar" aria-label="…" aria-valuenow="37".
// Attribute order varies, so read each tag's attributes as a set.
function metersFromHtml(html) {
  const meters = [];
  for (const tag of html.match(/<[a-z][^>]*role="progressbar"[^>]*>/gi) || []) {
    const attr = (name) => new RegExp(`${name}="([^"]*)"`, "i").exec(tag)?.[1] || "";
    const used = Number(attr("aria-valuenow"));
    const name = attr("aria-label");
    if (name && Number.isFinite(used)) meters.push({ name, used: clampPct(used) });
  }
  return meters;
}


// Aggregate "总词元 Total" window: the Android account card's collapsed line
// picks the window whose name contains "total" (QuotaAgg.headline, as
// WorkBuddy's Total credits), so weekly+additional counts are summed into
// one aside window (aside: display only, routing ignores it). Only when
// both windows carry real counts — a free plan's weekly label may name no
// token count, and no total is invented then; the collapsed line falls
// back to the largest counted window (the additional tokens).
function withTotal(windows) {
  const counted = windows.filter((w) => w.limit > 0 && (w.name === "每周" || w.name === "额外额度"));
  if (counted.length < 2) return windows;
  const tokens = (w) => (w.unit === "亿词元" ? 1e8 : 1);
  const limit = counted.reduce((n, w) => n + w.limit * tokens(w), 0);
  const left = counted.reduce((n, w) => n + (w.limit - w.amount) * tokens(w), 0);
  const counts = countOf(left, limit);
  return [...windows, {
    name: "总词元 Total",
    used: clampPct(100 - (left / limit) * 100),
    aside: true,
    ...counts,
  }];
}

// Parse one page's HTML into {plan, windows} or null when no quota data is
// present at all. Windows follow Magpie's usage shape: {name, used,
// resetsAt?, display?} with used as a 0-100 percent.
export function parseUsageHtml(html, now = Date.now()) {
  if (typeof html !== "string" || !html) return null;
  // A page whose RSC payload embeds the subscription object (the
  // /subscriptions shape) parses through the flight reader first.
  const flight = parseSubscriptionFlight(unescapePayload(html));
  if (flight) return flight;
  const payload = unescapePayload(html);
  const text = visibleText(html);
  const windows = [];
  let plan = "";

  // 1. Embedded JSON (useapi.net field names are Muse's own).
  const tier = jsonString(payload, "tier");
  if (PLAN_NAMES[tier]) plan = PLAN_NAMES[tier];
  const percentUsed = jsonNumber(payload, "percentUsed");
  const resetsRaw = jsonString(payload, "resetsAt");
  const resetsNum = jsonNumber(payload, "resetsAt");
  const resetsAtMs = resetsRaw ? Date.parse(resetsRaw)
    : resetsNum !== null && resetsNum > 0
      ? (resetsNum < 1e12 ? resetsNum * 1000 : resetsNum)
      : NaN;
  if (percentUsed !== null && Number.isFinite(percentUsed)) {
    windows.push({
      name: "每周",
      used: clampPct(percentUsed),
      ...(Number.isFinite(resetsAtMs) ? { resetsAt: new Date(resetsAtMs).toISOString() } : {}),
    });
  }
  const topupLabel = jsonString(payload, "topupLabel");
  const topupBalance = jsonNumber(payload, "topupBalance");
  const topupTotal = jsonNumber(payload, "topupTotal");
  if (topupLabel || (topupTotal !== null && topupTotal > 0)) {
    const labelPct = /(\d+(?:\.\d+)?)\s*%\s*used/i.exec(topupLabel)?.[1];
    const left = /\(([^)]+)\)/.exec(topupLabel)?.[1] || "";
    const used = labelPct !== undefined
      ? clampPct(Number(labelPct))
      : topupTotal > 0 && topupBalance !== null
        ? clampPct(100 - (topupBalance / topupTotal) * 100)
        : 0;
    const counts = topupTotal > 0 && topupBalance !== null
      ? countOf(topupBalance * TOKENS_PER_UNIT, topupTotal * TOKENS_PER_UNIT)
      : countOf(tokensLeft(topupLabel), tokensLeft(topupLabel) / (1 - used / 100));
    windows.push({ name: "额外额度", used, ...(used < 100 ? { credits: true } : {}), ...counts, ...(left && !counts.limit ? { display: left } : {}) });
  }

  // 2. SSR progressbar meters + nearby text (reset line / never-expires).
  if (!windows.length) {
    for (const meter of metersFromHtml(html)) {
      const extra = /额外|額外|extra|additional/i.test(meter.name);
      if (extra) {
        windows.push({ name: "额外额度", used: meter.used, ...(meter.used < 100 ? { credits: true } : {}) });
      } else {
        if (!plan) plan = meter.name;
        windows.push({ name: "每周", used: meter.used });
      }
    }
  }

  // 3. Text patterns fill gaps (reset date, additional-token label, plan).
  const weekly = windows.find((w) => w.name === "每周");
  if (weekly && !weekly.resetsAt) {
    const resetLine = /(?:weekly limit resets|每周限额将在|每週限額將在|每周额度将在)[^。.;]{0,40}/i.exec(text)?.[0] || "";
    const at = resetDate(resetLine, now);
    if (at) weekly.resetsAt = new Date(at).toISOString();
  }
  if (!windows.some((w) => w.name === "额外额度")) {
    // "Additional tokens … 1% used (30B tokens left) … Never expires"
    // "额外词元 … 已用 1%（剩余 30B 词元）… 不过期"
    const m = /(?:additional tokens|额外词元|額外詞元|额外额度|額外額度)[\s\S]{0,200}?(\d+(?:\.\d+)?)\s*%\s*(?:used|已用)\s*(?:\(([^)]{1,60})\)|（([^）]{1,60})）)?/i.exec(text)
      || /(?:additional tokens|额外词元|額外詞元|额外额度|額外額度)[\s\S]{0,200}?已用\s*(\d+(?:\.\d+)?)\s*%\s*(?:\(([^)]{1,60})\)|（([^）]{1,60})）)?/i.exec(text);
    if (m) {
      const left = (m[2] || m[3] || "").trim();
      const used = clampPct(Number(m[1]));
      const leftTokens = tokensLeft(left) ?? tokensLeft(`${left} tokens left`);
      const counts = leftTokens !== null && used < 100
        ? countOf(leftTokens, leftTokens / (1 - used / 100))
        : {};
      windows.push({ name: "额外额度", used, ...(used < 100 ? { credits: true } : {}), ...counts, ...(left && !counts.limit ? { display: left } : {}) });
    }
  }
  if (!plan) {
    if (/free plan|免费计划|免費計劃/i.test(text)) plan = "Free plan";
    else if (/\bmaximum\b/i.test(text) && windows.length) plan = "Maximum";
    else if (/\bpower\b/i.test(text) && windows.length) plan = "Power";
  }

  if (!windows.length) return null;
  // Weekly first, additional second, as the settings page orders them.
  windows.sort((a, b) => (a.name === "每周" ? 0 : 1) - (b.name === "每周" ? 0 : 1));
  return { plan, windows: withTotal(windows) };
}

// ---- fetchSubscriptionAction: the settings dialog's own data call ----
//
// The Settings → Usage meters are fed by a Next.js server action,
// fetchSubscriptionAction, POSTed to / with a Next-Action header and body
// [{"includeAgreement":true}]; the React Flight response carries
// {success:true, subscription:{tier:{name}, usage:{percentUsed,
// resetsAt (unix seconds)}, usageRowValueLabel, topupBalance, topupTotal,
// topupRowValueLabel}}. Shape and action-id discovery (settings-loader
// chunks → createServerReference id) adapted from token-monitor's web lane
// (MIT), itself adapted from CodexBar (MIT); fixtures there cite
// CodexBar's MuseAIPluginTests. The action id changes per deploy, so it is
// discovered from the signed-in page's chunks and cached in-process; a
// stale id answers 400/404/409 and triggers one rediscovery.

const actionIdCache = new Map(); // origin -> id

const chunkPaths = (text) =>
  [...new Set((String(text).match(/static\/(?:immutable\/)?chunks\/[\w~.\/-]+\.js/g) || [])
    .map((p) => `/_next/${p.replace(/\/{2,}/g, "/")}`))];

// createServerReference shapes vary per bundler version: id first or
// name first, single/double/backtick quotes, wider gaps. All anchor on
// the action name so a random hex string elsewhere cannot match.
const ACTION_ID_RES = [
  /["'`]([0-9a-f]{32,})["'`][\s\S]{0,2000}?["'`]fetchSubscriptionAction["'`]/,
  /["'`]fetchSubscriptionAction["'`][\s\S]{0,2000}?["'`]([0-9a-f]{32,})["'`]/,
  /fetchSubscriptionAction\s*[:=][^;]{0,2000}?["'`]([0-9a-f]{32,})["'`]/,
];
export function findActionId(text) {
  return findActionIds(text)[0] || "";
}

// All candidate ids near the action name, closest match first.
// Device 2026-12-26: the first discovered id POSTed back 200 with an
// empty body and no percentUsed — a sibling reference (e.g. the
// plans action) can sit nearer the name than the real id, so the
// caller tries each candidate until one returns a subscription.
export function findActionIds(text) {
  const src = String(text || "");
  const found = [];
  // Window around each exact name occurrence, not a lazy regex span:
  // a span starting at a sibling reference (fetchSubscriptionPlans
  // Action) swallows the real id on its way to the name, which is
  // exactly the empty-200 device failure.
  const NAME = "fetchSubscriptionAction";
  for (let at = src.indexOf(NAME); at >= 0; at = src.indexOf(NAME, at + NAME.length)) {
    // Skip the sibling: name must not be part of a longer identifier.
    if (/[A-Za-z]/.test(src[at + NAME.length] || "")) continue;
    const lo = Math.max(0, at - 600);
    const window = src.slice(lo, at + NAME.length + 600);
    for (const m of window.matchAll(/["'`]([0-9a-f]{32,})["'`]/g)) {
      const dist = Math.abs(lo + m.index - at);
      const prev = found.find((f) => f.id === m[1]);
      if (prev) prev.gap = Math.min(prev.gap, dist);
      else found.push({ id: m[1], gap: dist });
    }
  }
  if (!found.length) {
    for (const re of ACTION_ID_RES) {
      const id = re.exec(src)?.[1];
      if (id) found.push({ id, gap: 0 });
    }
  }
  return found.sort((a, b) => a.gap - b.gap).slice(0, 4).map((f) => f.id);
}
export { chunkPaths };

// Parse a Flight (or plain JSON) subscription response into {plan, windows}
// or null. Tolerant on resetsAt (unix s / ms / ISO) and tier (object or
// code string); percentUsed must be a real number, never invented.
export function parseSubscriptionFlight(text) {
  if (typeof text !== "string" || !text) return null;
  let sub = null;
  const consider = (row) => {
    if (row && typeof row === "object") {
      if (row.success === true && row.subscription) sub = row.subscription;
      else if (row.subscription && row.subscription.usage) sub = row.subscription;
      else if (row.usage && typeof row.usage === "object" && "percentUsed" in row.usage) sub = row;
    }
  };
  for (const line of text.split("\n")) {
    const m = /^[0-9a-f]+:(\{.*\})\s*$/.exec(line);
    if (!m) continue;
    try { consider(JSON.parse(m[1])); } catch { /* other Flight rows */ }
  }
  if (!sub) {
    try { consider(JSON.parse(text)); } catch { /* not JSON */ }
  }
  const percentRaw = sub?.usage?.percentUsed;
  const percent = typeof percentRaw === "string" ? Number(percentRaw) : percentRaw;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) return null;
  const rawReset = sub.usage.resetsAt;
  let resetsAt = "";
  if (typeof rawReset === "number" && rawReset > 0) {
    const ms = rawReset < 1e12 ? rawReset * 1000 : rawReset;
    if (Number.isFinite(new Date(ms).getTime())) resetsAt = new Date(ms).toISOString();
  } else if (typeof rawReset === "string" && Number.isFinite(Date.parse(rawReset))) {
    resetsAt = new Date(Date.parse(rawReset)).toISOString();
  }
  const leftOf = (label) => (typeof label === "string" ? /\(([^()]+)\)/.exec(label)?.[1] || "" : "");
  const weeklyLeft = leftOf(sub.usageRowValueLabel);
  const weeklyLeftTokens = tokensLeft(sub.usageRowValueLabel);
  const weeklyCounts = weeklyLeftTokens !== null && percent < 100
    ? countOf(weeklyLeftTokens, weeklyLeftTokens / (1 - percent / 100))
    : {};
  const windows = [{
    name: "每周",
    used: clampPct(percent),
    ...(resetsAt ? { resetsAt } : {}),
    ...weeklyCounts,
    ...(weeklyLeft && !weeklyCounts.limit ? { display: weeklyLeft } : {}),
  }];
  const topupLabel = sub.topupRowValueLabel || sub.topupLabel || "";
  const balance = sub.topupBalance;
  const total = sub.topupTotal;
  if ((Number.isFinite(total) && total > 0) || topupLabel) {
    const labelPct = /(\d+(?:\.\d+)?)\s*%\s*used/i.exec(topupLabel)?.[1];
    const used = labelPct !== undefined
      ? clampPct(Number(labelPct))
      : total > 0 && Number.isFinite(balance)
        ? clampPct(100 - (balance / total) * 100)
        : 0;
    const left = leftOf(topupLabel);
    const counts = total > 0 && Number.isFinite(balance)
      ? countOf(balance * TOKENS_PER_UNIT, total * TOKENS_PER_UNIT)
      : countOf(tokensLeft(topupLabel), tokensLeft(topupLabel) / (1 - used / 100));
    windows.push({ name: "额外额度", used, ...(used < 100 ? { credits: true } : {}), ...counts, ...(left && !counts.limit ? { display: left } : {}) });
  }
  const tierName = typeof sub.tier?.name === "string" ? sub.tier.name
    : typeof sub.tier === "string" ? (PLAN_NAMES[sub.tier] || sub.tier) : "";
  return { plan: tierName, windows: withTotal(windows) };
}

const kb = (n) => `${Math.round(n / 1024)}KB`;

// Read quota: subscription action first, signed-in page parse as fallback.
// Returns {plan, windows} on success; on failure {plan:"", windows:[],
// diagnostic} where diagnostic is a short, credential-free trace (paths,
// HTTP statuses, sizes, markers) for the account card's error line.
export async function fetchUsage(account, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const origin = normalizeSite(account?.site || DEFAULT_SITE, "endpoint");
  const cookie = cookieHeader(account?.cookies || {});
  const deadline = Date.now() + timeoutMs;
  const diag = [];
  const left = () => Math.max(1_000, deadline - Date.now());
  const request = async (path, init = {}) => {
    const res = await fetchWithTimeout(fetchImpl, `${origin}${path}`, {
      ...init,
      headers: { "User-Agent": DEFAULT_UA, ...(init.headers || {}) },
      redirect: "manual",
    }, { timeoutMs: Math.min(8_000, left()) });
    const text = await res.text();
    return { status: res.status, text, location: res.headers?.get?.("location") || "" };
  };

  let homeHtml = "";
  const discover = async () => {
    const page = await request("/", { headers: { Cookie: cookie, Accept: "text/html" } });
    homeHtml = page.text;
    diag.push(`首页 ${page.status}/${kb(page.text.length)}`);
    if (page.status !== 200) return [];
    // Page order, no settings-first sort: since muse.ai's Dec 2026
    // deploy the fetchSubscriptionAction reference is bundled into a
    // page chunk (CodexBar issue 2026-12-23: index 81 of 119), and
    // the lazy settings chunk no longer contains it. Sorting
    // settings-named chunks first only delays reaching it.
    const paths = chunkPaths(page.text).slice(0, 192);
    diag.push(`chunks ${paths.length}`);
    let scanned = "";
    let bytes = 0;
    let scannedCount = 0;
    const scan = async (list) => {
      for (let i = 0; i < list.length && Date.now() < deadline; i += 16) {
        const bodies = await Promise.all(list.slice(i, i + 16).map(async (p) => {
          try {
            const r = await request(p, { headers: { Accept: "*/*" } });
            return r.status === 200 ? r.text : "";
          } catch { return ""; }
        }));
        for (const body of bodies) {
          if (!body) continue;
          scannedCount++;
          bytes += body.length;
          const ids = findActionIds(body);
          if (ids.length) return ids;
          // Keep only the neighbourhood of relevant markers for the
          // settings-loader pass; whole chunks blow memory for nothing.
          for (const marker of ["Settings", "fetchSubscriptionAction", "createServerReference"]) {
            let at = body.indexOf(marker);
            while (at >= 0) {
              scanned += `\n${body.slice(Math.max(0, at - 400), at + 1200)}`;
              at = body.indexOf(marker, at + marker.length);
            }
          }
        }
        if (bytes > 12 * 1024 * 1024) return [];
      }
      return [];
    };
    let ids = await scan(paths);
    if (!ids.length) {
      // Settings loader indirection, shapes relaxed: .A(<id>) near a
      // Settings reference in either order, then chunk paths named in
      // the module definition neighbourhood.
      const moduleId =
        /\.A\((\d+)\)[^;]{0,300}Settings/.exec(scanned)?.[1] ||
        /Settings[^;]{0,300}\.A\((\d+)\)/.exec(scanned)?.[1];
      diag.push(moduleId ? "settings模块有" : "settings模块无");
      if (moduleId) {
        const defAt = scanned.search(new RegExp(`[,{\\[]${moduleId},`));
        const neighbourhood = defAt >= 0 ? scanned.slice(defAt, defAt + 4000) : scanned;
        const loaderPaths = chunkPaths(neighbourhood).filter((p) => !paths.includes(p));
        if (loaderPaths.length) ids = await scan(loaderPaths.slice(0, 32));
      }
    }
    const markers = (scanned.match(/fetchSubscriptionAction/g) || []).length;
    diag.push(`已扫 ${scannedCount}块/${kb(bytes)} 标记${markers}`);
    diag.push(ids.length ? `action候选${ids.length}` : "action未发现");
    return ids;
  };

  const post = (id, includeAgreement = false) => request("/", {
    method: "POST",
    body: JSON.stringify([{ includeAgreement }]),
    headers: {
      Cookie: cookie,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
      "Next-Action": id,
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    },
  });

  const tryAction = async (id, includeAgreement = false) => {
    const res = await post(id, includeAgreement).catch((e) => {
      diag.push(`action请求失败 ${e?.name || "error"}`);
      return null;
    });
    if (!res) return null;
    const head = res.text.replace(/[^\x20-\x7e]/g, "").slice(0, 60);
    diag.push(`action ${res.status}/${res.text.length}B${res.text.includes("percentUsed") ? "/有percentUsed" : "/无percentUsed"}${head ? `/${head}` : ""}`);
    if (res.status === 200) {
      const parsed = parseSubscriptionFlight(res.text);
      if (parsed) {
        actionIdCache.set(origin, id);
        return parsed;
      }
    }
    return null;
  };
  try {
    const cached = actionIdCache.get(origin) || "";
    if (cached) {
      const parsed = await tryAction(cached);
      if (parsed) return parsed;
      actionIdCache.delete(origin);
    }
    const ids = await discover();
    for (const id of ids) {
      const parsed = await tryAction(id);
      if (parsed) return parsed;
    }
    // One retry with the agreement flag on, in case this deploy
    // wants it (older shape); empty-200 was the device symptom.
    if (ids.length) {
      const parsed = await tryAction(ids[0], true);
      if (parsed) return parsed;
    }
  } catch (e) {
    diag.push(`订阅接口异常 ${e?.name || "error"}`);
  }

  // Fallback: the old signed-in page parse (home already fetched when
  // discovery ran; /subscriptions as a second page).
  try {
    if (!homeHtml) {
      const page = await request("/", { headers: { Cookie: cookie, Accept: "text/html" } });
      homeHtml = page.text;
      diag.push(`首页 ${page.status}/${kb(page.text.length)}`);
    }
    const fromHome = parseUsageHtml(homeHtml);
    if (fromHome) return fromHome;
    const sub = await request("/subscriptions", { headers: { Cookie: cookie, Accept: "text/html" } });
    diag.push(`/subscriptions ${sub.status}/${kb(sub.text.length)}${sub.text.includes("percentUsed") ? "/有percentUsed" : "/无percentUsed"}`);
    const parsed = parseUsageHtml(sub.text);
    if (parsed) return parsed;
  } catch (e) {
    diag.push(`页面解析异常 ${e?.name || "error"}`);
  }
  return { plan: "", windows: [], diagnostic: `额度未读到（${diag.join("；")}）` };
}
