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
type DroppedElement = (typeof DROPPED_ELEMENTS)[number];

/**
 * A tag's attributes, skipping over quoted values so a `>` inside quotes
 * doesn't end the tag. Quoted values may not contain `<`, which keeps every
 * match bounded by the next `<` and the pattern linear-time. Each pattern has
 * a plain fallback for malformed tags such as an unmatched quote.
 */
const ATTRIBUTES = `(?:[^<>"']|"[^"<]*"|'[^'<]*')*`;
const tagPattern = (name: string, flags: string) =>
  new RegExp(`<${name}(?:${ATTRIBUTES}>|[^<>]*>)`, flags);

const BLOCK_ELEMENTS =
  "address|article|aside|blockquote|br|dd|div|dl|dt|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|td|th|tr|ul";
const BLOCK_TAG = tagPattern(`\\/?(?:${BLOCK_ELEMENTS})\\b`, "gi");
const LIST_ITEM_OPEN = tagPattern("li\\b", "gi");
const ANY_TAG = new RegExp(
  `${tagPattern("\\/?[a-zA-Z]", "").source}|<![^<>]*>`,
  "g",
);

export function htmlToText(html: string): PageText {
  const title = extractTitle(html);
  const description = extractMetaDescription(html);

  const body = removeNonText(html)
    .replace(LIST_ITEM_OPEN, "\n- ")
    .replace(BLOCK_TAG, "\n")
    .replace(ANY_TAG, " ");

  return {
    title,
    description,
    text: normalizeWhitespace(decodeEntities(body)),
  };
}

/**
 * Removes comments and DROPPED_ELEMENTS in one left-to-right pass, so whichever
 * comes first wins: a `<!--` inside a script or a `<script>` inside a comment
 * is just content. Linear: every search starts where the last one ended, and
 * a close tag known to be missing is never searched for again.
 */
function removeNonText(html: string): string {
  const lower = html.toLowerCase();
  const missingClose = new Set<DroppedElement>();
  let result = "";
  let kept = 0; // html[kept..] is not yet copied to result
  let cursor = 0;

  for (;;) {
    const lt = lower.indexOf("<", cursor);
    if (lt === -1) return result + html.slice(kept);

    if (lower.startsWith("<!--", lt)) {
      result += html.slice(kept, lt) + " ";
      const end = lower.indexOf("-->", lt + 4);
      // An unclosed comment runs to the end of the document, as in browsers.
      if (end === -1) return result;
      kept = cursor = end + 3;
      continue;
    }

    const element = droppedElementAt(lower, lt + 1);
    if (element === undefined) {
      cursor = lt + 1;
      continue;
    }

    result += html.slice(kept, lt) + " ";
    const after = lt + 1 + element.length;
    const end = missingClose.has(element)
      ? undefined
      : findElementEnd(lower, element, after);

    if (end !== undefined) {
      kept = cursor = end;
    } else if (element === "head") {
      missingClose.add(element);
      // </head> is optional; with no <body> either, drop only the <head> tag
      // (its title, meta, style and script are removed on their own).
      const endOfTag = lower.indexOf(">", after);
      kept = cursor = endOfTag === -1 ? html.length : endOfTag + 1;
    } else {
      // Unclosed raw-text element: browsers treat the rest as its content.
      return result;
    }
  }
}

function droppedElementAt(
  lower: string,
  index: number,
): DroppedElement | undefined {
  return DROPPED_ELEMENTS.find(
    (name) =>
      lower.startsWith(name, index) && !isNameChar(lower[index + name.length]),
  );
}

/** Index just past the element's end, or undefined if it never ends. */
function findElementEnd(
  lower: string,
  element: DroppedElement,
  from: number,
): number | undefined {
  const close = findTag(lower, `</${element}`, from);
  if (element === "head") {
    // The head also ends where the body starts; keep the <body> tag itself.
    const body = findTag(lower, "<body", from);
    if (body !== -1 && (close === -1 || body < close)) return body;
  }
  if (close === -1) return undefined;
  const endOfTag = lower.indexOf(">", close);
  return endOfTag === -1 ? lower.length : endOfTag + 1;
}

/** Index of `prefix` as a whole tag name (`</head` but not `</header`). */
function findTag(lower: string, prefix: string, from: number): number {
  let index = lower.indexOf(prefix, from);
  while (index !== -1 && isNameChar(lower[index + prefix.length])) {
    index = lower.indexOf(prefix, index + prefix.length);
  }
  return index;
}

function isNameChar(char: string | undefined): boolean {
  return char !== undefined && /[a-z0-9-]/.test(char);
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

const META_TAG = tagPattern("meta\\b", "gi");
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
    if (name !== undefined) {
      // Own keys only: "toString" etc. must not resolve to Object.prototype.
      return Object.hasOwn(NAMED_ENTITIES, name)
        ? (NAMED_ENTITIES[name as string] as string)
        : whole;
    }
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
