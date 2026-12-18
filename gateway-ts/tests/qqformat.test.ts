import { describe, expect, it } from "vitest";
import { formatForQQ } from "../src/qqformat.js";

describe("formatForQQ", () => {
  it("converts headings, emphasis, lists and links to plain text", () => {
    const input = "# 今日新闻\n\n**重点** 和 *提示*\n- 第一条\n- 第二条\n[详情](https://example.com/a_b)";
    expect(formatForQQ(input)).toBe(
      "今日新闻\n\n重点 和 提示\n• 第一条\n• 第二条\n详情（https://example.com/a_b）",
    );
  });

  it("keeps bare URLs intact and removes code fences/inline code markers", () => {
    const input = "访问 https://example.com/a_b_c 查看\n```js\nconsole.log(1)\n```\n运行 `npm test`";
    expect(formatForQQ(input)).toBe(
      "访问 https://example.com/a_b_c 查看\nconsole.log(1)\n运行 npm test",
    );
  });

  it("turns Markdown tables into labeled lines", () => {
    const input = "| 项目 | 状态 |\n| --- | --- |\n| 搜索 | 正常 |\n| 地图 | 启用 |";
    expect(formatForQQ(input)).toBe(
      "项目：搜索；状态：正常\n项目：地图；状态：启用",
    );
  });

  it("strips blockquotes/horizontal rules and leaves plain text unchanged", () => {
    expect(formatForQQ("> 引用\n---\n普通文本")).toBe("引用\n普通文本");
    expect(formatForQQ("普通文本，没有 Markdown。")).toBe("普通文本，没有 Markdown。");
  });
});
