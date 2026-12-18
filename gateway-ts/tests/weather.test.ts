import { describe, expect, it } from "vitest";
import { pickCityMatchForTest } from "../src/tools/builtin.js";

/**
 * Open-Meteo matches Chinese place names literally, so the same short name can
 * return several unrelated villages and no city at all. The picker must prefer
 * the higher-order administrative seat, otherwise "佛山" resolved to a Yunnan
 * township instead of the Guangdong city.
 */
describe("city candidate ranking", () => {
  const foshanResults = [
    { name: "佛山", country: "中国", admin1: "云南", feature_code: "PPLA4", latitude: 28.7, longitude: 98.8 },
    { name: "佛山", country: "中国", admin1: "重庆市", feature_code: "PPL", latitude: 30.0, longitude: 106.4 },
    { name: "佛山", country: "中国", admin1: "四川", feature_code: "PPL", latitude: 31.8, longitude: 105.6 },
  ];

  it("prefers a prefecture-level city over a same-named township", () => {
    const city = { name: "佛山市", country: "中国", admin1: "广东", feature_code: "PPLA2", latitude: 23.0, longitude: 113.1, population: 9042509 };
    const best = pickCityMatchForTest([...foshanResults, city]) as any;
    expect(best.name).toBe("佛山市");
    expect(best.admin1).toBe("广东");
  });

  it("ranks a province seat above a generic populated place", () => {
    const best = pickCityMatchForTest([
      { name: "x", feature_code: "PPL", latitude: 1, longitude: 1, population: 9000000 },
      { name: "y", feature_code: "PPLA", latitude: 2, longitude: 2 },
    ]) as any;
    expect(best.name).toBe("y");
  });

  it("uses population only to break ties at the same rank", () => {
    const best = pickCityMatchForTest([
      { name: "small", feature_code: "PPLC", latitude: 1, longitude: 1, population: 100 },
      { name: "big", feature_code: "PPLC", latitude: 2, longitude: 2, population: 9000000 },
    ]) as any;
    expect(best.name).toBe("big");
  });

  it("ignores entries without usable coordinates", () => {
    expect(pickCityMatchForTest([{ name: "bad", feature_code: "PPLC" }])).toBeNull();
    expect(pickCityMatchForTest([])).toBeNull();
  });
});
