// Tests for the safe Markdown renderer used by tutor replies (public/markdown.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown, renderMarkdown, safeLinkUrl } from "../public/markdown.js";

// Serializes the parsed tree to HTML so tests can compare strings. Text is escaped here.
const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function toHtml(nodes) {
  return nodes
    .map((node) => {
      if (typeof node === "string") return escape(node);
      if (node.tag === "br" || node.tag === "hr") return `<${node.tag}>`;
      const attrs = Object.entries(node.attrs ?? {}).map(([k, v]) => ` ${k}="${escape(v)}"`).join("");
      return `<${node.tag}${attrs}>${toHtml(node.children ?? [])}</${node.tag}>`;
    })
    .join("");
}
const render = (source) => toHtml(parseMarkdown(source));

test("bold, italic and inline code", () => {
  assert.equal(render("**Vago:** escreva"), "<p><strong>Vago:</strong> escreva</p>");
  assert.equal(render("__forte__ e *leve* e _suave_"), "<p><strong>forte</strong> e <em>leve</em> e <em>suave</em></p>");
  assert.equal(render("use `git status`"), "<p>use <code>git status</code></p>");
  assert.equal(render("snake_case_name e 2 * 3 * 4"), "<p>snake_case_name e 2 * 3 * 4</p>");
  assert.equal(render("`**not bold**`"), "<p><code>**not bold**</code></p>");
});

test("paragraphs and line breaks", () => {
  assert.equal(render("linha 1\nlinha 2\n\nparágrafo 2"), "<p>linha 1<br>linha 2</p><p>parágrafo 2</p>");
});

test("bulleted and numbered lists", () => {
  assert.equal(
    render("- **Claro:** um\n- dois\n\n1. um\n2. dois"),
    "<ul><li><strong>Claro:</strong> um</li><li>dois</li></ul><ol><li>um</li><li>dois</li></ol>",
  );
  assert.equal(render("3. três\n4. quatro"), '<ol start="3"><li>três</li><li>quatro</li></ol>');
});

test("blockquotes", () => {
  assert.equal(render("> Escreva um e-mail."), "<blockquote><p>Escreva um e-mail.</p></blockquote>");
});

test("fenced code blocks keep their content literal", () => {
  assert.equal(render("```js\nconst a = **1**;\n```"), "<pre><code>const a = **1**;</code></pre>");
});

test("links: http(s) only, open in a new tab safely", () => {
  assert.equal(
    render("[Allerac](https://allerac.ai)"),
    '<p><a href="https://allerac.ai" target="_blank" rel="noopener noreferrer">Allerac</a></p>',
  );
  assert.equal(
    render("veja https://academy.allerac.ai."),
    '<p>veja <a href="https://academy.allerac.ai" target="_blank" rel="noopener noreferrer">https://academy.allerac.ai</a>.</p>',
  );
});

test("XSS: raw HTML is escaped", () => {
  for (const payload of [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<svg onload=alert(1)>",
    '<iframe src="javascript:alert(1)"></iframe>',
    '"><script>alert(1)</script>',
  ]) {
    const html = render(payload);
    assert.ok(!/<(script|img|svg|iframe)/i.test(html), payload);
    assert.ok(html.includes("&lt;"), payload);
  }
  assert.equal(render("```\n<script>alert(1)</script>\n```"), "<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>");
  assert.equal(render("`<img onerror=alert(1)>`"), "<p><code>&lt;img onerror=alert(1)&gt;</code></p>");
});

test("XSS: javascript:, data: and other schemes never become links", () => {
  for (const url of [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "//evil.example",
    "/relative",
  ]) {
    assert.equal(safeLinkUrl(url), null, JSON.stringify(url));
    const html = render(`[clique](${url.replace(/\s/g, "")})`);
    assert.ok(!html.includes("<a "), `${url} -> ${html}`);
  }
  assert.ok(!render('[x](javascript:alert&#40;1&#41;)').includes("<a "));
  assert.ok(!render('<javascript:alert(1)>').includes("href"));
});

test("XSS: quotes in a link URL cannot break out of the href attribute", () => {
  const html = render('[x](https://a.example/"onmouseover="alert(1))');
  assert.ok(!html.includes('"onmouseover="'), html);
});

test("renderMarkdown builds DOM nodes (text nodes, no HTML parsing)", () => {
  // Minimal document stub: records how nodes are created.
  const created = [];
  const make = (kind, name) => ({
    kind, name, attrs: {}, children: [],
    setAttribute(k, v) { this.attrs[k] = v; },
    append(...kids) { this.children.push(...kids); },
  });
  const doc = {
    createDocumentFragment: () => make("fragment", "#fragment"),
    createElement: (tag) => { created.push(tag); return make("element", tag); },
    createTextNode: (text) => make("text", text),
  };
  const fragment = renderMarkdown('<img src=x onerror=alert(1)> **bold** [x](javascript:alert(1))', doc);
  const paragraph = fragment.children[0];
  assert.equal(paragraph.name, "p");
  assert.equal(paragraph.children[0].kind, "text");
  assert.equal(paragraph.children[0].name, "<img src=x onerror=alert(1)> ");
  assert.ok(!created.includes("img"));
  assert.ok(!created.includes("script"));
});
