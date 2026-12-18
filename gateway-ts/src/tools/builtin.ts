import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { repoRoot } from "../config.js";
import type { ToolDefinition } from "../types.js";

const WEATHER_CODES: Record<number, string> = {
  0: "晴", 1: "大致晴朗", 2: "局部多云", 3: "阴",
  45: "雾", 48: "雾凇",
  51: "小毛毛雨", 53: "毛毛雨", 55: "浓毛毛雨",
  56: "冻毛毛雨", 57: "浓冻毛毛雨",
  61: "小雨", 63: "中雨", 65: "大雨",
  66: "冻雨", 67: "强冻雨",
  71: "小雪", 73: "中雪", 75: "大雪", 77: "雪粒",
  80: "小阵雨", 81: "阵雨", 82: "强阵雨",
  85: "小阵雪", 86: "大阵雪",
  95: "雷阵雨", 96: "雷阵雨伴小冰雹", 99: "雷阵雨伴大冰雹",
};

interface GeoResult {
  name: string;
  latitude: number;
  longitude: number;
  country?: string;
  admin1?: string;
}

async function fetchJson(url: string, timeoutMs = 8000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url: string, timeoutMs = 12000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
    });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function geocode(city: string): Promise<GeoResult> {
  // Open-Meteo matches names literally, and Chinese place names are not
  // consistently indexed under their short form: "佛山" returns four tiny
  // villages (Yunnan, Chongqing, Sichuan, Henan) while the actual city is only
  // found as "佛山市" or "Foshan". Trying the short form first would therefore
  // answer confidently about the wrong place, so every candidate is scored and
  // the best one wins instead of whichever happened to come back first.
  const queries = [city];
  if (!/[市县区]$/.test(city)) queries.push(`${city}市`);

  const candidates: any[] = [];
  for (const q of queries) {
    // Collect from every spelling before choosing: stopping at the first query
    // that returns anything is exactly what picked the Yunnan village.
    candidates.push(...(await searchPlaces(q)));
  }
  if (!candidates.length) throw new Error(`找不到城市：${city}`);
  return pickBest(candidates) as GeoResult;
}

async function searchPlaces(query: string): Promise<any[]> {
  const url =
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}` +
    `&count=10&language=zh&format=json`;
  const data = await fetchJson(url);
  return Array.isArray(data?.results) ? data.results : [];
}

/**
 * Rank of a GeoNames feature code, biggest first.
 *
 * The code matters more than population here because Chinese entries often
 * have none: "佛山市" is PPLA2 (a prefecture-level city, 9M people) while the
 * same-named Yunnan village is PPLA4. Treating every PPLA* as equal would let
 * the village win.
 */
const FEATURE_RANK: Record<string, number> = {
  PPLC: 6,   // national capital
  PPLA: 5,   // seat of a first-order admin division (province)
  PPLA2: 4,  // seat of a second-order division (prefecture-level city)
  PPLA3: 3,  // seat of a third-order division (county)
  PPLA4: 2,  // seat of a fourth-order division (township)
  PPL: 1,    // generic populated place
};

/** Picks the candidate most likely to be the city the user meant. */
function pickBest(results: any[]): any | null {
  const usable = results.filter(
    (r) => r && typeof r.latitude === "number" && typeof r.longitude === "number",
  );
  if (!usable.length) return null;

  const score = (r: any): number => {
    const rank = FEATURE_RANK[String(r.feature_code ?? "")] ?? 0;
    const pop = typeof r.population === "number" ? r.population : 0;
    // Rank dominates; population only breaks ties between same-level places.
    return rank * 1e9 + pop;
  };

  return [...usable].sort((a, b) => score(b) - score(a))[0];
}

export const getWeather: ToolDefinition = {
  name: "get_weather",
  description: "查询指定城市当前的天气状况和气温。",
  parameters: {
    type: "object",
    properties: {
      city: { type: "string", description: "城市名称，例如 杭州" },
    },
    required: ["city"],
  },
  tiers: ["owner", "authorized", "public"],
  source: "builtin",
  available: true,
  async handler(args) {
    const city = String(args.city ?? "").trim();
    if (!city) throw new Error("缺少城市参数");
    const geo = await geocode(city);
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${geo.latitude}&longitude=${geo.longitude}` +
      `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m` +
      `&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`;
    const data = await fetchJson(url);
    const current = data?.current ?? {};
    const daily = data?.daily ?? {};
    const code = Number(current.weather_code);
    return {
      city: geo.name,
      region: [geo.country, geo.admin1].filter(Boolean).join(" "),
      condition: WEATHER_CODES[code] ?? `未知(${code})`,
      temperature_c: current.temperature_2m,
      feels_like_c: current.apparent_temperature,
      humidity_pct: current.relative_humidity_2m,
      wind_kmh: current.wind_speed_10m,
      high_c: daily.temperature_2m_max?.[0],
      low_c: daily.temperature_2m_min?.[0],
    };
  },
};

export const getTime: ToolDefinition = {
  name: "get_time",
  description: "获取当前日期和时间。",
  parameters: {
    type: "object",
    properties: {
      timezone: { type: "string", description: "IANA 时区，例如 Asia/Shanghai，默认本地时区" },
    },
  },
  tiers: ["owner", "authorized", "public"],
  source: "builtin",
  available: true,
  async handler(args) {
    const tz = typeof args.timezone === "string" && args.timezone ? args.timezone : "Asia/Shanghai";
    let formatted: string;
    try {
      formatted = new Intl.DateTimeFormat("zh-CN", {
        timeZone: tz,
        dateStyle: "full",
        timeStyle: "medium",
      }).format(new Date());
    } catch {
      throw new Error(`无效时区：${tz}`);
    }
    return { timezone: tz, datetime: formatted, iso: new Date().toISOString() };
  },
};

/** Directories a file may be sent from, relative to the repo root. */
const SENDABLE_DIRS = ["data", "output"];

/** Resolves a requested path and refuses anything outside SENDABLE_DIRS. */
function resolveSendableFile(raw: string): { path: string; name: string } {
  const requested = raw.trim();
  if (!requested) throw new Error("缺少文件路径");
  const absolute = isAbsolute(requested) ? requested : resolve(repoRoot, requested);

  // Lexical pre-check first: it touches no filesystem state, so a clearly
  // outside path is rejected without doubling as an existence oracle.
  const lexicallyAllowed = SENDABLE_DIRS.some((dir) => {
    const root = resolve(repoRoot, dir);
    const rel = relative(root, absolute);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  });
  if (!lexicallyAllowed) {
    throw new Error(`只能发送 ${SENDABLE_DIRS.join("/")} 下的文件：${requested}`);
  }

  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new Error(`文件不存在：${requested}`);
  }
  // Resolve symlinks before the prefix check: `resolve` is purely lexical, so
  // a link inside output/ pointing outside the repo would pass a naive check
  // and let the file be read from anywhere on disk.
  const real = realpathSync(absolute);
  const allowed = SENDABLE_DIRS.some((dir) => {
    const root = resolve(repoRoot, dir);
    if (!existsSync(root)) return false;
    const realRoot = realpathSync(root);
    const rel = relative(realRoot, real);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  });
  if (!allowed) {
    throw new Error(`只能发送 ${SENDABLE_DIRS.join("/")} 下的文件：${requested}`);
  }
  // Absolute path: OneBot resolves a relative path against NapCat's own
  // working directory, not this repo, so a relative path would miss the file.
  return { path: real, name: requested.split(/[\\/]/).pop() ?? requested };
}

/**
 * Hands a file to the gateway so the pipeline uploads it to QQ.
 *
 * The tool itself only validates and returns a `files` entry; the actual
 * upload happens in Pipeline.deliverFiles, which knows whether the turn came
 * from a group or a private chat.
 */
export const sendFile: ToolDefinition = {
  name: "send_file",
  description:
    "把一个文件发送给用户。路径必须在 data/ 或 output/ 目录下。",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "文件路径，相对仓库根目录，例如 output/report.pdf",
      },
      name: {
        type: "string",
        description: "发送时显示的文件名，默认用原文件名",
      },
    },
    required: ["path"],
  },
  tiers: ["owner", "authorized"],
  source: "builtin",
  available: true,
  // In a group the file goes to the group; private turns upload it to the
  // requester's DM.
  group_visibility: "public",
  async handler(args) {
    const resolved = resolveSendableFile(String(args.path ?? ""));
    const name = String(args.name ?? "").trim() || resolved.name;
    return {
      ok: true,
      path: resolved.path,
      name,
      note: "文件会在本轮回复时发送。",
      files: [{ path: resolved.path, name }],
    };
  },
};

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, digits) => {
      const code = Number(digits);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function cleanXmlText(raw: string): string {
  const cdata = [...raw.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map(m => m[1]).join(" ");
  const base = cdata || raw;
  return decodeXmlEntities(base.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export interface BingSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface NewsSearchResult {
  title: string;
  url: string;
  source?: string;
  published?: string;
}

function rssField(body: string, tag: string): string {
  const found = body.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return found ? found[1] : "";
}

/** Bing's RSS endpoint is stable, keyless and easy to parse without extra deps. */
export function parseBingRss(xml: string): BingSearchResult[] {
  const results: BingSearchResult[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const body = match[1];
    const title = cleanXmlText(rssField(body, "title"));
    const rawLink = rssField(body, "link").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
    const url = decodeXmlEntities(rawLink).trim();
    const snippet = cleanXmlText(rssField(body, "description"));
    if (title && url) results.push({ title, url, snippet });
  }
  return results;
}

function unwrapBingNewsUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (/(^|\.)bing\.com$/i.test(parsed.hostname) && parsed.pathname.toLowerCase().includes("/news/apiclick")) {
      const real = parsed.searchParams.get("url");
      if (real) return real;
    }
  } catch { /* keep the original link */ }
  return url;
}

export function parseNewsRss(xml: string, limit = 10): NewsSearchResult[] {
  const results: NewsSearchResult[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const body = match[1];
    const title = cleanXmlText(rssField(body, "title"));
    const rawLink = rssField(body, "link").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
    const url = unwrapBingNewsUrl(decodeXmlEntities(rawLink).trim());
    const source = cleanXmlText(rssField(body, "source"));
    const published = decodeXmlEntities(rssField(body, "pubDate")).trim();
    if (!title || !url) continue;
    const result: NewsSearchResult = { title, url };
    if (source) {
      result.source = source;
      const suffix = " - " + source;
      if (result.title.endsWith(suffix)) result.title = result.title.slice(0, -suffix.length);
    }
    if (published) result.published = published;
    results.push(result);
    if (results.length >= limit) break;
  }
  return results;
}

const NEWS_INTENT_RE = /(新闻|快讯|资讯|热搜|头条|时事|news|headlines?|breaking)/i;
const NEWS_TOPIC_RE = /(消息|动态|进展|发布|事件|update|updates|release)/i;
const RECENCY_QUERY_RE = /(最新|今日|今天|实时|最近|latest|today|breaking)/i;

/** Strips polite/imperative wrappers so search engines see the topic itself. */
export function normalizeSearchQuery(raw: string): string {
  let query = String(raw || "").replace(/\s+/g, " ").trim();
  query = query.replace(
    /^(?:请问|请|麻烦)?(?:帮我|给我)?(?:搜一下|搜索一下|搜索|搜搜|查一下|查查|查询|看看|找一下|找找)\s*/u,
    "",
  );
  query = query.replace(/[\s,，]*(?:谢谢|麻烦了|拜托|呗|吧)[。.!！?？]*$/u, "").trim();
  return query || String(raw || "").trim();
}

function isNewsQuery(query: string): boolean {
  return NEWS_INTENT_RE.test(query)
    || (RECENCY_QUERY_RE.test(query) && NEWS_TOPIC_RE.test(query));
}

function dedupeByUrl<T extends { url: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = item.url.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** Bare root URLs are usually portal homepages, not the result the user asked for. */
function isBareHomepage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.pathname.replace(/\/+$/, "") === "" && !parsed.search;
  } catch {
    return false;
  }
}

function sortByPublished<T extends { published?: string }>(items: T[]): T[] {
  return items
    .map((item, index) => ({
      item,
      index,
      ts: item.published ? Date.parse(item.published) : Number.NaN,
    }))
    .sort((a, b) => {
      const left = Number.isFinite(a.ts) ? a.ts : Number.NEGATIVE_INFINITY;
      const right = Number.isFinite(b.ts) ? b.ts : Number.NEGATIVE_INFINITY;
      return right - left || a.index - b.index;
    })
    .map(entry => entry.item);
}

function googleNewsUrl(query: string, recencyOnly: boolean): string {
  const chinese = /[\u4e00-\u9fff]/.test(query);
  const search = recencyOnly ? `${query} when:7d` : query;
  const locale = chinese ? "hl=zh-CN&gl=CN&ceid=CN:zh-Hans" : "hl=en-US&gl=US&ceid=US:en";
  return `https://news.google.com/rss/search?q=${encodeURIComponent(search)}&${locale}`;
}

function bingNewsUrl(query: string): string {
  return `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&setmkt=en-US&setlang=en-US`;
}

function envValue(name: string): string {
  return String(process.env[name] || "").trim();
}

interface PaidSearchResult {
  title: string;
  url: string;
  snippet: string;
  source?: string;
  published?: string;
}

async function searchTavily(query: string, count: number, news: boolean): Promise<Record<string, unknown> | null> {
  const key = envValue("TAVILY_API_KEY");
  if (!key) return null;
  try {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        api_key: key,
        query,
        max_results: Math.max(1, Math.min(10, count)),
        search_depth: "basic",
        topic: news ? "news" : "general",
        include_answer: false,
        ...(news ? { days: 7 } : {}),
      }),
    });
    if (!res.ok) return null;
    const data = await res.json() as { results?: Array<Record<string, unknown>> };
    const results: PaidSearchResult[] = (Array.isArray(data.results) ? data.results : [])
      .map(item => ({
        title: String(item.title ?? "").trim(),
        url: String(item.url ?? "").trim(),
        snippet: String(item.content ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
        ...(item.published_date ? { published: String(item.published_date) } : {}),
      }))
      .filter(item => item.title && item.url);
    if (!results.length) return null;
    return {
      query,
      kind: news ? "news" : "web",
      engine: "tavily",
      count: results.length,
      results,
      note: "",
    };
  } catch {
    return null;
  }
}

async function searchSerper(query: string, count: number, news: boolean): Promise<Record<string, unknown> | null> {
  const key = envValue("SERPER_API_KEY");
  if (!key) return null;
  try {
    const chinese = /[\u4e00-\u9fff]/.test(query);
    const endpoint = news ? "https://google.serper.dev/news" : "https://google.serper.dev/search";
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-KEY": key },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        q: query,
        num: Math.max(1, Math.min(10, count)),
        hl: chinese ? "zh-cn" : "en",
        gl: chinese ? "cn" : "us",
      }),
    });
    if (!res.ok) return null;
    const data = await res.json() as { organic?: Array<Record<string, unknown>>; news?: Array<Record<string, unknown>> };
    const items = news ? (data.news || []) : (data.organic || []);
    const results: PaidSearchResult[] = items
      .map(item => ({
        title: String(item.title ?? "").trim(),
        url: String(item.link ?? item.url ?? "").trim(),
        snippet: String(item.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
        ...(item.source ? { source: String(item.source) } : {}),
        ...(item.date ? { published: String(item.date) } : {}),
      }))
      .filter(item => item.title && item.url);
    if (!results.length) return null;
    return {
      query,
      kind: news ? "news" : "web",
      engine: "serper",
      count: results.length,
      results,
      note: "",
    };
  } catch {
    return null;
  }
}

export const webSearch: ToolDefinition = {
  name: "web_search",
  description:
    "搜索网页和新闻并返回标题、链接、来源或摘要（免 API Key）。新闻、最新、今日、热搜类查询会自动走新闻源返回近期文章；其他查询走 Bing 网页。需要正文细节时再用网页读取工具打开结果链接。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词，尽量具体" },
      count: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "返回结果条数，默认 5，最多 10",
      },
    },
    required: ["query"],
  },
  tiers: ["owner", "authorized", "public"],
  source: "builtin",
  available: true,
  async handler(args) {
    const originalQuery = String(args.query ?? "").trim();
    if (!originalQuery) throw new Error("缺少搜索关键词");
    const query = normalizeSearchQuery(originalQuery) || originalQuery;
    const count = Math.max(1, Math.min(10, Number(args.count) || 5));
    const news = isNewsQuery(query);

    const provider = envValue("SEARCH_PROVIDER").toLowerCase();
    const paidProviders = provider === "free"
      ? []
      : provider === "tavily"
        ? [searchTavily, searchSerper]
        : provider === "serper"
          ? [searchSerper, searchTavily]
          : [searchTavily, searchSerper];
    for (const searchProvider of paidProviders) {
      const paid = await searchProvider(query, count, news);
      if (paid) return paid;
    }

    if (news) {
      const newsSources = [
        { engine: "google-news", url: googleNewsUrl(query, RECENCY_QUERY_RE.test(query)) },
        { engine: "bing-news", url: bingNewsUrl(query) },
      ];
      for (const source of newsSources) {
        try {
          const xml = await fetchText(source.url, 9000);
          const results = sortByPublished(dedupeByUrl(parseNewsRss(xml, 50))).slice(0, count);
          if (results.length) {
            return {
              query,
              kind: "news",
              engine: source.engine,
              count: results.length,
              results,
              note: "",
            };
          }
        } catch { /* try the next news source */ }
      }
    }

    const hosts = ["https://cn.bing.com/search", "https://www.bing.com/search"];
    let hadOkResponse = false;
    let lastError = "";
    for (const host of hosts) {
      try {
        const xml = await fetchText(`${host}?q=${encodeURIComponent(query)}&format=rss`);
        hadOkResponse = true;
        const parsed = dedupeByUrl(parseBingRss(xml));
        const nonHomepages = parsed.filter(item => !isBareHomepage(item.url));
        const results = (nonHomepages.length >= 2 ? nonHomepages : parsed).slice(0, count);
        if (results.length) {
          return { query, kind: "web", engine: "bing", count: results.length, results, note: "" };
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (!hadOkResponse && lastError) {
      throw new Error("搜索请求失败：" + lastError);
    }
    return {
      query,
      kind: "web",
      engine: "bing",
      count: 0,
      results: [],
      note: "没有返回结果。可以换个关键词再试，或使用其他搜索工具。",
    };
  },
};

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  return `${Math.max(1, minutes)} 分钟`;
}

async function amapGet(path: string, params: Record<string, string>): Promise<any> {
  const key = envValue("AMAP_KEY");
  if (!key) {
    throw new Error("未配置高德地图 AMAP_KEY，请在 deploy/.env 设置 AMAP_KEY 后重启 gateway");
  }
  const query = new URLSearchParams({ key, output: "JSON", ...params });
  const res = await fetch(`https://restapi.amap.com${path}?${query.toString()}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`高德接口 HTTP ${res.status}`);
  const data = await res.json() as { status?: string; info?: string; infocode?: string } & Record<string, unknown>;
  if (String(data.status) !== "1") {
    throw new Error(`高德接口返回错误：${String(data.info || data.infocode || "unknown")}`);
  }
  return data;
}

async function amapGeocode(address: string, city: string): Promise<{ location: string; formatted: string }> {
  if (/^\d{1,3}(?:\.\d+)?,\s*\d{1,3}(?:\.\d+)?$/.test(address)) {
    return { location: address.replace(/\s+/g, ""), formatted: address };
  }
  const data = await amapGet("/v3/geocode/geo", {
    address,
    ...(city ? { city } : {}),
  });
  const geocodes = Array.isArray(data.geocodes) ? data.geocodes : [];
  const first = geocodes[0];
  if (!first || !first.location) throw new Error(`找不到地点：${address}`);
  return {
    location: String(first.location),
    formatted: String(first.formatted_address || address),
  };
}

function transitLines(transit: any): string[] {
  const lines: string[] = [];
  for (const segment of (Array.isArray(transit?.segments) ? transit.segments : []).slice(0, 6)) {
    const walking = Number(segment?.walking?.distance);
    if (Number.isFinite(walking) && walking > 0) lines.push(`步行 ${Math.round(walking)} 米`);
    const bus = (segment?.bus?.buslines || [])[0];
    if (bus?.name) lines.push(String(bus.name));
    if (segment?.railway?.name) lines.push(String(segment.railway.name));
  }
  return lines.slice(0, 8);
}

export const mapSearch: ToolDefinition = {
  name: "map_search",
  description:
    "高德地图地点搜索：查城市或附近的地点、商家、景点，返回名称、地址、区域、坐标和电话。需要配置 AMAP_KEY。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词，例如 火锅、加油站、故宫" },
      city: { type: "string", description: "城市名，例如 佛山；建议填写，能显著提高准确度" },
      near: { type: "string", description: "可选，中心点坐标“经度,纬度”；填写后按附近搜索" },
      count: { type: "integer", minimum: 1, maximum: 10, description: "返回条数，默认 5" },
    },
    required: ["query"],
  },
  tiers: ["owner", "authorized", "public"],
  source: "builtin",
  available: true,
  async handler(args) {
    const rawQuery = String(args.query ?? "").trim();
    if (!rawQuery) throw new Error("缺少搜索关键词 query");
    const city = String(args.city ?? "").trim();
    const near = String(args.near ?? "").trim();
    const query = near ? rawQuery : rawQuery.replace(/^(?:附近的?|周边)/u, "").trim() || rawQuery;
    const count = Math.max(1, Math.min(10, Number(args.count) || 5));
    const data = near
      ? await amapGet("/v3/place/around", {
          location: near,
          keywords: query,
          offset: String(count),
          page: "1",
          extensions: "base",
          ...(city ? { city } : {}),
        })
      : await amapGet("/v3/place/text", {
          keywords: query,
          offset: String(count),
          page: "1",
          extensions: "base",
          ...(city ? { city } : {}),
        });
    const pois = (Array.isArray(data.pois) ? data.pois : [])
      .map((poi: any) => ({
        name: String(poi?.name || "").trim(),
        address: typeof poi?.address === "string" ? poi.address : "",
        type: typeof poi?.type === "string" ? poi.type.split(";").filter(Boolean).slice(-1)[0] || poi.type : "",
        city: typeof poi?.cityname === "string" ? poi.cityname : "",
        district: typeof poi?.adname === "string" ? poi.adname : "",
        location: typeof poi?.location === "string" ? poi.location : "",
        tel: typeof poi?.tel === "string" ? poi.tel : "",
      }))
      .filter((poi: { name: string }) => poi.name);
    return {
      query,
      city,
      near: near || null,
      count: pois.length,
      results: pois,
      note: pois.length ? "" : "高德没有找到匹配地点，可以换个关键词或填写城市再试。",
    };
  },
};

export const mapRoute: ToolDefinition = {
  name: "map_route",
  description:
    "高德路线规划：输入起点和终点（地名或“经度,纬度”），返回驾车/步行/公交的预计时间、距离和主要路线。需要配置 AMAP_KEY；公交规划需要提供城市。",
  parameters: {
    type: "object",
    properties: {
      origin: { type: "string", description: "起点，地名或“经度,纬度”" },
      destination: { type: "string", description: "终点，地名或“经度,纬度”" },
      city: { type: "string", description: "城市名，公交规划必填，地名解析也建议填写" },
      mode: {
        type: "string",
        enum: ["driving", "walking", "transit"],
        description: "出行方式：driving 驾车（默认）、walking 步行、transit 公交",
      },
    },
    required: ["origin", "destination"],
  },
  tiers: ["owner", "authorized", "public"],
  source: "builtin",
  available: true,
  async handler(args) {
    const originText = String(args.origin ?? "").trim();
    const destinationText = String(args.destination ?? "").trim();
    if (!originText || !destinationText) throw new Error("缺少起点 origin 或终点 destination");
    const city = String(args.city ?? "").trim();
    const mode = ["driving", "walking", "transit"].includes(String(args.mode))
      ? String(args.mode)
      : "driving";
    const origin = await amapGeocode(originText, city);
    const destination = await amapGeocode(destinationText, city);
    if (mode === "transit") {
      if (!city) throw new Error("公交路线规划需要提供城市 city，例如 佛山");
      const data = await amapGet("/v3/direction/transit/integrated", {
        origin: origin.location,
        destination: destination.location,
        city,
      });
      const transits = Array.isArray(data?.route?.transits) ? data.route.transits : [];
      const routes = transits.slice(0, 3).map((transit: any) => ({
        duration_text: formatDuration(Number(transit?.duration) || 0),
        cost: Number(transit?.cost) || 0,
        walking_distance_m: Number(transit?.walking_distance) || 0,
        lines: transitLines(transit),
      }));
      return {
        mode,
        origin: origin.formatted,
        destination: destination.formatted,
        count: routes.length,
        routes,
        note: routes.length ? "" : "高德没有返回公交方案，可以换用驾车模式或检查城市。",
      };
    }
    const path = mode === "walking" ? "/v3/direction/walking" : "/v3/direction/driving";
    const data = await amapGet(path, {
      origin: origin.location,
      destination: destination.location,
      extensions: "base",
    });
    const paths = Array.isArray(data?.route?.paths) ? data.route.paths : [];
    const routes = paths.slice(0, 3).map((route: any) => ({
      distance_m: Number(route?.distance) || 0,
      duration_text: formatDuration(Number(route?.duration) || 0),
      main_steps: (Array.isArray(route?.steps) ? route.steps : [])
        .slice(0, 5)
        .map((step: any) => String(step?.instruction || "").trim())
        .filter(Boolean),
    }));
    return {
      mode,
      origin: origin.formatted,
      destination: destination.formatted,
      count: routes.length,
      routes,
      note: routes.length ? "" : "高德没有返回可行路线，可以检查起点终点或换一种出行方式。",
    };
  },
};

export const builtinTools: ToolDefinition[] = [
  getWeather, getTime, sendFile, webSearch, mapSearch, mapRoute,
];

/**
 * Test seam for the geocoding ranking. Exported so the "佛山" regression can be
 * asserted without hitting the network.
 */
export function pickCityMatchForTest(results: any[]): any | null {
  return pickBest(results);
}
