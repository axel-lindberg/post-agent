/**
 * Plain text from an HTML page, for use as model input. Not a full HTML
 * parser: it only needs readable text, and it must stay linear-time on
 * hostile input (pages are untrusted and up to 2 MB), so it uses indexOf
 * scans and regexes that can't backtrack across the whole document.
 */
export interface PageText {
  title: string | null;
  description: string | null;
  text: string;
}

// Elements whose content is never readable text.
const DROPPED_ELEMENTS = [
  "script",
  "style",
  "noscript",
  "svg",
  "template",
  "iframe",
  "head",
] as const;

const BLOCK_ELEMENTS =
  "address|article|aside|blockquote|br|dd|div|dl|dt|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|td|th|tr|ul";
const BLOCK_TAG = new RegExp(`<\\/?(?:${BLOCK_ELEMENTS})\\b[^<>]*>`, "gi");
const LIST_ITEM_OPEN = /<li\b[^<>]*>/gi;
const ANY_TAG = /<\/?[a-zA-Z][^<>]*>|<![^<>]*>/g;

export function htmlToText(html: string): PageText {
  const title = extractTitle(html);
  const description = extractMetaDescription(html);

  let body = removeBetween(html, "<!--", "-->");
  for (const element of DROPPED_ELEMENTS) {
    body = removeElement(body, element);
  }
  body = body
    .replace(LIST_ITEM_OPEN, "\n- ")
    .replace(BLOCK_TAG, "\n")
    .replace(ANY_TAG, " ");

  return {
    title,
    description,
    text: normalizeWhitespace(decodeEntities(body)),
  };
}

/** Removes `<name ...>...</name>`; an unclosed element is removed to the end. */
function removeElement(html: string, name: string): string {
  const lower = html.toLowerCase();
  const open = `<${name}`;
  const close = `</${name}`;
  let result = "";
  let position = 0;

  for (;;) {
    let start = lower.indexOf(open, position);
    // Skip prefixes of longer names, e.g. <header> when removing <head>.
    while (start !== -1 && /[a-z0-9-]/.test(lower[start + open.length] ?? "")) {
      start = lower.indexOf(open, start + open.length);
    }
    if (start === -1) return result + html.slice(position);
    result += html.slice(position, start) + " ";

    const end = lower.indexOf(close, start + open.length);
    if (end === -1) return result;
    const endOfTag = lower.indexOf(">", end);
    if (endOfTag === -1) return result;
    position = endOfTag + 1;
  }
}

function removeBetween(text: string, open: string, close: string): string {
  let result = "";
  let position = 0;
  for (;;) {
    const start = text.indexOf(open, position);
    if (start === -1) return result + text.slice(position);
    result += text.slice(position, start) + " ";
    const end = text.indexOf(close, start + open.length);
    if (end === -1) return result;
    position = end + close.length;
  }
}

function extractTitle(html: string): string | null {
  const lower = html.toLowerCase();
  const start = lower.indexOf("<title");
  if (start === -1) return null;
  const contentStart = lower.indexOf(">", start);
  const end = lower.indexOf("</title", contentStart);
  if (contentStart === -1 || end === -1) return null;
  return cleanInline(html.slice(contentStart + 1, end));
}

const META_TAG = /<meta\b[^<>]*>/gi;
const ATTRIBUTE = /([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

function extractMetaDescription(html: string): string | null {
  let fallback: string | null = null;
  for (const [tag] of html.matchAll(META_TAG)) {
    const attributes = new Map<string, string>();
    for (const match of tag.matchAll(ATTRIBUTE)) {
      const name = match[1];
      const value = match[2] ?? match[3] ?? match[4];
      if (name !== undefined && value !== undefined) {
        attributes.set(name.toLowerCase(), value);
      }
    }
    const key = attributes.get("name") ?? attributes.get("property");
    const content = attributes.get("content");
    if (!content) continue;
    if (key?.toLowerCase() === "description") return cleanInline(content);
    if (key?.toLowerCase() === "og:description")
      fallback ??= cleanInline(content);
  }
  return fallback;
}

function cleanInline(text: string): string | null {
  const cleaned = decodeEntities(text.replace(ANY_TAG, " "))
    .replace(/\s+/g, " ")
    .trim();
  return cleaned === "" ? null : cleaned;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  aring: "å",
  Aring: "Å",
  auml: "ä",
  Auml: "Ä",
  ouml: "ö",
  Ouml: "Ö",
  eacute: "é",
  Eacute: "É",
  uuml: "ü",
  Uuml: "Ü",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  times: "×",
};

const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g;

export function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole, decimal, hex, name) => {
    if (name !== undefined) return NAMED_ENTITIES[name as string] ?? whole;
    const codePoint = Number.parseInt(
      (decimal ?? hex) as string,
      decimal !== undefined ? 10 : 16,
    );
    const valid =
      codePoint > 0 &&
      codePoint <= 0x10ffff &&
      !(codePoint >= 0xd800 && codePoint <= 0xdfff);
    return valid ? String.fromCodePoint(codePoint) : "�";
  });
}

/** One line per block, no empty lines: compact text costs fewer tokens. */
function normalizeWhitespace(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "" && line !== "-")
    .join("\n");
}
