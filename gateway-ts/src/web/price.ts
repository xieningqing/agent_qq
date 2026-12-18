import type { PriceMonitorConfig } from "../config.js";
import { extractHtml, extractWebPage, assertPublicHttpUrl, isPrivateAddress } from "./extract.js";

export interface PriceResult {
  ok: boolean;
  price?: number;
  currency: string;
  title: string;
  error?: string;
}

const CURRENCY_SYMBOLS: Record<string, string> = { "$": "USD", "¥": "CNY", "￥": "CNY", "€": "EUR", "£": "GBP" };

function parsePriceText(value: string): number | null {
  const cleaned = value.replace(/[,$￥¥£€\s]/g, "").replace(/(元|USD|CNY|EUR|RMB)/i, "");
  const number = Number(cleaned);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export function parsePriceFromHtml(html: string): { price: number | null; currency: string; title: string } {
  let title = "";
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch) title = titleMatch[1].trim();

  const jsonLdBlocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  for (const block of jsonLdBlocks) {
    try {
      const data = JSON.parse(block);
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const graph = item && Array.isArray(item["@graph"]) ? item["@graph"] : [item];
        for (const node of graph) {
          if (!node || typeof node !== "object") continue;
          if (node.name && !title) title = String(node.name);
          const offers = node.offers;
          const offerList = Array.isArray(offers) ? offers : offers ? [offers] : [];
          for (const offer of offerList) {
            if (!offer || typeof offer !== "object") continue;
            const price = parsePriceText(String(offer.price ?? offer.lowPrice ?? ""));
            if (price !== null) {
              return {
                price,
                currency: String(offer.priceCurrency || "CNY").toUpperCase(),
                title: title || String(node.name || ""),
              };
            }
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD and try the next block.
    }
  }

  const metaPrice = /<meta[^>]+(?:property|name|itemprop)=["'](?:product:price:amount|price|og:price:amount)["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1]
    || /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name|itemprop)=["'](?:product:price:amount|price|og:price:amount)["']/i.exec(html)?.[1];
  if (metaPrice) {
    const price = parsePriceText(metaPrice);
    if (price !== null) {
      const currencyMeta = /<meta[^>]+(?:property|name|itemprop)=["'](?:product:price:currency|priceCurrency|og:price:currency)["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] || "CNY";
      return { price, currency: currencyMeta.toUpperCase(), title };
    }
  }

  const symbol = /([￥¥$€£])\s*([0-9][0-9.,]*)/.exec(html);
  if (symbol) {
    const price = parsePriceText(symbol[2]);
    if (price !== null) return { price, currency: CURRENCY_SYMBOLS[symbol[1]] || "CNY", title };
  }
  return { price: null, currency: "CNY", title };
}

export async function fetchProductPrice(url: string): Promise<PriceResult> {
  const page = await extractWebPage(url, { maxChars: 3000, cacheTtlMs: 0 });
  if (!page.ok) return { ok: false, currency: "CNY", title: "", error: page.error };
  // For structured metadata, do one safe raw fetch only when the page has no price in its visible text.
  let parsed = parsePriceFromHtml(page.text);
  if (parsed.price === null) {
    try {
      let current = await assertPublicHttpUrl(url);
      const res = await fetch(current.toString(), {
        method: "GET", redirect: "manual", signal: AbortSignal.timeout(15000),
        headers: { "user-agent": "Mozilla/5.0 (compatible; QQBrowserAgent/1.0)" },
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("location");
        if (location) {
          current = await assertPublicHttpUrl(new URL(location, current).toString());
          const res2 = await fetch(current.toString(), { redirect: "manual", signal: AbortSignal.timeout(15000) });
          const html = await res2.text();
          parsed = parsePriceFromHtml(html);
        }
      } else {
        const html = await res.text();
        parsed = parsePriceFromHtml(html);
      }
    } catch {
      // Fall back to the visible-text result above.
    }
  }
  if (parsed.price !== null) return { ok: true, price: parsed.price, currency: parsed.currency, title: parsed.title || page.title };
  return { ok: false, currency: "CNY", title: page.title, error: "页面中没有找到价格（可能需要登录或由脚本渲染）" };
}

export function evaluatePriceMonitor(
  monitor: PriceMonitorConfig,
  check: { price?: number; currency?: string; ok: boolean; error?: string; title?: string },
  state: { last_price?: number; armed?: boolean; last_notified_at?: number; last_notified_price?: number; pending_notify?: boolean; cooldown_minutes?: number },
): { shouldNotify: boolean; next: typeof state; outcome: string } {
  const next: typeof state = { ...state };
  if (!check.ok || check.price === undefined) {
    next.armed = state.armed ?? true;
    return { shouldNotify: false, next, outcome: check.error || "价格解析失败" };
  }
  const target = Number(monitor.target_price);
  const price = Number(check.price);
  const targetCurrency = (monitor.currency || "CNY").toUpperCase();
  const gotCurrency = (check.currency || "CNY").toUpperCase();
  if (gotCurrency !== targetCurrency) {
    return { shouldNotify: false, next, outcome: `币种不匹配：页面为 ${gotCurrency}，目标为 ${targetCurrency}` };
  }
  const pending = !!state.pending_notify;
  if (pending) {
    return { shouldNotify: true, next: { ...state, pending_notify: false }, outcome: "重试上次未送达的价格提醒" };
  }
  const armed = state.armed ?? true;
  const cooldownMs = (monitor.cooldown_minutes ?? 360) * 60_000;
  const zeroCooldown = cooldownMs <= 0 || Number(monitor.cooldown_minutes) <= 0;
  const lastNotified = state.last_notified_at ?? 0;
  const reached = price <= target;
  if (reached && armed) {
    next.armed = false;
    next.last_notified_at = Date.now();
    next.last_notified_price = price;
    return { shouldNotify: true, next, outcome: `价格 ${price} ${gotCurrency} 已达到目标 ${target}` };
  }
  if (!reached) next.armed = true;
  next.last_price = price;
  return { shouldNotify: false, next, outcome: reached ? `价格 ${price} 已达目标，已通知过` : `价格 ${price} 高于目标 ${target}` };
}
