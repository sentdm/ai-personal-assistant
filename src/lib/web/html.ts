import "server-only";

/** Elements whose contents nobody reads. */
const HIDDEN = new Set(["script", "style", "noscript", "template", "svg"]);
const BREAKS =
  /^(address|article|aside|blockquote|br|dd|div|dl|dt|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|title|tr|ul)$/;

const MAX_HREFS = 500;
const HREF = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

const ENTITIES: Record<string, string> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " },
  ...{ hellip: "…", mdash: "—", ndash: "–", bull: "•", middot: "·" },
  ...{ rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', copy: "©" },
  ...{ euro: "€", pound: "£", deg: "°", times: "×" },
};

/**
 * The readable text of a page. It walks the page once and never looks back, so a hostile page
 * can't make it slow. The regular expressions upstream uses take quadratic time on a page of
 * unclosed script tags, which would stall every user's calls.
 */
export function htmlToText(html: string): string {
  return readHtml(html).text;
}

/** The text, and where the links go, as the page wrote them. */
export function readHtml(html: string): { text: string; hrefs: string[] } {
  const hrefs: string[] = [];
  // Only A to Z, because lowercasing some other letters changes the length.
  const lower = html.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const parts: string[] = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      parts.push(html.slice(at));
      break;
    }
    parts.push(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const tag = /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(open, open + 24));
    if (!tag && !/^<[!?/]/.test(lower.slice(open, open + 2))) {
      parts.push("<");
      at = open + 1;
      continue;
    }
    const close = html.indexOf(">", open);
    if (close < 0) break;
    at = close + 1;
    if (!tag) continue;
    const name = tag[2]!;
    if (name === "a" && !tag[1] && hrefs.length < MAX_HREFS) {
      const href = HREF.exec(html.slice(open, Math.min(close, open + 4_000)));
      if (href)
        hrefs.push(decodeEntities(href[1] ?? href[2] ?? href[3] ?? "").trim());
    }
    parts.push(BREAKS.test(name) ? "\n" : " ");
    if (tag[1] || !HIDDEN.has(name)) continue;
    const end = lower.indexOf(`</${name}`, at);
    if (end < 0) break;
    at = end;
  }
  const text = decodeEntities(parts.join(""))
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, hrefs };
}

/** One pass, so text that spells out an entity stays as it was written. */
function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi,
    (match, hex?: string, decimal?: string, name?: string) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? match;
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    },
  );
}
