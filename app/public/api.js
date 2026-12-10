// Browser API client. Every request carries the anonymous student id.

import { getLang } from "./i18n/index.js";

const STUDENT_KEY = "academy.studentId";

let memoryStudentId = null;

function newStudentId() {
  // crypto.randomUUID exists only in secure contexts on Safari 15.4+.
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 1
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Anonymous per-browser id, kept in localStorage.
 * TODO(login): replace with a real account so progress follows the student across devices.
 *
 * Storage can be blocked (Safari "Block All Cookies", some private modes, embedded
 * web views). Then the id lives in memory for this page load only.
 */
function safeStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function studentId() {
  const storage = safeStorage();
  if (storage) {
    try {
      let id = storage.getItem(STUDENT_KEY);
      if (!id) {
        id = newStudentId();
        storage.setItem(STUDENT_KEY, id);
      }
      return id;
    } catch {
      // fall through to the in-memory id
    }
  }
  if (!memoryStudentId) memoryStudentId = newStudentId();
  return memoryStudentId;
}

export class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function request(method, path, body) {
  const url = `${path}${path.includes("?") ? "&" : "?"}lang=${encodeURIComponent(getLang())}`;
  const res = await fetch(url, {
    method,
    headers: {
      "X-Student-Id": studentId(),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON response
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "http_error");
  return data;
}

export const api = {
  course: () => request("GET", "/api/course"),
  lesson: (id) => request("GET", `/api/lessons/${id.split("/").map(encodeURIComponent).join("/")}`),
  progress: () => request("GET", "/api/progress"),
  tutorStatus: () => request("GET", "/api/tutor/status"),
  markBlock: (lessonId, blockIndex) => request("POST", "/api/progress", { lessonId, blockIndex }),
  markLesson: (lessonId) => request("POST", "/api/progress", { lessonId, blockIndex: null }),
  stuck: (lessonId, blockIndex) => request("POST", "/api/stuck", { lessonId, blockIndex }),
  feedback: (lessonId, clarity, hardest) => request("POST", "/api/feedback", { lessonId, clarity, hardest }),
  tutor: (payload) => request("POST", "/api/tutor", payload),
};
