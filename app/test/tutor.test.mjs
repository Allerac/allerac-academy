// Allerac One tutor client tests. fetch is always mocked: nothing here touches the network.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  askAlleracOne,
  getTutorStatus,
  isTutorConfigured,
  resetTutorStatusCache,
  STATUS_TTL_MS,
  toLocale,
  TutorUnavailableError,
} from "../src/tutor/allerac-one.ts";
import { buildTutorMessage, MAX_MESSAGE_CHARS } from "../src/tutor/prompt.ts";

const KEY = "test-key-never-real";
const env = {
  ALLERAC_ONE_BASE_URL: "https://tutor.example.test/",
  ALLERAC_ONE_DOMAIN_SLUG: "academy",
  BOT_API_KEY: KEY,
};
const realFetch = globalThis.fetch;
const realError = console.error;
let calls;
let errors;

/** Installs a fetch mock that answers each call with the next handler. */
function mockFetch(...handlers) {
  calls = [];
  let i = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    const handler = handlers[Math.min(i++, handlers.length - 1)];
    return typeof handler === "function" ? handler(url, init) : handler;
  };
}
const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), { status });
const created = () => jsonRes({ data: { conversation: { id: "conv-1" } } }, 201);
const answered = () => jsonRes({ data: { message: { content: "  Hello student  " } } });

beforeEach(() => {
  errors = [];
  console.error = (...args) => errors.push(args.join(" "));
  resetTutorStatusCache();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

const ask = (overrides = {}) => askAlleracOne(env, { message: "the message", lang: "en", title: "Academy lesson 1.1", ...overrides });

async function assertUnavailable(promise, reason) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof TutorUnavailableError, "is a TutorUnavailableError");
    if (reason) assert.equal(err.reason, reason);
    return true;
  });
}

test("request sequence and payload shape", async () => {
  mockFetch(created(), answered());
  const reply = await ask({ message: "ctx + question", lang: "es", title: "Academy lesson 2.3" });
  assert.equal(reply, "Hello student");
  assert.equal(calls.length, 2);

  const [create, message] = calls;
  assert.equal(create.url, "https://tutor.example.test/api/v1/conversations");
  assert.equal(create.init.method, "POST");
  assert.deepEqual(create.body, { title: "Academy lesson 2.3", domainSlug: "academy" });

  assert.equal(message.url, "https://tutor.example.test/api/v1/conversations/conv-1/messages");
  assert.equal(message.init.method, "POST");
  assert.deepEqual(message.body, { message: "ctx + question", locale: "es" });

  for (const c of calls) {
    assert.equal(c.init.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(c.init.headers["Content-Type"], "application/json");
    assert.ok(c.init.signal instanceof AbortSignal, "has a timeout signal");
  }
  // Stateless and persona-free: no system prompt, context or skill fields in either body.
  for (const c of calls) {
    for (const forbidden of ["systemPrompt", "system_prompt", "postContext", "skill", "history", "context"]) {
      assert.ok(!(forbidden in c.body), `${forbidden} is not sent`);
    }
  }
});

test("every question creates a new conversation", async () => {
  mockFetch(created(), answered(), created(), answered());
  await ask();
  await ask();
  assert.deepEqual(
    calls.map((c) => c.url.split("/api/v1")[1]),
    ["/conversations", "/conversations/conv-1/messages", "/conversations", "/conversations/conv-1/messages"],
  );
});

test("locale mapping: pt, en, es; anything else falls back to pt", async () => {
  assert.equal(toLocale("pt"), "pt");
  assert.equal(toLocale("en"), "en");
  assert.equal(toLocale("es"), "es");
  assert.equal(toLocale("fr"), "pt");
  assert.equal(toLocale(""), "pt");
  for (const lang of ["pt", "en", "es"]) {
    mockFetch(created(), answered());
    await ask({ lang });
    assert.equal(calls[1].body.locale, lang);
  }
});

test("isTutorConfigured needs base URL, unit and key", () => {
  assert.equal(isTutorConfigured(env), true);
  assert.equal(isTutorConfigured({ ...env, BOT_API_KEY: undefined }), false);
  assert.equal(isTutorConfigured({ ...env, BOT_API_KEY: "" }), false);
  assert.equal(isTutorConfigured({ ...env, ALLERAC_ONE_BASE_URL: "" }), false);
  assert.equal(isTutorConfigured({ ...env, ALLERAC_ONE_DOMAIN_SLUG: "" }), false);
});

test("unavailable: not configured makes no network call", async () => {
  mockFetch(created());
  await assertUnavailable(askAlleracOne({ ...env, BOT_API_KEY: undefined }, { message: "m", lang: "pt", title: "t" }), "not_configured");
  assert.equal(calls.length, 0);
});

for (const status of [429, 403, 422, 400, 401, 404, 500, 502, 503]) {
  test(`unavailable: ${status} when creating the conversation`, async () => {
    mockFetch(jsonRes({ error: { code: "secret_detail" }, key: KEY }, status));
    await assertUnavailable(ask(), "upstream_error");
    assert.equal(calls.length, 1);
  });
  test(`unavailable: ${status} when sending the message`, async () => {
    mockFetch(created(), jsonRes({ error: { code: "secret_detail" } }, status));
    await assertUnavailable(ask(), "upstream_error");
    assert.equal(calls.length, 2);
  });
}

test("unavailable: 403 conversation_limit_reached, logged by code only", async () => {
  mockFetch(created(), jsonRes({ error: { code: "conversation_limit_reached", message: "long private text" } }, 403));
  await assertUnavailable(ask(), "upstream_error");
  const log = errors.join("\n");
  assert.match(log, /conversation_limit_reached/);
  assert.ok(!log.includes("long private text"), "error body is not logged");
  assert.ok(!log.includes(KEY), "key is not logged");
});

test("unavailable: network error", async () => {
  mockFetch(() => {
    throw new TypeError("fetch failed");
  });
  await assertUnavailable(ask(), "upstream_error");
});

test("unavailable: timeout aborts the request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  mockFetch((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  }));
  const pending = ask();
  t.mock.timers.tick(25_000);
  await assertUnavailable(pending, "timeout");
});

test("unavailable: unexpected response bodies", async () => {
  mockFetch(new Response("not json", { status: 200 }));
  await assertUnavailable(ask(), "bad_response");
  mockFetch(jsonRes({ data: {} }));
  await assertUnavailable(ask(), "bad_response");
  mockFetch(jsonRes({ data: { conversation: { id: "../../admin" } } }));
  await assertUnavailable(ask(), "bad_response");
  mockFetch(created(), new Response("not json", { status: 200 }));
  await assertUnavailable(ask(), "bad_response");
  mockFetch(created(), jsonRes({ data: { message: { content: "   " } } }));
  await assertUnavailable(ask(), "bad_response");
  mockFetch(created(), jsonRes({ data: { message: {} } }));
  await assertUnavailable(ask(), "bad_response");
});

test("errors never carry the key or a response body", async () => {
  mockFetch(jsonRes({ error: { code: "x" }, echo: KEY }, 500));
  try {
    await ask();
    assert.fail("should throw");
  } catch (err) {
    assert.ok(!String(err.message).includes(KEY));
    assert.ok(!JSON.stringify(err).includes(KEY));
  }
});

// ---- message building ----

const lesson = {
  id: "3.2",
  moduleId: "3",
  slug: "branches",
  number: "3.2",
  title: "Branches",
  problem: { markdown: "PROBLEM TEXT", html: "" },
  blocks: [
    { index: 0, title: "First", markdown: "BLOCK ZERO", html: "", tutorNotes: "NOTE ZERO" },
    { index: 1, title: "Second", markdown: "BLOCK ONE", html: "", tutorNotes: "NOTE ONE" },
  ],
  mission: { markdown: "MISSION TEXT", html: "" },
  goDeeper: { markdown: "", html: "" },
};
const baseInput = { lang: "es", lesson, blockIndex: 1, kind: "question", selectedText: "", question: "What is a branch?", history: [] };
const turn = (i, size = 10) => ({ role: i % 2 ? "tutor" : "student", text: `turn-${i}-${"x".repeat(size)}` });

test("message has language, lesson context, tutor notes, history and the question last", () => {
  const history = [{ role: "student", text: "hello" }, { role: "tutor", text: "hi there" }];
  const msg = buildTutorMessage({ ...baseInput, history, selectedText: "a passage" });
  assert.match(msg, /Student language: es/);
  for (const part of ["PROBLEM TEXT", "BLOCK ONE", "NOTE ONE", "MISSION TEXT", "Student: hello", "Tutor: hi there", "a passage", "What is a branch?"]) {
    assert.ok(msg.includes(part), `contains ${part}`);
  }
  assert.ok(!msg.includes("BLOCK ZERO") && !msg.includes("NOTE ZERO"), "only the current block's text and notes");
  assert.ok(msg.indexOf("hello") < msg.indexOf("hi there"), "history is oldest first");
  assert.ok(msg.lastIndexOf("What is a branch?") > msg.indexOf("hi there"), "question comes after history");
});

test("message without a current block has no block text or notes", () => {
  const msg = buildTutorMessage({ ...baseInput, blockIndex: null });
  assert.ok(!msg.includes("NOTE ONE") && !msg.includes("BLOCK ONE"));
  assert.ok(msg.includes("MISSION TEXT"));
});

test("explain without a question uses the default request", () => {
  const msg = buildTutorMessage({ ...baseInput, kind: "explain", question: "" });
  assert.match(msg, /I did not understand this/);
});

test("truncation: under the cap nothing is dropped", () => {
  const history = [turn(0), turn(1), turn(2)];
  const msg = buildTutorMessage({ ...baseInput, history });
  assert.ok(msg.includes("turn-0-") && msg.includes("turn-2-"));
});

test("truncation: oldest history turns are dropped first, question and context kept", () => {
  const history = Array.from({ length: 10 }, (_, i) => turn(i, 1000));
  const full = buildTutorMessage({ ...baseInput, history });
  const max = full.length - 2500; // forces a few of the oldest turns out
  const msg = buildTutorMessage({ ...baseInput, history }, max);
  assert.ok(msg.length <= max);
  assert.ok(!msg.includes("turn-0-"), "oldest turn dropped");
  assert.ok(msg.includes("turn-9-"), "newest turn kept");
  assert.ok(msg.includes("NOTE ONE") && msg.includes("What is a branch?"));
});

test("truncation: all history goes before the lesson context is touched", () => {
  const history = Array.from({ length: 10 }, (_, i) => turn(i, 1000));
  const noHistory = buildTutorMessage({ ...baseInput, history: [] });
  const msg = buildTutorMessage({ ...baseInput, history }, noHistory.length);
  assert.equal(msg, noHistory);
});

test("truncation: lesson context is cut as a last resort and the cap always holds", () => {
  const big = { ...lesson, problem: { markdown: "P".repeat(200_000), html: "" } };
  const msg = buildTutorMessage({ ...baseInput, lesson: big, history: [turn(0, 500)] });
  assert.ok(msg.length <= MAX_MESSAGE_CHARS);
  assert.ok(msg.includes("[lesson context truncated]"));
  assert.ok(msg.endsWith("What is a branch?"), "the question survives");
  assert.ok(!msg.includes("turn-0-"));
});

test("the default cap is 100k characters", () => {
  assert.equal(MAX_MESSAGE_CHARS, 100_000);
});

// ---- status probe ----

test("status: false without configuration and no probe", async () => {
  mockFetch(new Response("{}"));
  assert.equal(await getTutorStatus({ ...env, BOT_API_KEY: undefined }), false);
  assert.equal(await getTutorStatus({ ...env, ALLERAC_ONE_BASE_URL: "" }), false);
  assert.equal(calls.length, 0);
});

test("status: true when the version probe returns 2xx", async () => {
  mockFetch(jsonRes({ version: "1" }));
  assert.equal(await getTutorStatus(env), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://tutor.example.test/api/v1/version");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers?.Authorization, undefined, "the key must not be sent to the version probe");
});

for (const status of [401, 404, 500, 502, 503]) {
  test(`status: false when the probe returns ${status}`, async () => {
    mockFetch(new Response("down", { status }));
    assert.equal(await getTutorStatus(env), false);
  });
}

test("status: false when the unit is unreachable, and it never throws", async () => {
  mockFetch(() => {
    throw new TypeError("fetch failed");
  });
  assert.equal(await getTutorStatus(env), false);
});

test("status: the result is cached for 60 seconds, then probed again", async () => {
  mockFetch(jsonRes({}));
  const t0 = 1_000_000;
  assert.equal(await getTutorStatus(env, t0), true);
  assert.equal(await getTutorStatus(env, t0 + 1_000), true);
  assert.equal(await getTutorStatus(env, t0 + STATUS_TTL_MS - 1), true);
  assert.equal(calls.length, 1, "served from cache");
  assert.equal(await getTutorStatus(env, t0 + STATUS_TTL_MS), true);
  assert.equal(calls.length, 2, "probed again after the TTL");
});

test("status: a failed probe is cached too, and recovery is seen after the TTL", async () => {
  mockFetch(new Response("down", { status: 503 }), jsonRes({}));
  const t0 = 2_000_000;
  assert.equal(await getTutorStatus(env, t0), false);
  assert.equal(await getTutorStatus(env, t0 + 5_000), false);
  assert.equal(calls.length, 1, "unit down: one probe per TTL, not one per request");
  assert.equal(await getTutorStatus(env, t0 + STATUS_TTL_MS), true);
  assert.equal(calls.length, 2);
});
