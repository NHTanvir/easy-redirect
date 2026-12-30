// Allowed YouTube channels.
//
// A video URL (youtube.com/watch?v=ID) doesn't say who made the video, so DNR
// alone can't let one channel through while YouTube is blocked. While at least
// one channel is allowed and a rule blocks YouTube videos, background.js adds:
//   - an allow rule for every allowed channel's own pages, and
//   - a redirect that sends video URLs to ytcheck.html, which asks this worker
//     who made the video before opening or blocking it.
// YouTube also changes pages without a real page load, which DNR never sees,
// so enforceYouTubeTab() checks those URL changes against the same rules.
//
// Loaded by background.js with importScripts(). Channels are stored in
// ytChannels[] as '@handle' or, for channels without one, 'channel/UC…'.

// Reserved global DNR IDs (rules[] start at 100; 1..50 are taken).
const YT_CHANNEL_ID_BASE = 51;          // 51..98: allowed channel pages
const YT_CHANNELS_MAX = 48;
const YT_CHECK_ID = 99;                 // video URL -> ytcheck.html
const YT_VIDEO_REGEX = '^https?://(www\\.|m\\.)?youtube\\.com/watch\\?.*';
const YT_SAMPLE_VIDEO = 'https://www.youtube.com/watch?v=AAAAAAAAAAA';
const YT_SESSION_RULES_MAX = 200;       // videos remembered until Chrome closes
const YT_LOOKUP_TIMEOUT_MS = 8000;

function parseYouTubeUrl(url) {
    try {
        const u = new URL(url);
        return /^https?:$/.test(u.protocol) && /^(www\.|m\.)?youtube\.com$/.test(u.hostname) ? u : null;
    } catch (_) {
        return null;
    }
}

function youTubeVideoId(url) {
    const u = parseYouTubeUrl(url);
    const id = u && u.pathname === '/watch' ? u.searchParams.get('v') : null;
    return id && /^[\w-]{11}$/.test(id) ? id : null;
}

// Same video on www.youtube.com with v= first, so one urlFilter covers it.
function canonicalVideoUrl(url, id) {
    const params = new URL(url).searchParams;
    params.delete('v');
    const rest = params.toString();
    return `https://www.youtube.com/watch?v=${id}${rest ? '&' + rest : ''}`;
}

// '@Name', 'youtube.com/@Name/videos' or 'youtube.com/channel/UC…' -> the
// stored form; null when it is none of those.
function normalizeChannel(input) {
    let s = String(input || '').trim();
    try { s = decodeURIComponent(s); } catch (_) { /* keep as typed */ }
    s = s.normalize('NFC').replace(/^https?:\/\//i, '').replace(/^(www\.|m\.)?youtube\.com\//i, '');
    const handle = s.match(/^@([\p{L}\p{M}\p{N}_.·-]{1,100})(?:[/?#]|$)/u);
    if (handle) return '@' + handle[1].toLowerCase();
    const id = s.match(/^channel\/(UC[\w-]{22})(?:[/?#]|$)/);
    return id ? 'channel/' + id[1] : null;
}

// Ask YouTube who made a video. Returns the channel in stored form; throws when
// it can't be found out (offline, private video, embedding turned off, …).
const _ytChannelCache = new Map();
async function lookupVideoChannel(videoId) {
    if (_ytChannelCache.has(videoId)) return _ytChannelCache.get(videoId);
    const video = encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${video}`, {
        credentials: 'omit',
        signal: AbortSignal.timeout(YT_LOOKUP_TIMEOUT_MS)
    });
    if (!res.ok) throw new Error(`YouTube answered ${res.status}`);
    const channel = normalizeChannel((await res.json()).author_url);
    if (!channel) throw new Error('Unknown channel');
    _ytChannelCache.set(videoId, channel);
    return channel;
}

async function getYouTubeChannels() {
    const { ytChannels } = await chrome.storage.sync.get(['ytChannels']);
    return Array.isArray(ytChannels) ? ytChannels.filter(c => typeof c === 'string') : [];
}

// ---------------------------------------------------------------------------
// What would DNR do with this URL?
// ---------------------------------------------------------------------------

function dnrRuleMatches(rule, url) {
    const c = rule.condition || {};
    if (c.resourceTypes && !c.resourceTypes.includes('main_frame')) return false;
    const target = url.split('#')[0];
    const flags = c.isUrlFilterCaseSensitive === true ? '' : 'i';
    try {
        if (c.regexFilter) return new RegExp(c.regexFilter, flags).test(target);
        let filter = c.urlFilter || '*';
        let head = '', tail = '';
        if (filter.startsWith('||')) {
            head = '^[a-z][a-z0-9+.-]*://([^/?#]*\\.)?';
            filter = filter.slice(2);
        } else if (filter.startsWith('|')) {
            head = '^';
            filter = filter.slice(1);
        }
        if (filter.endsWith('|')) { tail = '$'; filter = filter.slice(0, -1); }
        const body = filter
            .replace(/[.+?${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\^/g, '([^\\w.%-]|$)');
        return new RegExp(head + body + tail, flags).test(target);
    } catch (_) {
        return false;
    }
}

// The rule that wins for this URL: highest priority, allow before redirect.
function winningDnrRule(rules, url) {
    return rules.filter(r => dnrRuleMatches(r, url)).sort((a, b) =>
        b.priority - a.priority || (b.action.type === 'allow') - (a.action.type === 'allow'))[0] || null;
}

// Extra rules for a freshly built blocklist; [] when they aren't needed.
function buildYouTubeRules(channels, dnrRules, priorities) {
    if (!channels.length) return [];
    if (!dnrRules.some(r => r.action.type === 'redirect' && dnrRuleMatches(r, YT_SAMPLE_VIDEO))) return [];
    const pages = channels.slice(0, YT_CHANNELS_MAX).map((channel, i) => ({
        id: YT_CHANNEL_ID_BASE + i,
        priority: priorities.allow,
        action: { type: 'allow' },
        condition: {
            urlFilter: `||youtube.com/${channel.startsWith('@') ? '@' + encodeURIComponent(channel.slice(1)) : channel}^`,
            resourceTypes: ['main_frame']
        }
    }));
    return [...pages, {
        id: YT_CHECK_ID,
        priority: priorities.check,
        action: {
            type: 'redirect',
            redirect: { regexSubstitution: `chrome-extension://${chrome.runtime.id}/ytcheck.html#\\0` }
        },
        condition: { regexFilter: YT_VIDEO_REGEX, resourceTypes: ['main_frame'] }
    }];
}

// ---------------------------------------------------------------------------
// Checking videos
// ---------------------------------------------------------------------------

// Let one checked video past the redirect until Chrome closes. Session rules
// are cleared whenever the channel list changes.
let _ytSessionQueue = Promise.resolve();
function allowVideo(videoId) {
    const run = _ytSessionQueue.then(async () => {
        const urlFilter = `|https://www.youtube.com/watch?v=${videoId}^`;
        const existing = await chrome.declarativeNetRequest.getSessionRules();
        if (existing.some(r => r.condition.urlFilter === urlFilter)) return;
        const ids = existing.map(r => r.id).sort((a, b) => a - b);
        await chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: ids.slice(0, Math.max(0, ids.length - YT_SESSION_RULES_MAX + 1)),
            addRules: [{
                id: (ids[ids.length - 1] || 0) + 1,
                priority: PRIORITY_EXCEPTION,
                action: { type: 'allow' },
                condition: { urlFilter, isUrlFilterCaseSensitive: true, resourceTypes: ['main_frame'] }
            }]
        });
    });
    _ytSessionQueue = run.catch(() => {});
    return run;
}

function forgetAllowedVideos() {
    const run = _ytSessionQueue.then(async () => {
        const existing = await chrome.declarativeNetRequest.getSessionRules();
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: existing.map(r => r.id) });
    });
    _ytSessionQueue = run.catch(() => {});
    return run;
}

// Where a blocked video goes: the redirect of the rule that blocks YouTube,
// i.e. what DNR would have done without the check. null = nothing blocks it.
function youTubeBlockRule(rules, url) {
    const rule = winningDnrRule(rules.filter(r => r.id !== YT_CHECK_ID), url);
    return rule && rule.action.type === 'redirect' ? rule : null;
}

async function countYouTubeBlock(dnrRule) {
    const { rules } = await chrome.storage.sync.get(['rules']);
    const rule = (rules || [])[Math.floor(dnrRule.id / DNR_ID_STRIDE) - 1];
    if (!rule) return;
    await recordHit(rule.id);
    await addPoints((await getFocusOpts()).pointsPerRedirect);
}

// The countdown page can't know the original URL from DNR, but here we do.
function blockTarget(dnrRule, url) {
    const to = dnrRule.action.redirect.url;
    if (!to.startsWith(chrome.runtime.getURL('countdown.html'))) return to;
    const u = new URL(to);
    u.searchParams.set('from', url);
    return u.href;
}

// ytcheck.html asks where to go. Returns { ok, url } or { ok: false }.
async function checkYouTubeVideo(rawUrl) {
    if (!parseYouTubeUrl(rawUrl)) return { ok: false };
    const videoId = youTubeVideoId(rawUrl);
    const url = videoId ? canonicalVideoUrl(rawUrl, videoId) : rawUrl;
    const block = youTubeBlockRule(await chrome.declarativeNetRequest.getDynamicRules(), url);

    if (!block) {
        // Blocking ended (pause, schedule, quota) while the page was open.
        await updateRedirectRules();
        if (videoId) await allowVideo(videoId);
        return { ok: true, url: videoId ? url : 'https://www.youtube.com/' };
    }
    if (videoId) {
        let channel;
        try {
            channel = await lookupVideoChannel(videoId);
        } catch (err) {
            console.warn('[youtube] Could not check the channel:', err);
            return { ok: false };
        }
        if ((await getYouTubeChannels()).includes(channel)) {
            await allowVideo(videoId);
            return { ok: true, url };
        }
    }
    await countYouTubeBlock(block);
    return { ok: true, url: blockTarget(block, url) };
}

// In-page navigation: apply the rules DNR would have applied to a real load.
async function enforceYouTubeTab(tabId, url) {
    if (!parseYouTubeUrl(url)) return;
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    if (!rules.some(r => r.id === YT_CHECK_ID)) return; // feature not in use
    const winner = winningDnrRule(rules, url);
    if (!winner || winner.action.type !== 'redirect') return;

    let target;
    if (winner.id === YT_CHECK_ID) {
        const videoId = youTubeVideoId(url);
        try {
            const channel = videoId && await lookupVideoChannel(videoId);
            if (channel && (await getYouTubeChannels()).includes(channel)) return;
            const block = youTubeBlockRule(rules, url);
            if (!block) return;
            target = blockTarget(block, url);
            await countYouTubeBlock(block);
        } catch (_) {
            target = `${chrome.runtime.getURL('ytcheck.html')}#${url}`; // offers "Try again"
        }
    } else {
        target = blockTarget(winner, url);
        await countYouTubeBlock(winner);
    }
    // The user may have moved on while the lookup ran.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && tab.url === url) await chrome.tabs.update(tabId, { url: target });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url) {
        enforceYouTubeTab(tabId, changeInfo.url).catch(err => console.error('[youtube]', err));
    }
});

// ---------------------------------------------------------------------------
// Editing the list (options page)
// ---------------------------------------------------------------------------

async function addYouTubeChannel(input) {
    if (await isLockdownActiveNow()) return { ok: false, error: 'Cannot add channels during lockdown.' };
    if (await isWorkHoursNow()) return { ok: false, error: 'Cannot add channels during work hours.' };
    let channel = normalizeChannel(input);
    if (!channel) {
        // A video link works too: allow whoever made that video.
        const link = String(input || '').trim();
        const short = link.match(/^(?:https?:\/\/)?youtu\.be\/([\w-]{11})(?:[/?#]|$)/i);
        const videoId = short ? short[1] : youTubeVideoId(/^https?:\/\//i.test(link) ? link : `https://${link}`);
        if (!videoId) return { ok: false, error: 'Enter a handle like @ChannelName, or paste a channel or video link.' };
        try {
            channel = await lookupVideoChannel(videoId);
        } catch (_) {
            return { ok: false, error: 'Could not find the channel of that video.' };
        }
    }
    const channels = await getYouTubeChannels();
    if (channels.includes(channel)) return { ok: false, error: `${channel} is already allowed.` };
    if (channels.length >= YT_CHANNELS_MAX) return { ok: false, error: `You can allow up to ${YT_CHANNELS_MAX} channels.` };
    const next = [...channels, channel];
    await persist({ ytChannels: next });
    return { ok: true, channel, channels: next };
}

// Removing only makes blocking stricter, so it always works.
async function removeYouTubeChannel(channel) {
    const next = (await getYouTubeChannels()).filter(c => c !== channel);
    await persist({ ytChannels: next });
    return { ok: true, channels: next };
}
