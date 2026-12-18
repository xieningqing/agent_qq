/**
 * Converts common Markdown into text that reads well in QQ.
 *
 * QQ (OneBot/NapCat) does not render Markdown, so raw `**bold**`, `# 标题`,
 * fenced code blocks, tables and `[text](url)` links would be shown verbatim.
 * This runs on the outgoing gateway path for replies and scheduled messages.
 */
export function formatForQQ(input: string): string {
  if (!input) return "";
  let text = String(input).replace(/\r\n?/g, "\n");

  // Fenced code blocks: keep the code content, drop fences and language tag.
  text = text.replace(
    /```[^\n`]*\n?([\s\S]*?)```/g,
    (_match, code: string) => code.replace(/^\n+/, "").replace(/\s+$/, ""),
  );
  text = text.replace(/```/g, "");

  // Markdown links/images -> readable text with the URL in full.
  text = text.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_match, alt: string, url: string) => {
    const label = alt.trim();
    return label ? `${label}（${url}）` : url;
  });
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_match, label: string, url: string) => {
    const clean = label.trim();
    return !clean || clean === url ? url : `${clean}（${url}）`;
  });

  // Protect bare URLs before inline emphasis stripping so underscores and
  // asterisks inside a URL cannot be mistaken for Markdown.
  const urls: string[] = [];
  text = text.replace(/https?:\/\/[^\s<>"'`]+/g, url => {
    urls.push(url);
    return `\uE000${urls.length - 1}\uE001`;
  });

  text = text.replace(/`([^`\n]+)`/g, "$1");
  text = text.replace(/\*\*(.+?)\*\*/g, "$1");
  text = text.replace(/__(.+?)__/g, "$1");
  text = text.replace(/~~(.+?)~~/g, "$1");
  text = text.replace(/(^|[^*])\*(?!\s)([^*\n]+?)\*(?!\*)/g, "$1$2");
  text = text.replace(/(^|[^_])_(?!\s)([^_\n]+?)_(?!_)/g, "$1$2");

  text = text.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => urls[Number(index)] ?? "");

  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Markdown table -> "列名：值；列名：值" lines.
    const separator = i + 1 < lines.length ? lines[i + 1] : "";
    if (
      line.includes("|") &&
      /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(separator)
    ) {
      const cellsOf = (row: string): string[] =>
        row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());
      const headers = cellsOf(line);
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].trim()) {
        i += 1;
        const cells = cellsOf(lines[i]);
        const parts = cells
          .map((cell, index) => headers[index] ? `${headers[index]}：${cell}` : cell)
          .filter(Boolean);
        if (parts.length) out.push(parts.join("；"));
      }
      continue;
    }

    // Headings: drop leading hashes.
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push(heading[1]);
      continue;
    }

    // Horizontal rules: drop the whole line.
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) continue;

    // Blockquote marker.
    const quoted = line.replace(/^\s*>\s?/, "");

    // Task lists and unordered lists: use visible bullet symbols.
    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(quoted);
    if (task) {
      out.push(`${task[1]}${task[2].toLowerCase() === "x" ? "☑" : "☐"} ${task[3]}`);
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(quoted);
    if (bullet) {
      out.push(`${bullet[1]}• ${bullet[2]}`);
      continue;
    }
    out.push(quoted);
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
