// Allerac One client for the tutor. This is the ONLY module that knows the
// Allerac One request and response shape.
//
// Config (same pattern as the onelanding Worker):
//   ALLERAC_ONE_BASE_URL     var    base URL of Allerac One, e.g. https://tutor.allerac.ai
//   ALLERAC_ONE_DOMAIN_SLUG  var    the Allerac One unit that acts as the tutor ("academy")
//   BOT_API_KEY              secret API key for that unit
//
// Contract (stateless: every question is a new conversation):
//   1. POST {base}/api/v1/conversations           { title, domainSlug }  -> data.conversation.id
//   2. POST {base}/api/v1/conversations/:id/messages  { message, locale } -> data.message.content
//   Both with `Authorization: Bearer <BOT_API_KEY>`.
//   GET {base}/api/v1/version is used as a cached health probe for /api/tutor/status.
// No system prompt is sent: the persona lives in Allerac One (skills/academy.md).
//
// Anything that goes wrong (429, 403 including conversation_limit_reached, 422,
// any non-2xx, timeout, network error, unexpected body) becomes a
// TutorUnavailableError. Error bodies and the key are never exposed to callers.

import type { Env } from "../types";

export class TutorUnavailableError extends Error {
  readonly reason: "not_configured" | "upstream_error" | "timeout" | "bad_response";
  constructor(reason: "not_configured" | "upstream_error" | "timeout" | "bad_response") {
    super(reason);
    this.reason = reason;
  }
}

export interface AlleracOneAskRequest {
  /** Everything the tutor needs, as one text (see buildTutorMessage). */
  message: string;
  /** Student's course language. Mapped to the locale sent to Allerac One. */
  lang: string;
  /** Conversation title. Keep it free of student text. */
  title: string;
}

/** Total time for both calls of one question. */
export const TIMEOUT_MS = 25_000;
/** Time for the status probe. */
export const PROBE_TIMEOUT_MS = 3_000;
/** How long a status result is reused. */
export const STATUS_TTL_MS = 60_000;

export type TutorLocale = "pt" | "en" | "es";

/** Allerac One locale for a course language. Unknown values fall back to pt, like the app. */
export function toLocale(lang: string): TutorLocale {
  return lang === "en" || lang === "es" ? lang : "pt";
}

/** True when the key, base URL and unit are all set. Says nothing about reachability. */
export function isTutorConfigured(env: Env): boolean {
  return Boolean(env.ALLERAC_ONE_BASE_URL?.trim() && env.ALLERAC_ONE_DOMAIN_SLUG?.trim() && env.BOT_API_KEY);
}

function baseUrl(env: Env): string {
  let url = env.ALLERAC_ONE_BASE_URL!.trim();
  // Strip trailing slashes without a regex (avoids polynomial backtracking).
  while (url.endsWith("/")) url = url.slice(0, -1);
  return url;
}

/** Logs the status and, if present, the error code. Never the body or the key. */
async function logBadStatus(step: string, response: Response): Promise<void> {
  let code: string | undefined;
  try {
    const body = (await response.json()) as { error?: { code?: unknown } };
    if (typeof body?.error?.code === "string") code = body.error.code.slice(0, 60);
  } catch {
    // Body is not JSON; nothing more to log.
  }
  console.error(JSON.stringify({ msg: "allerac_one_bad_status", step, status: response.status, code }));
}

async function postJson(url: string, key: string, body: unknown, step: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    await logBadStatus(step, response);
    throw new TutorUnavailableError("upstream_error");
  }
  try {
    return await response.json();
  } catch {
    throw new TutorUnavailableError("bad_response");
  }
}

function pickConversationId(data: unknown): string | null {
  const id = (data as { data?: { conversation?: { id?: unknown } } } | null)?.data?.conversation?.id;
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null;
}

function pickReply(data: unknown): string | null {
  const content = (data as { data?: { message?: { content?: unknown } } } | null)?.data?.message?.content;
  return typeof content === "string" && content.trim() ? content.trim() : null;
}

/** Asks the tutor one question in a fresh conversation. Throws TutorUnavailableError on any failure. */
export async function askAlleracOne(env: Env, req: AlleracOneAskRequest): Promise<string> {
  if (!isTutorConfigured(env)) throw new TutorUnavailableError("not_configured");

  const base = baseUrl(env);
  const key = env.BOT_API_KEY!;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const created = await postJson(
      `${base}/api/v1/conversations`,
      key,
      { title: req.title, domainSlug: env.ALLERAC_ONE_DOMAIN_SLUG!.trim() },
      "create_conversation",
      controller.signal,
    );
    const conversationId = pickConversationId(created);
    if (!conversationId) throw new TutorUnavailableError("bad_response");

    const answered = await postJson(
      `${base}/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
      key,
      { message: req.message, locale: toLocale(req.lang) },
      "send_message",
      controller.signal,
    );
    const reply = pickReply(answered);
    if (!reply) throw new TutorUnavailableError("bad_response");
    return reply;
  } catch (err) {
    if (err instanceof TutorUnavailableError) throw err;
    const timedOut = controller.signal.aborted;
    console.error(JSON.stringify({ msg: "allerac_one_fetch_failed", timedOut, error: err instanceof Error ? err.name : "unknown" }));
    throw new TutorUnavailableError(timedOut ? "timeout" : "upstream_error");
  } finally {
    clearTimeout(timer);
  }
}

// In-memory status cache, per Worker isolate. Keyed by base URL so a config change is picked up.
const statusCache = new Map<string, { available: boolean; expires: number }>();

/** Test helper: forget cached status results. */
export function resetTutorStatusCache(): void {
  statusCache.clear();
}

/**
 * Whether the tutor can be used right now: configured AND the unit answers
 * GET /api/v1/version with a 2xx. The result is cached for STATUS_TTL_MS, so a
 * down unit costs at most one short probe per minute per isolate, and never throws.
 */
export async function getTutorStatus(env: Env, now: number = Date.now()): Promise<boolean> {
  if (!isTutorConfigured(env)) return false;
  const base = baseUrl(env);
  const cached = statusCache.get(base);
  if (cached && cached.expires > now) return cached.available;

  let available = false;
  try {
    const response = await fetch(`${base}/api/v1/version`, {
      method: "GET",
      headers: { Authorization: `Bearer ${env.BOT_API_KEY}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    available = response.ok;
    // Drain the body so the connection can be reused.
    await response.body?.cancel().catch(() => {});
  } catch {
    available = false;
  }
  statusCache.set(base, { available, expires: now + STATUS_TTL_MS });
  return available;
}
