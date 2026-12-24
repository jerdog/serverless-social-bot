import { debug } from './log.js';
import { recordContent } from './feedback.js';
import {
    postMastodonStatus,
    getMastodonStatus,
    createBlueskyRecord,
    getBlueskyAuth,
    getMastodonNotifications,
    listBlueskyNotifications,
    updateBlueskySeen
} from './social.js';
import { stripHtml, stripMentions, normalizeWhitespace } from './text.js';
import {
    getPostsKV,
    warmRecentPosts,
    recentPostKeys,
    getOriginalPost,
    storeRecentPost
} from './posts.js';

// Unique id for a reply generated in debug mode (there is no real post id).
function debugId() {
    return `debug-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

// Default Workers AI text-generation model. DeepSeek ids are dated releases that
// Cloudflare retires within weeks of the next one, and there is no supported
// "latest" id, so this needs bumping (see README). Override via WORKERS_AI_MODEL.
const DEFAULT_AI_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';

// Tried when the main model errors or returns nothing — a retired model id must
// not surface as a canned "circuits overloaded" line in public. Override via
// WORKERS_AI_FALLBACK_MODEL.
const DEFAULT_AI_FALLBACK_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// Model label recorded for a canned line, so votes on it don't count for a model.
const CANNED_MODEL = 'canned';

// Reasoning is on by default for most current models and spends the whole token
// budget before a one-line quip gets written. Models disagree on the switch
// (DeepSeek reads reasoning_effort, Gemma 4 only chat_template_kwargs) and ignore
// the one they don't know, so both are always sent.
const NO_THINKING = {
    reasoning_effort: 'none',
    chat_template_kwargs: { enable_thinking: false }
};

// Workers AI binding (env.AI), injected by the Worker at request/cron time.
let aiBinding = null;
function initAI(binding) {
    aiBinding = binding;
}

// Workers AI models to try for a reply, in order.
function getReplyModels() {
    return [...new Set([
        process.env.WORKERS_AI_MODEL || DEFAULT_AI_MODEL,
        process.env.WORKERS_AI_FALLBACK_MODEL || DEFAULT_AI_FALLBACK_MODEL
    ])];
}

// Workers AI returns different shapes depending on the model. Classic
// text-generation models return { response }, while others (e.g. Gemma 4, which
// reports itself as "...-external") return an OpenAI-style chat completion with
// { choices: [{ message: { content } }] }. Support both so a model swap doesn't
// silently drop every reply.
function extractReplyText(result) {
    if (!result) {
        return '';
    }
    let raw = '';
    if (typeof result.response === 'string') {
        raw = result.response;
    } else {
        const choice = Array.isArray(result.choices) ? result.choices[0] : null;
        if (choice) {
            const content = choice.message?.content ?? choice.text;
            if (typeof content === 'string') {
                raw = content;
            } else if (Array.isArray(content)) {
                // Some providers return content as an array of parts.
                raw = content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('');
            }
        }
    }
    // Thinking-mode models may inline their reasoning in a <think> block; keep
    // only the answer that follows it.
    return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
}

// Mastodon and Bluesky keep notifications in the list indefinitely, so a marker
// that expires means the bot replies to the same message again every time the
// marker lapses. A notification we actually replied to is therefore marked
// PERMANENTLY. Transient skips (debug mode, generation failure) use a short TTL
// so a later real run can still act on them.
const TRANSIENT_TTL = { expirationTtl: 86400 }; // 24 hours
function markReplied(replyKey, { permanent = false } = {}) {
    return getPostsKV().put(replyKey, 'true', permanent ? undefined : TRANSIENT_TTL);
}

// Ignore notifications older than the cutoff. Without this, any lost or expired
// marker (or a fresh KV namespace) makes the bot reply to years-old mentions.
function replyMaxAgeMs() {
    const hours = parseFloat(process.env.REPLY_MAX_AGE_HOURS);
    return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 60 * 60 * 1000;
}

function isTooOld(timestamp, context) {
    if (!timestamp) {
        // Unknown age: process it. The permanent marker stops it repeating.
        return false;
    }
    const age = Date.now() - new Date(timestamp).getTime();
    if (!Number.isFinite(age)) {
        return false;
    }
    if (age > replyMaxAgeMs()) {
        debug('Skipping notification older than the reply cutoff', 'info', {
            ...context,
            timestamp,
            ageHours: Math.round(age / 3600000)
        });
        return true;
    }
    return false;
}

// Helper function to extract post ID from Mastodon URL
function extractMastodonPostId(url) {
    const match = url.match(/\/(\d+)$/);
    return match ? match[1] : null;
}

// Helper function to extract post ID from Bluesky URL
function extractBlueskyPostId(url) {
    debug('Extracting Bluesky post ID from URL:', 'verbose', url);
    const match = url.match(/\/post\/([a-zA-Z0-9]+)$/);
    debug('Match result:', 'verbose', match);
    return match ? match[1] : null;
}

// Helper function to extract handle from Bluesky URL
function extractBlueskyHandle(url) {
    debug('Extracting Bluesky handle from URL:', 'verbose', url);
    const match = url.match(/\/profile\/([^/]+)/);
    debug('Match result:', 'verbose', match);
    return match ? match[1] : null;
}

// Fetch post content from Mastodon URL
async function fetchMastodonPost(url) {
    try {
        const postId = extractMastodonPostId(url);
        if (!postId) {
            throw new Error('Invalid Mastodon post URL');
        }

        const response = await getMastodonStatus(postId);

        if (!response.ok) {
            throw new Error('Failed to fetch Mastodon post');
        }

        const post = await response.json();
        return stripHtml(post.content);
    } catch (error) {
        debug('Error fetching Mastodon post:', 'error', error);
        return null;
    }
}

// Fetch post content from Bluesky URL
async function fetchBlueskyPost(url) {
    try {
        const postId = extractBlueskyPostId(url);
        debug('Extracted post ID:', 'verbose', postId);
        if (!postId) {
            throw new Error('Invalid Bluesky post URL - could not extract post ID');
        }

        const handle = extractBlueskyHandle(url);
        debug('Extracted handle:', 'verbose', handle);
        if (!handle) {
            throw new Error('Invalid Bluesky URL format - could not extract handle');
        }

        const apiUrl = `${process.env.BLUESKY_API_URL}/xrpc/com.atproto.repo.getRecord?repo=${handle}&collection=app.bsky.feed.post&rkey=${postId}`;
        debug('Fetching from URL:', 'verbose', apiUrl);

        const response = await fetch(apiUrl, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            const errorText = await response.text();
            debug('Bluesky API error:', 'error', errorText);
            throw new Error(`Failed to fetch Bluesky post: ${response.status} ${response.statusText}`);
        }

        const post = await response.json();
        debug('Received post data:', 'verbose', post);
        return post.value.text;
    } catch (error) {
        debug('Error fetching Bluesky post:', 'error', error);
        return null;
    }
}

// Fetch post content from URL
async function fetchPostContent(postUrl) {
    if (postUrl.includes('mastodon') || postUrl.includes('hachyderm.io')) {
        return await fetchMastodonPost(postUrl);
    } else if (postUrl.includes('bsky.app')) {
        return await fetchBlueskyPost(postUrl);
    } else {
        throw new Error('Unsupported platform URL');
    }
}

// Track backoff state for Workers AI (exponential backoff after a capacity error)
const INITIAL_BACKOFF_MINUTES = 5;
const rateLimitState = {
    backoffMinutes: INITIAL_BACKOFF_MINUTES,
    maxBackoffMinutes: 60,
    resetTime: null
};

// Fallback responses used while rate limited
const fallbackResponses = [
    'Hmm, I need a moment to think about that one...',
    'My circuits are a bit overloaded right now...',
    'Give me a minute to process that...',
    'Taking a quick break to cool my processors...',
    'Sometimes even bots need a moment to reflect...',
    'Processing... please stand by...'
];

// Get a random fallback response
function getFallbackResponse() {
    const index = Math.floor(Math.random() * fallbackResponses.length);
    return fallbackResponses[index];
}

// Ask one model for a reply. Returns '' when it answered with nothing usable;
// throws when the call itself failed.
async function runReplyModel(model, messages) {
    const maxTokens = parseInt(process.env.AI_MAX_TOKENS || '200', 10);
    const temperature = parseFloat(process.env.AI_TEMPERATURE || '0.7');
    const result = await aiBinding.run(model, {
        messages,
        max_tokens: maxTokens,
        temperature,
        ...NO_THINKING
    });

    const reply = extractReplyText(result);
    if (!reply) {
        // console.log truncates nested objects to [Object], which hides the
        // actual shape — describe it explicitly so failures are diagnosable.
        const choice = Array.isArray(result?.choices) ? result.choices[0] : null;
        const message = choice?.message || {};
        debug('No reply generated from Workers AI', 'warn', {
            model,
            finishReason: choice?.finish_reason,
            choiceKeys: choice ? Object.keys(choice) : null,
            messageKeys: Object.keys(message),
            contentLength: typeof message.content === 'string' ? message.content.length : null,
            reasoningLength: typeof message.reasoning_content === 'string' ? message.reasoning_content.length : null,
            usage: result?.usage,
            hint: choice?.finish_reason === 'length'
                ? 'Model hit max_tokens before answering (thinking mode). Raise AI_MAX_TOKENS.'
                : undefined
        });
        return '';
    }

    // A reply cut off at the token limit reads badly; surface it so
    // AI_MAX_TOKENS can be raised.
    if (result?.choices?.[0]?.finish_reason === 'length') {
        debug('Workers AI response hit the token limit; consider raising AI_MAX_TOKENS', 'warn', {
            model,
            maxTokens,
            completionTokens: result?.usage?.completion_tokens
        });
    }

    // Clean up any remaining mentions or wrapping quotes.
    return stripMentions(reply)
        .replace(/^["']|["']$/g, '')
        .trim();
}

// Generate a reply and return just its text (null if there is none).
async function generateReply(originalPost, replyContent) {
    const generated = await generateReplyWithModel(originalPost, replyContent);
    return generated ? generated.text : null;
}

// Generate a reply using Workers AI, trying each of getReplyModels() in turn.
// Returns { text, model } so feedback is recorded against the model that really
// wrote it, or null.
// Pass startsThread when the person wrote to the bot out of the blue, so there is no
// earlier post to give the model.
async function generateReplyWithModel(originalPost, replyContent, { startsThread = false } = {}) {
    try {
        if ((!originalPost && !startsThread) || !replyContent) {
            debug('Missing required content for reply generation', 'error', {
                hasOriginalPost: !!originalPost,
                hasReplyContent: !!replyContent
            });
            return null;
        }

        if (!aiBinding) {
            debug('Workers AI binding not initialized, cannot generate reply', 'error');
            return null;
        }

        debug('Generating reply with Workers AI', 'info', {
            originalPost: originalPost?.substring(0, 100),
            replyContent: replyContent?.substring(0, 100)
        });

        // Strip HTML, mentions, and extra whitespace from both sides of the thread.
        const clean = (text) => normalizeWhitespace(stripMentions(stripHtml(text)));
        const cleanReplyContent = clean(replyContent);
        const prompt = startsThread
            ? `Someone wrote this to you: "${cleanReplyContent}"`
            : `Original post: "${clean(originalPost)}"\nReply to it: "${cleanReplyContent}"`;

        // If we're still inside a backoff window, skip the call and use a fallback.
        if (rateLimitState.resetTime && Date.now() < rateLimitState.resetTime) {
            debug('Workers AI backing off, using fallback response', 'warn', {
                resetTime: new Date(rateLimitState.resetTime).toISOString()
            });
            return { text: getFallbackResponse(), model: CANNED_MODEL };
        }

        // Tight system prompt keeps input tokens (and latency) low; the reply
        // itself is short, so max_tokens is capped well under the model default.
        const messages = [
            {
                role: 'system',
                content: 'You are a witty social media bot with a dry, playful sense of humor. Reply with ONE short quip — ideally a single sentence, always under 300 characters. Be clever and specific to what was said; never generic, never preachy, never an explanation of the joke. Stay good-natured, not mean. No @mentions, usernames, hashtags, emoji, or quotation marks around your reply. Output only the reply text itself.'
            },
            {
                role: 'user',
                content: prompt
            }
        ];

        const models = getReplyModels();
        let failures = 0;
        for (const model of models) {
            try {
                const text = await runReplyModel(model, messages);
                if (text) {
                    rateLimitState.backoffMinutes = INITIAL_BACKOFF_MINUTES;
                    rateLimitState.resetTime = null;
                    debug('Generated reply', 'info', { model, reply: text });
                    return { text, model };
                }
            } catch (aiError) {
                failures++;
                debug('Workers AI call failed', 'warn', { model, error: aiError.message });
            }
        }

        if (failures < models.length) {
            // At least one model is reachable but had nothing to say.
            return null;
        }

        // Every model failed: treat it as a capacity problem and back off exponentially.
        rateLimitState.resetTime = Date.now() + rateLimitState.backoffMinutes * 60 * 1000;
        debug('All Workers AI models failed, backing off', 'warn', {
            models,
            backoffMinutes: rateLimitState.backoffMinutes,
            resetTime: new Date(rateLimitState.resetTime).toISOString()
        });
        rateLimitState.backoffMinutes = Math.min(
            rateLimitState.backoffMinutes * 2,
            rateLimitState.maxBackoffMinutes
        );
        return { text: getFallbackResponse(), model: CANNED_MODEL };
    } catch (error) {
        debug('Error generating reply:', 'error', error);
        return null;
    }
}

// Handle a reply on Mastodon
async function handleMastodonReply(notification) {
    try {
        debug('Processing Mastodon reply...', 'info', {
            id: notification.id,
            type: notification.type,
            account: notification.account?.username,
            status: {
                id: notification.status.id,
                content: notification.status.content,
                in_reply_to_id: notification.status.in_reply_to_id
            }
        });

        if (isTooOld(notification.created_at, { platform: 'mastodon', id: notification.id })) {
            return;
        }

        // Check if we've already replied to this notification
        const replyKey = `replied:mastodon:${notification.id}`;
        const hasReplied = await getPostsKV().get(replyKey);
        if (hasReplied) {
            debug('Already replied to this notification', 'info', { replyKey });
            return;
        }

        // Clean the content
        const content = notification.status.content;
        const cleanedContent = normalizeWhitespace(stripHtml(content));

        debug('Cleaned content', 'info', {
            original: content,
            cleaned: cleanedContent
        });

        // Get the original post we're replying to. A mention that starts a new thread
        // has none, and is answered on its own.
        const originalPostId = notification.status.in_reply_to_id;
        const startsThread = !originalPostId;
        if (startsThread && !normalizeWhitespace(stripMentions(cleanedContent))) {
            debug('Mention has no text to answer, skipping', 'info', { id: notification.id });
            return;
        }
        
        // Try to get the original post from our cache first
        let originalPost = startsThread ? null : await getOriginalPost('mastodon', originalPostId);
        
        // If not in cache, fetch it from Mastodon
        if (!originalPost && !startsThread) {
            debug('Original post not in cache, fetching from Mastodon...', 'info', { originalPostId });
            
            const response = await getMastodonStatus(originalPostId);

            if (!response.ok) {
                debug('Failed to fetch original post', 'error', {
                    status: response.status,
                    statusText: response.statusText
                });
                return;
            }

            const post = await response.json();
            originalPost = post.content;
            
            // Store the post for future reference
            await storeRecentPost('mastodon', originalPostId, originalPost);
        }

        // If we still don't have the original post, skip
        if (!originalPost && !startsThread) {
            debug('Could not find original post, skipping', 'warn', { originalPostId });
            return;
        }

        // Check if this is a reply to our own post
        const isOurPost = await getOriginalPost('mastodon', notification.status.id);
        if (isOurPost) {
            debug('Skipping reply to our own post', 'info', { postId: notification.status.id });
            // Permanent: whether a post is ours never changes.
            await markReplied(replyKey, { permanent: true });
            return;
        }

        // Generate and post the reply
        const generated = await generateReplyWithModel(originalPost, cleanedContent, { startsThread });
        if (!generated) {
            debug('No reply generated', 'warn');
            // Still mark as processed to prevent retries
            await markReplied(replyKey);
            return;
        }

        // Add the user mention to the reply
        const userHandle = notification.account?.acct || notification.account?.username;
        const replyWithMention = `@${userHandle} ${generated.text}`;

        // Post the reply
        if (process.env.DEBUG_MODE !== 'true') {
            const response = await postMastodonStatus({
                status: replyWithMention,
                in_reply_to_id: notification.status.id,  // Reply to the notification that mentioned us
                // Answer as privately as we were asked: a direct message starts a
                // thread too, and must not be answered in public.
                visibility: notification.status.visibility || 'public'
            });

            if (!response.ok) {
                debug('Failed to post reply', 'error', {
                    status: response.status,
                    statusText: response.statusText
                });
                return;
            }

            const postedReply = await response.json();
            await storeRecentPost('mastodon', postedReply.id, replyWithMention);
            await recordContent({
                type: 'reply',
                platform: 'mastodon',
                id: postedReply.id,
                content: replyWithMention,
                context: originalPost || cleanedContent,
                model: generated.model
            });

            // Permanent: we really replied, and this notification stays in the
            // Mastodon list forever, so the marker must outlive it.
            await markReplied(replyKey, { permanent: true });

            debug('Successfully posted reply', 'info', {
                replyId: postedReply.id,
                inReplyTo: notification.status.id,
                userHandle,
                content: replyWithMention
            });
        } else {
            debug('Debug mode: Would have posted reply', 'info', {
                content: replyWithMention,
                inReplyTo: notification.status.id,
                userHandle
            });
            await recordContent({
                type: 'reply',
                platform: 'mastodon',
                id: debugId(),
                content: replyWithMention,
                context: originalPost || cleanedContent,
                model: generated.model
            });
            // Even in debug mode, mark as replied to prevent duplicate processing
            await markReplied(replyKey);
        }
    } catch (error) {
        debug('Error handling Mastodon reply:', 'error', error);
    }
}

// Handle replies on Bluesky
async function handleBlueskyReply(notification) {
    try {
        debug('Processing Bluesky reply...', notification);

        // Load recent posts from storage if needed
        await warmRecentPosts();

        if (isTooOld(notification.indexedAt || notification.record?.createdAt,
            { platform: 'bluesky', uri: notification.uri })) {
            return;
        }

        // Check if this is a reply to one of our posts
        const originalPost = await getOriginalPost('bluesky', notification.reasonSubject);
        if (!originalPost) {
            debug('Not a reply to our post', 'info', {
                replyToId: notification.reasonSubject,
                recentPostKeys: recentPostKeys()
            });
            return;
        }

        // Check if we've already replied to this post
        const replyKey = `replied:bluesky:${notification.uri}`;
        const hasReplied = await getPostsKV().get(replyKey);
        if (hasReplied) {
            debug('Already replied to this post', 'info', { replyKey });
            return;
        }

        // Generate the reply
        const generated = await generateReplyWithModel(originalPost, notification.record.text);
        if (!generated) {
            debug('Failed to generate reply');
            return;
        }
        const generatedReply = generated.text;

        // In debug mode, just log what would have been posted
        if (process.env.DEBUG_MODE === 'true') {
            debug('Debug mode: Would reply to Bluesky post', 'info', {
                originalPost,
                replyTo: notification.record.text,
                generatedReply,
                notification
            });
            await recordContent({
                type: 'reply',
                platform: 'bluesky',
                id: debugId(),
                content: generatedReply,
                context: originalPost,
                model: generated.model
            });
            // Still store that we "replied" to prevent duplicate debug logs
            await markReplied(replyKey);
            debug('Marked post as replied to (debug mode)', 'info', { replyKey });
            return;
        }

        // Get auth token
        const auth = await getBlueskyAuth();
        if (!auth || !auth.accessJwt) {
            throw new Error('Failed to authenticate with Bluesky');
        }

        // Create the post (host resolution handled by the shared helper)
        const response = await createBlueskyRecord(auth, {
            text: generatedReply,
            reply: {
                root: {
                    uri: notification.reasonSubject,
                    cid: notification.record.reply?.root?.cid
                },
                parent: {
                    uri: notification.uri,
                    cid: notification.cid
                }
            },
            createdAt: new Date().toISOString()
        });

        if (!response.ok) {
            const errorData = await response.text();
            debug('Error response from Bluesky:', 'error', {
                status: response.status,
                statusText: response.statusText,
                error: errorData
            });
            throw new Error(`Failed to post reply: ${errorData}`);
        }

        // Record the reply for feedback, then mark this post as replied to
        const postedReply = await response.json();
        await recordContent({
            type: 'reply',
            platform: 'bluesky',
            id: postedReply.uri || notification.uri,
            content: generatedReply,
            context: originalPost,
            model: generated.model
        });
        await markReplied(replyKey, { permanent: true });
        debug('Successfully replied to Bluesky post', 'info', { replyKey });

    } catch (error) {
        debug('Error handling Bluesky reply:', 'error', error);
    }
}

// Check for notifications on both platforms
async function checkNotifications() {
    try {
        debug('Checking for notifications...');
        debug('Fetching Mastodon notifications...', 'info');

        // Check Mastodon notifications
        const mastodonResponse = await getMastodonNotifications();

        debug('Mastodon notifications response status:', 'info', {
            status: mastodonResponse.status,
            statusText: mastodonResponse.statusText
        });

        if (!mastodonResponse.ok) {
            debug('Failed to fetch Mastodon notifications', 'error', {
                status: mastodonResponse.status,
                statusText: mastodonResponse.statusText
            });
            return;
        }

        const mastodonNotifications = await mastodonResponse.json();
        debug('Retrieved Mastodon notifications', 'info', { totalCount: mastodonNotifications.length });

        // Process each Mastodon notification
        for (const notification of mastodonNotifications) {
            debug('Processing Mastodon notification', 'info', {
                type: notification.type,
                id: notification.id,
                status: notification.status?.content
            });

            if (notification.type === 'mention') {
                await handleMastodonReply(notification);
            }
        }

        // Check Bluesky notifications if configured
        if (process.env.BLUESKY_USERNAME && process.env.BLUESKY_PASSWORD) {
            debug('Fetching Bluesky notifications...', 'info');
            
            // Get Bluesky auth
            const auth = await getBlueskyAuth();
            if (!auth || !auth.accessJwt) {
                debug('Failed to authenticate with Bluesky - missing access token', 'error');
                return;
            }

            // Fetch notifications using the ATP API
            const notificationsResponse = await listBlueskyNotifications(auth);

            if (!notificationsResponse.ok) {
                debug('Failed to fetch Bluesky notifications', 'error', {
                    status: notificationsResponse.status,
                    statusText: notificationsResponse.statusText
                });
                return;
            }

            const blueskyData = await notificationsResponse.json();
            const notifications = blueskyData.notifications || [];

            debug('Retrieved Bluesky notifications', 'info', { totalCount: notifications.length });

            // Process each Bluesky notification
            for (const notification of notifications) {
                debug('Processing Bluesky notification', 'info', {
                    reason: notification.reason,
                    author: notification.author?.handle,
                    cid: notification.cid
                });

                if (notification.reason === 'reply') {
                    await handleBlueskyReply(notification);
                }
            }

            // Mark notifications as read
            if (notifications.length > 0) {
                const seenAt = new Date().toISOString();
                await updateBlueskySeen(auth, seenAt);
            }
        }
    } catch (error) {
        debug('Error checking notifications:', 'error', error);
    }
}

// Export all functions
export {
    checkNotifications,
    handleMastodonReply,
    handleBlueskyReply,
    generateReply,
    fetchPostContent,
    initAI
};
