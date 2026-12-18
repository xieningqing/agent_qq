import { afterEach, describe, expect, it, vi } from "vitest";
import { mapRoute, mapSearch } from "../src/tools/builtin.js";

describe("地图工具（高德）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("缺少 AMAP_KEY 时给出明确配置提示", async () => {
    vi.stubEnv("AMAP_KEY", "");
    await expect(mapSearch.handler({ query: "火锅" }, {} as any)).rejects.toThrow("AMAP_KEY");
  });

  it("map_search 返回地点名称、地址、区域与坐标", async () => {
    vi.stubEnv("AMAP_KEY", "amap-test");
    let requested = "";
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      requested = String(url);
      return new Response(JSON.stringify({
        status: "1",
        pois: [{
          name: "测试火锅店",
          address: "禅城区某路 1 号",
          type: "餐饮服务;火锅店",
          cityname: "佛山市",
          adname: "禅城区",
          location: "113.1,23.0",
          tel: "123456",
        }],
      }), { status: 200 });
    });
    const result = await mapSearch.handler({ query: "火锅", city: "佛山" }, {} as any) as any;
    const decoded = decodeURIComponent(requested);
    expect(decoded).toContain("/v3/place/text");
    expect(decoded).toContain("key=amap-test");
    expect(decoded).toContain("keywords=火锅");
    expect(result.count).toBe(1);
    expect(result.results[0]).toMatchObject({
      name: "测试火锅店",
      address: "禅城区某路 1 号",
      district: "禅城区",
      location: "113.1,23.0",
    });
  });

  it("map_route 先解析地名再返回驾车路线摘要", async () => {
    vi.stubEnv("AMAP_KEY", "amap-test");
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.includes("/geocode/geo")) {
        const address = parsed.searchParams.get("address") || "";
        return new Response(JSON.stringify({
          status: "1",
          geocodes: [{
            location: address === "起点" ? "113.10,23.00" : "113.20,23.10",
            formatted_address: address,
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        status: "1",
        route: {
          paths: [{
            distance: "1200",
            duration: "300",
            steps: [{ instruction: "向东行驶 500 米" }],
          }],
        },
      }), { status: 200 });
    });
    const result = await mapRoute.handler(
      { origin: "起点", destination: "终点", city: "佛山", mode: "driving" },
      {} as any,
    ) as any;
    expect(result.mode).toBe("driving");
    expect(result.origin).toBe("起点");
    expect(result.routes[0]).toMatchObject({
      distance_m: 1200,
      duration_text: "5 分钟",
      main_steps: ["向东行驶 500 米"],
    });
  });
});
