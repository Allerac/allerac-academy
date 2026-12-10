// Tutor panel (bottom sheet) and the "learn more" button on selected text.
// If the tutor is not configured or Allerac One fails, the panel shows
// an "unavailable" notice (tutor.unavailable) and the rest of the lesson keeps working.

import { api, ApiError } from "./api.js";
import { t } from "./i18n/index.js";
import { el } from "./dom.js";
import { renderMarkdown } from "./markdown.js";

let state = null; // { lessonId, getBlockIndex, history, available }
let sheet = null;
let selectionButton = null;

export function mountTutor({ lessonId, getBlockIndex, available }) {
  unmountTutor();
  state = { lessonId, getBlockIndex, history: [], available };
  sheet = buildSheet();
  document.body.append(sheet.root);
  selectionButton = el("button", { class: "selection-explain", type: "button", hidden: true }, t("tutor.explainBetter"));
  selectionButton.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the selection
  selectionButton.addEventListener("click", () => {
    const text = currentSelection();
    selectionButton.hidden = true;
    if (text) explain({ selectedText: text });
  });
  document.body.append(selectionButton);
  document.addEventListener("selectionchange", onSelectionChange);
}

export function unmountTutor() {
  document.removeEventListener("selectionchange", onSelectionChange);
  sheet?.root.remove();
  selectionButton?.remove();
  sheet = null;
  selectionButton = null;
  state = null;
}

export function setTutorAvailable(available) {
  if (!state) return;
  state.available = available;
  sheet?.renderStatus();
}

/** Opens the panel and asks the tutor to explain a passage or the current block. */
export function explain({ selectedText = "" } = {}) {
  openTutor();
  const question = selectedText ? t("tutor.explainSelection") : t("tutor.explainBlock");
  send({ kind: "explain", selectedText, question });
}

export function openTutor() {
  if (!sheet) return;
  sheet.root.hidden = false;
  requestAnimationFrame(() => sheet.root.classList.add("open"));
  sheet.renderStatus();
}

function closeTutor() {
  if (!sheet) return;
  sheet.root.classList.remove("open");
  sheet.root.hidden = true;
}

function currentSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
  const range = sel.getRangeAt(0);
  const container = range.commonAncestorContainer;
  const node = container.nodeType === 1 ? container : container.parentElement;
  if (!node?.closest(".lesson-text")) return "";
  return sel.toString().trim().slice(0, 1500);
}

function onSelectionChange() {
  if (!selectionButton) return;
  const text = currentSelection();
  if (!text) {
    selectionButton.hidden = true;
    return;
  }
  const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
  const top = Math.min(window.innerHeight - 56, rect.bottom + 10);
  selectionButton.style.top = `${Math.max(8, top)}px`;
  selectionButton.style.left = `${Math.min(window.innerWidth - 150, Math.max(8, rect.left))}px`;
  selectionButton.hidden = false;
}

async function send({ kind, selectedText = "", question = "" }) {
  if (!state || !sheet) return;
  const blockIndex = state.getBlockIndex();
  sheet.addMessage("student", question, selectedText);
  const pending = sheet.addMessage("tutor", t("tutor.thinking"));
  pending.classList.add("pending");
  try {
    const res = await api.tutor({
      lessonId: state.lessonId,
      blockIndex,
      kind,
      selectedText,
      question,
      history: state.history,
    });
    pending.classList.remove("pending");
    const reply = pending.querySelector(".msg-text");
    reply.classList.add("md");
    reply.replaceChildren(renderMarkdown(res.reply)); // DOM nodes built by renderMarkdown, no innerHTML
    state.history.push({ role: "student", text: [selectedText, question].filter(Boolean).join("\n\n") });
    state.history.push({ role: "tutor", text: res.reply });
    state.available = true;
  } catch (err) {
    pending.remove();
    if (err instanceof ApiError && err.status === 429) {
      sheet.addMessage("system", t("tutor.rateLimited"));
    } else {
      state.available = false;
    }
  }
  sheet.renderStatus();
}

function buildSheet() {
  const messages = el("div", { class: "tutor-messages" });
  const status = el("div", { class: "tutor-status", role: "alert", hidden: true }, [
    el("strong", {}, t("tutor.unavailable")),
    el("p", {}, t("tutor.unavailableHint")),
  ]);
  const input = el("textarea", { rows: 1, placeholder: t("tutor.placeholder"), maxlength: 1000, "aria-label": t("tutor.placeholder") });
  // Paper-plane icon from the OpenWorld chat (Phosphor "paper-plane-tilt", bold).
  const sendIcon = svgIcon(
    "M230.14,25.86a20,20,0,0,0-19.57-5.11l-.22.07L18.44,79a20,20,0,0,0-3.06,37.25L99,157l40.71,83.65a19.81,19.81,0,0,0,18,11.38c.57,0,1.15,0,1.73-.07A19.82,19.82,0,0,0,177,237.56L235.18,45.65a1.42,1.42,0,0,0,.07-.22A20,20,0,0,0,230.14,25.86ZM156.91,221.07l-34.37-70.64,46-45.95a12,12,0,0,0-17-17l-46,46L34.93,99.09,210,46Z",
  );
  const sendBtn = el("button", { type: "submit", class: "tutor-send", "aria-label": t("tutor.send"), title: t("tutor.send") }, sendIcon);
  const form = el("form", { class: "tutor-form" }, [el("div", { class: "tutor-input-wrap" }, [input, sendBtn])]);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q) return;
    input.value = "";
    send({ kind: "question", question: q });
  });
  const closeBtn = el("button", { type: "button", class: "icon-btn", "aria-label": t("tutor.close") }, "✕");
  closeBtn.addEventListener("click", closeTutor);
  const panel = el("section", { class: "tutor-panel", role: "dialog", "aria-label": t("tutor.title") }, [
    el("header", { class: "tutor-header" }, [el("span", { class: "tutor-avatar", "aria-hidden": "true" }, "✦"), el("h2", {}, t("tutor.title")), closeBtn]),
    status,
    messages,
    form,
  ]);
  const backdrop = el("div", { class: "tutor-backdrop" });
  backdrop.addEventListener("click", closeTutor);
  const root = el("div", { class: "tutor-sheet", hidden: true }, [backdrop, panel]);
  const empty = el("p", { class: "tutor-empty" }, t("tutor.empty"));
  messages.append(empty);

  return {
    root,
    addMessage(role, text, quote = "") {
      empty.remove();
      const msg = el("div", { class: `msg msg-${role}` }, [
        quote ? el("blockquote", { class: "msg-quote" }, quote) : null,
        el(role === "tutor" ? "div" : "p", { class: "msg-text" }, text),
      ]);
      messages.append(msg);
      messages.scrollTop = messages.scrollHeight;
      return msg;
    },
    renderStatus() {
      const unavailable = state && !state.available;
      status.hidden = !unavailable;
      root.classList.toggle("is-unavailable", Boolean(unavailable));
    },
  };
}

/** Inline SVG icon (decorative; the button carries the accessible label). */
function svgIcon(pathData) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 256 256");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", pathData);
  svg.append(path);
  return svg;
}
