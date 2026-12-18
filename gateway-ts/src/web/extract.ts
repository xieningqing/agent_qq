import { lookup as dnsLookup, Resolver } from "node:dns/promises";
import { isIP } from "node:net";

export interface ExtractedPage {
  ok: boolean;
  url: string;
  finalUrl: string;
  title: string;
  siteName: string;
  description: string;
  text: string;
  truncated: boolean;
  fetchedAt: number;
  cached?: boolean;
  error?: string;
}

export interface ExtractOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<string[]>;
  maxBytes?: number;
  maxChars?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  cacheTtlMs?: number;
}

type LookupFn = (hostname: string) => Promise<string[]>;

const cache = new Map<string, { page: ExtractedPage; expires: number }>();
const PRIVATE_V4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const;

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function isPrivateIPv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return true;
  return PRIVATE_V4.some(([network, bits]) => {
    const base = ipv4ToInt(network)!;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (base & mask);
  });
}

export function isProxyFakeIp(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return false;
  const base = ipv4ToInt("198.18.0.0")!;
  const mask = (0xfffffffe << 16) >>> 0;
  return (value & mask) === (base & mask);
}

export function isPrivateIPv6(ip: string): boolean {
  const value = ip.replace(/^\[|\]$/g, "").toLowerCase();
  if (value.includes(".")) {
    const mapped = value.slice(value.lastIndexOf(":") + 1);
    if (isIP(mapped) === 4) return isPrivateIPv4(mapped);
  }
  if (value === "::" || value === "::1") return true;
  if (/^f[cd]/.test(value)) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (/^ff/.test(value)) return true;
  if (value.startsWith("2001:db8:")) return true;
  if (value.startsWith("64:ff9b:")) return true;
  return false;
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIPv4(address);
  if (family === 6) return isPrivateIPv6(address);
  return true;
}

async function defaultLookup(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map(r => r.address);
}

export async function assertPublicHttpUrl(raw: string, lookupImpl: LookupFn = defaultLookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("网址格式不正确");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只支持 http/https 网址");
  if (url.username || url.password) throw new Error("网址不能包含账号或密码");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) throw new Error("不能访问本机或内网地址");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error("不能访问本机或内网地址");
    return url;
  }
  let addresses: string[];
  try {
    addresses = await lookupImpl(host);
  } catch {
    throw new Error("无法解析网址域名");
  }
  if (!addresses.length) throw new Error("无法解析网址域名");
  const privateAnswers = addresses.filter(isPrivateAddress);
  if (privateAnswers.length && !privateAnswers.every(isProxyFakeIp)) {
    throw new Error("不能访问本机或内网地址");
  }
  if (privateAnswers.length) {
    try {
      const resolver = new Resolver({ timeout: 2500, tries: 1 });
      resolver.setServers(["1.1.1.1", "8.8.8.8", "223.5.5.5"]);
      const real = await resolver.resolve4(host);
      if (real.length && real.some((ip) => isPrivateAddress(ip) && !isProxyFakeIp(ip))) {
        throw new Error("不能访问本机或内网地址");
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("不能访问")) throw err;
    }
  }
  return url;
}

function charsetFrom(contentType: string, bytes: Uint8Array): string {
  const header = /charset=([\w-]+)/i.exec(contentType)?.[1];
  if (header) return header.toLowerCase();
  const head = new TextDecoder("utf-8").decode(bytes.slice(0, 4096));
  const meta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  return (meta || "utf-8").toLowerCase();
}

function decodeBytes(bytes: Uint8Array, contentType: string): string {
  const charset = charsetFrom(contentType, bytes);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, digits) => {
      const code = Number(digits);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function pickTag(html: string, tag: string): string {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(html);
  return match ? decodeEntities(match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";
}

function metaContent(html: string, key: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m) return decodeEntities(m[1]).trim();
  }
  return "";
}

function htmlToText(html: string): string {
  let body = html;
  const main = /<article[\s>][\s\S]*?<\/article>/i.exec(html)?.[0]
    || /<main[\s>][\s\S]*?<\/main>/i.exec(html)?.[0];
  if (main && main.replace(/<[^>]+>/g, "").trim().length > 200) body = main;
  return decodeEntities(
    body
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|iframe|template|nav|footer|header|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|section|h[1-6]|li|tr|article|main|blockquote|pre)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractHtml(html: string, maxChars = 20000): { title: string; description: string; siteName: string; text: string; truncated: boolean } {
  const title = pickTag(html, "title") || metaContent(html, "og:title") || "";
  const description = metaContent(html, "description") || metaContent(html, "og:description");
  const siteName = metaContent(html, "og:site_name");
  const text = htmlToText(html);
  const truncated = text.length > maxChars;
  return { title, description, siteName, text: truncated ? text.slice(0, maxChars) : text, truncated };
}

export async function extractWebPage(rawUrl: string, opts: ExtractOptions = {}): Promise<ExtractedPage> {
  const now = Date.now();
  const cacheKey = rawUrl.trim();
  const ttl = opts.cacheTtlMs ?? 5 * 60_000;
  if (ttl > 0) {
    const hit = cache.get(cacheKey);
    if (hit && hit.expires > now) return { ...hit.page, cached: true };
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const lookupImpl = opts.lookupImpl ?? defaultLookup;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 5;
  const timeoutMs = opts.timeoutMs ?? 15000;

  try {
    let current = await assertPublicHttpUrl(rawUrl, lookupImpl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response | null = null;
    try {
      for (let hop = 0; hop <= maxRedirects; hop++) {
        res = await fetchImpl(current.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "user-agent": "Mozilla/5.0 (compatible; QQBrowserAgent/1.0; +https://openai.com)",
            accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          },
        });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get("location");
          if (!location) throw new Error("网页重定向缺少地址");
          current = await assertPublicHttpUrl(new URL(location, current).toString(), lookupImpl);
          continue;
        }
        break;
      }
    } finally {
      clearTimeout(timer);
    }
    if (!res) throw new Error("网页请求未完成");
    if (res.status >= 400) throw new Error(`网页请求失败（HTTP ${res.status}）`);
    const contentType = res.headers.get("content-type") || "";
    if (contentType && !/text\/html|application\/xhtml\+xml|text\/plain/i.test(contentType)) {
      throw new Error(`暂不支持该网页类型：${contentType.split(";")[0]}`);
    }
    const lengthHeader = Number(res.headers.get("content-length") || 0);
    if (lengthHeader > maxBytes) throw new Error("网页内容过大，无法总结");
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error("网页内容过大，无法总结");
    const raw = decodeBytes(bytes, contentType);
    const plain = /text\/plain/i.test(contentType);
    const parsed = plain
      ? { title: "", description: "", siteName: "", text: raw.trim().slice(0, opts.maxChars ?? 20000), truncated: raw.length > (opts.maxChars ?? 20000) }
      : extractHtml(raw, opts.maxChars ?? 20000);
    if (!parsed.text || parsed.text.length < 20) {
      throw new Error("网页没有可提取的正文（可能需要登录或由脚本渲染）");
    }
    const page: ExtractedPage = {
      ok: true,
      url: rawUrl,
      finalUrl: current.toString(),
      title: parsed.title,
      siteName: parsed.siteName,
      description: parsed.description,
      text: parsed.text,
      truncated: parsed.truncated,
      fetchedAt: now,
    };
    if (ttl > 0) cache.set(cacheKey, { page, expires: now + ttl });
    return page;
  } catch (err) {
    return {
      ok: false,
      url: rawUrl,
      finalUrl: rawUrl,
      title: "",
      siteName: "",
      description: "",
      text: "",
      truncated: false,
      fetchedAt: now,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function clearWebCache(): void {
  cache.clear();
}
