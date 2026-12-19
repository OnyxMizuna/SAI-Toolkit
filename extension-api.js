/**
 * S.AI Toolkit — browser extension API adapter (content script, background, popup)
 *
 * One promise-based way to message and find tabs on every browser this extension ships to:
 *   - Firefox and Orion (MV2) expose `browser.*`, which returns promises.
 *   - Chrome (MV3) exposes `chrome.*`; callbacks + runtime.lastError work on every version.
 * Product code used to make that choice per call site (some passed callbacks to an API that
 * returns promises, some read lastError, some didn't), so behaviour differed by browser.
 *
 * Retry policy stays with the caller: a stats read, a heartbeat and an interactive Drive
 * sign-in want different deadlines and retries, so they are options, not built in.
 *
 * Classic script, defines one global: SAIExt (see settings-schema.js for why).
 */
(function (root) {
    'use strict';

    const hasBrowser = typeof browser !== 'undefined' && browser && browser.runtime;
    const api = hasBrowser ? browser : chrome;
    const SPICY_URL_PATTERN = '*://spicychat.ai/*';
    const SPICY_RE = /:\/\/spicychat\.ai\//;

    // Run an API method as a promise: `browser.*` returns one; `chrome.*` gets a callback and
    // its lastError turned into a rejection.
    function call(target, method, args) {
        if (hasBrowser) return Promise.resolve().then(() => target[method](...args));
        return new Promise((resolve, reject) => {
            try {
                target[method](...args, (result) => {
                    const err = chrome.runtime.lastError;
                    if (err) reject(new Error(err.message || String(err)));
                    else resolve(result);
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    // Reject after ms (0 = no deadline). The label appears in the error, e.g.
    // "SAI_STATS_PUT timed out after 8000 ms".
    function withDeadline(promise, ms, label) {
        if (!ms) return promise;
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error((label || 'call') + ' timed out after ' + ms + ' ms')), ms);
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    // Nothing is listening (background page starting up or asleep, tab without our content
    // script), so the message was NOT delivered and a retry is safe. Deliberately not
    // "message port closed before a response": that one can mean it WAS delivered and the
    // receiver just didn't answer, and retrying would deliver it twice.
    function isNoReceiverError(err) {
        const m = (err && err.message) || '';
        return /Could not establish connection|Receiving end does not exist/i.test(m);
    }

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    // Send to the background (or, from the background, to extension pages).
    // options: timeoutMs (0 = none; covers every attempt together),
    //          retries (extra attempts after a no-receiver error), retryDelayMs.
    // Resolves with the reply (undefined when the receiver sent none).
    function sendRuntime(message, options) {
        const o = options || {};
        const retries = o.retries || 0;
        const delay = o.retryDelayMs === undefined ? 300 : o.retryDelayMs;
        const attempt = async () => {
            for (let i = 0; ; i++) {
                try {
                    return await call(api.runtime, 'sendMessage', [message]);
                } catch (e) {
                    if (i >= retries || !isNoReceiverError(e)) throw e;
                    await sleep(delay);
                }
            }
        };
        return withDeadline(attempt(), o.timeoutMs || 0, (message && message.type) || 'runtime message');
    }

    // Send to one tab's content script.
    function sendTab(tabId, message, options) {
        const o = options || {};
        return withDeadline(call(api.tabs, 'sendMessage', [tabId, message]), o.timeoutMs || 0,
            (message && message.type) || 'tab message');
    }

    function queryTabs(query) {
        return call(api.tabs, 'query', [query || {}]).then(t => (Array.isArray(t) ? t : []));
    }

    // Open SpicyChat tabs. URL-pattern query first (we hold the host permission); if the
    // browser rejects it, scan every tab.
    async function spicyTabs() {
        try {
            return await queryTabs({ url: SPICY_URL_PATTERN });
        } catch (_) {
            const all = await queryTabs({}).catch(() => []);
            return all.filter(t => t.url && SPICY_RE.test(t.url));
        }
    }

    // Fire-and-forget to every SpicyChat tab. Never rejects; resolves with how many accepted it.
    async function broadcastToSpicyTabs(message) {
        let tabs = [];
        try { tabs = await spicyTabs(); } catch (_) { return 0; }
        const results = await Promise.all(tabs.map(t => sendTab(t.id, message).then(() => true, () => false)));
        return results.filter(Boolean).length;
    }

    root.SAIExt = Object.freeze({
        api,
        usesPromises: !!hasBrowser,
        SPICY_URL_PATTERN,
        SPICY_RE,
        call,
        withDeadline,
        isNoReceiverError,
        sendRuntime,
        sendTab,
        queryTabs,
        spicyTabs,
        broadcastToSpicyTabs
    });
})(typeof globalThis !== 'undefined' ? globalThis : self);
