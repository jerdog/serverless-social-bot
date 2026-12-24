# Make your own bot from this one

How to turn this repo into a bot of your own on Mastodon and Bluesky, sharing nothing with the original.
[README](../README.md) explains what each setting does; this page is only the steps.

- [What you need](#what-you-need)
- [1. Copy the repo](#1-copy-the-repo)
- [2. Create the storage](#2-create-the-storage)
- [3. Change what makes it this bot](#3-change-what-makes-it-this-bot)
- [4. Try it locally](#4-try-it-locally)
- [5. Deploy it silent, then lock it](#5-deploy-it-silent-then-lock-it)
- [6. Upload text to learn from](#6-upload-text-to-learn-from)
- [7. Go live](#7-go-live)
- [8. Deploy on merge](#8-deploy-on-merge)
- [Running on one network only](#running-on-one-network-only)
- [Taking one part into a bot you already have](#taking-one-part-into-a-bot-you-already-have)

## What you need

- **A Mastodon account and a Bluesky account just for the bot.** Mark the Mastodon one as automated in its profile
  settings, and say in both bios who runs it. Check that your Mastodon server allows bots.
- **A Mastodon access token**: Preferences → Development → New application, with the `read` and
  `write:statuses` scopes.
- **A Bluesky app password**: Settings → Privacy and Security → App Passwords. Never the account password.
- **A Cloudflare account on the Workers Paid plan**, which the default reply model needs.
- **Node 20.5 or newer.**

## 1. Copy the repo

```bash
git clone https://github.com/jerdog/serverless-social-bot.git my-social-bot
cd my-social-bot
git remote remove origin    # then add your own
rm .github/workflows/publish.yml    # it publishes the original's npm package on a release
npm install
npx wrangler login
```

## 2. Create the storage

```bash
npx wrangler kv namespace create my-social-bot-SOURCE_TWEETS
npx wrangler kv namespace create my-social-bot-SOURCE_TWEETS --preview
npx wrangler kv namespace create my-social-bot-POSTS_KV
npx wrangler kv namespace create my-social-bot-POSTS_KV --preview
```

Each command prints an id. In `wrangler.toml`, put the plain ones in `id` and the `--preview` ones in `preview_id`,
replacing all four that are there. Keep the `binding` names as they are; the code uses them. If wrangler offers to edit
the config for you, say no.

## 3. Change what makes it this bot

| File | Change | To |
| --- | --- | --- |
| `wrangler.toml` | `name` | Your Worker's name |
| `wrangler.toml` | `DEBUG_MODE` under `[vars]` | `"true"`. **It ships as `"false"`, which posts publicly from the first cron** |
| `wrangler.toml` | `MASTODON_API_URL` | Your bot's Mastodon server |
| `wrangler.toml` | `crons`, `POST_PROBABILITY` | How often it runs, and the chance that a run posts |
| `replies.js` | The `system` message in `generateReplyWithModel` | Your bot's personality |
| `replies.js` | `fallbackResponses` | The lines it posts when the AI is unavailable |
| `replies.js` | `hachyderm.io` in `fetchPostContent` | Your server, if its address doesn't contain "mastodon". Only `/test-reply` uses it |
| `package.json` | `name`, `author`, `repository`, `bugs` | Yours |

`[env.dev]` in `wrangler.toml` also has `DEBUG_MODE = "false"`. Set it to `"true"` or delete the section.

```bash
npm run lint && npm test
```

## 4. Try it locally

```bash
cp .dev.vars.example .dev.vars    # fill it in; it is git-ignored
npm run dev:raw
```

Keep `DEBUG_MODE=true` in that file, and delete the example source accounts and excluded words if you don't use them. Then, from another terminal:

```bash
curl -X POST http://127.0.0.1:8787/upload-tweets --data-binary @assets/tweets.txt
curl -X POST http://127.0.0.1:8787/run    # posts only 30% of the time; set POST_PROBABILITY=1 in .dev.vars to test
```

The log shows what it would have posted. Local runs use the preview storage and still call Workers AI on your account.

## 5. Deploy it silent, then lock it

**The Worker checks no password on any route.** Until Cloudflare Access is on, anyone with the address can make it post,
replace its text or delete its records. So deploy with `DEBUG_MODE` still `"true"`, and turn Access on before anything else:

```bash
npx wrangler secret put MASTODON_ACCESS_TOKEN
npx wrangler secret put BLUESKY_USERNAME
npx wrangler secret put BLUESKY_PASSWORD
npx wrangler secret put MASTODON_SOURCE_ACCOUNTS    # optional
npx wrangler secret put BLUESKY_SOURCE_ACCOUNTS     # optional
npx wrangler secret put EXCLUDED_WORDS              # optional
npm run deploy
```

Then protect the whole Worker, preview URLs included, with
[Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/), and allow only your
email. Open the Worker's address in a private window to check: you should get a sign-in page. Crons are not affected.

## 6. Upload text to learn from

One entry per line, in your own words or text you have the right to use. A few hundred lines is a fair start; with very
little, it mostly repeats its sources.

```bash
URL=https://my-social-bot.<your-subdomain>.workers.dev
cloudflared access login "$URL"
cloudflared access curl "$URL/upload-tweets" -X POST --data-binary @my-text.txt
```

It also learns from recent public posts: from the source accounts you set, or from the server's public timeline and the
bot's Bluesky feed if you set none. Use accounts you own, or whose owners agreed.

## 7. Go live

Let it run for a few cycles and read `$URL/dashboard`, which lists what it would have posted. When you are happy, set
`DEBUG_MODE` to `"false"` in `wrangler.toml` and run `npm run deploy`. Then mention it on Mastodon, or reply to one of
its Bluesky posts. It answers at the next run.

To stop it, set `DEBUG_MODE` back to `"true"` and deploy, or remove the cron in the Cloudflare dashboard.

## 8. Deploy on merge

Optional. In the Cloudflare dashboard, open your Worker → Settings → Builds and connect your repo:

- **Production branch:** `main`
- **Build command:** `npm run lint && npm test`
- **Deploy command:** `npx wrangler deploy`
- **Build variable:** `NODE_VERSION` = `24`

## Running on one network only

Not a setting. `loadConfig()` in `bot.js` requires the credentials for both, and `postToSocialMedia()` always tries both.
To drop one, remove its required variables there, its call in `postToSocialMedia()`, its fetch in `fetchRecentPosts()` and
its half of `checkNotifications()` in `replies.js`.

## Taking one part into a bot you already have

| You want | Take | It needs |
| --- | --- | --- |
| Markov text generation | `MarkovChain` and `cleanText` in `bot.js` | Nothing |
| Mastodon and Bluesky calls | `social.js`, `log.js` | `node-fetch`, settings in `process.env` |
| AI replies with a backup model | `replies.js` | Workers AI, KV, and the modules it imports |
| Votes on what the bot wrote | `feedback.js`, `dashboard.js` | KV, and the `/api/*` routes in `worker.js` |

[docs/architecture.md](architecture.md) shows how the modules connect.
