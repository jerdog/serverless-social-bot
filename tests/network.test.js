import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'fs/promises';

// Every outbound call goes through this fake, so nothing here can reach a real network.
const fetchMock = jest.fn();
jest.unstable_mockModule('node-fetch', () => ({ default: fetchMock }));

const { loadConfig, fetchRecentPosts } = await import('../bot.js');
const { handleMastodonReply, initAI } = await import('../replies.js');
const { initPostsKV } = await import('../posts.js');
const { initFeedback } = await import('../feedback.js');
const { LocalStorage } = await import('../kv.js');

const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const notFound = () => ({ ok: false, status: 404, statusText: 'Not Found', json: async () => ({}), text: async () => 'nope' });

// Answer each request with the first route whose key appears in the URL.
function route(routes) {
    fetchMock.mockImplementation(async (url) => {
        const key = Object.keys(routes).find(k => String(url).includes(k));
        return key ? routes[key] : notFound();
    });
}
const requested = () => fetchMock.mock.calls.map(([url]) => String(url));

let envBackup;
beforeEach(() => {
    envBackup = { ...process.env };
    fetchMock.mockReset();
    Object.assign(process.env, {
        DEBUG_MODE: 'false',
        DEBUG_LEVEL: 'essential',
        MASTODON_API_URL: 'https://mastodon.test',
        MASTODON_ACCESS_TOKEN: 'token',
        BLUESKY_API_URL: 'https://bluesky.test',
        BLUESKY_USERNAME: 'bot.test',
        BLUESKY_PASSWORD: 'password',
        MASTODON_SOURCE_ACCOUNTS: '',
        BLUESKY_SOURCE_ACCOUNTS: '',
        EXCLUDED_WORDS: ''
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    process.env = envBackup;
    jest.restoreAllMocks();
});

const session = ok({ did: 'did:plc:bot', accessJwt: 'jwt', refreshJwt: 'r' });
const bskyPost = (text) => ({ post: { record: { text } } });

describe('source accounts', () => {
    test('reads only the configured accounts, not the timelines', async () => {
        process.env.MASTODON_SOURCE_ACCOUNTS = '@one@mastodon.test';
        process.env.BLUESKY_SOURCE_ACCOUNTS = '@two.test';
        route({
            'lookup?acct=one%40mastodon.test': ok({ id: '42' }),
            'accounts/42/statuses': ok([{ visibility: 'public', content: '<p>from mastodon</p>' }]),
            createSession: session,
            'getAuthorFeed?actor=two.test': ok({ feed: [bskyPost('from bluesky')] })
        });
        await loadConfig();
        expect(await fetchRecentPosts()).toEqual(['from mastodon', 'from bluesky']);
        expect(requested().some(u => /timelines|getTimeline/.test(u))).toBe(false);
    });

    test('never learns from private posts, direct messages or reposts', async () => {
        process.env.MASTODON_SOURCE_ACCOUNTS = 'one';
        process.env.BLUESKY_SOURCE_ACCOUNTS = 'two.test';
        route({
            lookup: ok({ id: '42' }),
            'accounts/42/statuses': ok([
                { visibility: 'private', content: 'followers only' },
                { visibility: 'direct', content: 'a secret' },
                { visibility: 'unlisted', content: 'quiet but public' }
            ]),
            createSession: session,
            getAuthorFeed: ok({ feed: [{ ...bskyPost('someone else'), reason: { $type: 'repost' } }, bskyPost('own words')] })
        });
        await loadConfig();
        expect(await fetchRecentPosts()).toEqual(['quiet but public', 'own words']);
    });

    test('one bad account does not lose the others', async () => {
        process.env.MASTODON_SOURCE_ACCOUNTS = 'missing,one';
        route({
            'lookup?acct=one': ok({ id: '42' }),
            'accounts/42/statuses': ok([{ visibility: 'public', content: 'still here' }]),
            createSession: session,
            getTimeline: ok({ feed: [] })
        });
        await loadConfig();
        expect(await fetchRecentPosts()).toEqual(['still here']);
    });

    test('uses the timelines when no accounts are set', async () => {
        route({
            'timelines/public': ok([{ content: 'public timeline' }]),
            createSession: session,
            getTimeline: ok({ feed: [bskyPost('home timeline')] })
        });
        await loadConfig();
        expect(await fetchRecentPosts()).toEqual(['public timeline', 'home timeline']);
    });
});

describe('Mastodon mentions that start a thread', () => {
    let kv;
    let prompt;
    const mention = (status) => ({
        id: 'n1',
        type: 'mention',
        created_at: new Date().toISOString(),
        account: { acct: 'someone' },
        status: { id: 's1', in_reply_to_id: null, visibility: 'public', content: '<p>@bot tell me a joke</p>', ...status }
    });

    beforeEach(() => {
        kv = new LocalStorage();
        initPostsKV(kv);
        initFeedback(kv);
        prompt = null;
        initAI({
            run: async (_model, options) => {
                prompt = options.messages[1].content;
                return { response: 'a quip' };
            }
        });
        route({ '/api/v1/statuses': ok({ id: 'r1' }) });
    });
    const posted = () => JSON.parse(fetchMock.mock.calls[0][1].body);

    test('are answered once, in the thread', async () => {
        await handleMastodonReply(mention());
        await handleMastodonReply(mention());
        expect(prompt).toBe('Someone wrote this to you: "tell me a joke"');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(posted()).toEqual({ status: '@someone a quip', in_reply_to_id: 's1', visibility: 'public' });
        expect(await kv.get('replied:mastodon:n1')).toBe('true');
    });

    test('a direct message is answered as a direct message', async () => {
        await handleMastodonReply(mention({ visibility: 'direct' }));
        expect(posted().visibility).toBe('direct');
    });

    test('a bare mention with no text is skipped', async () => {
        await handleMastodonReply(mention({ content: '<p>@bot</p>' }));
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

test('the npm package includes every module the Worker imports', async () => {
    const { files } = JSON.parse(await fs.readFile('package.json', 'utf8'));
    const seen = new Set();
    const visit = async (file) => {
        if (seen.has(file)) return;
        seen.add(file);
        const source = await fs.readFile(file, 'utf8');
        for (const [, next] of source.matchAll(/from '\.\/([^']+)'/g)) await visit(next);
    };
    await visit('worker.js');
    expect(seen.size).toBeGreaterThan(5);
    expect([...seen].filter(file => !files.includes(file))).toEqual([]);
});
