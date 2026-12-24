import { createHash, createHmac } from "node:crypto";

export const INFERHUB = "https://snap-access.cn-north-4.myhuaweicloud.com";
export const OPENGW_HOST = "https://opengw.developer.huaweicloud.com";
export const SNAP_STATISTICS_URL = `${INFERHUB}/snap-manager/v1/statistics/plugin`;
export const BENEFIT_BALANCE_URL = `${OPENGW_HOST}/api/v1/user/tokens/balance`;
export const PACKAGE_CREDIT_PAGE_URL = `${INFERHUB}/snap-manager/v1/package/credit/page`;

export const SIGNED_HOSTS = new Set([INFERHUB, OPENGW_HOST].map((u) => new URL(u).host));

const SNAP_EXTRA_HEADERS = { "Agent-Type": "PromptCenter", "X-Language": "zh-cn" };
const REQUEST_TIMEOUT_MS = 15_000;
const BEIJING_MS = 8 * 3600 * 1000;

const CREDIT_METRIC_LABELS = {
  usageTotalPackageCredit: "总积分",
  usageBasicPackageCredit: "基础积分包",
  usageOnDemandPackageCredit: "按需积分包",
  usageBonusPackageCredit: "赠送积分包",
};
const TOTAL_CREDIT_METRIC = "usageTotalPackageCredit";
const MONTHLY_CREDIT_METRICS = new Set(["usageTotalPackageCredit", "usageBasicPackageCredit"]);

const sha256hex = (data) => createHash("sha256").update(data).digest("hex");
const EMPTY_BODY_SHA256 = sha256hex("");

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function clamp(n) {
  return Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));
}

function firstOf(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function asRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
}

export function safeJson(text) {
  try {
    const parsed = JSON.parse(String(text || ""));
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

export function beijingDay(at = Date.now()) {
  return new Date(at + BEIJING_MS).toISOString().slice(0, 10);
}

export function nextBeijingMidnight(at = Date.now()) {
  return Date.parse(`${beijingDay(at)}T00:00:00+08:00`) + 86_400_000;
}

export function vendorDate(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v;
  if (typeof v !== "string" || !v.trim()) return undefined;
  const s = v.trim();
  if (/^\d+$/.test(s)) return vendorDate(Number(s));
  const local = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?$/.exec(s);
  const at = local ? Date.parse(`${local[1]}T${local[2] ?? "00:00:00"}+08:00`) : Date.parse(s);
  return Number.isNaN(at) ? undefined : at;
}

export function hwUrlEncode(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function canonicalURI(p) {
  return p.endsWith("/") ? p : `${p}/`;
}

export function canonicalQuery(url) {
  return [...url.searchParams.entries()]
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${hwUrlEncode(k)}=${hwUrlEncode(v)}`)
    .join("&");
}

function sdkDate(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}T${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}Z`;
}

export function isSignedHostUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && SIGNED_HOSTS.has(u.host);
  } catch {
    return false;
  }
}

export function signHuaweiRequest({ method, url, headers, ak, sk, data, now }) {
  const h = {};
  for (const [k, v] of new Headers(headers)) {
    h[k.toLowerCase()] = String(v);
  }
  if ((h["content-type"] ?? "").includes("multipart/form-data")) {
    delete h["content-type"];
  }
  const date = sdkDate(now);
  h["x-sdk-date"] = date;
  h["host"] = url.host;
  const keys = Object.keys(h).sort();
  const signedHeaders = keys.join(";");
  const canonicalHeaders = keys.map((k) => `${k}:${h[k]}\n`).join("");
  const payload =
    data === undefined || data === null
      ? EMPTY_BODY_SHA256
      : data instanceof Uint8Array || typeof data === "string"
        ? sha256hex(data)
        : sha256hex(JSON.stringify(data));
  const canonical = [
    method.toUpperCase(),
    canonicalURI(url.pathname),
    canonicalQuery(url),
    canonicalHeaders,
    signedHeaders,
    payload,
  ].join("\n");
  const toSign = ["SDK-HMAC-SHA256", date, sha256hex(canonical)].join("\n");
  const signature = createHmac("sha256", sk).update(toSign).digest("hex");
  const out = new Headers();
  for (const k of keys) {
    if (k !== "host") out.set(k, h[k]);
  }
  out.set("Authorization", `SDK-HMAC-SHA256 Access=${ak},SignedHeaders=${signedHeaders},Signature=${signature}`);
  return out;
}

export function signFor(cred, method, rawUrl, body = new Uint8Array(), now) {
  if (!isSignedHostUrl(rawUrl)) {
    throw new Error(`refusing to sign request to disallowed host: ${rawUrl}`);
  }
  const h = { "x-security-token": cred.security_token || "" };
  if (method.toUpperCase() !== "GET") h["content-type"] = "application/json";
  return signHuaweiRequest({
    method,
    url: new URL(rawUrl),
    headers: h,
    ak: cred.access_key_id,
    sk: cred.secret_access_key,
    data: body,
    now,
  });
}

export function formatCredit(n) {
  const v = Math.max(0, Number.isFinite(n) ? n : 0);
  if (v >= 1e8) return `${(v / 1e8).toFixed(1)}亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
  return String(Math.round(v));
}

export function mapUsageToQuota(statsRaw, benefitRaw, { now = Date.now() } = {}) {
  let data = statsRaw;
  if (statsRaw && typeof statsRaw.code === "number") {
    if (statsRaw.code !== 0) {
      return {
        error: firstOf(statsRaw.message, statsRaw.msg, `CodeArts code ${statsRaw.code}`),
        windows: [],
      };
    }
    data = asRecord(statsRaw.data);
  }
  if (!data || typeof data !== "object") {
    return { error: "无法解析 CodeArts 额度响应", windows: [] };
  }

  const pkg = asRecord(data.package);
  const plan = firstOf(pkg.package_name_cn, pkg.package_name_en, pkg.spec_code);
  const resetMs = vendorDate(data.end_date);
  const resetsAt = resetMs ? new Date(resetMs).toISOString() : undefined;

  const metrics = Array.isArray(data.metrics) ? data.metrics : [];
  const windows = [];
  let totalRemainDisplay = "";

  for (const item of metrics) {
    const rec = asRecord(item);
    const label = CREDIT_METRIC_LABELS[rec.name];
    if (!label) continue;
    const limit = num(rec.package_credit_amount);
    const remain = num(rec.package_credit_remain);
    if (limit <= 0 && remain <= 0) continue;
    const used = Math.max(0, limit - remain);
    const usedPercent = clamp(limit > 0 ? (used / limit) * 100 : 0);
    const expiring = num(rec.package_credit_expiring_amount);
    const display = `${formatCredit(used)} / ${formatCredit(limit)}${expiring > 0 ? ` · ${formatCredit(expiring)} 即将过期` : ""}`;
    if (rec.name === TOTAL_CREDIT_METRIC) {
      totalRemainDisplay = `剩余 ${formatCredit(remain)} 积分`;
    }
    windows.push({
      name: label,
      ...(rec.name !== TOTAL_CREDIT_METRIC ? { group: "积分明细" } : {}),
      usedPercent: Math.round(usedPercent * 10) / 10,
      ...(MONTHLY_CREDIT_METRICS.has(rec.name) && resetsAt ? { resetsAt } : {}),
      display,
    });
  }

  const totalLabel = CREDIT_METRIC_LABELS[TOTAL_CREDIT_METRIC];
  windows.sort((a, b) => (a.name === totalLabel ? -1 : b.name === totalLabel ? 1 : 0));

  if (benefitRaw) {
    const rec = asRecord(asRecord(benefitRaw).result ?? asRecord(benefitRaw).data ?? benefitRaw);
    const limit = num(rec.daily_token_limit);
    if (limit > 0) {
      const used = Math.max(0, Math.min(num(rec.daily_tokens_used), limit));
      const usedPercent = clamp((used / limit) * 100);
      windows.push({
        name: "每日免费额度",
        group: "免费池",
        usedPercent: Math.round(usedPercent * 10) / 10,
        spanSeconds: 86_400,
        resetsAt: new Date(nextBeijingMidnight(now)).toISOString(),
        display: `${formatCredit(used)} / ${formatCredit(limit)}`,
      });
    }
  }

  return {
    ...(plan ? { plan } : {}),
    ...(totalRemainDisplay ? { balance: totalRemainDisplay } : {}),
    ...(resetsAt ? { until: resetsAt } : {}),
    windows,
    ...(windows.length === 0 ? { error: "当前账号暂无积分额度" } : {}),
  };
}

export async function fetchCodeArtsQuota(cred, fetcher = fetch, { borrowed = false } = {}) {
  if (!cred?.access_key_id || !cred?.secret_access_key) {
    return { error: "缺少 CodeArts 华为云凭据（AK/SK）", windows: [], markLapsed: false };
  }
  const hasRefresh = Boolean(typeof cred.refresh_token === "string" && cred.refresh_token.trim());
  const expiresAt = vendorDate(cred.expires_at);
  if (expiresAt && expiresAt <= Date.now()) {
    if (borrowed) {
      return {
        error: "Magpie 中的 CodeArts 临时凭据已过期，暂无法查询积分（不影响本机 CLI 登录态）",
        staleReason: "borrowed_expired",
        windows: [],
        markLapsed: false,
      };
    }
    if (hasRefresh) {
      return {
        error: "CodeArts 临时访问凭据待 CLI 自动续期，暂无法查询积分",
        staleReason: "refreshable_expired",
        windows: [],
        markLapsed: false,
      };
    }
    return { error: "CodeArts 临时凭据已过期，请重新登录", windows: [], markLapsed: true };
  }

  const readSigned = async (url, extraHeaders = {}) => {
    const headers = signFor(cred, "GET", url, new Uint8Array());
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    const res = await fetcher(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  };

  let statsRes;
  try {
    statsRes = await readSigned(SNAP_STATISTICS_URL, SNAP_EXTRA_HEADERS);
  } catch (e) {
    return { error: `查询 CodeArts 额度失败: ${e?.message || e}`, windows: [], markLapsed: false };
  }
  if (statsRes.status === 401 || statsRes.status === 403) {
    if (borrowed) {
      return {
        error: `Magpie 中的 CodeArts 凭据已失效（HTTP ${statsRes.status}），暂无法查询积分（不影响本机 CLI 登录态）`,
        staleReason: "borrowed_rejected",
        windows: [],
        markLapsed: false,
      };
    }
    if (hasRefresh) {
      return {
        error: `CodeArts 临时访问凭据已失效（HTTP ${statsRes.status}），待 CLI 自动续期后可查询积分`,
        staleReason: "refreshable_rejected",
        windows: [],
        markLapsed: false,
      };
    }
    return { error: `CodeArts 登录态已失效（HTTP ${statsRes.status}），请重新登录`, windows: [], markLapsed: true };
  }
  if (!statsRes.ok) {
    return { error: `CodeArts 额度接口返回 HTTP ${statsRes.status}`, windows: [], markLapsed: false };
  }

  let benefitJson = null;
  try {
    const bRes = await readSigned(BENEFIT_BALANCE_URL);
    if (bRes.ok) benefitJson = safeJson(bRes.text);
  } catch {
    // best-effort: accounts without a free benefit pool are normal
  }

  const mapped = mapUsageToQuota(safeJson(statsRes.text), benefitJson);
  return { ...mapped, markLapsed: false };
}
