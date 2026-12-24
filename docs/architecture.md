# Architecture

How `serverless-social-bot` fits together, in diagrams. [README](../README.md) covers setup and day-to-day use;
[AGENTS.md](../AGENTS.md) covers the rules for changing it. The code is the authority: if a diagram disagrees
with it, fix the diagram in the same change.

- [The whole system](#the-whole-system)
- [Modules](#modules)
- [What starts each job](#what-starts-each-job)
- [Publishing a post](#publishing-a-post)
- [Replying](#replying)
- [Writing a reply](#writing-a-reply)
- [Where data lives](#where-data-lives)
- [Who can reach what](#who-can-reach-what)
- [From a change to the live bot](#from-a-change-to-the-live-bot)

## The whole system

One Cloudflare Worker posts to both networks. There is no build step, no database and no external AI key.

```mermaid
flowchart LR
  cron["Cron Trigger<br/>every 2 hours"]
  owner["Owner's browser<br/>or cloudflared"]
  access{{"Cloudflare Access"}}

  subgraph worker["Worker: serverless-social-bot"]
    entry["worker.js<br/>routes and cron"]
    bot["bot.js<br/>Markov posts"]
    replies["replies.js<br/>AI replies"]
    dash["dashboard.js + feedback.js<br/>review and votes"]
    social["social.js<br/>Mastodon and Bluesky calls"]
  end

  subgraph cloudflare["Cloudflare bindings"]
    ai["AI<br/>Workers AI"]
    src[("SOURCE_TWEETS<br/>KV: corpus")]
    posts[("POSTS_KV<br/>KV: posts, markers, votes")]
  end

  subgraph outside["Social networks"]
    masto["Mastodon<br/>hachyderm.io"]
    bsky["Bluesky"]
  end

  cron --> entry
  owner --> access --> entry
  entry --> bot & replies & dash
  bot --> src
  bot --> posts
  replies --> ai & posts
  dash --> posts
  bot --> social
  replies --> social
  social <--> masto & bsky
```

The two lyric bots ([pop-punk-bluesky](https://github.com/blueDog-Consulting/pop-punk-bluesky) and
[bluesky-grunge-bot](https://github.com/blueDog-Consulting/bluesky-grunge-bot)) are separate Workers with their
own storage. **Never share a KV namespace between bots.**

## Modules

An arrow means "imports". There are no cycles; keep it that way. `log.js` is imported by every module except
`text.js` and `dashboard.js`, so its arrows are left out.

```mermaid
flowchart TD
  worker["worker.js"] --> bot["bot.js"] & replies["replies.js"] & dashboard["dashboard.js"]
  worker --> posts["posts.js"] & feedback["feedback.js"] & kv["kv.js"]
  bot --> posts & feedback & social["social.js"] & kv
  replies --> posts & feedback & social & text["text.js"]
  posts --> kv
  feedback --> kv
```

## What starts each job

The one cron, `0 */2 * * *`, runs on even hours UTC. Each firing starts two independent jobs: `main()`, which
may post, and `checkNotifications()`, which answers replies. `POST /run` and `POST /check-replies` start the
same two jobs by hand.

## Publishing a post

```mermaid
flowchart TD
  start["Cron or POST /run"] --> dice{"Random number within<br/>POST_PROBABILITY?<br/>30% by default"}
  dice -->|no| stop["Nothing posted"]
  dice -->|yes| gather["Gather text"]
  gather --> corpus["Stored corpus<br/>SOURCE_TWEETS"]
  gather --> tl["Mastodon:<br/>MASTODON_SOURCE_ACCOUNTS,<br/>or the public timeline"]
  gather --> home["Bluesky:<br/>BLUESKY_SOURCE_ACCOUNTS,<br/>or the home timeline"]
  corpus --> clean["cleanText: remove HTML, links,<br/>mentions, EXCLUDED_WORDS"]
  tl --> clean
  home --> clean
  clean --> markov["Markov chain<br/>100 to 280 characters,<br/>up to 100 tries"]
  markov --> debug{"DEBUG_MODE<br/>is true?"}
  debug -->|yes| log["Log it, send nothing"]
  debug -->|no| m["Post to Mastodon"]
  debug -->|no| b["Post to Bluesky"]
  m --> save["Save to POSTS_KV:<br/>post: and feedback:"]
  b --> save
  log --> fb["Save feedback: only"]
```

- The two networks are independent: one can fail while the other posts.
- **Source accounts replace the timeline.** When a network has accounts set, only their own recent public posts
  are read: no replies, reposts, followers-only posts or direct messages. An account that can't be read is logged
  and skipped. With none set, that network's timeline is used.
- If neither network returns anything, five built-in sample sentences are used alongside the corpus.

## Replying

Each network has its own rule for what counts as a reply to answer.

```mermaid
flowchart TD
  start["Cron or POST /check-replies"] --> mlist["Mastodon: mentions"]
  mlist -->|"list failed"| halt["Stop: Bluesky is<br/>not checked this time"]
  mlist --> mage{"Newer than 24 hours<br/>and no replied: marker?"}
  mage -->|no| skip["Skip"]
  mage -->|yes| mparent{"Does it reply<br/>to a post?"}
  mparent -->|"yes, but that post<br/>can't be read"| skip
  mparent -->|"no: use the<br/>mention alone"| own
  mparent -->|"yes: use<br/>both posts"| own{"Written by<br/>the bot?"}
  own -->|yes| skip
  own -->|no| gen["Write a reply"]

  mlist -->|"after the last mention"| blist["Bluesky: replies"]
  blist --> bage{"Newer than<br/>24 hours?"}
  bage -->|no| skip
  bage -->|yes| ours{"Is the post it answers<br/>stored in POSTS_KV?"}
  ours -->|no| skip
  ours -->|yes| bmark{"replied:<br/>marker?"}
  bmark -->|yes| skip
  bmark -->|no| gen

  gen --> send["Post it, threaded"]
  send --> mark["Save the feedback: record and<br/>a permanent replied: marker"]
```

- **A Mastodon mention that starts a new thread is answered on its own text.** One with no text besides the
  mention is skipped.
- **Mastodon answers keep the visibility of the mention.** A direct message gets a direct message back.
- **Bluesky answers only replies to stored posts.** A plain Bluesky mention is ignored. The bot's own replies
  are not stored, so it does not continue a conversation past one answer. Stored posts older than 24 hours are
  removed when a new one is saved, so a late reply to an old post is usually skipped.
- In `DEBUG_MODE` the reply is written and recorded but not sent, and the marker lasts 24 hours.

## Writing a reply

```mermaid
flowchart TD
  ask["Original post + the reply to it,<br/>or a new mention alone"] --> wait{"Backing off after<br/>an earlier failure?"}
  wait -->|yes| canned["Canned line"]
  wait -->|no| main["WORKERS_AI_MODEL<br/>DeepSeek V4.1 Flash"]
  main -->|"usable text"| done["Reply, tagged<br/>with its model"]
  main -->|"error or empty"| backup["WORKERS_AI_FALLBACK_MODEL<br/>Llama 3.3 70B"]
  backup -->|"usable text"| done
  backup -->|"error or empty"| both{"Did both<br/>calls error?"}
  both -->|yes| back["Back off: 5 minutes,<br/>doubling up to 60"]
  back --> canned
  both -->|no| none["No reply"]
```

A canned line is posted publicly like any other reply, tagged `canned` on the dashboard. The back-off is held in
memory, so a fresh Worker instance starts without it.

## Where data lives

Both stores are KV. `wrangler dev` uses separate preview namespaces, so local data never mixes with live data.

| Namespace | Key | Holds | Expires |
| --- | --- | --- | --- |
| `SOURCE_TWEETS` | `source_tweets_<n>` | Corpus, in batches of 5,000 lines | Never |
| `SOURCE_TWEETS` | `source_tweets_count`, `source_tweets_total` | Number of batches and of lines | Never |
| `POSTS_KV` | `post:<platform>:<id>` | Recent posts, used to recognise replies to them | Deleted once over 24 hours old, when a new post is saved |
| `POSTS_KV` | `replied:<platform>:<id>` | This notification is dealt with | Never once answered; 24 hours for a dry run or a failed Mastodon reply |
| `POSTS_KV` | `feedback:post:<content hash>` | A post and its vote, one record for both networks | Never |
| `POSTS_KV` | `feedback:reply:<platform>:<id>` | A reply, its context, model and vote | Never |

Votes are labels for a person to act on. Unlike the lyric bots, nothing here changes behavior because of a vote.

The Bluesky session is cached in memory for 50 minutes, not in KV.

## Who can reach what

```mermaid
flowchart LR
  anyone["Anyone else"] --> access{{"Cloudflare Access<br/>whole Worker and previews"}}
  owner["Owner's email"] --> access
  access -->|refused| no["Sign-in page"]
  access -->|allowed| all["Every route: /dashboard, /run,<br/>/check-replies, /upload-tweets, /api/*"]
  cron["Cron"] -->|"does not use Access"| jobs["Post and reply jobs"]
```

**The Worker checks no credentials itself.** Access is the only thing between the public and `POST /run`, which
publishes. Its rules live in Cloudflare Zero Trust, not in this repo.

## From a change to the live bot

```mermaid
flowchart LR
  branch["Push a branch"] --> ci["GitHub Actions:<br/>lint and tests"]
  ci --> pr["Pull request"] --> merge["Merge to main"]
  merge --> build["Cloudflare Workers Builds:<br/>lint and tests"]
  build -->|pass| live["Deployed: live bot"]
  build -->|fail| old["Previous version<br/>keeps running"]
  release["GitHub release<br/>from main"] --> publish["publish.yml: tests, npm publish,<br/>then wrangler deploy"]
  publish --> live
```

There is no staging, so **a merge to `main` changes what the public accounts do**.
