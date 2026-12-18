import { describe, expect, it } from "vitest";
import { assertPublicHttpUrl, isPrivateAddress, isPrivateIPv4, isPrivateIPv6 } from "../src/web/extract.js";
import { evaluatePriceMonitor, parsePriceFromHtml } from "../src/web/price.js";

describe("web url safety", () => {
  it("blocks loopback, private and metadata addresses", () => {
    expect(isPrivateAddress("127.0.0.1")).toBe(true);
    expect(isPrivateAddress("10.1.2.3")).toBe(true);
    expect(isPrivateAddress("169.254.169.254")).toBe(true);
    expect(isPrivateAddress("192.168.1.1")).toBe(true);
    expect(isPrivateAddress("::1")).toBe(true);
    expect(isPrivateAddress("fc00::1")).toBe(true);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(isPrivateIPv4("172.16.0.1")).toBe(true);
    expect(isPrivateIPv6("fe80::1")).toBe(true);
  });

  it("rejects local urls and private DNS answers before fetching", async () => {
    await expect(assertPublicHttpUrl("http://127.0.0.1/a")).rejects.toThrow();
    await expect(assertPublicHttpUrl("file:///etc/passwd")).rejects.toThrow();
    await expect(assertPublicHttpUrl("https://example.com", async () => ["10.0.0.5"])).rejects.toThrow();
    await expect(assertPublicHttpUrl("https://example.com", async () => ["93.184.216.34"])).resolves.toBeInstanceOf(URL);
  });
});

describe("price monitor", () => {
  it("parses structured offer and triggers once until re-armed", () => {
    const html = '<script type="application/ld+json">{"@type":"Product","name":"X","offers":{"price":"299.00","priceCurrency":"CNY"}}</script>';
    expect(parsePriceFromHtml(html)).toMatchObject({ price: 299, currency: "CNY", title: "X" });
    const monitor = { id: "p", title: "X", url: "https://example.com", target_price: 300, currency: "CNY" };
    const first = evaluatePriceMonitor(monitor, { ok: true, price: 299, currency: "CNY" }, { armed: true });
    expect(first.shouldNotify).toBe(true);
    expect(first.next.armed).toBe(false);
    const second = evaluatePriceMonitor(monitor, { ok: true, price: 299, currency: "CNY" }, first.next);
    expect(second.shouldNotify).toBe(false);
    const above = evaluatePriceMonitor(monitor, { ok: true, price: 350, currency: "CNY" }, second.next);
    expect(above.next.armed).toBe(true);
    const again = evaluatePriceMonitor(monitor, { ok: true, price: 290, currency: "CNY" }, above.next);
    expect(again.shouldNotify).toBe(true);
  });
  it("does not notify when fetch failed", () => {
    const monitor = { id: "p", title: "X", url: "https://example.com", target_price: 300, currency: "CNY" };
    const r = evaluatePriceMonitor(monitor, { ok: false, error: "boom" }, { armed: true });
    expect(r.shouldNotify).toBe(false);
  });
});
