# AGENTS.md

Guidance for AI coding agents (and humans) working in this repository.

## Project overview

A serverless social media bot that generates original posts with **Markov chain**
text generation and posts them to **Mastodon** and **Bluesky**. It can also
generate **AI-powered replies** (via Cloudflare Workers AI — DeepSeek V4.1 Flash, Llama 3.3 70B as backup) to mentions/replies it
receives. It runs on **Cloudflare Workers**, triggered on a cron schedule and via
HTTP endpoints, and persists state in **Cloudflare KV**.

**This bot is live, with no staging.** `DEBUG_MODE` is `"false"` in `wrangler.toml` and the cron posts to real
Mastodon and Bluesky accounts every 2 hours. A merge to `main` deploys, so any change to posting or replying is
public from the next run. To silence it, set `DEBUG_MODE = "true"` and deploy, or remove the cron in the
Cloudflare dashboard for an immediate stop.

- Runtime: Cloudflare Workers (`nodejs_compat_v2`), Node.js `>=20.5.0` for tooling.
- **The module graph is acyclic** and layers cleanly; keep it that way. Leaves:
  `log.js`, `text.js`, `dashboard.js` → `kv.js`, `social.js` → `feedback.js`,
  `posts.js` → `bot.js`, `replies.js` → `worker.js`. If two feature modules need
  to share something, push it down into a lower layer rather than importing
  sideways.
- Module system: ES modules (`"type": "module"`). Use `import`/`export`, never `require`.
- No build step — the Worker runs the source directly.

## Repository layout

| Path | Purpose |
| --- | --- |
| `worker.js` | Cloudflare Worker entry point: `fetch` (HTTP routes) and `scheduled` (cron) handlers, plus `setupEnvironment` which copies Worker bindings into `process.env`. Deliberately thin — platform logic lives in the modules below. |
| `bot.js` | Core logic: config loading, text cleaning, the `MarkovChain` class, source fetching, and posting to Mastodon/Bluesky. |
| `replies.js` | Reply handling end to end: `checkNotifications()` polls both platforms, `handleMastodonReply`/`handleBlueskyReply` decide and post, `generateReply()` calls Workers AI. Owns the `replied:*` dedupe markers. |
| `posts.js` | Owns the `POSTS_KV` binding and the in-memory cache of the bot's own recent posts (`storeRecentPost`, `getOriginalPost`, `warmRecentPosts`). Sits between `bot.js` (writes) and `replies.js` (reads) so neither imports the other. |
| `feedback.js` | Records every generated post/reply into `POSTS_KV` under a `feedback:` prefix and stores per-item up/down votes for model tuning. |
| `dashboard.js` | Returns the self-contained HTML feedback dashboard served at `/dashboard`. |
| `kv.js` | KV helpers for storing/retrieving batched **source tweets** (the Markov training corpus), plus the reusable `LocalStorage` in-memory KV shim. |
| `log.js` | Leaf logging module (`debug`, `LOG_LEVELS`); dependency-free so any module can import it without cycles. |
| `social.js` | All Mastodon/Bluesky transport: request helpers (statuses, records, notifications, mark-seen) plus `getBlueskyAuth()` and its session cache. Centralizes host resolution and auth headers. |
| `text.js` | Small composable text helpers (`stripHtml`, `stripMentions`, `normalizeWhitespace`). |
| `docs/architecture.md` | Diagrams: system, modules, post and reply flows, KV layout, access, deploys. |
| `docs/make-your-own.md` | Steps for turning a copy of this repo into another bot. Update it when setup, config names or hardcoded text change. |
| `assets/tweets.txt` | Local sample corpus used by tests. |
| `tests/` | Jest tests: `bot.test.js`, `markov.test.js`, `replies.test.js`, `feedback.test.js`, `text.test.js`, `dashboard.test.js`, `network.test.js` (fake `node-fetch`, for anything that calls out), plus `setup.js`. |
| `scripts/deploy.sh` / `scripts/dev.sh` | Deploy / run `wrangler dev` against a specific Cloudflare account. |
| `scripts/lib/cloudflare-env.sh` | Shared credential resolver sourced by both scripts (not executable on its own). |
| `scripts/release.sh` | Version-bump + push release helper (must run on `main`). |
| `eslint.config.js` | ESLint 9 flat config (replaces the old `.eslintrc.yml`). |
| `.npmrc` | `include=optional` — keeps optional deps installed (jest's resolver needs them). |
| `.github/workflows/` | `ci.yml` (lint + test on every push/PR) and `publish.yml` (npm publish + Cloudflare deploy on GitHub release). |
| `wrangler.toml` | Worker config: cron trigger, `[ai]` binding, `[vars]`, and two KV namespace bindings. |

## Architecture & data flow

Diagrams of all of this are in [`docs/architecture.md`](docs/architecture.md). Update them in the same change as
the code they describe.

- **Environment bridging:** the Worker receives config through the `env` binding.
  `setupEnvironment(env)` in `worker.js` copies those values into a global
  `process.env` so the rest of the code (written in a Node style) can read them.
  When adding a new config value, add it in **three** places: `wrangler.toml`
  (`[vars]` or as a documented secret), the `process.env = { ... }` block in
  `worker.js`, and wherever it is consumed.
- **Two KV namespaces** (see `wrangler.toml`):
  - `SOURCE_TWEETS` — the Markov training corpus, written by `/upload-tweets`,
    read by `kv.js`.
  - `POSTS_KV` — the bot's own recent posts (managed by `posts.js`), the
    `replied:*` dedupe markers (`replies.js`), and `feedback:*` records
    (`feedback.js`). One binding, three prefixes.
- **Feedback recording:** `bot.js` (posts) and `replies.js` (replies) call
  `recordContent()` from `feedback.js` on every generated item, including in
  `DEBUG_MODE`, so the `/dashboard` list is populated even during dry runs. **Posts
  dedupe by content** (keyed by a content hash, with a `platforms` array), so the
  same text sent to both platforms is one record; replies are keyed per
  `platform:id`. Each record carries a `model` label (`markov` for posts, the
  id of the model that actually wrote a reply, returned by
  `generateReplyWithModel()`, or `canned`) so votes stay comparable
  across model swaps. Votes are a single label per item (`1`/`0`/`-1`) set via
  `/api/vote` (posts vote by `id`=hash; replies also need `platform`). `listFeedback`
  paginates KV so newest items aren't dropped. When adding a new place the bot emits
  content, record it there too (with its `model`).
- **Config object:** `loadConfig()` in `bot.js` validates required env vars and
  builds the module-global `CONFIG`. Call it before anything that reads `CONFIG`.
- **Posting flow:** `main()` → random gate (`POST_PROBABILITY`, default 0.3) →
  `fetchTextContent()` (source tweets + live posts) → `generatePost()`
  (Markov) → `postToSocialMedia()`. Live posts come from `MASTODON_SOURCE_ACCOUNTS` /
  `BLUESKY_SOURCE_ACCOUNTS`, or from that network's timeline when unset. **Keep the visibility filter in
  `fetchMastodonAccountPosts`**: the bot's token can read followers-only posts, which must never feed a public one.
- **Reply flow:** `checkNotifications()` (in `replies.js`) polls Mastodon/Bluesky
  notifications → `handleMastodonReply` / `handleBlueskyReply` in `replies.js` →
  `generateReply()` (Workers AI via the `AI` binding) → post + mark handled in KV.
  There is no probability gate or excluded-words filter on replies, but
  notifications older than `REPLY_MAX_AGE_HOURS` (default 24) are skipped. The
  real gate on Bluesky is that `notification.reasonSubject` must match a post the
  bot stored in `POSTS_KV`. On Mastodon a mention that starts a new thread has no parent post
  and is answered on its own text. Mastodon replies copy the mention's `visibility`, so a direct message is never
  answered in public. If the Mastodon notification call fails, Bluesky is not checked
  on that run. Each handled notification is deduped by a
  `replied:<platform>:<id>` KV key — written with **no expiry** once a reply is
  actually posted (platforms keep notifications forever, so an expiring marker
  means re-replying), and with a 24h TTL for transient skips.

## HTTP endpoints (see `worker.js`)

- `POST /run` — run the bot once (subject to the `POST_PROBABILITY` gate).
- `POST /upload-tweets` — append (or replace with `X-Append: false`) source corpus.
- `GET /upload-tweets` — return the stored corpus count.
- `POST /test-reply` — generate a reply for a given `postUrl`/`replyContent` without posting.
- `POST /check-replies` — poll and process notifications.
- `GET /dashboard` — HTML feedback dashboard (upvote/downvote generated content).
- `GET /api/feedback` — JSON list of recorded items + stats (optional `?type=post|reply`).
- `POST /api/vote` — set a vote: `{ type, id, vote }` (replies also need `platform`), `vote` ∈ `{1,0,-1}`.
- `POST /api/feedback/clear` — delete all feedback records.

The Worker checks no credentials on any endpoint. Production relies entirely on the
`serverless-social-bot admin` Cloudflare Access application (configured in Zero
Trust, not in `wrangler.toml`), which covers the whole Worker and its preview URLs.
Never remove or bypass it without adding auth in code: `POST /run` publishes publicly.

## Commands

```bash
npm install            # install deps
npm test               # run Jest tests (required before release)
npm run lint           # eslint .
npm run lint:fix       # eslint . --fix
npm run dev            # scripts/dev.sh: loads CF creds, then wrangler dev
npm run dev:raw        # plain wrangler dev (uses your OAuth login)
npm run deploy         # wrangler deploy worker.js (OAuth login / active account)
npm run deploy:account # scripts/deploy.sh [profile]: deploy to a specific account
```

`scripts/dev.sh` and `scripts/deploy.sh` share `scripts/lib/cloudflare-env.sh`,
which resolves `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (shell env →
`.cloudflare/<profile>.env` → `.dev.vars`) and exports them so wrangler
authenticates to a specific account without an interactive login. This matters
because the Worker's Workers AI binding requires account auth even under
`wrangler dev`, and wrangler reads these from the environment — **not** from
`.dev.vars` (which only feeds the Worker's runtime bindings).

Tests use `NODE_OPTIONS=--experimental-vm-modules` (set by the npm script) because
of ESM + Jest. Run individual tests with, e.g.,
`NODE_OPTIONS=--experimental-vm-modules npx jest tests/markov.test.js`.

**Merging to `main` deploys to the live bot.** Cloudflare Workers Builds runs `npm run lint && npm test` and then
deploys; a failed build leaves the running version in place. Its settings live in the Cloudflare dashboard, not
here. Publishing a GitHub release also deploys, through `publish.yml`.

## Conventions

- **ESLint is authoritative.** Config is `eslint.config.js` (ESLint 9 flat config):
  **4-space indentation**, **single quotes**, **semicolons**, unix linebreaks, and
  it ignores unused vars/args prefixed with `_`. Match the surrounding style; run
  `npm run lint` before committing.
- Prefix intentionally-unused variables/params with `_` (e.g. `_env`, `_rateLimitState`).
- Use the `debug(message, level, data)` helper for logging rather than raw
  `console.*`. Levels seen in code: `info`, `warn`, `error`, `verbose`, `essential`.
- Keep external API calls wrapped in `try/catch`; the codebase favors returning
  `null`/`false` and logging over throwing across async boundaries.
- **DEBUG_MODE=true short-circuits all outbound posting** — every `postTo*` /
  reply function checks it and only logs what it *would* post. Preserve this guard
  when adding any new outbound action so debug runs never touch a live account.

## Secrets & configuration

- Never commit real credentials. Secrets are provided via `wrangler secret put ...`
  in production and `.dev.vars` locally (git-ignored; see `.dev.vars.example`).
- Required: `MASTODON_API_URL`, `MASTODON_ACCESS_TOKEN`, `BLUESKY_API_URL`,
  `BLUESKY_USERNAME`, `BLUESKY_PASSWORD`. Replies use the Workers AI `AI` binding
  (declared in `wrangler.toml`) — no reply API key. `initAI(env.AI)` runs in
  `setupEnvironment`; model/params come from `WORKERS_AI_MODEL` /
  `WORKERS_AI_FALLBACK_MODEL` / `AI_MAX_TOKENS` / `AI_TEMPERATURE` (plain vars, read via `process.env`).
- Optional tuning: `MARKOV_STATE_SIZE`, `MARKOV_MIN_CHARS`, `MARKOV_MAX_CHARS`,
  `MARKOV_MAX_TRIES`, `MASTODON_SOURCE_ACCOUNTS`, `BLUESKY_SOURCE_ACCOUNTS`,
  `EXCLUDED_WORDS`, `DEBUG_MODE`, `DEBUG_LEVEL`.
- List env vars are parsed with `.split(',')` (comma-separated, **not** JSON arrays)
  despite what some examples show — keep that in mind when documenting/using them.
- Be careful not to log secrets: config and auth objects can contain tokens and
  passwords, so avoid dumping whole objects at `info` level.

## Testing notes

- A new module also goes in `files` in `package.json`, or the npm package breaks. `network.test.js` checks this.

- Jest is configured in `package.json` (`testMatch: **/tests/**/*.test.js`).
- Tests set a fixed `TEST_ENV` and use `assets/tweets.txt` as the corpus. Some
  tests fall back to inline sample data if a corpus file is missing, so a passing
  test does not always prove file loading works — assert explicitly when it matters.
- Tests never touch live services. Most exercise pure functions (`cleanText`, `MarkovChain`, `generatePost`);
  `network.test.js` replaces `node-fetch` with a fake, so put tests of anything that calls out there.

## Gotchas

- `getBlueskyAuth()` (in `social.js`) returns an **object**
  `{ did, accessJwt, refreshJwt }`, not a bare token string. Use `auth.accessJwt` in
  `Authorization` headers. Successful sessions are memoized for 50 minutes, keyed by
  identifier.
- **New outbound calls belong in `social.js`**, not inline `fetch` in a feature
  module (the two timeline reads in `bot.js` and the URL lookup in `replies.js` predate this) — that is how host resolution drifted before (one call site hardcoded
  `bsky.social`, others skipped the default).
- **`dashboard.js` is one template literal**, inline script included, so that script can't
  use backticks, `${` or unescaped backslashes. Put stored text in with `textContent`
  only: replies' `context` is written by strangers.
- **Dashboard accessibility:** keep a visible `<label>` on every control, vote state in
  `aria-pressed`, a `.vh` suffix naming the item on repeated buttons, 4.5:1 text and 3:1
  control borders in both color schemes, and no sideways scrolling at 320px. Voting
  updates buttons in place; rebuilding the list would drop keyboard focus.
- `process.env` is populated at request/cron time by `setupEnvironment`; it is not
  reliably available at module load. Read env inside handlers/functions.
- Bluesky post URIs vs. web URLs differ; reply threading uses AT-URIs
  (`notification.reasonSubject`, `notification.uri`). **AT URIs contain colons**
  (`at://did:plc:…`), so never `split(':')` a `platform:id` key — slice off the
  prefix instead, or Bluesky ids collapse to `bluesky:at` and collide.
- **Workers AI response shapes differ by model.** Classic text-generation models
  return `{ response }`; others (Gemma 4, anything reporting `…-external`) return an
  OpenAI-style `{ choices: [{ message: { content } }] }`. `extractReplyText()` handles
  both — keep it that way when swapping models, or replies silently vanish.
- **Reasoning must stay off** (`NO_THINKING` in `replies.js`). With it on, models hit
  `AI_MAX_TOKENS` mid-thought and return empty content. Both switches are sent because
  DeepSeek reads `reasoning_effort` and Gemma 4 only reads `chat_template_kwargs`.
- **DeepSeek ids are dated and get retired.** There is no supported "latest" id. See
  "Keeping the DeepSeek id current" in the README for the places to change.
- `wrangler dev` binds the **preview** KV namespaces, which are separate from
  production. Local posts/corpus are invisible to the deployed Worker and vice versa.
- Wrangler authenticates from **shell env vars**, not `.dev.vars` (which only feeds
  the Worker's runtime bindings). Use `npm run dev` / `scripts/deploy.sh`.
- The lockfile must stay complete for `npm ci` on Linux (CI + Cloudflare build); a
  macOS `npm install` can prune platform-optional deps. See README
  "Updating dependencies".

## Working agreement for agents

- Make the smallest change that satisfies the request; match existing style.
- Run `npm run lint` and `npm test` before finishing; both must pass.
- Do not introduce a build step, a framework, or new heavy dependencies without
  being asked — this is intentionally a small, dependency-light Worker.
- Work on a `claude/<topic>` branch cut from the latest `main`, and say which one. Open a PR or merge only when
  asked, and never force-push.
- Never share a KV namespace with the other bots (`pop-punk-bluesky`, `bluesky-grunge-bot`).
- Update this file, the README and `docs/architecture.md` when behavior or commands change.
- Never post to live social accounts from tests or local runs; rely on `DEBUG_MODE`.
