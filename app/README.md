# Allerac Academy app

The learning site for Allerac Academy, served at `academy.allerac.ai`.

- **Stack:** one Cloudflare Worker (`allerac-academy`) with static assets. No front-end framework: plain HTML, CSS and ES modules in `public/`, a small TypeScript JSON API in `src/`.
- **Data:** Cloudflare D1 (`DB` binding) for progress, "didn't get it" events, end-of-lesson feedback and tutor request metadata.
- **AI tutor:** the Worker calls a unit of Allerac One. If it is not configured or fails, the UI shows "Tutor indisponível no momento" and everything else keeps working.

## Layout

```
app/
  wrangler.jsonc           Worker config (assets, D1, vars, custom domain)
  migrations/              D1 schema (SQL migrations)
  scripts/
    build-content.mjs      Build step: content/ + tutor/ -> src/generated/content.ts
    lib/parse-content.mjs  Markdown parser for course, module and lesson files
  src/
    index.ts               Worker entry: /api/* routes, everything else -> static assets
    content.ts             Access to bundled content + student-safe views (no tutor notes)
    db.ts                  D1 queries
    http.ts                JSON/validation helpers, anonymous student id
    tutor/prompt.ts        Builds the one text message sent to the tutor (lesson context, notes, history, question)
    tutor/allerac-one.ts   The only module that knows the Allerac One API shape
  public/                  Front end (map, lesson player, tutor panel)
    i18n/                  UI strings per language (pt, en, es; same keys in every file)
  test/                    Parser and i18n tests (node:test), Playwright e2e tests (smoke + languages)
```

## Local development

Requirements: Node.js 20+.

```bash
cd app
npm install
npm run db:migrate:local      # creates the local D1 database in .wrangler/
npm run dev                   # http://localhost:8787
```

`wrangler dev` runs the content build first and watches `../content` and `../tutor`, so editing Markdown reloads the site.

Optional: copy `.dev.vars.example` to `.dev.vars` to try the tutor against a local or reachable Allerac One. Without it the tutor shows as unavailable, which is the expected state today.

### Tests

```bash
npm run typecheck             # builds content, then tsc
npm test                      # content parser tests (tutor notes never leak, all lessons parse) + tutor client tests (mocked fetch)
npm run dev &                 # in another terminal
npm run test:e2e              # smoke (pt): map -> full lesson -> "learn more" -> feedback -> progress,
                              # then languages: browser detection, PT/EN/ES switcher, saved choice, ?lang=, no tutor notes
```

The e2e test uses `playwright-core` with a local Chrome (`CHROME_PATH`, default `/usr/bin/google-chrome`) at phone size and saves screenshots to `SCREENSHOT_DIR` (default `./screenshots`, git-ignored). Set `EXPECT_TUTOR=available` when the tutor is configured.

## How content is loaded

Content lives in `content/<lang>/` at the repo root and is the single source of truth. At build time, `scripts/build-content.mjs`:

1. reads `course.md` (course map, including modules not written yet, shown as "coming soon");
2. reads every `NN-module/module.md` (title, goal, minutes per lesson from the lesson table);
3. parses every lesson file into its fixed sections: Problem, Blocks (`### N. Title`), Mission and Go deeper;
4. splits each block's tutor-notes blockquote (`> **Notas para o tutor:**`, `> **Tutor notes:**` or `> **Notas para el tutor:**`) out into a separate `tutorNotes` field;
5. renders Markdown to HTML and writes `src/generated/content.ts` (git-ignored), which the Worker bundles.

The build fails if a lesson is missing a required section, or if a block still shows a tutor-notes label of any language (for example a pt label left in an en file). Section labels per language are defined in `SECTION_LABELS` in `scripts/lib/parse-content.mjs`; add a language there before adding `content/<lang>/`.

**Tutor notes never reach the browser.** The lesson API (`src/content.ts`, `publicLesson`) sends only titles and rendered HTML. Tutor notes are used only server-side in the tutor prompt. Both the parser tests and the e2e test check this.

Content edits need no code changes: edit the Markdown, then redeploy.

## API

All `/api/*` requests take `?lang=pt|en|es` (unknown values fall back to `pt`; a lesson missing in a language falls back to its `pt` version). The front end picks the language from the saved choice (`localStorage` `academy.lang`), then the browser, then `pt`, and sends it on every call. The tutor answers in that language (`Student language:` line in the message, plus the `locale` field of the Allerac One request). Student requests send `X-Student-Id` (anonymous UUID kept in `localStorage`).

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/course` | Course map (modules, lessons, minutes) |
| GET | `/api/lessons/<module>/<lesson>` | One lesson, without tutor notes |
| GET | `/api/progress` | The student's completed blocks and lessons |
| POST | `/api/progress` | `{ lessonId, blockIndex }` (`blockIndex: null` = lesson done) |
| POST | `/api/stuck` | "Didn't get it": `{ lessonId, blockIndex }` |
| POST | `/api/feedback` | End-of-lesson: `{ lessonId, clarity: 1..5, hardest? }` |
| GET | `/api/tutor/status` | `{ available }`: true only when `BOT_API_KEY` and both vars are set and the tutor unit answers `GET /api/v1/version` with a 2xx (result cached for 60 s) |
| POST | `/api/tutor` | `{ lessonId, blockIndex, kind: "explain" \| "question", selectedText?, question?, history? }` -> `{ ok, reply }` or `503 tutor_unavailable` |

The tutor endpoint is rate limited to 30 requests per student per hour.

## Environment and secrets

| Name | Type | Purpose |
| --- | --- | --- |
| `ALLERAC_ONE_BASE_URL` | var | Allerac One base URL, `https://tutor.allerac.ai` (set in `wrangler.jsonc`) |
| `ALLERAC_ONE_DOMAIN_SLUG` | var | The Allerac One unit that acts as the tutor, `academy` (set in `wrangler.jsonc`) |
| `BOT_API_KEY` | secret | API key for that unit. Never in `wrangler.jsonc`, never sent to the browser |
| `DB` | D1 binding | Database `academy` |

The tutor is "available" only when all three settings are set **and** the unit is reachable. If the secret is missing or the unit is down, `/api/tutor/status` returns `{ available: false }`, the UI shows its normal "Tutor indisponível no momento" notice, and `POST /api/tutor` answers `503 tutor_unavailable`. Nothing else is affected.

## Tutor

The Allerac One request shape lives only in `src/tutor/allerac-one.ts`. The Worker is stateless: **every tutor question creates a new conversation**.

1. `POST {ALLERAC_ONE_BASE_URL}/api/v1/conversations` with `{ title, domainSlug: ALLERAC_ONE_DOMAIN_SLUG }`. The conversation id is read from `data.conversation.id`. The title is `Academy lesson <number>` and never contains student text.
2. `POST {ALLERAC_ONE_BASE_URL}/api/v1/conversations/:id/messages` with `{ message, locale }`. `locale` is `pt`, `en` or `es`, from the student's course language. The reply is `data.message.content`.
3. Both calls send `Authorization: Bearer <BOT_API_KEY>` and share one 25 s timeout.

The Worker sends **no system prompt** (and no `postContext` or skill fields): the tutor persona lives in Allerac One (`skills/academy.md`). [`/tutor/system-prompt.md`](../tutor/system-prompt.md) is only a reference copy. Everything the tutor needs goes in `message`, as one text built by `buildTutorMessage` in `src/tutor/prompt.ts`:

```text
# Allerac Academy tutor request
Student language: <pt|en|es>

## Lesson context          (lesson, problem, block titles, current block, private tutor notes, mission)
## Recent conversation     (last turns, oldest first; only when there is history)
## Student question        (selected passage, if any, then the question; always last)
```

The message is capped at 100,000 characters. The oldest history turns are dropped first, then all history, and only as a last resort the lesson context is cut. The student's question is always kept. The tutor notes are in the message and must never be revealed (the persona in Allerac One has to say so).

**Unavailable, not an error.** A 429, a 403 (including `conversation_limit_reached`, the daily cap is enforced in Allerac One), a 422, any other non-2xx, a timeout, a network error or an unexpected body all become `TutorUnavailableError`, and the student sees the usual unavailable state (`503 tutor_unavailable`). Error bodies and the key are never sent to the browser; the Worker logs only the step, the status and the error code.

**Status probe.** `/api/tutor/status` calls `GET {base}/api/v1/version` (unauthenticated, no key sent, 3 s timeout) and caches the result in memory for 60 s per Worker instance, success or failure, so a down unit costs at most one short probe a minute and never slows or breaks the page.

## D1

Schema: `migrations/0001_initial.sql`.

- `progress`: `(student_id, lesson_id, block_index)`, `block_index = -1` means the lesson is done.
- `stuck_events`: one row per "didn't get it" tap.
- `lesson_feedback`: clarity 1 to 5 and optional "what was hardest".
- `tutor_requests`: metadata only (no text): lesson, block, kind, success. Feeds the automatic tutor signals in `docs/feedback.md` and the rate limit.

Useful query for the review list:

```sql
SELECT lesson_id, block_index, COUNT(*) AS taps
FROM stuck_events GROUP BY lesson_id, block_index ORDER BY taps DESC;
```

## Deploy

Live at **https://academy.allerac.ai** (account Allerac, zone `allerac.ai`).

Resources:
- Worker `allerac-academy`, custom domain `academy.allerac.ai`, `workers.dev` disabled.
- D1 database `academy` (`a6a0b4c2-0f6e-42a5-b679-14d208050ca5`), migration `0001_initial.sql` applied.

The first deploy was done through the Cloudflare API, with the static files bundled inside the Worker, because no Wrangler login was available. The first `wrangler deploy` replaces it with the standard setup (Worker + static assets).

### Automatic deploys (GitHub Actions)

`.github/workflows/deploy.yml` deploys on every push to `main` that touches `app/`, `content/` or `tutor/`, and can also be run by hand (`workflow_dispatch`). It runs typecheck and tests, applies remote D1 migrations, then runs `wrangler deploy`.

The job runs in the GitHub environment **`production`**, which holds these secrets:

| Secret | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Account API token that can deploy the `allerac-academy` Worker and apply D1 migrations (Workers Scripts Edit, D1 Edit) |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account id |

Cloudflare Workers Builds is not used, because the Git connection could not list the repository.

### Manual deploy

```bash
cd app
npx wrangler login       # or CLOUDFLARE_API_TOKEN
npm run deploy           # D1 migrations (remote) + wrangler deploy
```

### Tutor secret

`ALLERAC_ONE_BASE_URL` and `ALLERAC_ONE_DOMAIN_SLUG` are already in `wrangler.jsonc`. Once the `tutor` unit is up in Allerac One, set the key yourself (never in a file, a PR or a chat):

```bash
cd app
npx wrangler secret put BOT_API_KEY   # paste the key when prompted
curl -s https://academy.allerac.ai/api/tutor/status   # {"available":true} once the unit answers (allow up to 60 s)
```

## TODO

- **Login.** Progress uses an anonymous per-browser id. Clearing the browser or switching phones loses progress. Add real login (for example Cloudflare Access with one-time PIN, or GitHub sign-in) and map the anonymous id to the account.
- **Tutor-led mission check.** Missions are self-reported ("Fiz a missão"); the tutor should verify them (for example by checking a GitHub link).
- **Automatic tutor signals.** Data is stored (`tutor_requests`, `stuck_events`), but there is no review page yet.
- **Translations.** Keep `content/en` and `content/es` in sync when a pt lesson changes (the parser tests fail if lessons, blocks or tutor notes differ between languages).
