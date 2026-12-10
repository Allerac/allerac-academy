// Small, safe Markdown renderer for tutor replies.
// The text comes from a language model, so it is untrusted. The parser builds
// a tree of plain objects; renderMarkdown() turns it into DOM nodes with
// document.createElement and text nodes (never innerHTML), so model text can
// only ever appear as text. Links only allow http(s).
// Supported: paragraphs and line breaks, **bold**, *italic*, `inline code`,
// fenced code blocks, bulleted and numbered lists, blockquotes and [links](url).

/** Returns the URL if it is an absolute http(s) URL, otherwise null. */
export function safeLinkUrl(url) {
  const value = String(url).trim();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const QUOTE = /^ {0,3}>/;
const BULLET = /^ {0,3}[-*+]\s+(.*)$/;
const ORDERED = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

function isBlockStart(line) {
  return FENCE.test(line) || QUOTE.test(line) || BULLET.test(line) || ORDERED.test(line) || HEADING.test(line) || RULE.test(line);
}

/**
 * Parses Markdown and returns a DocumentFragment of DOM nodes.
 * `doc` defaults to the browser document (pass another document in tests).
 */
export function renderMarkdown(source, doc = document) {
  const fragment = doc.createDocumentFragment();
  for (const node of parseMarkdown(source)) fragment.append(toDom(node, doc));
  return fragment;
}

/** Parses Markdown into a tree: strings are text, objects are elements. */
export function parseMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  return parseBlocks(lines);
}

function toDom(node, doc) {
  if (typeof node === "string") return doc.createTextNode(node);
  if (node.tag === "br") return doc.createElement("br");
  const element = doc.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs ?? {})) element.setAttribute(name, value);
  for (const child of node.children ?? []) element.append(toDom(child, doc));
  return element;
}

function h(tag, children = [], attrs) {
  return attrs ? { tag, attrs, children } : { tag, children };
}

const MAX_QUOTE_DEPTH = 8;

function parseBlocks(lines, quoteDepth = 0) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[1];
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence (or end of input for an unclosed block)
      out.push(h("pre", [h("code", [body.join("\n")])]));
      continue;
    }

    if (RULE.test(line)) {
      out.push(h("hr"));
      i++;
      continue;
    }

    if (quoteDepth >= MAX_QUOTE_DEPTH && QUOTE.test(line)) {
      // Too deeply nested: show the rest as plain text instead of recursing.
      const rest = [];
      while (i < lines.length && lines[i].trim()) rest.push(lines[i++]);
      out.push(h("p", parseInline(rest.join("\n"))));
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      out.push(h("p", parseInline(heading[2]), { class: "md-heading" }));
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && (QUOTE.test(lines[i]) || (lines[i].trim() && inner.length && !isBlockStart(lines[i])))) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, ""));
        i++;
      }
      out.push(h("blockquote", parseBlocks(inner, quoteDepth + 1)));
      continue;
    }

    if (BULLET.test(line) || ORDERED.test(line)) {
      const ordered = !BULLET.test(line);
      const itemRe = ordered ? ORDERED : BULLET;
      const items = [];
      let start = 1;
      while (i < lines.length) {
        const m = lines[i].match(itemRe);
        if (m) {
          if (items.length === 0 && ordered) start = Number(m[1]);
          items.push([ordered ? m[2] : m[1]]);
          i++;
        } else if (lines[i].trim() && items.length && /^ {2,}/.test(lines[i]) && !isBlockStart(lines[i])) {
          items[items.length - 1].push(lines[i].trim()); // continuation line of the item
          i++;
        } else {
          break;
        }
      }
      const tag = ordered ? "ol" : "ul";
      const attrs = ordered && start !== 1 ? { start: String(start) } : undefined;
      out.push(h(tag, items.map((item) => h("li", parseInline(item.join("\n")))), attrs));
      continue;
    }

    const para = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !isBlockStart(lines[i]))) {
      para.push(lines[i]);
      i++;
    }
    out.push(h("p", parseInline(para.join("\n"))));
  }
  return out;
}

// Order matters: code spans first (nothing inside is formatted), then links,
// bold and italic.
const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\[([^\]\n]*)\]\(\s*([^\s)]*)(?:\s+"[^"\n]*")?\s*\)|(https?:\/\/[^\s<>"']+)|\*\*([^\n]+?)\*\*|__([^\n]+?)__|(^|[^\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?!\*)|(^|[^\w_])_([^\s_](?:[^_\n]*[^\s_])?)_(?![\w_])/g;

/** Parses inline Markdown into a list of text strings and element nodes. */
function parseInline(text) {
  const out = [];
  let last = 0;
  const source = String(text);
  for (const m of source.matchAll(INLINE)) {
    pushText(out, source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) {
      out.push(h("code", [m[2].trim()]));
    } else if (m[3] !== undefined) {
      const url = safeLinkUrl(m[4]);
      const label = parseInline(m[3]);
      out.push(...(url ? [link(url, label.length ? label : [m[4]])] : textWithBreaks(m[0])));
    } else if (m[5] !== undefined) {
      // Bare URL: keep trailing punctuation outside the link.
      const trimmed = m[5].replace(/[.,;:!?)\]]+$/, "");
      const url = safeLinkUrl(trimmed);
      out.push(...(url ? [link(url, [trimmed])] : [trimmed]));
      if (m[5].length > trimmed.length) out.push(m[5].slice(trimmed.length));
    } else if (m[6] !== undefined || m[7] !== undefined) {
      out.push(h("strong", parseInline(m[6] ?? m[7])));
    } else {
      const before = m[8] ?? m[10] ?? "";
      const content = m[9] ?? m[11];
      if (before) out.push(before);
      out.push(h("em", parseInline(content)));
    }
  }
  pushText(out, source.slice(last));
  return out;
}

function textWithBreaks(text) {
  const parts = String(text).split("\n");
  const out = [];
  parts.forEach((part, index) => {
    if (index > 0) out.push(h("br"));
    if (part) out.push(part);
  });
  return out;
}

function pushText(out, text) {
  if (text) out.push(...textWithBreaks(text));
}

function link(url, children) {
  return h("a", children, { href: url, target: "_blank", rel: "noopener noreferrer" });
}
