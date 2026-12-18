import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeSearchQuery, parseBingRss, parseNewsRss, webSearch } from "../src/tools/builtin.js";

const SAMPLE_RSS = `<?xml version="1.0" encoding="utf-8" ?>
<rss version="2.0"><channel>
  <item>
    <title>岳飞 &amp; 南宋</title>
    <link>https://example.com/a?x=1&amp;y=2</link>
    <description><![CDATA[<b>名将</b> 岳飞，字鹏举。]]></description>
  </item>
  <item>
    <title>第二条结果</title>
    <link>https://example.com/b</link>
    <description>普通摘要 &lt;测试&gt;</description>
  </item>
</channel></rss>`;

const NEWS_RSS = `<?xml version="1.0" encoding="utf-8" ?>
<rss version="2.0"><channel>
  <item>
    <title>多个英语词典年度词折射AI焦虑 - 新华网</title>
    <link>https://news.google.com/rss/articles/abc123</link>
    <pubDate>Tue, 15 Dec 2026 08:29:36 GMT</pubDate>
    <source url="https://www.news.cn">新华网</source>
  </item>
  <item>
    <title>Bing news item</title>
    <link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3A%2F%2Fexample.com%2Fstory</link>
    <pubDate>Mon, 14 Dec 2026 10:00:00 GMT</pubDate>
  </item>
</channel></rss>`;

describe("web_search", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("parses titles, links and snippets and strips markup/entities", () => {
    expect(parseBingRss(SAMPLE_RSS)).toEqual([
      {
        title: "岳飞 & 南宋",
        url: "https://example.com/a?x=1&y=2",
        snippet: "名将 岳飞，字鹏举。",
      },
      {
        title: "第二条结果",
        url: "https://example.com/b",
        snippet: "普通摘要 <测试>",
      },
    ]);
  });

  it("queries Bing RSS with an encoded query and respects count", async () => {
    let requested = "";
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      requested = String(url);
      return new Response(SAMPLE_RSS, { status: 200 });
    });
    const result = await webSearch.handler({ query: "岳飞 南宋", count: 1 }, {} as any) as any;
    expect(requested).toContain("https://cn.bing.com/search?q=");
    expect(requested).toContain("format=rss");
    expect(requested).toContain(encodeURIComponent("岳飞 南宋"));
    expect(result.engine).toBe("bing");
    expect(result.count).toBe(1);
    expect(result.results).toEqual([
      {
        title: "岳飞 & 南宋",
        url: "https://example.com/a?x=1&y=2",
        snippet: "名将 岳飞，字鹏举。",
      },
    ]);
  });

  it("rejects an empty query", async () => {
    await expect(webSearch.handler({ query: "  " }, {} as any)).rejects.toThrow("搜索关键词");
  });

  it("falls back to www.bing.com when cn.bing.com returns no items", async () => {
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      const text = String(url);
      hosts.push(new URL(text).hostname);
      const body = hosts.length === 1
        ? '<?xml version="1.0"?><rss><channel></channel></rss>'
        : SAMPLE_RSS;
      return new Response(body, { status: 200 });
    });
    const result = await webSearch.handler({ query: "岳飞" }, {} as any) as any;
    expect(hosts).toEqual(["cn.bing.com", "www.bing.com"]);
    expect(result.count).toBe(2);
  });

  it("parses news items, stripping source suffix and unwrapping Bing redirect links", () => {
    const items = parseNewsRss(NEWS_RSS);
    expect(items).toEqual([
      {
        title: "多个英语词典年度词折射AI焦虑",
        url: "https://news.google.com/rss/articles/abc123",
        source: "新华网",
        published: "Tue, 15 Dec 2026 08:29:36 GMT",
      },
      {
        title: "Bing news item",
        url: "https://example.com/story",
        published: "Mon, 14 Dec 2026 10:00:00 GMT",
      },
    ]);
  });

  it("uses Google News RSS for news queries and applies a recency window", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(NEWS_RSS, { status: 200 });
    });
    const result = await webSearch.handler({ query: "最新的 AI 新闻", count: 2 }, {} as any) as any;
    const decoded = decodeURIComponent(urls[0]);
    expect(decoded).toContain("https://news.google.com/rss/search?q=");
    expect(decoded).toContain("hl=zh-CN");
    expect(decoded).toContain("when:7d");
    expect(result.kind).toBe("news");
    expect(result.engine).toBe("google-news");
    expect(result.count).toBe(2);
    expect(result.results[0].source).toBe("新华网");
  });

  it("falls back to web search when the news sources fail", async () => {
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      const text = String(url);
      if (text.includes("news.google.com") || text.includes("bing.com/news")) {
        throw new Error("blocked");
      }
      return new Response(SAMPLE_RSS, { status: 200 });
    });
    const result = await webSearch.handler({ query: "最新 AI 新闻" }, {} as any) as any;
    expect(result.kind).toBe("web");
    expect(result.engine).toBe("bing");
    expect(result.count).toBe(2);
  });

  it("strips polite wrappers without turning weather queries into news searches", async () => {
    expect(normalizeSearchQuery("帮我搜一下最新的 AI 新闻，谢谢")).toBe("最新的 AI 新闻");
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(SAMPLE_RSS, { status: 200 });
    });
    const result = await webSearch.handler({ query: "帮我搜一下今天天气" }, {} as any) as any;
    expect(urls[0]).toContain("cn.bing.com/search");
    expect(urls.some(url => url.includes("news.google.com"))).toBe(false);
    expect(result.kind).toBe("web");
  });

  it("drops bare portal homepages when article results are available", async () => {
    const withHomepage = `<?xml version="1.0"?><rss><channel>
      <item><title>门户首页</title><link>https://portal.example.com/</link><description>门户</description></item>
      <item><title>文章一</title><link>https://news.example.com/a</link><description>摘要一</description></item>
      <item><title>文章二</title><link>https://news.example.com/b</link><description>摘要二</description></item>
    </channel></rss>`;
    vi.stubGlobal("fetch", async () => new Response(withHomepage, { status: 200 }));
    const result = await webSearch.handler({ query: "岳飞", count: 5 }, {} as any) as any;
    expect(result.results.map((item: any) => item.title)).toEqual(["文章一", "文章二"]);
  });

  it("sorts news by publish time and removes duplicate links", async () => {
    const unordered = `<?xml version="1.0"?><rss><channel>
      <item><title>旧闻</title><link>https://news.example.com/old</link><pubDate>Mon, 01 Dec 2026 08:00:00 GMT</pubDate><source>来源A</source></item>
      <item><title>新闻</title><link>https://news.example.com/new</link><pubDate>Tue, 15 Dec 2026 08:00:00 GMT</pubDate><source>来源B</source></item>
      <item><title>新闻重复</title><link>https://news.example.com/new?utm=1#frag</link><pubDate>Tue, 15 Dec 2026 09:00:00 GMT</pubDate><source>来源B</source></item>
    </channel></rss>`;
    vi.stubGlobal("fetch", async () => new Response(unordered, { status: 200 }));
    const result = await webSearch.handler({ query: "AI 新闻", count: 5 }, {} as any) as any;
    expect(result.kind).toBe("news");
    expect(result.results.map((item: any) => item.title)).toEqual(["新闻", "旧闻"]);
  });

  it("uses Tavily when TAVILY_API_KEY is configured", async () => {
    vi.stubEnv("TAVILY_API_KEY", "tvly-test");
    let captured: { url: string; body: any; headers: any } | null = null;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), body: JSON.parse(String(init?.body)), headers: init?.headers };
      return new Response(JSON.stringify({
        results: [{ title: "Tavily 结果", url: "https://example.com/t", content: "摘要内容" }],
      }), { status: 200 });
    });
    const result = await webSearch.handler({ query: "岳飞" }, {} as any) as any;
    expect(captured!.url).toBe("https://api.tavily.com/search");
    expect(captured!.body.query).toBe("岳飞");
    expect((captured!.headers as Record<string, string>).authorization).toBe("Bearer tvly-test");
    expect(result.engine).toBe("tavily");
    expect(result.results[0]).toEqual({
      title: "Tavily 结果",
      url: "https://example.com/t",
      snippet: "摘要内容",
    });
  });

  it("falls back to Bing when the paid provider fails", async () => {
    vi.stubEnv("TAVILY_API_KEY", "tvly-test");
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      if (String(url).includes("api.tavily.com")) return new Response("down", { status: 503 });
      return new Response(SAMPLE_RSS, { status: 200 });
    });
    const result = await webSearch.handler({ query: "岳飞" }, {} as any) as any;
    expect(result.engine).toBe("bing");
    expect(result.count).toBe(2);
  });

  it("uses Serper news for news queries when SERPER_API_KEY is set", async () => {
    vi.stubEnv("SERPER_API_KEY", "serper-test");
    let captured: { url: string; body: any; headers: any } | null = null;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), body: JSON.parse(String(init?.body)), headers: init?.headers };
      return new Response(JSON.stringify({
        news: [{ title: "Serper 新闻", link: "https://example.com/n", snippet: "新闻摘要", date: "2026-12-15", source: "Example" }],
      }), { status: 200 });
    });
    const result = await webSearch.handler({ query: "AI 新闻" }, {} as any) as any;
    expect(captured!.url).toBe("https://google.serper.dev/news");
    expect((captured!.headers as Record<string, string>)["X-API-KEY"]).toBe("serper-test");
    expect(captured!.body.q).toBe("AI 新闻");
    expect(result.engine).toBe("serper");
    expect(result.results[0]).toMatchObject({
      title: "Serper 新闻",
      url: "https://example.com/n",
      source: "Example",
    });
  });
});
