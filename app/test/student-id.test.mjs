// The anonymous student id must never break page loading when storage is blocked
// (e.g. Safari with "Block All Cookies") or when crypto.randomUUID is missing.
import { test } from "node:test";
import assert from "node:assert/strict";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let importCount = 0;

async function freshApi() {
  // Cache-bust so each test gets fresh module state (the in-memory id).
  return import(`../public/api.js?case=${importCount++}`);
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

function blockStorage() {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
  });
}

test("stores and reuses the id in localStorage", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memoryStorage() });
  const { studentId } = await freshApi();
  const first = studentId();
  assert.match(first, UUID_RE);
  assert.equal(studentId(), first);
  assert.equal(localStorage.getItem("academy.studentId"), first);
});

test("falls back to an in-memory id when localStorage throws", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  blockStorage();
  const { studentId } = await freshApi();
  const first = studentId();
  assert.match(first, UUID_RE);
  assert.equal(studentId(), first, "same id for the whole page load");
});

test("falls back when setItem throws (quota)", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
    },
  });
  const { studentId } = await freshApi();
  assert.match(studentId(), UUID_RE);
});

test("generates a v4 UUID without crypto.randomUUID", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  blockStorage();
  const realCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { getRandomValues: (a) => realCrypto.getRandomValues(a) },
  });
  try {
    const { studentId } = await freshApi();
    assert.match(studentId(), UUID_RE);
  } finally {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: realCrypto });
  }
});

test("API requests still go out with a student id when storage is blocked", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  blockStorage();
  let sent;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent = init.headers["X-Student-Id"];
    return new Response(JSON.stringify({ modules: [] }), { status: 200 });
  };
  try {
    const { api } = await freshApi();
    assert.deepEqual(await api.course(), { modules: [] });
    assert.match(sent, UUID_RE);
  } finally {
    globalThis.fetch = realFetch;
  }
});
