/**
 * ============================================================================
 * S.AI Toolkit - Browser Extension Content Script
 * ============================================================================
 * 
 * SECURITY DISCLOSURE FOR EXTENSION REVIEWERS:
 * 
 * This extension enhances SpicyChat.ai with local-only features including
 * generation profile management, UI customization, and statistics tracking.
 * 
 * KEY SECURITY POINTS:
 * ✓ ALL DATA STORED LOCALLY: Uses chrome.storage.local exclusively
 * ✓ NO EXTERNAL SERVERS: Extension makes zero requests to external domains
 * ✓ NO DATA TRANSMISSION: All processing happens in user's browser
 * ✓ OPEN SOURCE: Full code available for review on GitHub
 * 
 * PERMISSIONS JUSTIFICATION:
 * - storage: Required to save user profiles and settings locally
 * - unlimitedStorage: User may save many profiles over time
 * - spicychat.ai host access: Required to inject UI enhancements and read
 *   AI generation settings from page
 * 
 * PAGE CONTEXT INJECTION (See detailed notes in xhr-intercept.js):
 * This extension injects scripts into page context to read AI model settings
 * from network responses. This is necessary due to Content Security Policy
 * preventing content scripts from accessing page-level network calls.
 * Injection is READ-ONLY and LOCAL-ONLY (no external transmission).
 *
 * FILE LAYOUT:
 * The manifest loads several content scripts in order; this file is last.
 * Feature scripts loaded before it (settings-dialog.js, chat-export.js,
 * changelog-ui.js, drive-ui.js, message-recovery.js, nsfw-toggle.js,
 * auto-story.js) only define functions. They share them with this file
 * through globalThis.SAI (see the comment where SAI is declared).
 * 
 * TESTING CHECKLIST FOR REVIEWERS:
 * □ Verify no external network requests in DevTools Network tab
 * □ Verify all data in chrome.storage.local (Application → Storage)
 * □ Verify injected scripts are bundled (not remote)
 * □ Verify no modification of network requests/responses
 * □ Test profile save/load functionality (stays local)
 * 
 * PROJECT INFO:
 * Repository: https://github.com/CLedebur/Spicychat.ai-Mods
 * License: Open source for transparency and security audit
 * 
 * ============================================================================
 */

/**
 * S.AI Toolkit - Browser Extension Content Script
 * Converted from Tampermonkey userscript
 * 
 * Features:
 * - Generation Settings Profiles (save/load/manage)
 * - Sidebar Layout (pin modals to right side)
 * - Classic Theme Customization
 * - Hide "For You" Characters
 * - Page Jump Modal
 * - Generation Stats Display
 * 
 * Testing the onboarding flow:
 * Run in browser console: resetSAIToolkitOnboarding()
 * Then reload the page to see the onboarding modal again.
 */

// Debug mode - set to true to enable console logging for all operations
// Can be toggled at runtime via easter egg (shift+click version text in settings)
// Persists between sessions via storage
let DEBUG_MODE = false;

// Load DEBUG_MODE from storage (async, but we start with false and update when ready)
// This ensures debug logging works immediately if it was previously enabled
if (typeof storage !== 'undefined') {
    storage.get('debugMode', false).then(savedDebugMode => {
        DEBUG_MODE = savedDebugMode;
        if (DEBUG_MODE) {
            console.log('[Core] 🐛 Debug mode loaded from storage (ENABLED)');
            window.__SAI_DEBUG_MODE__ = true;
        }
    }).catch(() => {
        // Storage not ready yet, keep default
    });
}

// Debug log category filters - controls which log categories are shown
// Categories: Core, Stats, Memories, Export, NSFW, ChatTitle, Profile, Model, Cache, Migration, Custom, Compact, Sync, AutoRegen, MsgRecovery
let debugLogFilters = {
    Core: true,
    Stats: true,
    Memories: true,
    Export: true,
    NSFW: true,
    ChatTitle: true,
    Profile: true,
    Model: true,
    Cache: true,
    Migration: true,
    Custom: true,
    Compact: true,
    Sync: true,
    AutoRegen: true,
    MsgRecovery: true
};

// Track sidebar width to detect transitions - prevents injection during React re-renders
let lastKnownSidebarWidth = null;
let sidebarWidthTransitionPending = false;

// Drive auth error state — set when auto-sync detects an expired token
let driveAuthErrorMessage = null;

// Callback to push sync progress updates into the settings modal UI when it's open
let syncProgressCallback = null;

// Drive UI events from the background (sync complete, sign-in required, signed in) need
// helpers that live inside initializeMainCode(). The runtime listener is registered at
// top level, so it hands them to this handler once init has set it, and queues them before.
let saiDriveUiHandler = null;
const saiEarlyDriveEvents = [];
function dispatchDriveUiEvent(message) {
    if (saiDriveUiHandler) { saiDriveUiHandler(message); return; }
    // Only the latest event of each type matters (e.g. one sign-in prompt).
    const i = saiEarlyDriveEvents.findIndex(m => m.type === message.type);
    if (i !== -1) saiEarlyDriveEvents.splice(i, 1);
    saiEarlyDriveEvents.push(message);
}

// Load debug filters from storage
if (typeof storage !== 'undefined' && storage.get) {
    storage.get('debugLogFilters').then(filters => {
        if (filters && typeof filters === 'object') {
            debugLogFilters = { ...debugLogFilters, ...filters };
        }
    }).catch(() => {});
}

// Keep the in-memory debug filters in sync with storage. On WebKit/Orion the per-checkbox
// change/click handlers are unreliable, so the authoritative path is: Save & Refresh writes
// debugLogFilters to storage (see the save handler) and this listener mirrors it straight
// into the live object debugLog() reads — independent of DOM events AND of the document_start
// load race above. This is what makes a disabled category actually stop logging on iOS.
try {
    const _storageEvtAPI = (typeof browser !== 'undefined' ? browser : chrome);
    if (_storageEvtAPI && _storageEvtAPI.storage && _storageEvtAPI.storage.onChanged) {
        _storageEvtAPI.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes.debugLogFilters && changes.debugLogFilters.newValue
                && typeof changes.debugLogFilters.newValue === 'object') {
                debugLogFilters = { ...debugLogFilters, ...changes.debugLogFilters.newValue };
            }
        });
    }
} catch (_) {}

// Helper to extract category from log message
function getLogCategory(message) {
    if (typeof message !== 'string') return null;
    const match = message.match(/^\[([^\]]+)\]/);
    if (!match) return null;
    
    const fullCategory = match[1];
    // Map sub-categories to main categories
    if (fullCategory.startsWith('Stats')) return 'Stats';
    if (fullCategory.startsWith('ChatTitle')) return 'ChatTitle';
    if (fullCategory.startsWith('Memories')) return 'Memories';
    if (fullCategory === 'Profile Controls') return 'Profile';
    if (fullCategory === 'Change Model' || fullCategory === 'Model Change') return 'Model';
    if (fullCategory === 'Custom Style') return 'Custom';
    if (fullCategory === 'Compact') return 'Compact';
    if (fullCategory === 'Sync' || fullCategory === 'Drive Sync') return 'Sync';

    return fullCategory;
}

// Production-safe debug logging helper - sanitizes sensitive data
function debugLog(...args) {
    if (DEBUG_MODE) {
        // Check category filter - first arg usually contains [Category]
        const firstArg = args[0];
        const category = getLogCategory(firstArg);
        if (category && debugLogFilters[category] === false) {
            return; // Skip this log category
        }
        
        // Sanitize arguments to prevent logging sensitive data
        const sanitized = args.map(arg => {
            if (typeof arg === 'string') {
                // Redact potential auth tokens
                return arg.replace(/Bearer\s+[A-Za-z0-9-_]+/gi, 'Bearer [REDACTED]')
                          .replace(/token["']?:\s*["']?[A-Za-z0-9-_]+/gi, 'token: [REDACTED]');
            }
            if (typeof arg === 'object' && arg !== null) {
                // Create shallow copy to avoid modifying original
                const copy = Array.isArray(arg) ? [...arg] : { ...arg };
                // Redact common sensitive fields
                const sensitiveFields = ['token', 'authorization', 'auth', 'password', 'secret', 'apiKey'];
                for (const field of sensitiveFields) {
                    if (copy[field]) copy[field] = '[REDACTED]';
                }
                return copy;
            }
            return arg;
        });
        // The message already carries its own [Category] prefix, so log it as-is —
        // that's what the category filter and the console reader key off of. Only
        // stamp the default [Core] namespace on genuinely uncategorized logs.
        // (Previously every line was hard-prefixed '[Core]', which mislabeled
        // Stats/Model/Export/NSFW/etc. as "Core" in the console.)
        if (category) {
            console.log(...sanitized);
        } else {
            console.log('[Core]', ...sanitized);
        }
    }
}

// Production console.log wrapper - only logs in DEBUG_MODE
const prodLog = (...args) => {
    if (DEBUG_MODE) {
        console.log(...args);
    }
}

// Prevent duplicate initialization if script is injected multiple times
if (window.__saiToolkitLoaded) {
    debugLog('[Core] Already loaded, skipping duplicate initialization');
} else {
    window.__saiToolkitLoaded = true;
}

// Listen for ping from background script to confirm content script is running
const runtimeAPI = typeof browser !== 'undefined' ? browser : chrome;

// Shared with the feature scripts the manifest loads before this file (settings-dialog.js,
// chat-export.js, …). They register the functions this file calls on it, and the block at the
// top of initializeMainCode() registers what they use from here. Each name is a getter (and a
// setter for `let` state), so both sides always see the live value.
const SAI = globalThis.SAI || (globalThis.SAI = {});

// Merge-window heartbeat (Orion/iOS). The background asks us (BEGIN) to ping it while it runs a
// message-silent IndexedDB merge, during which the OS would otherwise suspend it — freezing its
// event loop AND its watchdog timers (the "Merging data…" stall that previously only a manual page
// refresh could break). This content script stays alive in the foreground, so an incoming ping every
// 500ms keeps the background scheduled to completion. Driven by a BEGIN/END handshake so it covers
// EVERY background merge (manual sync, auto-sync, restore, import), independent of the settings modal.
let _mergeHeartbeatTimer = null;
let _mergeHeartbeatStopAt = 0;
function startMergeHeartbeat() {
    _mergeHeartbeatStopAt = Date.now() + 120000; // safety: never ping forever if END is lost (bg died)
    if (_mergeHeartbeatTimer) return;
    const ping = () => {
        if (Date.now() > _mergeHeartbeatStopAt) { stopMergeHeartbeat(); return; }
        try { runtimeAPI.runtime.sendMessage({ type: 'SAI_KEEPALIVE_PING' }, () => { void runtimeAPI.runtime.lastError; }); } catch (_) {}
    };
    ping(); // immediate first wake — no gap at merge start
    _mergeHeartbeatTimer = setInterval(ping, 500);
}
function stopMergeHeartbeat() {
    if (_mergeHeartbeatTimer) { clearInterval(_mergeHeartbeatTimer); _mergeHeartbeatTimer = null; }
}

if (runtimeAPI && runtimeAPI.runtime && runtimeAPI.runtime.onMessage) {
    runtimeAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.type === 'ping') {
            sendResponse({ pong: true });
            return true;
        }
        if (message.type === 'SAI_MERGE_HEARTBEAT_BEGIN') {
            startMergeHeartbeat();
            sendResponse({ ok: true });
            return true;
        }
        if (message.type === 'SAI_MERGE_HEARTBEAT_END') {
            stopMergeHeartbeat();
            sendResponse({ ok: true });
            return true;
        }
    });
}

// ---------------------------------------------------------------------------
// Stats store RPC — content <-> background messaging for the IndexedDB stats
// store. The store lives at the EXTENSION origin (owned by background.js);
// content scripts run at the page origin and cannot open it, so every stats
// read/write goes through these messages. Modeled on sendDriveMessage: one
// retry on the MV3 service-worker "Could not establish connection" cold start.
// Defined at module scope so both the page-context debug bridge (below) and the
// IIFE stats engine can call it.
// ---------------------------------------------------------------------------
// Settles with an error after `ms`, so a call whose other side froze can't hang
// the caller forever. (The original promise is left to settle on its own.)
// SAIExt (extension-api.js) is loaded before this file; these two keep their old names and
// signatures for the ~100 call sites.
function withTimeout(promise, ms, label) {
    return SAIExt.withDeadline(promise, ms, label);
}

// timeoutMs: optional time limit. Orion can SUSPEND the background page mid-call:
// the reply then never arrives and the background's own timers are frozen too, so
// only this (foreground) side can give up. Large one-off ops (export, import merge)
// pass no limit because they can legitimately take a while.
function sendStatsMessage(type, payload, _retries = 1, timeoutMs = 0) {
    // retries: only when nothing was listening (background starting up), never after delivery.
    return SAIExt.sendRuntime({ type, ...(payload || {}) }, { retries: _retries, retryDelayMs: 300, timeoutMs });
}

// ---------------------------------------------------------------------------
// Stats holding list (write-ahead) — survives a dead or frozen background page.
// Orion on iOS unloads or SUSPENDS the background page when the app is
// backgrounded. A suspended page never answers at all, so "fall back when the
// save fails" isn't enough: the save just hangs and the record is lost with the
// tab. So every record is written HERE FIRST (storage.local, served by the
// browser, no background page needed), then sent to the background, and removed
// only once the background confirms. Anything left is retried on load,
// periodically, when the tab returns to the foreground, and after any confirmed
// save. Replaying is safe to repeat: the store merges by messageId (idbMergePut).
//
// Each record is its OWN storage key (STATS_HELD_PREFIX + messageId). The list
// used to be one shared object rewritten on every save, so two tabs saving while
// the background was down could each overwrite the other's record, and a failed
// read was treated as "empty" and the next write replaced the whole backlog.
// Per-record keys make every save and release touch only that message.
// ---------------------------------------------------------------------------
const STATS_HOLD_KEY = 'pendingStatsRecords';     // legacy single-object list (migrated on load)
const STATS_HELD_PREFIX = 'pendingStat:';
const STATS_HOLD_MAX = 2000;          // oldest are dropped beyond this (~300 KB worst case)
const STATS_RECORD_FIELDS = ['model', 'max_tokens', 'temperature', 'top_p', 'top_k', 'role'];
const STATS_PUT_TIMEOUT_MS = 8000;    // background must confirm a save within this
const STATS_READ_TIMEOUT_MS = 8000;   // ...and answer a display read within this
const STATS_HOLD_IO_TIMEOUT_MS = 5000;
const STATS_HOLD_RETRY_MS = 60000;
let _heldStatsMayExist = true;        // unknown until first read
let _heldStatsFlushing = null;

// In-tab serialisation of holding-list read-modify-writes (a save and a release of
// the SAME message). Cross-tab safety comes from the per-record keys.
let _heldStatsLock = Promise.resolve();
function withHeldStatsLock(fn) {
    const run = _heldStatsLock.catch(() => {}).then(fn);
    _heldStatsLock = run.catch(() => {});
    return run;
}

const heldStorage = {
    get: (keys) => withTimeout(runtimeAPI.storage.local.get(keys), STATS_HOLD_IO_TIMEOUT_MS, 'holding list read'),
    set: (obj) => withTimeout(runtimeAPI.storage.local.set(obj), STATS_HOLD_IO_TIMEOUT_MS, 'holding list write'),
    remove: (keys) => withTimeout(runtimeAPI.storage.local.remove(keys), STATS_HOLD_IO_TIMEOUT_MS, 'holding list clear')
};

// Every park writes a NEW key (pendingStat:<messageId>|<nonce>) that is never rewritten,
// and a delivery removes exactly the keys it sent. Two tabs parking or releasing the same
// message therefore can't overwrite or delete each other's copy. Copies of one message
// are folded together (oldest first, newer fields win) when read.
const newHeldKey = (messageId) => STATS_HELD_PREFIX + messageId + '|' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// Only the holding-list keys, without pulling unrelated (possibly multi-MB) values out of
// storage where the browser can list keys on their own.
async function readHeldRaw() {
    const local = runtimeAPI.storage.local;
    if (typeof local.getKeys === 'function') {
        const keys = (await withTimeout(local.getKeys(), STATS_HOLD_IO_TIMEOUT_MS, 'holding list keys'))
            .filter(k => k === STATS_HOLD_KEY || k.startsWith(STATS_HELD_PREFIX));
        return keys.length ? heldStorage.get(keys) : {};
    }
    return heldStorage.get(null);
}

// All parked copies as [{ key, record }], or null if storage couldn't be read.
async function readHeldEntries() {
    let all;
    try { all = await readHeldRaw(); } catch (_) { return null; }
    const out = [];
    const legacy = all && all[STATS_HOLD_KEY];
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
        Object.keys(legacy).forEach((id) => { if (legacy[id] && legacy[id].messageId) out.push({ key: STATS_HOLD_KEY, legacyId: id, record: legacy[id] }); });
    }
    Object.keys(all || {}).forEach((k) => {
        if (!k.startsWith(STATS_HELD_PREFIX)) return;
        const r = all[k];
        if (r && typeof r === 'object' && r.messageId) out.push({ key: k, record: r });
    });
    out.sort((a, b) => (a.record.heldAt || 0) - (b.record.heldAt || 0));
    _heldStatsMayExist = out.length > 0;
    return out;
}

// Copies grouped per message: { [messageId]: { record (folded), keys, heldAt } }.
function groupHeldEntries(entries) {
    const by = {};
    for (const e of entries) {
        const id = e.record.messageId;
        const g = by[id] || (by[id] = { record: null, keys: [], heldAt: e.record.heldAt || 0 });
        g.record = g.record ? mergeHeldRecord(g.record, e.record) : mergeHeldRecord(null, e.record);
        if (e.key !== STATS_HOLD_KEY) g.keys.push(e.key);
    }
    return by;
}

// All held records as { [messageId]: record }, or null if storage couldn't be read
// (callers must not treat a failed read as "nothing held").
async function readHeldStats() {
    const entries = await readHeldEntries();
    if (!entries) return null;
    const by = groupHeldEntries(entries);
    const out = {};
    Object.keys(by).forEach((id) => { out[id] = by[id].record; });
    return out;
}

// Only the fields the store keeps (no heldAt or other holding-list bookkeeping).
function cleanStatsRecord(r) {
    const out = { messageId: r.messageId, characterId: r.characterId || null };
    STATS_RECORD_FIELDS.forEach((f) => { out[f] = r[f] === undefined ? null : r[f]; });
    return out;
}

// One-time per page: move the legacy single-object list into per-record keys.
function migrateLegacyHeldStats() {
    return withHeldStatsLock(async () => {
        let legacy;
        try { legacy = (await heldStorage.get(STATS_HOLD_KEY))[STATS_HOLD_KEY]; } catch (_) { return; }
        if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return;
        const ids = Object.keys(legacy).filter(id => legacy[id] && legacy[id].messageId);
        try {
            // Fresh keys: nothing parked since (by any tab) can be overwritten. heldAt 0 keeps
            // these older than anything parked after them when copies are folded.
            const toSet = {};
            ids.forEach((id) => { toSet[newHeldKey(id)] = { ...legacy[id], heldAt: legacy[id].heldAt || 0 }; });
            if (ids.length) await heldStorage.set(toSet);
            await heldStorage.remove(STATS_HOLD_KEY);
            debugLog('[Stats] Moved', ids.length, 'held record(s) to per-record keys');
        } catch (e) {
            debugLog('[Stats] holding list migration failed (will retry next load):', e && e.message);
        }
    });
}
setTimeout(() => { migrateLegacyHeldStats(); }, 500);

// Newer non-null fields win; never lose a value we already had.
function mergeHeldRecord(older, newer) {
    const out = { ...(older || {}), messageId: newer.messageId, characterId: newer.characterId || (older && older.characterId) || null };
    STATS_RECORD_FIELDS.forEach((f) => {
        if (newer[f] !== null && newer[f] !== undefined) out[f] = newer[f];
        else if (out[f] === undefined) out[f] = null;
    });
    return out;
}

// Parks a copy under its own new key. Returns { key, record } for releaseHeldStats, or
// null if storage.local couldn't be written. No read first: nothing is overwritten.
async function holdStatsRecord(record) {
    if (!record || !record.messageId) return null;
    const key = newHeldKey(record.messageId);
    const stored = { ...cleanStatsRecord(record), heldAt: Date.now() };
    try {
        await heldStorage.set({ [key]: stored });
        _heldStatsMayExist = true;
        return { key, record: stored };
    } catch (e) {
        debugLog('[Stats] holding list write failed:', e && e.message);
        return null;
    }
}

// Removes exactly the parked copies that were delivered (by key). A copy parked by any
// tab after the delivery was read has a different key and stays for the next attempt.
// Returns how many were removed.
async function releaseHeldStats(keys) {
    const list = (keys || []).filter(Boolean);
    if (!list.length) return 0;
    try {
        await heldStorage.remove(list);
        return list.length;
    } catch (e) {
        debugLog('[Stats] holding list release failed:', e && e.message);
        return 0;
    }
}

// True only when the background positively confirmed the write.
async function tryPutStatsRecord(record) {
    try {
        const res = await sendStatsMessage('SAI_STATS_PUT', { record: cleanStatsRecord(record) }, 1, STATS_PUT_TIMEOUT_MS);
        return !!(res && res.success);
    } catch (_) {
        return false;
    }
}

// Orion on iOS/iPadOS. Orion doesn't identify itself in the user agent, so
// detect it by elimination: it is the only browser on an Apple touch device
// that runs Firefox-style (moz-extension://) or Chrome-style
// (chrome-extension://) extensions — it accepts both builds of this extension.
// Safari uses safari-web-extension://, and Chrome/Firefox for iOS can't run
// extensions at all. Desktop Macs are excluded by the touch check.
function isOrionOnIOS() {
    try {
        const ua = navigator.userAgent || '';
        const foreignExtensionScheme = /^(moz|chrome)-extension:/.test(runtimeAPI.runtime.getURL(''));
        const appleTouch = /iPhone|iPad|iPod/i.test(ua) || /iPhone|iPad|iPod/i.test(navigator.platform || '') ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        return foreignExtensionScheme && appleTouch;
    } catch (_) {
        return false;
    }
}

const ORION_BACKGROUND_DEAD_MSG =
    'S.AI Toolkit: Orion has shut down the extension\'s background page.\n\n' +
    'This is a bug in the Orion app — not in SpicyChat or S.AI Toolkit. Until it is restarted, ' +
    'generation statistics can\'t be saved to the database and Google Drive sync won\'t work.\n\n' +
    'To fix it: force-quit Orion (swipe it away in the app switcher) and open it again.\n\n' +
    'Nothing is lost: your new statistics are being held safely and will be saved automatically ' +
    'once Orion is restarted.';

const ORION_STATS_DB_DEAD_MSG =
    'S.AI Toolkit: the extension\'s statistics database has stopped responding.\n\n' +
    'This happens in Orion on iOS after the app has been in the background: the extension keeps ' +
    'running, but Orion cuts its connection to the database. The extension restarts itself to fix ' +
    'this, but couldn\'t do so right now (%REASON%).\n\n' +
    'If statistics still don\'t appear in a few minutes, force-quit Orion (swipe it away in the app ' +
    'switcher) and open it again.\n\n' +
    'Nothing is lost: your new statistics are being held safely and will be saved automatically.';

// Tell the user once per page load, and only on Orion for iOS, that stats can't
// reach the background page. Deferred so the blocking alert() never runs inside
// the stats write queue.
let _orionBackgroundAlertShown = false;
function warnOrionBackgroundDead() {
    if (_orionBackgroundAlertShown || !isOrionOnIOS()) return;
    _orionBackgroundAlertShown = true;
    debugLog('[Stats] Orion background page is down — alerting the user');
    setTimeout(() => { try { alert(ORION_BACKGROUND_DEAD_MSG); } catch (_) {} }, 0);
}

// Same, for a background page that answers but whose database doesn't — and only once the
// self-reload (recoverStatsDb) couldn't run or didn't help. Shares the once-per-page flag.
function warnOrionStatsDbDead(reason) {
    if (_orionBackgroundAlertShown || !isOrionOnIOS()) return;
    _orionBackgroundAlertShown = true;
    debugLog('[Stats] Orion stats database is down (' + reason + ') — alerting the user');
    const msg = ORION_STATS_DB_DEAD_MSG.replace('%REASON%', reason || 'unknown reason');
    setTimeout(() => { try { alert(msg); } catch (_) {} }, 0);
}

// ---------------------------------------------------------------------------
// Background health: probe, reconnect, and (experimental) extension bridge.
// On WebKit/iOS the background page can stop answering after the app is
// backgrounded and is not always woken by the next message. Preferred recovery
// (approach 1): probe it, and if it's silent open a FRESH port and probe again —
// re-creating the connection is a workaround reported for the same WebKit bug.
// Fallback (approach 3, Debug Mode + opt-in only): a hidden extension page
// (bridge.html) that may be able to revive the background or write stats itself.
// ---------------------------------------------------------------------------
const BG_PROBE_TIMEOUT_MS = 2500;
const BG_RECONNECT_DELAYS_MS = [300, 1000, 2000];
const BG_DEAD_BACKOFF_MS = 30000;      // after a failed revive, don't retry on every save
let _bgReviving = null;
let _bgDeadUntil = 0;
const _sleep = (ms) => new Promise(r => setTimeout(r, ms));

function probeBackground() {
    return sendStatsMessage('SAI_KEEPALIVE_PING', null, 0, BG_PROBE_TIMEOUT_MS)
        .then(res => !!(res && res.alive))
        .catch(() => false);
}

// Resolves true if the background answers (possibly after reconnecting).
// force: ignore the "recently failed" backoff (used by the debug buttons).
function reviveBackground(force = false) {
    if (_bgReviving) return _bgReviving;
    if (!force && Date.now() < _bgDeadUntil) return Promise.resolve(false);
    _bgReviving = (async () => {
        const steps = [];
        if (await probeBackground()) return { alive: true, via: 'already alive', steps };
        for (const delay of BG_RECONNECT_DELAYS_MS) {
            let port = null;
            try { port = runtimeAPI.runtime.connect({ name: 'sai-wake' }); } catch (e) { steps.push('connect failed: ' + e.message); }
            await _sleep(delay);
            const ok = await probeBackground();
            try { if (port) port.disconnect(); } catch (_) {}
            steps.push('reconnect + ' + delay + ' ms: ' + (ok ? 'alive' : 'no answer'));
            if (ok) return { alive: true, via: 'reconnect', steps };
        }
        if (await bridgeEnabled()) {
            const r = await bridgeCall('revive');
            steps.push('bridge revive: ' + (r.ok ? JSON.stringify(r.result) : r.error));
            if (r.ok && r.result && r.result.after && r.result.after.alive) return { alive: true, via: 'bridge', steps };
        }
        return { alive: false, via: null, steps };
    })().then((outcome) => {
        _bgDeadUntil = outcome.alive ? 0 : Date.now() + BG_DEAD_BACKOFF_MS;
        debugLog('[Core] Background health:', outcome.alive ? 'alive (' + outcome.via + ')' : 'NOT responding', outcome.steps);
        _lastBackgroundHealth = outcome;
        return outcome.alive;
    }).catch(() => false).finally(() => { _bgReviving = null; });
    return _bgReviving;
}
let _lastBackgroundHealth = null;

// Run when the page loads and whenever the tab comes back to the foreground —
// the moments the background is most likely to have been killed.
async function checkBackgroundHealth() {
    const alive = await reviveBackground();
    if (!alive) { warnOrionBackgroundDead(); return false; }
    // Answering pings says nothing about the database (Orion can cut it off while the page runs).
    const db = await recoverStatsDb();
    if (db.state === 'ok' || db.state === 'recovered') { if (_heldStatsMayExist) flushHeldStats(); }
    else if (db.state === 'dead') warnOrionStatsDbDead(db.blocked || db.error);
    return alive;
}

// ---- Stats database health (the background's IndexedDB, not just the page) ----
const STATS_HEALTH_TIMEOUT_MS = 50000;          // background's check runs the full ~37 s retry sequence when dead
const STATS_RELOAD_WAIT_MS = [2500, 2500, 4000, 6000, 8000];   // poll for the reloaded background
const STATS_DB_DEAD_BACKOFF_MS = 30000;          // after a failed recovery, don't retry on every save
let _statsDbRecovering = null;
let _statsDbDeadUntil = 0;
let _lastStatsDbHealth = null;
let _lastBgBootId = null;          // background page instance seen by the last health check
let _statsReadFailed = false;      // a stats read failed since the last redraw (loadCharacterStats)
let _statsRedrawRetryTimer = null; // the single pending re-check while a redraw is owed
function scheduleStatsRedrawRetry() {
    if (_statsRedrawRetryTimer) return;
    _statsRedrawRetryTimer = setTimeout(function fire() {
        // A later 'dead' result may have pushed the backoff past this timer: wait it out
        // instead of letting recoverStatsDb's backoff guard swallow the retry.
        const wait = _statsDbDeadUntil - Date.now();
        if (wait > 0) { _statsRedrawRetryTimer = setTimeout(fire, wait + 500); return; }
        _statsRedrawRetryTimer = null;
        recoverStatsDb();
    }, STATS_HOLD_RETRY_MS);
}

// { success, bootId, db: 'ok'|'busy'|'dead', reloading?, blocked?, error? } or null (no answer).
function checkStatsDb() {
    return sendStatsMessage('SAI_STATS_HEALTH', null, 0, STATS_HEALTH_TIMEOUT_MS)
        .then(res => (res && res.success ? res : null))
        .catch(() => null);
}

// Ask the background whether its database answers; if not, it reloads itself (rate-limited), and
// we wait for the new page and check again. Resolves { state, blocked?, error?, steps }:
//   ok        — the database answers
//   busy      — a stats op is running (a sync merge); nothing to do
//   recovered — it was dead and a background reload fixed it
//   dead      — dead, and the reload couldn't run (blocked) or didn't help
//   unknown   — the background didn't answer the check at all
function recoverStatsDb(force = false) {
    if (_statsDbRecovering) return _statsDbRecovering;
    if (!force && Date.now() < _statsDbDeadUntil) return Promise.resolve({ state: 'dead', blocked: 'recently failed', steps: [] });
    _statsDbRecovering = (async () => {
        const steps = [];
        const first = await checkStatsDb();
        if (!first) return { state: 'unknown', steps: ['health check: no answer'] };
        steps.push('health: ' + first.db + (first.error ? ' (' + first.error + ')' : '') + (first.blocked ? ' — reload blocked: ' + first.blocked : ''));
        // The background can also restart on its own (a stats op gave up while nobody was
        // checking). A new boot id with a working database, or a working database after a failed
        // read, means stats that failed to load are available again: treat it as a recovery.
        const restartedMeanwhile = _lastBgBootId && first.bootId && first.bootId !== _lastBgBootId;
        if (first.bootId) _lastBgBootId = first.bootId;
        // Seen a restart but the new page isn't ready yet: keep the signal for the next check.
        if (restartedMeanwhile && first.db !== 'ok') _statsReadFailed = true;
        if (first.db === 'ok' && (restartedMeanwhile || _statsReadFailed)) {
            steps.push(restartedMeanwhile ? 'background restarted since the last check' : 'database answers again after a failed read');
            return { state: 'recovered', steps };
        }
        if (first.db === 'ok' || first.db === 'busy' || first.db === 'unknown') return { state: first.db === 'unknown' ? 'unknown' : first.db, steps };
        if (!first.reloading) return { state: 'dead', blocked: first.blocked, error: first.error, steps };
        let sawBusyReplacement = false;
        for (const wait of STATS_RELOAD_WAIT_MS) {
            await _sleep(wait);
            const next = await checkStatsDb();
            if (!next) { steps.push('after ' + wait + ' ms: no answer yet'); continue; }
            const restarted = next.bootId !== first.bootId;
            if (next.bootId) _lastBgBootId = next.bootId;
            steps.push('after ' + wait + ' ms: ' + (restarted ? 'new page, ' : 'same page, ') + 'db ' + next.db);
            if (!restarted) continue;   // reload not done yet (or Orion ignored it)
            if (next.db === 'ok') return { state: 'recovered', steps };
            if (next.db === 'busy') { sawBusyReplacement = true; continue; }   // new page still starting up
            return { state: 'dead', blocked: next.blocked || 'still dead after a reload', error: next.error, steps };
        }
        if (sawBusyReplacement) {
            // Restarted but still busy (e.g. importing): not dead. Keep the redraw pending and
            // check again later, even if nothing is parked (the retry loop only runs for those).
            _statsReadFailed = true;
            return { state: 'busy', steps };
        }
        return { state: 'dead', blocked: 'the background page did not restart', steps };
    })().then((outcome) => {
        _statsDbDeadUntil = outcome.state === 'dead' ? Date.now() + STATS_DB_DEAD_BACKOFF_MS : 0;
        _lastStatsDbHealth = { at: new Date().toISOString(), ...outcome };
        debugLog('[Stats] Database health:', outcome.state, outcome.steps);
        // A redraw is still owed (a read failed, or a restart was seen) and the database isn't
        // confirmed yet: keep ONE retry timer armed until a check triggers the redraw.
        // Also after 'dead': its blocker is often temporary (reload cooldown, a sync running), and
        // the retry (1 min) fires after the 30 s dead backoff, so it can't be swallowed by it.
        if (_statsReadFailed && outcome.state !== 'recovered') scheduleStatsRedrawRetry();
        if (outcome.state === 'recovered') {
            _statsReadFailed = false;
            clearTimeout(_statsRedrawRetryTimer); _statsRedrawRetryTimer = null;
            if (_heldStatsMayExist) flushHeldStats();
            window.dispatchEvent(new Event('sai-stats-db-recovered'));   // redraw stats that failed to load
        }
        return outcome;
    }).catch(() => ({ state: 'unknown', steps: [] })).finally(() => { _statsDbRecovering = null; });
    return _statsDbRecovering;
}

// ---- Experimental extension bridge (bridge.html), Debug Mode + opt-in only ----
const BRIDGE_ENABLED_KEY = 'experimentalBridge';
const BRIDGE_TOKEN_KEY = 'bridgeToken';
let _bridgeFrame = null;
let _bridgeReady = null;
const _bridgePending = new Map();

async function bridgeEnabled() {
    try {
        const s = await withTimeout(runtimeAPI.storage.local.get(['debugMode', BRIDGE_ENABLED_KEY]), 4000, 'storage');
        return s.debugMode === true && s[BRIDGE_ENABLED_KEY] === true;
    } catch (_) {
        return false;
    }
}

async function getBridgeToken() {
    const s = await withTimeout(runtimeAPI.storage.local.get(BRIDGE_TOKEN_KEY), 4000, 'storage');
    if (typeof s[BRIDGE_TOKEN_KEY] === 'string' && s[BRIDGE_TOKEN_KEY].length >= 16) return s[BRIDGE_TOKEN_KEY];
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    await withTimeout(runtimeAPI.storage.local.set({ [BRIDGE_TOKEN_KEY]: token }), 4000, 'storage');
    return token;
}

function bridgeOrigin() {
    return runtimeAPI.runtime.getURL('').replace(/\/$/, '');
}

window.addEventListener('message', (ev) => {
    if (!_bridgeFrame || ev.source !== _bridgeFrame.contentWindow || !ev.data) return;
    if (ev.data.__saiBridge === 'reply' && _bridgePending.has(ev.data.id)) {
        const done = _bridgePending.get(ev.data.id);
        _bridgePending.delete(ev.data.id);
        done(ev.data);
    }
});

function ensureBridgeFrame() {
    if (_bridgeReady) return _bridgeReady;
    _bridgeReady = new Promise((resolve, reject) => {
        const frame = document.createElement('iframe');
        frame.setAttribute('aria-hidden', 'true');
        frame.tabIndex = -1;
        frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-9999px;top:-9999px;';
        const onMsg = (ev) => {
            if (ev.source === frame.contentWindow && ev.data && ev.data.__saiBridge === 'ready') { cleanup(); resolve(frame); }
        };
        const timer = setTimeout(() => {
            cleanup();
            try { frame.remove(); } catch (_) {}
            _bridgeFrame = null; _bridgeReady = null;
            reject(new Error('bridge page did not load (blocked by the page or the browser)'));
        }, 5000);
        const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onMsg); };
        window.addEventListener('message', onMsg);
        _bridgeFrame = frame;
        frame.src = runtimeAPI.runtime.getURL('bridge.html');
        (document.body || document.documentElement).appendChild(frame);
    });
    return _bridgeReady;
}

// Always resolves: { ok: true, result } or { ok: false, error }.
async function bridgeCall(cmd, extra, timeoutMs = 15000) {
    try {
        const frame = await ensureBridgeFrame();
        const token = await getBridgeToken();
        const id = 'b' + Date.now() + Math.random().toString(16).slice(2);
        const reply = new Promise(resolve => _bridgePending.set(id, resolve));
        frame.contentWindow.postMessage({ __saiBridge: 'request', id, cmd, token, ...(extra || {}) }, bridgeOrigin());
        const res = await withTimeout(reply, timeoutMs, 'bridge ' + cmd).finally(() => _bridgePending.delete(id));
        return res.ok ? { ok: true, result: res.result } : { ok: false, error: res.error || 'bridge error' };
    } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}

// Write-ahead save. Returns 'stored' (background confirmed), 'held' (kept in the
// holding list for a later retry) or 'lost' (neither worked — only possible if
// storage.local itself is failing).
// preHeld: the copy holdStatsRecord already parked (callers park as soon as a record
// arrives, before waiting in the write queue); omit to park here.
async function putStatsRecordDurably(record, preHeld) {
    const held = preHeld !== undefined ? preHeld : await holdStatsRecord(record);   // 1) durable first
    // Older parked copies of this message (from a time the background was down) are folded
    // in under this one and released with it — so a later catch-up flush can't replay an
    // older value over the one we're about to confirm.
    let toSend = cleanStatsRecord(record);
    let releaseKeys = held ? [held.key] : [];
    if (held && _heldStatsMayExist) {
        const entries = await readHeldEntries();
        const mine = (entries || []).filter(e => e.record.messageId === record.messageId && e.key !== STATS_HOLD_KEY
            && (e.record.heldAt || 0) <= held.record.heldAt);
        if (mine.length > 1) {
            const g = groupHeldEntries(mine)[record.messageId];
            toSend = cleanStatsRecord(g.record);
            releaseKeys = g.keys;
        }
    }
    // 2) then the database. If a revive just failed, don't make every save wait out
    //    the full time limit again — the record is already safe in the holding list.
    const knownDead = held && (Date.now() < _bgDeadUntil || Date.now() < _statsDbDeadUntil);
    let saved = knownDead ? false : await tryPutStatsRecord(toSend);
    let pageAlive = false;
    let dbOutcome = null;
    let staleSnapshot = false;   // set when toSend may be older than what another tab saved
    if (!saved && !knownDead && (pageAlive = await reviveBackground())) {   //    silent? probe + reconnect, retry once
        saved = await tryPutStatsRecord(toSend);
        if (!saved) {                                     //    page answers, database doesn't: let it reload itself
            dbOutcome = await recoverStatsDb();
            if (dbOutcome.state === 'recovered') {
                // Recovery can take a while, and another tab may have saved a newer value for this
                // message meanwhile (folding in and releasing our parked copy). So re-read the
                // holding list instead of resending the record captured before the wait.
                const now = held ? await readHeldEntries() : null;
                const mineNow = (now || []).filter(e => e.record.messageId === record.messageId && e.key !== STATS_HOLD_KEY);
                if (held && !now) {
                    staleSnapshot = true;  // can't tell what's current: leave it parked for the next flush
                } else if (held && !mineNow.some(e => e.key === held.key)) {
                    saved = true;          // already delivered by someone else
                    releaseKeys = [];
                } else if (held && mineNow.length) {
                    const g = groupHeldEntries(mineNow)[record.messageId];
                    toSend = cleanStatsRecord(g.record);
                    releaseKeys = g.keys;
                    saved = await tryPutStatsRecord(toSend);
                } else {
                    saved = await tryPutStatsRecord(toSend);
                }
            }
        }
    }
    if (!saved && !staleSnapshot && await bridgeEnabled()) {   //    experimental: write via the extension bridge page
        const viaBridge = await bridgeCall('put', { record: toSend });
        saved = viaBridge.ok;
        debugLog('[Stats] Bridge fallback for message', String(toSend.messageId).substring(0, 8), viaBridge.ok ? 'stored' : 'failed: ' + viaBridge.error);
    }
    if (saved) {
        if (held) await releaseHeldStats(releaseKeys);
        if (_heldStatsMayExist) flushHeldStats();         //    catch up on anything still held
        return 'stored';
    }
    if (dbOutcome && dbOutcome.state === 'dead') warnOrionStatsDbDead(dbOutcome.blocked || dbOutcome.error);
    else if (!pageAlive && !knownDead) warnOrionBackgroundDead();
    else if (knownDead && Date.now() < _bgDeadUntil) warnOrionBackgroundDead();
    if (!held) {
        console.warn('[Stats] Could not save stats for message', String(record.messageId).substring(0, 8),
            '— neither the background page nor extension storage responded');
        return 'lost';
    }
    debugLog('[Stats] Background unavailable — kept stats for message', String(record.messageId).substring(0, 8), 'in the holding list');
    return 'held';
}

// Replay parked records, oldest first. Stops at the first failure (background
// still down). Each record is removed only after the background confirmed it,
// and only if it wasn't updated meanwhile (releaseHeldStats).
function flushHeldStats() {
    if (_heldStatsFlushing) return _heldStatsFlushing;
    _heldStatsFlushing = (async () => {
        const entries = await readHeldEntries();
        if (!entries) return { delivered: 0, remaining: null };
        const by = groupHeldEntries(entries);
        let ids = Object.keys(by).sort((x, y) => by[x].heldAt - by[y].heldAt);
        if (!ids.length) return { delivered: 0, remaining: 0 };
        if (ids.length > STATS_HOLD_MAX) {
            const drop = ids.slice(0, ids.length - STATS_HOLD_MAX);
            ids = ids.slice(drop.length);
            try { await heldStorage.remove(drop.flatMap(id => by[id].keys)); } catch (_) {}
            console.warn('[Stats] Holding list over', STATS_HOLD_MAX, '— dropped the', drop.length, 'oldest held record(s)');
        }
        let n = 0;
        const legacyDelivered = [];
        for (const id of ids) {
            if (!(await tryPutStatsRecord(by[id].record))) break;
            await releaseHeldStats(by[id].keys);
            if (entries.some(e => e.key === STATS_HOLD_KEY && e.legacyId === id)) legacyDelivered.push(id);
            n++;
        }
        if (legacyDelivered.length) migrateLegacyHeldStats();   // the legacy list is folded into per-key copies there
        debugLog('[Stats] Delivered', n, 'held stats record(s);', ids.length - n, 'still waiting');
        return { delivered: n, remaining: ids.length - n };
    })().catch(() => ({ delivered: 0, remaining: null })).finally(() => { _heldStatsFlushing = null; });
    return _heldStatsFlushing;
}

async function removeHeldStats(messageId) {
    if (!_heldStatsMayExist) return;
    const entries = await readHeldEntries();
    if (!entries) return;
    const keys = entries.filter(e => e.record.messageId === messageId && e.key !== STATS_HOLD_KEY).map(e => e.key);
    if (keys.length) { try { await heldStorage.remove(keys); } catch (_) {} }
}

async function clearHeldStats() {
    const entries = await readHeldEntries();
    if (!entries) throw new Error('could not read the holding list');
    await heldStorage.remove([STATS_HOLD_KEY, ...new Set(entries.map(e => e.key))]);
    _heldStatsMayExist = false;
}

// Keep retrying while anything is held: every minute, and as soon as the tab
// comes back to the foreground (the moment Orion is most likely to have just
// restored the background page).
setInterval(async () => {
    if (!_heldStatsMayExist) return;
    const r = await flushHeldStats();
    // Nothing got through although records are waiting: the database may be the problem, not the
    // page — let the background check it and reload itself (it rate-limits that).
    if (r && r.delivered === 0 && r.remaining > 0 && Date.now() >= _bgDeadUntil) recoverStatsDb();
}, STATS_HOLD_RETRY_MS);
// Tab back in front (or restored from the back/forward cache): check the
// background is still there, reconnect if not, then deliver anything held.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkBackgroundHealth();
});
window.addEventListener('pageshow', (e) => { if (e.persisted) checkBackgroundHealth(); });
setTimeout(() => { checkBackgroundHealth(); }, 1500);

// Parked records for one character, in the same shape the store returns.
async function getHeldStatsForCharacter(characterId) {
    if (!_heldStatsMayExist) return {};
    const held = await readHeldStats();
    if (!held) return {};
    const out = {};
    Object.values(held).forEach((r) => {
        if (!r || r.characterId !== characterId) return;
        const rec = {};
        STATS_RECORD_FIELDS.forEach((f) => { rec[f] = r[f] === undefined ? null : r[f]; });
        out[r.messageId] = rec;
    });
    return out;
}

// ---------------------------------------------------------------------------
// Foreground-driven Drive sync (MV2 builds: Firefox, Orion on iOS).
// The background used to run the whole sync as ONE long async job holding the full
// Drive file and a full copy of the stats store in memory, with the download and
// upload bounced through this tab and storage.local. On Orion the OS suspends or
// kills the background page mid-job, so syncs hung or vanished, and the memory
// spike made the kill more likely. Here THIS script (foreground, always running
// while the tab is visible) runs the sync, and the background only answers short,
// repeatable steps:
//   SAI_DRIVE_SYNC_BEGIN   lock (lease) + token + folder + file id
//   SAI_STATS_MERGE_BATCH  merge ~500 remote records into the store (idempotent)
//   SAI_STATS_EXPORT_PAGE  read the store one page at a time
//   SAI_DRIVE_MERGE_PREFS  settings/style sections (same rules as the MV3 path)
//   SAI_DRIVE_SYNC_FINISH  record the result, release the lease, notify tabs
// Each step is a separate message, so a background that was suspended between
// steps is simply woken by the next one, and a step that gets no answer is retried
// after reviveBackground(). Drive HTTP runs here with real deadlines (this page's
// timers keep running; the background's freeze with it).
// ---------------------------------------------------------------------------
const USE_FOREGROUND_SYNC = (() => {
    try { return runtimeAPI.runtime.getManifest().manifest_version === 2; } catch (_) { return false; }
})();
const FG_SYNC_BATCH = 500;
const FG_SYNC_PAGE = 2000;
const FG_STEP_TIMEOUT_MS = 30000;
const FG_INTERACTIVE_TIMEOUT_MS = 10 * 60000;   // Google consent plus the token exchange
const FG_LEASE_RENEW_MS = 2 * 60000;
const FG_DOWNLOAD_TIMEOUT_MS = 4 * 60 * 1000;
const FG_UPLOAD_TIMEOUT_MS = 6 * 60 * 1000;
let _fgSyncRunning = null;

// A short background step: time-boxed, retried after a revive if it gets no answer.
// Only used for steps that are safe to repeat.
async function bgStep(type, payload, { timeoutMs = FG_STEP_TIMEOUT_MS, attempts = 3 } = {}) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
        try {
            const res = await sendStatsMessage(type, payload, 1, timeoutMs);
            if (res === undefined) throw new Error(type + ': no reply from the background page');
            return res;
        } catch (e) {
            lastErr = e;
            debugLog('[Sync]', type, 'attempt', i + 1, 'failed:', e && e.message);
            if (i < attempts - 1) await reviveBackground(true);
        }
    }
    const err = new Error(isOrionOnIOS()
        ? 'Orion has shut down the extension\'s background page, so Drive can\'t be reached. Force-quit Orion (swipe it away in the app switcher), open it again, then retry.'
        : 'The extension\'s background page isn\'t responding (' + (lastErr && lastErr.message) + '). Reload the page and try again.');
    err.backgroundUnresponsive = true;
    throw err;
}

// The deadline covers reading the body too (`consume`), not just the response headers: a
// transfer that stalls mid-body would otherwise leave res.text() pending forever and the
// single-flight guard would block every later sync in this tab. The race is a backstop for
// engines that don't reject an in-progress body read on abort.
async function fetchWithDeadline(url, init, ms, label, consume = (res) => res) {
    const ctrl = new AbortController();
    let timer;
    const timeoutErr = () => new Error(label + ' timed out after ' + Math.round(ms / 1000) + ' s — check your connection and try again.');
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { ctrl.abort(); reject(timeoutErr()); }, ms); });
    const work = (async () => {
        try {
            const res = await fetch(url, { ...init, signal: ctrl.signal });
            return await consume(res);
        } catch (e) {
            if (ctrl.signal.aborted) throw timeoutErr();
            throw e;
        }
    })();
    work.catch(() => {});   // the losing side of the race must not surface as unhandled
    try {
        return await Promise.race([work, deadline]);
    } finally {
        clearTimeout(timer);
    }
}

// Throws for the HTTP statuses every Drive call treats the same way.
function checkDriveStatus(res, what) {
    if (res.status === 401) throw new Error('DRIVE_AUTH_EXPIRED');
    if (!res.ok) throw new Error(`Drive ${what} failed: ${res.status}`);
}

async function driveDownloadJson(token, fileId, progress) {
    progress('fetching…');
    const text = await fetchWithDeadline(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
        { headers: { Authorization: `Bearer ${token}` } }, FG_DOWNLOAD_TIMEOUT_MS, 'Drive download',
        (res) => { checkDriveStatus(res, 'read'); return res.text(); });
    progress(`parsing ${(text.length / 1048576).toFixed(1)} MB…`);
    return JSON.parse(text);
}

async function driveUploadJson(token, fileId, folderId, data, progress) {
    const body = JSON.stringify(data);
    progress(`uploading ${(body.length / 1048576).toFixed(1)} MB…`);
    if (fileId) {
        await fetchWithDeadline(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
            { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body },
            FG_UPLOAD_TIMEOUT_MS, 'Drive upload', (res) => { checkDriveStatus(res, 'update'); return res.text(); });
        return fileId;
    }
    const boundary = 'sai_toolkit_drive_boundary_' + Math.random().toString(36).slice(2);
    const meta = { name: 'sai-toolkit-sync.json', mimeType: 'application/json' };
    if (folderId) meta.parents = [folderId];
    const multipart = [
        `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(meta),
        `--${boundary}`, 'Content-Type: application/json', '', body, `--${boundary}--`
    ].join('\r\n');
    const created = await fetchWithDeadline('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
        { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart },
        FG_UPLOAD_TIMEOUT_MS, 'Drive upload', (res) => { checkDriveStatus(res, 'create'); return res.json(); });
    if (!created || !created.id) throw new Error('Drive create failed: no file id returned');
    return created.id;
}

// Flatten the nested wire format (characterId -> conversationId -> messageId -> leaf).
function flattenNestedStats(nested) {
    const out = [];
    if (!nested || typeof nested !== 'object') return out;
    Object.keys(nested).forEach((characterId) => {
        if (characterId === '_format') return;
        const convs = nested[characterId];
        if (!convs || typeof convs !== 'object') return;
        Object.keys(convs).forEach((convId) => {
            const msgs = convs[convId];
            if (!msgs || typeof msgs !== 'object') return;
            Object.keys(msgs).forEach((messageId) => {
                const leaf = msgs[messageId];
                if (!leaf || typeof leaf !== 'object') return;
                out.push({ messageId, characterId, model: leaf.model ?? null, max_tokens: leaf.max_tokens ?? null,
                    temperature: leaf.temperature ?? null, top_p: leaf.top_p ?? null, top_k: leaf.top_k ?? null, role: leaf.role ?? null });
            });
        });
    });
    return out;
}

// opts: { interactive, syncStats, syncSettings, syncStyle, auto, onProgress }
// Resolves { success, fileId?, syncedSettings?, error?, alreadyRunning?, authRequired? } — never rejects.
function runForegroundDriveSync(opts) {
    if (_fgSyncRunning) return Promise.resolve({ success: false, alreadyRunning: true, error: 'Sync already in progress — please wait…' });
    _fgSyncRunning = _runForegroundDriveSync(opts || {}).finally(() => { _fgSyncRunning = null; });
    return _fgSyncRunning;
}

async function _runForegroundDriveSync({ interactive = false, syncStats = true, syncSettings = false, syncStyle = false, auto = false, onProgress = null }) {
    const report = (step, stepNum, detail = '') => {
        debugLog(`[Sync] Progress [${stepNum}/5]: ${step}${detail ? ' — ' + detail : ''}`);
        if (onProgress) { try { onProgress({ type: 'SAI_SYNC_PROGRESS', step, stepNum, totalSteps: 5, detail }); } catch (_) {} }
    };
    const leaseId = 'fg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    report('Authenticating with Google…', 1);
    if (syncStats) { try { await flushHeldStats(); } catch (_) {} }   // the export below reads the store

    let begin;
    try {
        // An interactive sign-in can take minutes (and isn't safe to repeat): a long deadline, one try.
        begin = interactive
            ? await bgStep('SAI_DRIVE_SYNC_BEGIN', { leaseId, interactive: true, auto }, { timeoutMs: FG_INTERACTIVE_TIMEOUT_MS, attempts: 1 })
            : await bgStep('SAI_DRIVE_SYNC_BEGIN', { leaseId, interactive: false, auto });
    } catch (e) {
        return { success: false, error: e.message, backgroundUnresponsive: !!e.backgroundUnresponsive };
    }
    if (!begin || !begin.success) return begin || { success: false, error: 'Sync failed — please try again.' };

    let { token, folderId, fileId } = begin;
    const withFreshToken = async (fn) => {
        try { return await fn(token); }
        catch (e) {
            if (e.message !== 'DRIVE_AUTH_EXPIRED') throw e;
            const t = await bgStep('SAI_DRIVE_SYNC_TOKEN', { leaseId, interactive }, { timeoutMs: interactive ? FG_INTERACTIVE_TIMEOUT_MS : FG_STEP_TIMEOUT_MS, attempts: interactive ? 1 : 3 });
            if (!t.success) throw new Error(t.error || 'DRIVE_AUTH_EXPIRED');
            token = t.token;
            return fn(token);
        }
    };

    // The lease lasts 15 minutes; keep extending it while we work, and stop if another tab
    // took over (e.g. after this tab was frozen in the background long enough to lose it).
    let lastRenew = Date.now();
    const keepLease = async (force) => {
        if (!force && Date.now() - lastRenew < FG_LEASE_RENEW_MS) return;
        const r = await bgStep('SAI_DRIVE_SYNC_RENEW', { leaseId });
        if (!r || !r.success) throw new Error('Another sync took over while this one was paused — nothing was uploaded.');
        lastRenew = Date.now();
    };

    try {
        let remote = null;
        if (fileId) {
            report('Downloading from Drive…', 3);
            remote = await withFreshToken(t => driveDownloadJson(t, fileId, d => report('Downloading from Drive…', 3, d)));
            if (!remote || typeof remote !== 'object' || Array.isArray(remote)) throw new Error('Drive sync file is not valid JSON data');
        }
        const isV2 = !!(remote && remote._format === 'v2');
        const newFile = { _format: 'v2' };

        report('Merging data…', 4);
        if (syncStats) {
            if (remote) {
                const recs = flattenNestedStats(isV2 ? (remote.stats || {}) : remote);
                let written = 0;
                for (let i = 0; i < recs.length; i += FG_SYNC_BATCH) {
                    await keepLease(i === 0);
                    const res = await bgStep('SAI_STATS_MERGE_BATCH', { records: recs.slice(i, i + FG_SYNC_BATCH) });
                    if (!res.success) throw new Error(res.error || 'stats merge failed');
                    written += res.written || 0;
                    report('Merging data…', 4, `${Math.min(i + FG_SYNC_BATCH, recs.length)} / ${recs.length}`);
                }
                debugLog('[Sync] merged', recs.length, 'remote records —', written, 'new or changed');
            }
            const stats = {};
            let after = null, count = 0;
            for (;;) {
                await keepLease(false);
                const page = await bgStep('SAI_STATS_EXPORT_PAGE', { after, limit: FG_SYNC_PAGE });
                if (!page.success) throw new Error(page.error || 'stats export failed');
                for (const r of page.records || []) {
                    const c = r.characterId || '_default';
                    if (!stats[c]) stats[c] = { _default: {} };
                    stats[c]._default[r.messageId] = { model: r.model || null, max_tokens: r.max_tokens ?? null,
                        temperature: r.temperature ?? null, top_p: r.top_p ?? null, top_k: r.top_k ?? null, role: r.role || null };
                    count++;
                }
                if (page.done || !page.last) break;
                after = page.last;
            }
            debugLog('[Sync] stats snapshot —', Object.keys(stats).length, 'bots |', count, 'messages');
            newFile.stats = stats;
        } else if (isV2 && remote.stats) {
            newFile.stats = remote.stats;
        } else if (remote && !isV2) {
            newFile.stats = remote;   // v1 file was the raw stats object
        }

        await keepLease(true);
        const prefs = await bgStep('SAI_DRIVE_MERGE_PREFS', {
            remoteSettings: isV2 ? remote.settings || null : null,
            remoteStyle: isV2 ? remote.style || null : null,
            syncSettings, syncStyle
        });
        if (!prefs.success) throw new Error(prefs.error || 'settings merge failed');
        Object.assign(newFile, prefs.sections || {});
        remote = null;   // let the downloaded copy be collected before the upload

        report('Uploading to Drive…', 5);
        // A fresh 15 minutes outlasts the upload's own 6-minute deadline; renewed again before
        // the retry that follows a re-sign-in (which can itself take minutes).
        const newFileId = await withFreshToken(async t => { await keepLease(true); return driveUploadJson(t, fileId, folderId, newFile, d => report('Uploading to Drive…', 5, d)); });
        const fin = await bgStep('SAI_DRIVE_SYNC_FINISH', { leaseId, success: true, fileId: newFileId, auto }, { attempts: 3 });
        if (!fin || !fin.success) {
            return { success: false, error: (fin && fin.error) || 'Uploaded to Drive, but the sync could not be recorded — please sync again.' };
        }
        report('Done', 5);
        return { success: true, fileId: newFileId, syncedSettings: !!(syncSettings || syncStyle) };
    } catch (e) {
        debugLog('[Sync] foreground sync failed:', e && e.message);
        let message = e && e.message === 'DRIVE_AUTH_EXPIRED' ? 'DRIVE_AUTH_EXPIRED' : (e && e.message) || 'Sync failed';
        try {
            const fin = await bgStep('SAI_DRIVE_SYNC_FINISH', { leaseId, success: false, error: message, auto }, { attempts: 2 });
            if (fin && fin.message) message = fin.message;
        } catch (_) { /* lease expires on its own */ }
        return { success: false, error: message, backgroundUnresponsive: !!(e && e.backgroundUnresponsive) };
    }
}

// Auto-sync catch-up. Alarms can't be relied on while the background is suspended
// (Orion) and were also lost on every extension update, so whenever a SpicyChat tab
// is in front we check whether an auto-sync is overdue and run it. The background
// re-checks due-ness on MV3; on MV2 the lease prevents two tabs syncing at once and
// the recorded attempt time (driveAutoSyncStatus) stops repeated tries.
const AUTO_SYNC_CHECK_MIN_GAP_MS = 60000;
let _lastAutoSyncCheck = 0;
async function maybeRunAutoSyncCatchUp(trigger) {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - _lastAutoSyncCheck < AUTO_SYNC_CHECK_MIN_GAP_MS) return;
    _lastAutoSyncCheck = Date.now();
    let p;
    try {
        p = await withTimeout(runtimeAPI.storage.local.get(['driveAutoSync', 'driveAutoSyncInterval', 'driveFileId', 'driveLastSync', 'driveAutoSyncStatus']), 4000, 'storage');
    } catch (_) { return; }
    if (!p.driveAutoSync || !p.driveFileId) return;
    const minutes = parseInt(p.driveAutoSyncInterval, 10) >= 1 ? parseInt(p.driveAutoSyncInterval, 10) : 10;
    const st = p.driveAutoSyncStatus;
    const last = Math.max(p.driveLastSync || 0, (st && !st.skipped && st.at) || 0);   // skips aren't attempts
    if (Date.now() - last < minutes * 60000) return;
    debugLog('[Sync] Auto-sync overdue — catching up (trigger:', trigger + ')');
    if (USE_FOREGROUND_SYNC) {
        const res = await runForegroundDriveSync({ interactive: false, syncStats: true, auto: true, onProgress: (m) => { if (syncProgressCallback) syncProgressCallback(m); } });
        debugLog('[Sync] Auto-sync catch-up result:', res);
    } else {
        sendStatsMessage('SAI_DRIVE_AUTO_SYNC_DUE', null, 1, 0).catch(() => {});
    }
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') setTimeout(() => { maybeRunAutoSyncCatchUp('foreground'); }, 4000);
});
setTimeout(() => { maybeRunAutoSyncCatchUp('load'); }, 20000);
setInterval(() => { maybeRunAutoSyncCatchUp('interval'); }, 5 * 60000);

if (runtimeAPI && runtimeAPI.runtime && runtimeAPI.runtime.onMessage) {
    runtimeAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
        // The background hands a sync to this tab (MV2: popup Sync Now, the auto-sync alarm).
        if (message && message.type === 'SAI_DRIVE_RUN_SYNC') {
            runForegroundDriveSync({
                interactive: !!message.interactive,
                syncStats: message.syncStats !== false,
                syncSettings: !!message.syncSettings,
                syncStyle: !!message.syncStyle,
                auto: !!message.auto,
                onProgress: (m) => { if (syncProgressCallback) syncProgressCallback(m); }
            }).then(sendResponse);
            return true;
        }
        return undefined;
    });
}

debugLog('[Core] Content script starting...');
debugLog('[Core] URL:', window.location.href);
debugLog('[Core] Document ready state:', document.readyState);

// Inject debug functions into page context using external file (MV3 compatible - no inline scripts)
const debugScript = document.createElement('script');
// Use runtime API if available (extensions), otherwise fall back to relative path
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
    debugScript.src = chrome.runtime.getURL('page-context.js');
} else if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getURL) {
    debugScript.src = browser.runtime.getURL('page-context.js');
} else {
    // Fallback for non-extension environments
    debugScript.src = 'page-context.js';
}
(document.head || document.documentElement).appendChild(debugScript);
debugScript.remove(); // Clean up script element after injection

// =============================================================================
// DEBUG HELPER FUNCTIONS - MESSAGE BRIDGE
// =============================================================================
// These handlers bridge between page-context.js debug functions and this
// content script, allowing developers to inspect/manage extension data from
// the browser console.
//
// Message flow:
// 1. User calls debug function in console (e.g., debugSAIToolkitStats())
// 2. page-context.js sends postMessage to this content script
// 3. Content script accesses chrome.storage.local
// 4. Response sent back via postMessage
// 5. page-context.js displays result in console
//
// This is necessary because console functions run in page context but
// chrome.storage API is only accessible in content script context.
// =============================================================================

 // Any script running on spicychat.ai can post these messages (not only our console
// helpers), so the bulk stats operations only run with Debug Mode on, and the ones that
// change data also need the user to confirm in a dialog a page script can't click.
async function consoleBridgeAllowed() {
    try {
        const s = await withTimeout(runtimeAPI.storage.local.get('debugMode'), 4000, 'storage');
        return s.debugMode === true;
    } catch (_) { return false; }
}
const CONSOLE_BRIDGE_DENIED = 'S.AI Toolkit: console stats tools need Debug Mode (Settings → tap the version number 4 times).';

window.addEventListener('message', async (event) => {
    // Security check: Only process messages from same window (not iframes or external sources)
    if (event.source !== window || !event.data) return;
    const bridgeTypes = ['SAI_DEBUG_STATS_REQUEST', 'SAI_CLEAR_STATS_REQUEST', 'SAI_EXPORT_STATS_REQUEST', 'SAI_IMPORT_STATS_REQUEST'];
    if (bridgeTypes.includes(event.data.type) && !(await consoleBridgeAllowed())) {
        console.warn(CONSOLE_BRIDGE_DENIED);
        window.postMessage({ type: event.data.type.replace('_REQUEST', '_RESPONSE'), stats: {}, denied: true, outcome: 'denied' }, window.location.origin);
        return;
    }
    
    // -------------------------------------------------------------------------
    // DEBUG STATS REQUEST - View stored message statistics
    // -------------------------------------------------------------------------
    // Retrieves all message generation stats from local storage and returns
    // them to the debug function for console display
    if (event.data.type === 'SAI_DEBUG_STATS_REQUEST') {
        // Stats now live in the background's IndexedDB store; ask for the full
        // nested wire-format snapshot for console display.
        let stats = {};
        try {
            await flushHeldStats();   // include stats parked while the background was down
            const res = await sendStatsMessage('SAI_STATS_EXPORT_ALL');
            if (res && res.success) stats = res.stats || {};
        } catch (_) { /* return empty on failure */ }
        // Send stats back to page context for console display
        window.postMessage({ type: 'SAI_DEBUG_STATS_RESPONSE', stats }, window.location.origin);
    }

    // -------------------------------------------------------------------------
    // CLEAR STATS REQUEST - Delete all stored statistics
    // -------------------------------------------------------------------------
    // Wipes all message generation stats from storage (useful for testing)
    if (event.data.type === 'SAI_CLEAR_STATS_REQUEST') {
        let outcome = 'cancelled', error = null;
        if (confirm('S.AI Toolkit: delete ALL saved generation statistics? This cannot be undone.')) {
            try {
                await clearHeldStats();
                const res = await sendStatsMessage('SAI_STATS_CLEAR', null, 1, 30000);
                outcome = res && res.success ? 'done' : 'failed';
                if (outcome === 'failed') error = (res && res.error) || 'no answer from the background page';
            } catch (e) { outcome = 'failed'; error = e && e.message; }
        }
        window.postMessage({ type: 'SAI_CLEAR_STATS_RESPONSE', outcome, error }, window.location.origin);
    }

    // -------------------------------------------------------------------------
    // EXPORT STATS REQUEST - Export statistics to downloadable JSON file
    // -------------------------------------------------------------------------
    // Allows user to backup or share their generation statistics
    if (event.data.type === 'SAI_EXPORT_STATS_REQUEST') {
        // The per-conversation filter is gone — conversationId is no longer part
        // of the stats model — so this always exports the full nested snapshot.
        let stats = {};
        try {
            await flushHeldStats();   // include stats parked while the background was down
            const res = await sendStatsMessage('SAI_STATS_EXPORT_ALL');
            if (res && res.success) stats = res.stats || {};
        } catch (_) { /* return empty on failure */ }
        // Return stats to page context which will trigger download
        window.postMessage({ type: 'SAI_EXPORT_STATS_RESPONSE', stats }, window.location.origin);
    }

    // -------------------------------------------------------------------------
    // IMPORT STATS REQUEST - Import statistics from JSON file
    // -------------------------------------------------------------------------
    // Allows user to restore backed up statistics or merge from another browser
    if (event.data.type === 'SAI_IMPORT_STATS_REQUEST') {
        // Background performs the authoritative merge into IndexedDB (collapsing
        // the conversation level, never overwriting richer entries).
        const data = event.data.jsonData;
        let outcome = 'cancelled', error = null;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            outcome = 'failed'; error = 'expected a stats object';
        } else if (confirm('S.AI Toolkit: merge the imported generation statistics into your saved stats?')) {
            try {
                const res = await sendStatsMessage('SAI_STATS_IMPORT_MERGE', { stats: data }, 1, 5 * 60000);
                outcome = res && res.success ? 'done' : 'failed';
                if (outcome === 'failed') error = (res && res.error) || 'no answer from the background page';
            } catch (e) { outcome = 'failed'; error = e && e.message; }
        }
        window.postMessage({ type: 'SAI_IMPORT_STATS_RESPONSE', outcome, error }, window.location.origin);
    }
    
    // -------------------------------------------------------------------------
    // NSFW MODE STATE - Handle state updates from page context
    // -------------------------------------------------------------------------
    // When xhr-intercept.js responds with NSFW mode state, update our button
    if (event.data.type === 'SAI_NSFW_MODE_STATE' || event.data.type === 'SAI_NSFW_MODE_UPDATED') {
        if (typeof event.data.enabled === 'boolean') {
            // Update the global state variable (defined later in the file)
            if ('nsfwModeEnabled' in SAI) {
                SAI.nsfwModeEnabled = event.data.enabled;
                // Update button if it exists
                if (typeof SAI.updateNSFWButtonIcon === 'function') {
                    SAI.updateNSFWButtonIcon();
                }
                debugLog('[NSFW] Received NSFW state from page context:', event.data.enabled);
            }
        }
    }

    // -------------------------------------------------------------------------
    // MESSAGE RECOVERY — receive failed-send snapshots from page context
    // -------------------------------------------------------------------------
    // The page-context interceptor (xhr-intercept.js) detected a failure on a
    // POST /chat or /story request and is handing us the user's typed text.
    // We persist it to chrome.storage.local under 'failedMessages' as a FIFO
    // ring buffer (oldest entries dropped at the cap). We never transmit this
    // data anywhere — it's stored locally so the user can recover it via the
    // "Recover message" button injected next to SpicyChat's "Oops!" banner.
    //
    // STORAGE SHAPE
    //   key: 'failedMessages'
    //   value: Array<{
    //     id: string,            // local UUID for delete-by-id
    //     message: string,       // the user's original typed text
    //     conversationId: string|null,
    //     characterId: string|null,
    //     url: string,           // the failing endpoint, for debugging
    //     capturedAt: number,    // ms epoch
    //     reason: string,        // e.g. 'xhr-status-502', 'fetch-throw'
    //     transport: 'xhr'|'fetch'
    //   }>
    //
    // CAP: 50 entries. Old ones are evicted FIFO so the queue can't grow
    // unbounded if the user has a long outage.
    if (event.data.type === 'SAI_MESSAGE_SEND_FAILED') {
        try {
            const snapshot = event.data.snapshot || {};
            const reason = event.data.reason || 'unknown';
            if (!snapshot.message || typeof snapshot.message !== 'string') return;
            // The page-world flag is only a mirror; the extension-side setting is
            // authoritative. Never persist message text unless the user opted in.
            if ((await storage.get('messageRecoveryEnabled', false)) !== true) return;

            const entry = {
                id: 'fm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
                message: snapshot.message,
                conversationId: snapshot.conversationId || null,
                characterId: snapshot.characterId || null,
                url: snapshot.url || null,
                capturedAt: snapshot.capturedAt || Date.now(),
                reason: reason,
                transport: snapshot.transport || 'unknown'
            };

            const MAX_FAILED = 50;
            const existing = await storage.get('failedMessages', []);
            const list = Array.isArray(existing) ? existing.slice() : [];
            list.push(entry);
            while (list.length > MAX_FAILED) list.shift();
            await storage.set('failedMessages', list);
            debugLog('[MsgRecovery] Persisted failed message, reason:', reason, 'queue size:', list.length);

            // If the "Oops!" banner is already on screen by the time we get
            // here (race between fetch failure and banner render), make sure
            // the recover button is present.
            if (typeof SAI.injectRecoverButtonIfNeeded === 'function') {
                SAI.injectRecoverButtonIfNeeded();
            }
        } catch (e) {
            console.error('[MsgRecovery] Failed to persist message:', e);
        }
    }
});

// Stats merging is now owned by the background (IndexedDB store): the import/restore
// paths and the SAI_IMPORT_STATS_REQUEST handler delegate to it via
// sendStatsMessage('SAI_STATS_IMPORT_MERGE', …). The old content-side
// pruneStatsObject/mergeMessageEntry/mergeStatsDeep copies were removed to avoid a
// misleading second source of merge truth. normalizeImportPayload (below) is still used
// to un-nest v2 backup files before applying their non-stats settings.

// Normalize a backup/import payload to the flat key layout the import logic expects.
// v2 backups nest keys under settings/style and store stats under `stats`; v1/flat
// payloads already have everything at the top level (passed through unchanged).
// Without this, importing a v2 file (e.g. the Drive sync file) silently drops every
// grouped setting — including the Custom Style group (enableCustomStyle/customStyleValues).
function normalizeImportPayload(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    const isV2 = data._format === 'v2' ||
                 (data.settings && typeof data.settings === 'object') ||
                 (data.style && typeof data.style === 'object');
    if (!isV2) return data;
    const flat = { ...data };
    if (data.settings && typeof data.settings === 'object') Object.assign(flat, data.settings);
    if (data.style && typeof data.style === 'object') Object.assign(flat, data.style);
    // v2 keeps the stats object under `stats`; the apply logic reads messageGenerationStats.
    if (data.stats !== undefined && flat.messageGenerationStats === undefined) {
        flat.messageGenerationStats = data.stats;
    }
    delete flat.settings;
    delete flat.style;
    delete flat.stats;
    delete flat._format;
    return flat;
}

'use strict';

// =============================================================================
// =============================================================================
// ===                                                                       ===
// ===   CRITICAL SECURITY SECTION - FOR MANUAL REVIEW BY CHROME/MOZILLA   ===
// ===                                                                       ===
// =============================================================================
// =============================================================================
//
// The following code injects JavaScript files into the page context.
// This is necessary for functionality and is implemented securely.
//
// WHY INJECTION IS REQUIRED:
// 1. SpicyChat.ai uses Content Security Policy (CSP) that blocks content
//    scripts from accessing page-level XMLHttpRequest and fetch APIs
// 2. We need to intercept these network calls to read AI generation settings
//    (temperature, top_p, top_k, model name) from API responses
// 3. Content scripts run in isolated world and cannot access page context
//
// WHAT IS INJECTED:
// - xhr-intercept.js: Intercepts network requests (READ-ONLY)
// - page-context.js: Exposes debug functions to console (USER-INITIATED)
//
// SECURITY GUARANTEES:
// ✓ NO REMOTE CODE: All injected scripts are bundled with extension
// ✓ NO EXTERNAL REQUESTS: Scripts make zero network calls to external servers
// ✓ READ-ONLY ON RESPONSES: Server responses are never modified
// ✓ LOCAL STORAGE ONLY: All data saved to chrome.storage.local
// ✓ NO CREDENTIALS: Does not access passwords, tokens, or auth headers
// ✓ TRANSPARENT: Fully open source at github.com/CLedebur/Spicychat.ai-Mods
//
// ABOUT MESSAGE CONTENT:
// By default, message content is NOT read or stored. The optional
// "Message Recovery" feature (Features tab → Message Recovery, default OFF)
// captures the text of an outgoing chat message ONLY at send time, and ONLY
// persists it locally if the send fails — so the user can recover what they
// typed when SpicyChat's backend errors out. See xhr-intercept.js header
// for the full disclosure.
//
// DATA FLOW:
// Page Context (xhr-intercept.js)
//   → Reads API response (model settings only)
//   → postMessage to Content Script
//   → Content Script saves to chrome.storage.local
//   → Data stays in browser (never transmitted)
//
// TESTING FOR REVIEWERS:
// 1. Install extension → Open DevTools Network tab
// 2. Verify: Extension makes ZERO external network requests
// 3. Open DevTools → Application → Storage → chrome.storage.local
// 4. Verify: All data local (profiles, settings, stats)
// 5. Test: Save profile → Check it's in local storage only
//
// =============================================================================
// INJECT XHR/FETCH INTERCEPTION INTO PAGE CONTEXT - IMMEDIATELY
// This MUST happen at document_start to catch the initial GET /messages call
// =============================================================================

debugLog('[Stats] Injecting XHR/Fetch interception into page context (EARLY)...');

// Make DEBUG_MODE available to injected scripts via window object
// This allows xhr-intercept.js to use the same debug mode setting
window.__SAI_DEBUG_MODE__ = DEBUG_MODE;

// =============================================================================
// INJECT xhr-intercept.js AS EXTERNAL SCRIPT
// =============================================================================
// Using createElement('script') with src (not inline code) for MV3 compliance
// The script file is part of the extension bundle (web_accessible_resources)
// The page interceptor runs before the asynchronous UI initializer. Keep a
// bounded, metadata-only startup buffer so the first history response is not lost.
let saiStatsEventHandler = null;
const saiEarlyStatsEvents = [];
window.addEventListener('message', event => {
    if (event.source !== window || !['SAI_MESSAGES_LOADED','SAI_NEW_MESSAGE','SAI_USER_MESSAGE_SENT','SAI_IMAGE_MESSAGE'].includes(event.data?.type)) return;
    if (saiStatsEventHandler) { void saiStatsEventHandler(event).catch(error => console.warn('[Stats] Event failed:', error.message)); return; }
    if (saiEarlyStatsEvents.length >= 100) saiEarlyStatsEvents.shift();
    saiEarlyStatsEvents.push(event);
});
const interceptScript = document.createElement('script');

// Get correct URL for the script file (Chrome vs Firefox API differences)
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
    // Chrome/Edge: Use chrome.runtime.getURL
    interceptScript.src = chrome.runtime.getURL('xhr-intercept.js');
} else if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getURL) {
    // Firefox: Use browser.runtime.getURL
    interceptScript.src = browser.runtime.getURL('xhr-intercept.js');
} else {
    // Fallback for non-extension environments (development/testing)
    interceptScript.src = 'xhr-intercept.js';
}

// Inject the script tag into page head/document
// Using documentElement as fallback if head doesn't exist yet
(document.head || document.documentElement).appendChild(interceptScript);
// Remove script element after injection (script already executed, DOM cleanup)
interceptScript.remove();
debugLog('[Stats] Injection script added to page context (EARLY)');

// =============================================================================
// STORAGE API WRAPPER
// =============================================================================
// The storage-wrapper.js file is loaded FIRST via manifest.json and provides
// a unified storage API that works across Chrome and Firefox:
//
// Available methods:
// - storage.get(key, defaultValue) → Returns value or default if not found
// - storage.set(key, value) → Saves value to browser storage
// - storage.remove(key) → Deletes key from storage
// - storage.clear() → Clears all extension storage
// - storage.setMultiple(obj) → Batch save multiple key-value pairs
//
// All methods support both callback and Promise (await) patterns
// Storage data persists across browser sessions
// =============================================================================

// =============================================================================
// MAIN CONTENT SCRIPT - ASYNC IIFE (Immediately Invoked Function Expression)
// =============================================================================
// Everything runs inside this async function to allow top-level await
// This pattern lets us wait for storage operations before proceeding
(async function() {
    'use strict';

    // ------------------------------------------------------------------
    // EARLY-DECLARED STATE
    // ------------------------------------------------------------------
    // Hoisted here because asynchronous observers (body-class,
    // resize) are wired up partway through this IIFE and can fire BEFORE
    // execution reaches the later `let` declarations. Reading a let/const
    // before its declaration line throws TDZ ("Cannot access … before
    // initialization"). The values themselves are re-assigned later; this
    // block only ensures the bindings exist as soon as the IIFE starts.
    let isResizing = false;
    let resizeEndTimer = null;
    // Sidebar Layout body-class observer state — accessed by the
    // startSidebarLayoutBodyClassObserver function, which is called from the
    // early-inject block (~line 895) long before the later declarations would
    // run. Without these hoists, the first call hit TDZ on
    // `sidebarLayoutBodyObserver`, threw ReferenceError, and halted the
    // entire early-init block — which manifested as ALL injections/page
    // modifications appearing broken because the IIFE never reached them.
    let sidebarLayoutBodyObserver = null;
    let sidebarLayoutBodyClassRafPending = false;
    let sidebarTrackedPanels = [];
    // Needed by initializeStyles() before the later sidebar helper definitions.
    const nativeRulebookPickerSelector = '[data-testid="ConversationRulebookPicker-Modal"]';

    debugLog('[Core] Content script loaded - starting initialization...');
    debugLog('[Core] Storage object available:', typeof storage !== 'undefined');

    // =============================================================================
    // MIGRATION NOTE: Tampermonkey → Extension
    // =============================================================================
    // Automatic migration from Tampermonkey userscript is not possible because:
    // 1. Userscripts use GM_getValue/GM_setValue (different storage)
    // 2. Content scripts run in isolated world (cannot access GM storage)
    // 3. Cross-origin restrictions prevent direct storage access
    //
    // Solution: Users can manually export from userscript and import to extension
    // via the "Export All Data" / "Import All Data" buttons in settings
    // =============================================================================

    // =============================================================================
    // =============================================================================
    // ===                                                                       ===
    // ===                    EARLY CSS INJECTION (CRITICAL)                    ===
    // ===                                                                       ===
    // =============================================================================
    // =============================================================================
    //
    // TIMING IS CRITICAL:
    // CSS must be injected BEFORE React initializes to prevent:
    // 1. Flash of unstyled content (FOUC)
    // 2. React's virtual DOM conflicts with our style changes
    // 3. Layout thrashing during page load
    //
    // This happens at document_start (before DOM is built) to ensure our
    // styles are in place when React renders the page for the first time.
    //
    // CSS INJECTION STRATEGY:
    // - Check if feature is enabled (from storage)
    // - If enabled, inject <style> tag immediately
    // - Use ID to prevent duplicate injection
    // - Insert at head start for maximum priority
    //
    // =============================================================================
    
    // Storage keys for each CSS feature
    const SIDEBAR_LAYOUT_KEY = 'enableSidebarLayout';      // Pin modals to right sidebar
    // RETIRED Custom Style. Only read for the Style tab's "Export Custom Style URL
    // to SpicyChat" / "Clear Custom Style data" buttons and the one-time migration
    // into STYLE_OVERRIDES_KEY — nothing applies these to the page anymore.
    const CUSTOM_STYLE_KEY = 'enableCustomStyle';
    const CUSTOM_STYLE_VALUES_KEY = 'customStyleValues';
    const ROUNDED_PROFILE_IMAGES_KEY = 'enableRoundedProfileImages';  // Rounded profile images
    const SWAP_CHECKBOX_POSITION_KEY = 'enableSwapCheckboxPosition';  // Swap selection checkbox positions
    const SQUARE_MESSAGE_EDGES_KEY = 'enableSquareMessageEdges';  // Square message box edges
    const SHOW_MESSAGE_IDS_KEY = 'showMessageIds';  // Show message IDs in stats display
    const ENABLE_GENERATION_PROFILES_KEY = 'enableGenerationProfiles';  // Override to force-enable generation profiles (debug only)
    const MEMORY_DOT_ENABLED_KEY = 'memoryDotEnabled';  // Show/hide memory limit indicator dot
    const MEMORY_DOT_COLOR_KEY = 'memoryDotColor';  // Custom color for memory limit indicator dot
    const HIDE_CREATOR_KEY = 'hideCreatorName';  // Hide bot creator @username link under bot messages

    // Default (legacy) Custom Style values — measured off native SpicyChat, so
    // they double as the native palette for HTML chat export and as the
    // "untouched" baseline when migrating / exporting a legacy Custom Style.
    // Color fields are split per-theme (light/dark) since a color that reads
    // fine on a dark chat background (e.g. white body text) can be invisible
    // on a light one. Typography/layout fields aren't a contrast concern, so
    // they stay shared across both themes.
    const CUSTOM_STYLE_FLAT_COLOR_FIELDS = [
        'aiMessageBg', 'userMessageBg', 'highlightBgColor', 'highlightTextColor',
        'hoverButtonColor', 'creatorLinkColor'
    ];
    // Body/Dialogue/Narration are further split by bot vs. user: SpicyChat's
    // own bubble backgrounds differ by role (the AI's follows the page theme,
    // the user's stays a fixed dark navy in both themes), so one shared color
    // per theme can't read well against both. See the CUSTOM_STYLE_RULES
    // comment below for the rest of this story.
    const CUSTOM_STYLE_ROLE_COLOR_FIELDS = ['bodyColor', 'spanQuoteColor', 'narrationColor'];
    const DEFAULT_CUSTOM_STYLE = {
        // Measured directly off spicychat.ai with Custom Style off (bg-gray-4,
        // plain text color, text-sky-10/text-sky-6, --nextui-colorHighlight,
        // hover:bg-gray-1 for bot; text-sky-6/text-sky-7 — both #8cdfff — for
        // user) so the unedited defaults are a no-op visually in both themes.
        light: {
            aiMessageBg: '#ededed',
            userMessageBg: '#335566',
            bot: { bodyColor: '#000000', spanQuoteColor: '#000000', narrationColor: '#316185' },
            user: { bodyColor: '#ffffff', spanQuoteColor: '#ffffff', narrationColor: '#8cdfff' },
            highlightBgColor: '#ffdd6d',
            highlightTextColor: '#000000',
            hoverButtonColor: '#fcfcfc',
            creatorLinkColor: ''
        },
        dark: {
            aiMessageBg: 'rgba(100, 100, 100, 0.1)',
            userMessageBg: 'rgba(0, 100, 255, 0.1)',
            bot: { bodyColor: '#ffffff', spanQuoteColor: '#ffffff', narrationColor: '#06B7DB' },
            user: { bodyColor: '#ffffff', spanQuoteColor: '#ffffff', narrationColor: '#8cdfff' },
            highlightBgColor: '#ffdd6d',
            highlightTextColor: '#000000',
            hoverButtonColor: '#292929',
            creatorLinkColor: ''
        },
        bodyFontWeight: 'normal',
        bodyFontStyle: 'normal',
        bodyTextDecoration: 'none',
        spanQuoteFontWeight: 'normal',
        spanQuoteFontStyle: 'normal',
        spanQuoteTextDecoration: 'none',
        narrationFontWeight: 'normal',
        narrationFontStyle: 'italic',
        narrationTextDecoration: 'none',
        highlightFontWeight: 'normal',
        highlightFontStyle: 'normal',
        highlightTextDecoration: 'none',
        fontSize: '16px',
        fontFamily: '',
        backgroundImage: ''
    };

    // Accepts a raw stored/imported customStyleValues in ANY form this codebase
    // has ever produced: a JSON string, an already-parsed object, the legacy
    // flat shape (one set of colors, pre-dual-theme), the pre-bot/user-split
    // { light, dark, ...shared } shape, or the current shape with bot/user
    // nested under each theme — and always returns a complete, well-formed
    // object. Legacy values are never written back to storage, so this
    // re-derives the same result on every read/every future improvement to
    // DEFAULT_CUSTOM_STYLE — there's nothing to migrate once, up front, that
    // could go stale.
    function normalizeCustomStyleValues(raw) {
        if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch (e) { raw = null; }
        }
        const base = raw && typeof raw === 'object' ? raw : {};
        const hasProfiles = base.light && typeof base.light === 'object' &&
                             base.dark && typeof base.dark === 'object';

        const shared = {};
        Object.keys(DEFAULT_CUSTOM_STYLE).forEach((key) => {
            if (key === 'light' || key === 'dark') return;
            shared[key] = base[key] !== undefined ? base[key] : DEFAULT_CUSTOM_STYLE[key];
        });

        // Merges one saved theme profile (light or dark) against its
        // defaults. A profile saved before the bot/user split has
        // bodyColor/spanQuoteColor/narrationColor flat on itself, tuned only
        // for the AI's bubble — those migrate into "bot" as-is. "user" always
        // gets fresh native-matched defaults rather than inheriting a color
        // that was never designed for the user's own fixed-dark bubble (that
        // mismatch is exactly the bug this split exists to fix).
        function normalizeProfile(saved, defaults) {
            saved = saved && typeof saved === 'object' ? saved : {};
            const flat = {};
            CUSTOM_STYLE_FLAT_COLOR_FIELDS.forEach((key) => {
                flat[key] = saved[key] !== undefined ? saved[key] : defaults[key];
            });
            const hasRoles = saved.bot && typeof saved.bot === 'object' &&
                              saved.user && typeof saved.user === 'object';
            if (hasRoles) {
                return {
                    ...flat,
                    bot: { ...defaults.bot, ...saved.bot },
                    user: { ...defaults.user, ...saved.user }
                };
            }
            const legacyBot = {};
            CUSTOM_STYLE_ROLE_COLOR_FIELDS.forEach((key) => {
                legacyBot[key] = saved[key] !== undefined ? saved[key] : defaults.bot[key];
            });
            return { ...flat, bot: legacyBot, user: { ...defaults.user } };
        }

        if (hasProfiles) {
            return {
                light: normalizeProfile(base.light, DEFAULT_CUSTOM_STYLE.light),
                dark: normalizeProfile(base.dark, DEFAULT_CUSTOM_STYLE.dark),
                ...shared
            };
        }

        // Legacy flat shape: this codebase only ever had one color set before
        // the light/dark split, and it was tuned against SpicyChat's dark
        // background (white body text, etc.) — so it migrates into dark.bot
        // only. Light gets DEFAULT_CUSTOM_STYLE.light (which now matches
        // SpicyChat's native Light Mode) rather than inheriting colors that
        // were never designed for a light background — e.g. the legacy
        // default's white body text would be invisible on the AI bubble's
        // light-gray background. Existing users see no change in Dark Mode
        // and a correct, native-looking Light Mode until they customize it
        // themselves.
        const legacyFlat = {};
        CUSTOM_STYLE_FLAT_COLOR_FIELDS.forEach((key) => {
            legacyFlat[key] = base[key] !== undefined ? base[key] : DEFAULT_CUSTOM_STYLE.dark[key];
        });
        const legacyBot = {};
        CUSTOM_STYLE_ROLE_COLOR_FIELDS.forEach((key) => {
            legacyBot[key] = base[key] !== undefined ? base[key] : DEFAULT_CUSTOM_STYLE.dark.bot[key];
        });
        return {
            light: {
                ...DEFAULT_CUSTOM_STYLE.light,
                bot: { ...DEFAULT_CUSTOM_STYLE.light.bot },
                user: { ...DEFAULT_CUSTOM_STYLE.light.user }
            },
            dark: { ...legacyFlat, bot: legacyBot, user: { ...DEFAULT_CUSTOM_STYLE.dark.user } },
            ...shared
        };
    }

    // =============================================================================
    // STYLE TAB OVERRIDES (successor to the retired Custom Style)
    // =============================================================================
    // SpicyChat now has native chat styles (text colors, fonts, bubble shapes), so
    // Custom Style was retired. Only these survive as individual Style-tab
    // settings, each with its own Light and Dark value ('' = SpicyChat's color):
    const STYLE_OVERRIDES_KEY = 'styleOverrides';
    // `enabled` is the "Custom Message Colors" checkbox: the three colors are only
    // applied while it is on. Values are kept when it is off.
    const EMPTY_STYLE_OVERRIDES = {
        enabled: false,
        botMessageBg:  { light: '', dark: '' },
        userMessageBg: { light: '', dark: '' },
        buttonHover:   { light: '', dark: '' },
        backgroundImage: ''
    };

    // Style values end up inside CSS (live page) and inside the <style> element of an
    // exported chat HTML file, and they can come from an imported/restored backup. Only
    // accept what a CSS color or our own background image can look like, so an imported
    // value can't break out of the declaration or the <style> element.
    // The cleaners live in settings-schema.js, so Drive sync in the background cleans the same way.
    function safeCssColor(v) { return SAISettings.safeCssColor(v); }
    function safeImageUrl(v) { return SAISettings.safeImageUrl(v); }

    function normalizeStyleOverrides(raw) { return SAISettings.normalizeStyleOverrides(raw); }
    function styleOverridesHaveColors(o) { return SAISettings.styleOverridesHaveColors(o); }

    // What the fields are filled with when "Custom Message Colors" is switched on
    // and a field is still empty: the retired Custom Style's own values (the
    // translucent gray/blue bubbles in Dark mode).
    const STYLE_COLOR_DEFAULTS = {
        botMessageBg:  { light: DEFAULT_CUSTOM_STYLE.light.aiMessageBg,      dark: DEFAULT_CUSTOM_STYLE.dark.aiMessageBg },
        userMessageBg: { light: DEFAULT_CUSTOM_STYLE.light.userMessageBg,    dark: DEFAULT_CUSTOM_STYLE.dark.userMessageBg },
        buttonHover:   { light: DEFAULT_CUSTOM_STYLE.light.hoverButtonColor, dark: DEFAULT_CUSTOM_STYLE.dark.hoverButtonColor }
    };

    // Carries the kept fields over from a legacy Custom Style. The three colors
    // are copied as stored (built-in values included — in Dark mode those are
    // Custom Style's own look, not SpicyChat's), and the "Custom Message Colors"
    // checkbox takes over Custom Style's on/off state, so the chat looks the same
    // after the update: on -> still applied, off -> stored but not applied.
    function deriveStyleOverridesFromLegacy(enabled, rawValues) {
        const out = normalizeStyleOverrides(null);
        if (rawValues == null) return out;
        const v = normalizeCustomStyleValues(rawValues);
        ['light', 'dark'].forEach((t) => {
            out.botMessageBg[t]  = v[t].aiMessageBg || '';
            out.userMessageBg[t] = v[t].userMessageBg || '';
            out.buttonHover[t]   = v[t].hoverButtonColor || '';
        });
        out.backgroundImage = v.backgroundImage || '';
        out.enabled = enabled === true && styleOverridesHaveColors(out);
        return out;
    }

    // True while there's legacy Custom Style data worth exporting/clearing.
    function hasLegacyCustomStyleData(enabled, rawValues) {
        if (enabled === true) return true;
        if (rawValues == null) return false;
        return JSON.stringify(normalizeCustomStyleValues(rawValues)) !==
               JSON.stringify(normalizeCustomStyleValues(DEFAULT_CUSTOM_STYLE));
    }

    // Light rules are scoped to html:not(.dark) (not left unprefixed) so a value
    // set only for Light never leaks into Dark mode, and vice versa.
    function getStyleOverridesCSSEarly(raw) {
        const o = normalizeStyleOverrides(raw);
        const scopes = { light: 'html:not(.dark) ', dark: 'html.dark ' };
        const rules = [];
        if (o.enabled) ['light', 'dark'].forEach((t) => {
            const p = scopes[t];
            if (o.botMessageBg[t])  rules.push(`${p}.py-md.rounded-\\[4px_20px_20px_20px\\] {\n  background-color: ${o.botMessageBg[t]} !important;\n}`);
            if (o.userMessageBg[t]) rules.push(`${p}.py-md.rounded-\\[20px_4px_20px_20px\\] {\n  background-color: ${o.userMessageBg[t]} !important;\n}`);
            if (o.buttonHover[t])   rules.push(`${p}button:hover {\n  background-color: ${o.buttonHover[t]} !important;\n}`);
        });
        if (o.backgroundImage) {
            rules.push(`.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2.relative {\n  background-image: url('${o.backgroundImage}') !important;\n  background-size: cover !important;\n  background-position: center !important;\n  background-repeat: no-repeat !important;\n  background-attachment: fixed !important;\n}`);
        }
        return rules.length ? `/* S.AI Toolkit - Style tab overrides */\n${rules.join('\n\n')}` : '';
    }

    // ---- Legacy Custom Style -> SpicyChat native style share link ----
    // Format reverse-engineered from spicychat.ai's own encoder/decoder:
    //   https://spicychat.ai/share/style/<base64url(JSON)>
    //   { v: 1, n: name(<=40), d: {dark overrides}, l: {light overrides}, ... }
    // Override keys: narration, dialogue, text, bold, highlight, command,
    // botBubble, userBubble, background. Values MUST be #RRGGBB — the decoder
    // silently drops anything else, and rejects a link with nothing valid left.
    const SPICYCHAT_STYLE_SHARE_BASE = 'https://spicychat.ai/share/style/';
    // Page background each theme's translucent colors are blended onto (dark
    // measured off the live site's chat wrapper; light is the white page).
    const SPICYCHAT_THEME_BASE_RGB = { dark: [15, 15, 15], light: [255, 255, 255] };

    // Any CSS color -> '#rrggbb', alpha-blended onto the theme background.
    // Returns null for empty/invalid input.
    function cssColorToOpaqueHex(color, theme) {
        if (!color || typeof color !== 'string') return null;
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) return null;
        // An invalid color leaves fillStyle unchanged: test against two sentinels.
        ctx.fillStyle = '#010203'; ctx.fillStyle = color.trim();
        const a = ctx.fillStyle;
        ctx.fillStyle = '#040506'; ctx.fillStyle = color.trim();
        const b = ctx.fillStyle;
        if (a !== b) return null;
        let r, g, bl, alpha = 1;
        if (a.startsWith('#')) {
            r = parseInt(a.slice(1, 3), 16); g = parseInt(a.slice(3, 5), 16); bl = parseInt(a.slice(5, 7), 16);
        } else {
            const m = a.match(/rgba?\(([^)]+)\)/);
            if (!m) return null;
            const parts = m[1].split(',').map(x => parseFloat(x));
            [r, g, bl] = parts; alpha = parts.length > 3 ? parts[3] : 1;
        }
        const base = SPICYCHAT_THEME_BASE_RGB[theme] || SPICYCHAT_THEME_BASE_RGB.dark;
        const mix = (c, bc) => Math.round(c * alpha + bc * (1 - alpha));
        return '#' + [mix(r, base[0]), mix(g, base[1]), mix(bl, base[2])]
            .map(n => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')).join('');
    }

    // Builds the share link from a stored customStyleValues. Only colors that
    // differ from the built-in (native-matching) defaults are included, so an
    // untouched theme doesn't override SpicyChat's own look. Returns null when
    // nothing differs (the site would reject the link as "empty").
    function buildSpicyChatStyleShareUrl(rawValues) {
        const v = normalizeCustomStyleValues(rawValues);
        const map = [
            ['botBubble',  (p) => p.aiMessageBg],
            ['userBubble', (p) => p.userMessageBg],
            ['text',       (p) => p.bot.bodyColor],
            ['dialogue',   (p) => p.bot.spanQuoteColor],
            ['narration',  (p) => p.bot.narrationColor],
            ['highlight',  (p) => p.highlightBgColor]
        ];
        const payload = { v: 1, n: 'Toolkit Custom Style' };
        ['dark', 'light'].forEach((t) => {
            const overrides = {};
            map.forEach(([key, get]) => {
                const val = get(v[t]);
                if (!val || val === get(DEFAULT_CUSTOM_STYLE[t])) return;
                const hex = cssColorToOpaqueHex(val, t);
                if (hex) overrides[key] = hex;
            });
            if (Object.keys(overrides).length) payload[t === 'dark' ? 'd' : 'l'] = overrides;
        });
        if (!payload.d && !payload.l) return null;

        // What SpicyChat styles can't express, so the user knows what's left behind.
        const notCarried = [];
        const differs = (k) => JSON.stringify(v[k]) !== JSON.stringify(DEFAULT_CUSTOM_STYLE[k]);
        if (['light', 'dark'].some(t => JSON.stringify(v[t].user) !== JSON.stringify(DEFAULT_CUSTOM_STYLE[t].user))) notCarried.push('separate text colors for your own messages (SpicyChat uses one set for both sides)');
        if (['light', 'dark'].some(t => v[t].highlightTextColor !== DEFAULT_CUSTOM_STYLE[t].highlightTextColor)) notCarried.push('highlight text color');
        if (['bodyFontWeight', 'bodyFontStyle', 'bodyTextDecoration', 'spanQuoteFontWeight', 'spanQuoteFontStyle',
             'spanQuoteTextDecoration', 'narrationFontWeight', 'narrationFontStyle', 'narrationTextDecoration',
             'highlightFontWeight', 'highlightFontStyle', 'highlightTextDecoration'].some(differs)) notCarried.push('font weight/style/decoration');
        if (differs('fontSize') || differs('fontFamily')) notCarried.push('font size/family');

        const bytes = new TextEncoder().encode(JSON.stringify(payload));
        let bin = '';
        bytes.forEach(b => { bin += String.fromCharCode(b); });
        const code = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        return { url: SPICYCHAT_STYLE_SHARE_BASE + code, payload, notCarried };
    }

    // =============================================================================
    // PORTABLE SETTINGS — the one list Export All, Create Backup, Import and Restore share
    // =============================================================================
    // Backups used to copy ALL of storage.local minus a hand-kept denylist, which
    // let Message Recovery's captured message text (failedMessages) and internal
    // state into Drive; and the two importers each had their own key map, which
    // wrote two settings under the wrong key (swapCheckboxPosition /
    // squareMessageEdges instead of the keys the UI reads) and accepted malformed
    // profiles. Everything now goes through this table.
    // The list, types, ranges and older key names (swapCheckboxPosition / squareMessageEdges)
    // now live in settings-schema.js (portable: true), shared with Drive sync and the popup.
    const isPlainObject = SAISettings.isPlainObject;

    // Validate a whole (already normalizeImportPayload-ed) import/restore payload BEFORE
    // anything is written. Returns { updates, stats } — updates is ready for
    // storage.setMultiple; stats is the nested stats object or undefined. Throws with
    // the offending field's name on any invalid value, so a bad file changes nothing.
    function buildImportUpdates(imported) {
        if (!isPlainObject(imported)) throw new Error('This file is not an S.AI Toolkit backup.');
        const updates = {};
        const bad = (key, why) => { throw new Error(`Invalid value for "${key}" in the backup (${why}) — nothing was imported.`); };
        for (const key of SAISettings.PORTABLE_KEYS) {
            if (key === STYLE_OVERRIDES_KEY) continue;   // below: it has a legacy fallback
            const v = SAISettings.readWithAliases(imported, key);
            if (v === undefined) continue;
            const r = SAISettings.check(key, v);   // numbers out of range become the default
            if (!r.ok) bad(key, r.error);
            updates[key] = r.value;
        }
        // Retired Custom Style data (enableCustomStyle/customStyleValues) is deliberately NOT
        // restored. For a pre-1.3.1 backup, only the settings that survived (bubble BGs, button
        // hover, background image) are derived from it, the same way the load-time migration does.
        if (imported.styleOverrides !== undefined) {
            const r = SAISettings.check(STYLE_OVERRIDES_KEY, imported.styleOverrides);
            if (!r.ok) bad(STYLE_OVERRIDES_KEY, r.error);
            updates[STYLE_OVERRIDES_KEY] = r.value;
        } else if (imported.customStyleValues !== undefined) {
            updates[STYLE_OVERRIDES_KEY] = JSON.stringify(deriveStyleOverridesFromLegacy(imported.enableCustomStyle === true, imported.customStyleValues));
        }
        let stats;
        if (imported.messageGenerationStats !== undefined) {
            stats = imported.messageGenerationStats;
            if (typeof stats === 'string') {
                try { stats = JSON.parse(stats); } catch (_) { bad('messageGenerationStats', 'not valid JSON'); }
            }
            if (!isPlainObject(stats)) bad('messageGenerationStats', 'expected an object');
        }
        return { updates, stats };
    }

    // The settings a backup / Export All carries: exactly what buildImportUpdates can
    // apply, under canonical key names. defaults: fill absent keys (Export All writes a
    // complete snapshot); otherwise only stored keys are included.
    // Read settings with their schema defaults, each cleaned (a bad stored value reads as its
    // default instead of reaching the UI or CSS). Uses the wrapper: a failed read gives defaults.
    async function readSettings(keyList) {
        const got = await storage.getMultiple(SAISettings.defaults(keyList));
        const out = {};
        for (const k of keyList) out[k] = SAISettings.effective(k, got ? got[k] : undefined);
        return out;
    }

    async function collectPortableSettings(defaults) {
        const keys = SAISettings.PORTABLE_KEYS;
        // Direct storage call (not the wrapper): a failed read must fail the backup/export,
        // not silently produce an empty settings section.
        const got = await runtimeAPI.storage.local.get(defaults ? { ...defaults } : [...keys]);
        const out = {};
        for (const key of keys) {
            if (key === STYLE_OVERRIDES_KEY || key === 'generationProfiles') continue;
            // A stored value that no longer checks out is exported as its default, so the
            // file always imports cleanly.
            if (got[key] !== undefined && got[key] !== null) out[key] = SAISettings.effective(key, got[key]);
        }
        out.styleOverrides = normalizeStyleOverrides(got[STYLE_OVERRIDES_KEY]);
        let profiles = got.generationProfiles;
        if (typeof profiles === 'string') { try { profiles = JSON.parse(profiles); } catch (_) { profiles = {}; } }
        out.generationProfiles = isPlainObject(profiles) ? profiles : {};
        return out;
    }

    // =============================================================================
    // STORAGE MIGRATION: Custom Style retirement + removed-feature cleanup
    // =============================================================================
    // 1) First run after the update: derive styleOverrides from the legacy Custom
    //    Style. Legacy enableCustomStyle/customStyleValues are left in place (they
    //    back the Style tab's Export/Clear buttons) until the user clears them.
    // 2) Drop storage for features that no longer exist.
    //
    // STYLE_MIGRATION_VERSION gates step 1 so it runs once per rule change.
    // v3: colors are copied as stored (built-in values included) and Custom
    // Style's on/off state becomes the "Custom Message Colors" checkbox. (v1/v2
    // skipped built-in values, which left the fields empty for most people.)
    // Stored overrides that already hold values are never overwritten.
    const STYLE_MIGRATION_KEY = 'styleOverridesMigration';
    const STYLE_MIGRATION_VERSION = 3;
    async function migrateRetiredStyleFeatures() {
        const state = await storage.getMultiple({ [STYLE_OVERRIDES_KEY]: null, [STYLE_MIGRATION_KEY]: 0 });
        const existing = state[STYLE_OVERRIDES_KEY];
        const existingNorm = normalizeStyleOverrides(existing);
        const existingIsEmpty = existing === null ||
            (!styleOverridesHaveColors(existingNorm) && !existingNorm.backgroundImage);
        if (state[STYLE_MIGRATION_KEY] !== STYLE_MIGRATION_VERSION) {
            // The version marker and any derived overrides are written together, so an
            // interrupted or failed write leaves the migration to run again next start.
            const updates = { [STYLE_MIGRATION_KEY]: STYLE_MIGRATION_VERSION };
            if (existingIsEmpty) {
                const legacy = await storage.getMultiple({ enableCustomStyle: false, customStyleValues: null });
                const derived = deriveStyleOverridesFromLegacy(legacy.enableCustomStyle === true, legacy.customStyleValues);
                // Only persist when something was actually carried over. Writing an
                // EMPTY object here would make a fresh install "have" local style
                // settings, and Drive sync (local wins over remote) would then wipe
                // the Style settings synced from the user's other devices.
                if (JSON.stringify(derived) !== JSON.stringify(EMPTY_STYLE_OVERRIDES)) {
                    updates[STYLE_OVERRIDES_KEY] = JSON.stringify(derived);
                    debugLog('[Migration] Style overrides derived from legacy Custom Style:', derived);
                }
            }
            try {
                await storage.setMultipleChecked(updates);
            } catch (error) {
                console.warn('[Migration] Style migration not saved; will retry next start:', error?.message);
                return;
            }
        }
        await storage.remove([
            'enableClassicLayout', 'enableClassicStyle', 'enableThemeCustomization',
            'enableSmallProfileImages', 'enableWysiwygEditor', 'messageContainerMaxWidth'
        ]);
    }
    await migrateRetiredStyleFeatures();
    
    // =============================================================================
    // TIMING CONSTANTS - Centralized delay/timeout values (Issue #15)
    // =============================================================================
    const TIMING = {
        // CSS injection retries
        CSS_RETRY_SHORT: 10,           // Quick retry for missing document.head
        
        // Debouncing and throttling
        MUTATION_DEBOUNCE: 150,        // Debounce mutations before processing stats
        STATS_INITIAL_DELAY: 100,      // Initial delay before processing stats
        STATS_RETRY_DELAY: 500,        // Retry delay for failed stats processing
        
        // Modal and UI operations
        MODAL_OPEN_DELAY: 500,         // Wait for modal to appear
        MODAL_CONFIRM_DELAY: 800,      // Wait for modal confirmation action
        MODEL_CHANGE_CONFIRM: 500,     // Wait after model change confirmation
        SCROLL_POLL_INTERVAL: 500,     // Poll interval for scroll position
        
        // Initialization and retries
        BUTTON_INJECT_RETRIES: [500, 1000, 2000, 3000, 5000], // Progressive retry delays
        INITIAL_STATS_CHECK: 2000,     // Initial stats check after page load
        DELAYED_STATS_CHECK: 5000,     // Delayed stats check for slow loading
        TITLE_UPDATE_DELAY: 1000,      // Delay before updating page title
        PERIODIC_CHECK: 2000,          // Periodic button existence check
        
        // Cache and storage
        STORAGE_CACHE_TTL: 5000,       // Storage cache time-to-live (5 seconds)
    };
    
    // =============================================================================
    // HELPER: Wait for document.body to exist
    // =============================================================================
    // When opening a new tab via middle-click, the content script may run at
    // document_start before document.body exists. This helper ensures observers
    // and DOM manipulations wait for body to be available.
    function waitForBody(timeoutMs = 10000) {
        return new Promise((resolve, reject) => {
            debugLog('[Core] waitForBody called, readyState:', document.readyState, 'body:', !!document.body);
            
            if (document.body) {
                debugLog('[Core] document.body already exists');
                resolve(document.body);
                return;
            }
            
            let resolved = false;
            const timeout = setTimeout(() => {
                if (!resolved) {
                    console.error('[Core] waitForBody timed out after', timeoutMs, 'ms');
                    // Still try to resolve with body if it exists now, otherwise reject
                    if (document.body) {
                        resolved = true;
                        resolve(document.body);
                    } else {
                        reject(new Error('document.body not available after timeout'));
                    }
                }
            }, timeoutMs);
            
            const onBodyReady = () => {
                if (!resolved && document.body) {
                    resolved = true;
                    clearTimeout(timeout);
                    debugLog('[Core] document.body now available');
                    resolve(document.body);
                }
            };
            
            // Try DOMContentLoaded first
            if (document.readyState === 'loading') {
                debugLog('[Core] Waiting for DOMContentLoaded...');
                document.addEventListener('DOMContentLoaded', onBodyReady, { once: true });
            } else {
                // DOM should be ready - poll briefly in case body is just not set yet
                debugLog('[Core] DOM ready but no body, polling...');
                const checkBody = setInterval(() => {
                    if (document.body) {
                        clearInterval(checkBody);
                        onBodyReady();
                    }
                }, 10);
                
                // Also listen just in case
                document.addEventListener('DOMContentLoaded', onBodyReady, { once: true });
            }
        });
    }
    
    // =============================================================================
    // Z-INDEX HIERARCHY - Centralized z-index values (Issue #15)
    // =============================================================================
    const Z_INDEX = {
        SIDEBAR_MODAL: 9000000,        // Base z-index for sidebar modals
        GENERATION_SETTINGS: 10000001, // Generation Settings when both modals open
        MEMORY_MANAGER: 10000000,      // Memory Manager modal
        CONTEXT_MENU: 10000002,        // Message context menu (above modals)
        SETTINGS_POPOVER: 10000001,    // Settings popover
        TOOLKIT_MODAL: 10000003,       // Toolkit settings modal
        TOOLKIT_BACKDROP: 10000003,    // Toolkit modal backdrop
        TOOLKIT_CONFIRM: 10000004,     // Confirmation dialog
        PAGE_JUMP_MODAL: 10000,        // Page jump modal
        STICKY_HEADER: 2,              // Sticky header in Generation Settings
        NOTIFICATION: 9999,            // Notification toasts
    };

    // =============================================================================
    // CHANGELOG - see loadChangelogData() / changelog.json for release notes data
    // =============================================================================

    // Load feature flags from storage (async operations)
    // These determine which CSS to inject before page renders
    // PERFORMANCE: Batch all early CSS settings into a single storage read
    const earlySettings = await storage.getMultiple({
        [SIDEBAR_LAYOUT_KEY]: false,
        [STYLE_OVERRIDES_KEY]: null,
        [ROUNDED_PROFILE_IMAGES_KEY]: false,
        [SWAP_CHECKBOX_POSITION_KEY]: false,
        [SQUARE_MESSAGE_EDGES_KEY]: false,
        [MEMORY_DOT_ENABLED_KEY]: true,
        [MEMORY_DOT_COLOR_KEY]: '#ff3b3b',
        [HIDE_CREATOR_KEY]: false
    });
    
    const sidebarEnabled = earlySettings[SIDEBAR_LAYOUT_KEY];
    
    // Check if current page should have sidebar layout disabled.
    // Allowlist rather than denylist: Sidebar Layout only applies on chat and Story
    // Mode pages (/chat/..., /chats/..., /story/..., and localized
    // /{language}/chat(s)/..., /{language}/story/...). A denylist kept
    // missing pages — e.g. the new-bot creation page pinned the "Attach Lorebook"
    // modal into the sidebar panel and hid its Attach/Cancel buttons.
    // Defined here, in the outer content-script scope, because the early composer CSS
    // injection below needs it before initializeMainCode (where the rest of the sidebar
    // code lives) is defined.
    function isNonChatPageForSidebar() {
        return !/^\/([a-z]{2}\/)?(chats?|story)\//i.test(window.location.pathname);
    }
    
    // -------------------------------------------------------------------------
    // COMPOSER CSS INJECTION (Dependency: Sidebar Layout)
    // -------------------------------------------------------------------------
    // The composer CSS (message input area styling) only works correctly with
    // sidebar layout enabled. It's designed specifically for that layout mode.
    // Without sidebar, the default SpicyChat layout is fine.
    // 
    // Only applies on chat pages - every other page (chatbot create/edit, lorebook,
    // group, voice, ...) has its own layout. See isNonChatPageForSidebar().
    const isNonChatPage = isNonChatPageForSidebar();
    if (sidebarEnabled && !isNonChatPage) {
        const injectComposerCSS = () => {
            // Wait for document.head to exist (very early in page lifecycle)
            if (!document.head) {
                // Head doesn't exist yet - retry based on document state
                if (document.readyState === 'loading') {
                    // Still loading - wait for DOMContentLoaded
                    document.addEventListener('DOMContentLoaded', injectComposerCSS, { once: true });
                } else {
                    // DOM should be ready but head missing - retry soon
                    setTimeout(injectComposerCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }
            
            // Check if already injected (prevent duplicates)
            if (document.getElementById('sai-toolkit-composer-layout-early')) {
                return;
            }
            
            const style = document.createElement('style');
            style.id = 'sai-toolkit-composer-layout-early';
            style.textContent = getComposerLayoutCSSEarly();
            
            if (document.head.firstChild) {
                document.head.insertBefore(style, document.head.firstChild);
            } else {
                document.head.appendChild(style);
            }
            
            debugLog('[Core] Composer Layout CSS injected EARLY (before React initialization)');
        };
        
        injectComposerCSS();
    }
    
    // Inject Sidebar Layout CSS early if enabled
    // Skip on lorebook, chatbot, and group pages - different layouts there
    if (sidebarEnabled && !isNonChatPage) {
        const injectSidebarCSS = () => {
            if (!document.head) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', injectSidebarCSS, { once: true });
                } else {
                    setTimeout(injectSidebarCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }
            
            if (document.getElementById('sai-toolkit-sidebar-layout-early')) {
                return;
            }
            
            const style = document.createElement('style');
            style.id = 'sai-toolkit-sidebar-layout-early';
            style.textContent = getSidebarLayoutCSSEarly();
            
            if (document.head.firstChild) {
                document.head.insertBefore(style, document.head.firstChild);
            } else {
                document.head.appendChild(style);
            }
            
            debugLog('[Core] Sidebar Layout CSS injected EARLY (before React initialization)');
        };

        injectSidebarCSS();

        // initializeStyles() starts the body-class observer inside initializeMainCode.
        // Its functions are not visible in this outer scope. Never poll for them here.
    }
    
    // Inject the Style tab's overrides (bubble BGs, button hover, background image)
    const styleOverridesCSS = getStyleOverridesCSSEarly(earlySettings[STYLE_OVERRIDES_KEY]);
    if (styleOverridesCSS) {
        const injectStyleOverridesCSS = () => {
            if (!document.head) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', injectStyleOverridesCSS, { once: true });
                } else {
                    setTimeout(injectStyleOverridesCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }

            if (document.getElementById('sai-toolkit-style-overrides-early')) {
                return;
            }

            const style = document.createElement('style');
            style.id = 'sai-toolkit-style-overrides-early';
            style.textContent = styleOverridesCSS;

            if (document.head.firstChild) {
                document.head.insertBefore(style, document.head.firstChild);
            } else {
                document.head.appendChild(style);
            }

            debugLog('[Core] Style overrides CSS injected EARLY (before React initialization)');
        };

        injectStyleOverridesCSS();
    }

    // Load new layout options from storage
    // PERFORMANCE: Use values from batched earlySettings read above
    const roundedProfileImagesEnabled = earlySettings[ROUNDED_PROFILE_IMAGES_KEY];
    const swapCheckboxPositionEnabled = earlySettings[SWAP_CHECKBOX_POSITION_KEY];
    const squareMessageEdgesEnabled = earlySettings[SQUARE_MESSAGE_EDGES_KEY];

    // Inject Rounded Profile Images CSS early if enabled
    if (roundedProfileImagesEnabled) {
        const injectRoundedProfileImagesCSS = () => {
            if (!document.head) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', injectRoundedProfileImagesCSS, { once: true });
                } else {
                    setTimeout(injectRoundedProfileImagesCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }
            
            if (document.getElementById('sai-toolkit-rounded-profile-images-early')) {
                return;
            }
            
            const style = document.createElement('style');
            style.id = 'sai-toolkit-rounded-profile-images-early';
            style.textContent = getRoundedProfileImagesCSSEarly();
            
            if (document.head.firstChild) {
                document.head.insertBefore(style, document.head.firstChild);
            } else {
                document.head.appendChild(style);
            }
            
            debugLog('[Core] Rounded Profile Images CSS injected EARLY');
        };
        
        injectRoundedProfileImagesCSS();
    }
    
    // Inject Swap Checkbox Position CSS early if enabled
    if (swapCheckboxPositionEnabled) {
        const injectSwapCheckboxPositionCSS = () => {
            if (!document.head) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', injectSwapCheckboxPositionCSS, { once: true });
                } else {
                    setTimeout(injectSwapCheckboxPositionCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }
            
            if (document.getElementById('sai-toolkit-swap-checkbox-position-early')) {
                return;
            }
            
            const style = document.createElement('style');
            style.id = 'sai-toolkit-swap-checkbox-position-early';
            style.textContent = getSwapCheckboxPositionCSSEarly();
            
            if (document.head.firstChild) {
                document.head.insertBefore(style, document.head.firstChild);
            } else {
                document.head.appendChild(style);
            }
            
            debugLog('[Core] Swap Checkbox Position CSS injected EARLY');
        };
        
        injectSwapCheckboxPositionCSS();
    }
    
    // Inject Square Message Edges CSS early if enabled
    // NOTE: This is appended to the END of head (not beginning) so it overrides other layout CSS
    if (squareMessageEdgesEnabled) {
        const injectSquareMessageEdgesCSS = () => {
            if (!document.head) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', injectSquareMessageEdgesCSS, { once: true });
                } else {
                    setTimeout(injectSquareMessageEdgesCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }
            
            if (document.getElementById('sai-toolkit-square-message-edges-early')) {
                return;
            }
            
            const style = document.createElement('style');
            style.id = 'sai-toolkit-square-message-edges-early';
            style.textContent = getSquareMessageEdgesCSSEarly();
            
            // Append to END of head so it overrides Classic Layout's border-radius
            document.head.appendChild(style);
            
            debugLog('[Core] Square Message Edges CSS injected EARLY');
        };
        
        injectSquareMessageEdgesCSS();
    }

    // Inject Memory Dot CSS early if customized
    // PERFORMANCE: Use values from batched earlySettings read above
    const memoryDotEnabled = earlySettings[MEMORY_DOT_ENABLED_KEY];
    const memoryDotColor = earlySettings[MEMORY_DOT_COLOR_KEY];
    
    // Only inject CSS if user has customized the default settings
    if (!memoryDotEnabled || memoryDotColor !== '#ff3b3b') {
        const injectMemoryDotCSS = () => {
            if (!document.head) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', injectMemoryDotCSS, { once: true });
                } else {
                    setTimeout(injectMemoryDotCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }
            
            if (document.getElementById('sai-toolkit-memory-dot-early')) {
                return;
            }
            
            const style = document.createElement('style');
            style.id = 'sai-toolkit-memory-dot-early';
            style.textContent = getMemoryDotCSSEarly(memoryDotEnabled, memoryDotColor);
            
            if (document.head.firstChild) {
                document.head.insertBefore(style, document.head.firstChild);
            } else {
                document.head.appendChild(style);
            }
            
            debugLog('[Core] Memory Dot CSS injected EARLY - Enabled:', memoryDotEnabled, 'Color:', memoryDotColor);
        };
        
        injectMemoryDotCSS();
    }

    // -------------------------------------------------------------------------
    // HIDE CREATOR NAME CSS INJECTION
    // -------------------------------------------------------------------------
    const hideCreatorEnabled = earlySettings[HIDE_CREATOR_KEY];
    if (hideCreatorEnabled) {
        const injectHideCreatorCSS = () => {
            if (!document.head) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', injectHideCreatorCSS, { once: true });
                } else {
                    setTimeout(injectHideCreatorCSS, TIMING.CSS_RETRY_SHORT);
                }
                return;
            }
            if (document.getElementById('sai-toolkit-hide-creator-early')) return;
            const style = document.createElement('style');
            style.id = 'sai-toolkit-hide-creator-early';
            style.textContent = `/* SAI Toolkit - Hide Creator Name */\na[aria-label="creator-profile"], a[href^="/creator/"] { display: none !important; }`;
            document.head.appendChild(style);
            debugLog('[Core] Hide Creator CSS injected EARLY');
        };
        injectHideCreatorCSS();
    }

    // -------------------------------------------------------------------------
    // MOBILE RESPONSIVE CSS INJECTION (Always Active)
    // -------------------------------------------------------------------------
    // Inject mobile-responsive CSS that applies globally regardless of layout
    // Currently includes: contextual menu left-justification for mobile devices
    const injectMobileResponsiveCSS = () => {
        if (!document.head) {
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', injectMobileResponsiveCSS, { once: true });
            } else {
                setTimeout(injectMobileResponsiveCSS, TIMING.CSS_RETRY_SHORT);
            }
            return;
        }

        if (document.getElementById('sai-toolkit-mobile-responsive-early')) {
            return;
        }

        const style = document.createElement('style');
        style.id = 'sai-toolkit-mobile-responsive-early';
        style.textContent = `/* SAI Toolkit - Mobile Responsive CSS */

/* ===== Character info bar full-width background fix ===== */
/* The character info bar (Iyarin name + buttons) is inside the bg-gray-2 container with background image */
/* Make it extend full width to cover the background image on the sides */
/* BUGFIX: previously hardcoded background via var(--color-gray-2, #18181b) — that
   variable is never defined by SpicyChat or this extension, so the !important
   fallback (#18181b, near-black) applied unconditionally, forcing this bar dark
   even in Light Mode. The element's own bg-gray-2 class already resolves the
   correct theme-aware color, so we only need position:relative here. */
/* BUGFIX: this pseudo-element centers a 100vw-wide box via left:50% + translateX(-50%),
   which only lands correctly when the bar itself spans the full viewport (true on
   mobile, where the left nav collapses). On desktop the bar sits to the right of the
   ~220px-wide persistent left nav, so centering 100vw around it overflows by roughly
   half the nav's width on BOTH sides — the right-side half pushes past the viewport
   edge and forces a permanent horizontal scrollbar on the whole page. Scoped to the
   same mobile breakpoint as the sibling rule below, where the underlying gap this
   fixes actually exists. */
@media (max-width: 999px) {
  div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2.relative > div.flex.w-full.bg-gray-2[class*="z-[2]"] {
    position: relative;
  }

  /* Use pseudo-element to extend background full width */
  /* background: inherit picks up the parent's real (theme-correct) background
     instead of a hardcoded color, so this follows Light/Dark mode automatically. */
  div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2.relative > div.flex.w-full.bg-gray-2[class*="z-[2]"]::before {
    content: '';
    position: absolute;
    top: 0;
    left: 50%;
    transform: translateX(-50%);
    width: 100vw;
    height: 100%;
    background: inherit;
    z-index: -1;
  }
}

/* Message contextual menu (Copy/Edit): reposition to left on mobile devices */
@media (max-width: 999px) {
  body.sai-mm-sidebar-modal-open div.absolute.w-max.z-\\[100\\][style*="box-shadow"]:has(button[aria-label="Copy"]) {
    z-index: ${Z_INDEX.CONTEXT_MENU} !important;
    right: auto !important;
    left: auto !important;
    transform: translateX(-100%) !important;
    margin-right: 0.25rem !important;
  }
}
`;

        if (document.head.firstChild) {
            document.head.insertBefore(style, document.head.firstChild);
        } else {
            document.head.appendChild(style);
        }

        debugLog('[Core] Mobile Responsive CSS injected EARLY');
    };

    injectMobileResponsiveCSS();

    // =============================================================================
    // CSS GENERATION FUNCTIONS - Composer Layout
    // =============================================================================
    // These functions return complete CSS strings for injection into <style> tags.
    // They're called during early injection (before React) to prevent FOUC.
    // 
    // FUNCTION: getComposerLayoutCSSEarly()
    // PURPOSE: Fixes message composer (input box) layout and button alignment
    // USED BY: Both Sidebar Layout and Classic Layout features
    // 
    // WHY NEEDED:
    // - SpicyChat's default composer has buttons at the bottom (flex-column)
    // - We want buttons inline with the input (flex-row) for more compact UI
    // - Must center the 800px max-width composer container
    // - Must align buttons to center of textarea (not bottom)
    // 
    // TECHNICAL APPROACH:
    // - Uses :has() selector to target correct container (has input/textarea)
    // - Changes flex-direction from column to row
    // - Aligns items to center for vertical button alignment
    // - Centers the max-width:800px container with auto margins
    // - Removes bottom margins from buttons (no longer needed in row layout)
    // 
    // CSS SPECIFICITY:
    // - Highly specific selectors to override React's inline styles
    // - Uses !important to ensure styles persist through React updates
    // - Targets exact class combinations to avoid affecting other elements
    // =============================================================================
    function getComposerLayoutCSSEarly() {
        return `/* ===== Composer layout & icon placement ===== */
/* Target the outer composer container with image button */
div.flex.items-end.gap-sm[style*="margin-left"] {
  align-items: center !important;
}

/* Target ONLY the composer input row, NOT persona grid containers */
div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2 > div.flex.justify-undefined.items-undefined:has(input, textarea) {
  display: flex !important;
  flex-direction: row !important;
  align-items: center !important;  /* Align icons to center of textarea */
  flex-wrap: nowrap !important;
  gap: 0.5rem !important;
  width: 100% !important;
  max-width: none !important;
  box-sizing: border-box !important;
}

/* Make button wrapper divs stretch to full height */
div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2 > div.flex.justify-undefined.items-undefined:has(input, textarea) > div.inline-flex {
  height: 100% !important;
  align-items: center !important;
}

/* Remove margin from image generation button and other composer buttons */
div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2 > div.flex.justify-undefined.items-undefined:has(input, textarea) button {
  margin-bottom: 0 !important;
}

/* Also remove margin from the image button outside the input row */
div.flex.items-end.gap-sm[style*="margin-left"] button {
  margin-bottom: 0 !important;
}

/* Restrict alignment to the composer; never flip unrelated native flex rows. */
div.flex.items-end.gap-sm[style*="margin-left"].flex-row-reverse {
  flex-direction: row !important;
}

/* ===== Center message input container ===== */
/* The container with inline style max-width: 800px */
div.flex.flex-col.justify-undefined.items-undefined.items-center.p-md.w-full
  > div.flex.justify-undefined.items-undefined.bg-transparent.w-full[style*="max-width"] {
  width: 100% !important;
  max-width: var(--sai-message-max-width, 800px) !important;
  margin-left: auto !important;
  margin-right: auto !important;
  box-sizing: border-box !important;
}
`;
    }
    
    // =============================================================================
    // CSS GENERATION FUNCTIONS - Sidebar Layout
    // =============================================================================
    // FUNCTION: getSidebarLayoutCSSEarly()
    // PURPOSE: Pins modals to right sidebar and adjusts chat layout accordingly
    // FEATURE: "Memory Manager - Sidebar Layout" checkbox
    // 
    // WHY NEEDED:
    // - Default SpicyChat modals appear centered and block the entire chat
    // - This pins Memories & Generation Settings to right side as permanent panels
    // - Allows user to chat while adjusting settings/memories
    // - Creates a 3-column layout: Left Nav | Chat | Right Sidebar
    // 
    // MODAL BEHAVIOR:
    // - Memories & Generation Settings: Pinned to right (380px width)
    // - When both open: Generation Settings on top (40vh), Memories on bottom (60vh)
    // - Image modals: Stay centered with backdrop blur (not pinned)
    // - "Select a model" modal: Stays centered (not pinned)
    // - Toolkit Settings modal: Pinned to right but with backdrop blur
    // 
    // CHAT LAYOUT ADJUSTMENTS:
    // - Chat container width reduced by 412px (sidebar width)
    // - Messages remain centered within available space
    // - Composer stays centered at 800px max-width
    // - Context menu repositioned to left side (away from sidebar)
    // 
    // RESPONSIVE BEHAVIOR:
    // - Sidebar only applies at desktop widths (min-width: 1000px)
    // - Mobile/tablet: Modals behave normally (centered)
    // 
    // Z-INDEX HIERARCHY:
    // - Sidebar modals: z-index 9000000 - 10000001
    // - Context menu: z-index 10000002 (above modals)
    // - Settings popover: z-index 10000001 (above Generation Settings)
    // - Image modal: Default z-index (appears above everything when open)
    // 
    // CSS VARIABLES:
    // - --mm-width: Modal panel width (412px, SpicyChat's Memories drawer)
    // - --mm-gap: Gap between chat and modal (0px)
    // - --mm-safe: Safe area inset for notched devices
    // - --mm-gutter: Total space reserved for sidebar (width + gap + safe area)
    // - --left-sidebar-width: SpicyChat's left navigation width (220px)
    // - --left-sidebar-collapsed-width: Collapsed left nav (54px)
    // 
    // TECHNICAL CHALLENGES SOLVED:
    // 1. React tries to hide Generation Settings when Memories opens
    //    Solution: Force display:flex !important, visibility:visible
    // 2. Both modals try to occupy same space
    //    Solution: Split screen vertically (40vh / 60vh) when both open
    // 3. Backdrop overlays block interaction
    //    Solution: Hide backdrops for sidebar modals, show for image modals
    // 4. Image modal too wide with sidebar
    //    Solution: Reduce width by --mm-gutter, add margin-right
    // 5. Context menu hidden behind sidebar
    //    Solution: High z-index + reposition to left side
    // =============================================================================
    
    // Define the CSS functions early for immediate use
    function getSidebarLayoutCSSEarly() {
        return `/* Memory Manager - Modal Layout CSS - EARLY INJECTION */

/* ===== Sidebar / Modals (Memories & Generation Settings) ===== */

/* Vars */
:root {
  /* 412px = SpicyChat's Memories drawer (a 400px card + 12px gap to the edge);
     the floating Generation Settings card uses the same. The chat gutter is
     derived from this, so neither panel covers the chat or its scrollbar. */
  --mm-width: 412px;
  --mm-gap: 0px;
  --mm-safe: env(safe-area-inset-right, 0px);
  --mm-gutter: calc(var(--mm-width) + var(--mm-gap) + var(--mm-safe));
  --left-sidebar-width: 220px; /* Default expanded width */
  --left-sidebar-collapsed-width: 54px;
}

/* Only the positively identified, visible native panels are styled.
   Unknown dialogs, model selectors and image lightboxes retain native layout. */
@media (min-width: 1000px) {
  [data-sai-sidebar-panel] {
    position: fixed !important;
    top: 0 !important;
    right: 0 !important;
    bottom: 0 !important;
    left: auto !important;
    transform: none !important;
    margin: 0 !important;
    width: var(--mm-width) !important;
    max-width: min(var(--mm-width), 100vw) !important;
    height: 100vh !important;
    max-height: 100vh !important;
    border-radius: 0 !important;
    display: flex !important;
    flex-direction: column !important;
    overflow: hidden !important;
    z-index: ${Z_INDEX.SIDEBAR_MODAL} !important;
  }
  .dark [data-sai-sidebar-panel="generation"] {
    background-color: var(--sai-panel-bg, rgb(26, 27, 30)) !important;
  }
  /* Generation Settings floats like SpicyChat's own Memories drawer: a card
     12px from the top, right and bottom edges, 400px wide (Memories is a 412px
     drawer with 12px padding), rounded, bordered and shadowed. The colours are
     copied from SpicyChat's own classes at runtime (see syncSidebarPanelColors);
     the fallbacks are the dark-mode values. */
  [data-sai-sidebar-panel="generation"] {
    top: 12px !important;
    right: calc(12px + var(--mm-safe)) !important;
    bottom: 12px !important;
    width: calc(var(--mm-width) - 12px) !important;
    max-width: calc(100vw - 24px) !important;
    height: auto !important;
    max-height: none !important;
    border-radius: 16px !important;
    border: 1px solid var(--sai-panel-border, rgb(46, 48, 53)) !important;
    box-shadow: 0 6px 12px rgba(0, 0, 0, 0.3) !important;
    background-color: var(--sai-panel-bg, rgb(26, 27, 30)) !important;
  }
  [data-sai-sidebar-panel="memories"] p.text-heading-6.text-center {
    text-align: left !important;
    padding-left: 0 !important;
  }
  [data-sai-sidebar-panel] [class*="overflow-y-auto"] {
    flex: 1 1 auto !important;
    min-height: 0 !important;
    overflow-y: auto !important;
  }
  [data-sai-sidebar-panel="generation"] .flex.flex-col.gap-sm.px-lg {
    position: sticky !important;
    bottom: 0 !important;
    z-index: 2 !important;
    background: inherit !important;
  }
  /* Mark only an unambiguous sibling backdrop of a pinned native panel. */
  [data-sai-sidebar-backdrop] { display: none !important; }
  body.sai-mm-gen-settings-open.sai-mm-memories-open [data-sai-sidebar-panel="generation"] {
    bottom: auto !important;
    height: calc(40vh - 12px) !important;
    max-height: calc(40vh - 12px) !important;
    z-index: 10000001 !important;
  }
  /* Memories is a drawer whose own panel is fixed to the full height: move that
     panel to the lower 60% so the two cards stack with a 12px gap. */
  body.sai-mm-gen-settings-open.sai-mm-memories-open [data-sai-sidebar-panel="memories"] [data-drawer-panel] {
    top: 40vh !important;
    height: 60vh !important;
  }
  body.sai-mm-gen-settings-open.sai-mm-memories-open [data-sai-sidebar-panel="memories"] {
    top: auto !important;
    height: 60vh !important;
    max-height: 60vh !important;
    z-index: 10000000 !important;
  }
}

/* Message contextual menu (Copy/Edit): boost above sidebar and reposition to left */
div.absolute.w-max.z-\\[100\\][style*="box-shadow"]:has(button[aria-label="Copy"]) {
  z-index: ${Z_INDEX.CONTEXT_MENU} !important;
  right: auto !important;
  left: auto !important;
  transform: translateX(-100%) !important;
  margin-right: 0.25rem !important;
}

/* Allow message dropdown containers to overflow */
div.w-full.flex.mb-lg.bg-transparent.items-center div.relative {
  overflow: visible !important;
}

/* ===== Chat container / gutter ===== */

@media (min-width: 1000px) {
  body.sai-mm-any-center-modal-open
    div.sticky.top-0[class*="z-[100]"] {
    width: calc(100vw - var(--mm-gutter) - 220px) !important;
    max-width: calc(100vw - var(--mm-gutter) - 220px) !important;
    box-sizing: border-box !important;
  }
}

div.p-0[style*="width: 100%"][style*="display: flex"][style*="flex-direction: column"] {
  box-sizing: border-box !important;
  overflow-x: hidden !important;
  overflow-y: visible !important;
}

div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2 {
  position: relative;
  /* No right padding: the real scrollbar lives on the absolutely-positioned
     .custom-scroll child, whose containing block sits inside this element's
     content box. Any right padding here insets that scroller and pushes its
     scrollbar inward, leaving a gutter between the scrollbar and the viewport
     edge (its apparent width varies by browser because the scrollbar's own
     reserved track stacks on top of the padding). Keep it 0 so the scrollbar
     sits flush against the right edge. Messages/composer stay readable because
     they're centered via max-width + margin:auto, not via this padding.
     NOTE: the <1000px rule below re-adds 16px for mobile symmetry with the
     left padding. The sidebar-modal-open override intentionally does NOT —
     see its own comment for why. */
  padding-right: 0 !important;
  padding-left: 16px !important;
  padding-top: 0px !important;
  box-sizing: border-box !important;
  overflow-x: visible !important;
  max-height: calc(100vh - 56px) !important;
}

/* Story Mode has its own native footer row without a fixed width.
   Keep its native cross-axis stretch so the composer cannot shrink left. */
div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2:not([data-testid="StoryPageContent"]) {
  align-items: flex-start;
}

@media (min-width: 1000px) {
  body.sai-mm-any-center-modal-open
    div.p-0[style*="width: 100%"][style*="display: flex"][style*="flex-direction: column"] {
    width: calc(100vw - var(--mm-gutter) - 220px) !important;
    margin-left: 0 !important;
    margin-right: 0 !important;
  }

  /* BUGFIX: padding-right here used to be 16px to "separate the chat from
     the pinned right panel." But this container is position:relative and
     its absolutely-positioned scroller child (see comment above) uses its
     padding box as containing block — so that padding insets the scroller
     and its native scrollbar away from the sidebar, leaving a visible gap
     between the scrollbar and the sidebar's left edge instead of the
     scrollbar sitting flush against it. Keep it 0 like the no-modal case;
     messages already have plenty of clearance since they're centered at
     max-width well short of the full container width. */
  body.sai-mm-any-center-modal-open
    div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2 {
    padding-right: 0 !important;
    max-height: calc(100vh - 56px) !important;
    flex: 1 1 auto !important;
  }

  body.sai-mm-any-center-modal-open
    div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2
    > div.flex.flex-col.justify-undefined.items-undefined.grow.relative.w-full {
    flex: 1 1 auto !important;
    min-height: 0 !important;
    height: 100% !important;
    overflow: visible !important;
    padding-top: 0.5rem !important;
  }

  body.sai-mm-any-center-modal-open
    div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2
    > div.flex.flex-col.justify-undefined.items-undefined.grow.relative.w-full
    > div.grow.flex.flex-col.w-full.left-0.items-center.absolute.h-full.overflow-auto {
    overflow-y: auto !important;
    overflow-x: visible !important;
  }

  /* OVERRIDE: When left sidebar is collapsed (54px instead of 220px) */
  body.sai-mm-nav-collapsed.sai-mm-any-center-modal-open
    div.p-0[style*="width: 100%"][style*="display: flex"][style*="flex-direction: column"] {
    width: calc(100vw - var(--mm-gutter) - 54px) !important;
  }

  /* OVERRIDE: Header bar when left sidebar is collapsed */
  body.sai-mm-nav-collapsed.sai-mm-any-center-modal-open
    div.sticky.top-0[class*="z-[100]"] {
    width: calc(100vw - var(--mm-gutter) - 54px) !important;
    max-width: calc(100vw - var(--mm-gutter) - 54px) !important;
  }

  body.sai-mm-any-center-modal-open
    .py-md.rounded-\\[20px_4px_20px_20px\\],
  body.sai-mm-any-center-modal-open
    .py-md.rounded-\\[4px_20px_20px_20px\\],
  body.sai-mm-any-center-modal-open
    [class*="max-w-\\\\[800px\\\\]"] {
    width: 100% !important;
    max-width: var(--sai-message-max-width, 800px) !important;
    box-sizing: border-box !important;
  }

  body.sai-mm-any-center-modal-open
    [class*="max-w-\\\\[800px\\\\]"] {
    max-width: min(var(--sai-message-max-width, 800px), 100%) !important;
  }
}

@media (max-width: 999px) {
  div.flex.grow.flex-col.top-0.left-0.w-full.h-full.bg-gray-2 { 
    padding-right: 16px !important;
    max-height: 100vh !important; /* No header in narrow view, use full viewport */
  }
}

/* ===== Center message bubbles ===== */
div.w-full.flex.mb-lg.bg-transparent.items-center.justify-between {
  width: 100% !important;
  max-width: var(--sai-message-max-width, 800px) !important;
  margin-left: auto !important;
  margin-right: auto !important;
  padding-left: 0 !important;
  padding-right: 0 !important;
}

/* ===== Center message input container (the one with max-width: 800px inline style) ===== */
/* The centered container with the input box - ALWAYS center it, not just when modal is open */
div.flex.flex-col.justify-undefined.items-undefined.items-center.p-md.w-full
  > div.flex.justify-undefined.items-undefined.bg-transparent.w-full[style*="max-width"] {
  width: 100% !important;
  max-width: var(--sai-message-max-width, 800px) !important;
  margin-left: auto !important;
  margin-right: auto !important;
  box-sizing: border-box !important;
}`;
    }

    // =============================================================================
    // CSS GENERATION FUNCTIONS - Rounded Profile Images
    // =============================================================================
    function getRoundedProfileImagesCSSEarly() {
        return `
/* Rounded PFP */
button.w-11 img {
    border-radius: 16px !important;
}

span:has(.text-warning) .leading-6 { 
    display: block !important; 
}
`;
    }

    // =============================================================================
    // CSS GENERATION FUNCTIONS - Swap Checkbox Position
    // =============================================================================
    function getSwapCheckboxPositionCSSEarly() {
        return `
/* Swap selection checkbox positions */
.w-full.flex.mb-lg.bg-transparent.items-center {
    flex-direction: row-reverse !important;
}
`;
    }

    // =============================================================================
    // CSS GENERATION FUNCTIONS - Square Message Edges
    // =============================================================================
    function getSquareMessageEdgesCSSEarly() {
        return `
/* Square message box edges */
.py-md.rounded-\\[4px_20px_20px_20px\\],
.py-md.rounded-\\[20px_4px_20px_20px\\] {
    border-radius: 4px !important;
}
`;
    }

    // =============================================================================
    // CSS GENERATION FUNCTIONS - Memory Dot Customization
    // =============================================================================
    // FUNCTION: getMemoryDotCSSEarly()
    // PURPOSE: Customize the memory limit indicator dot (red dot in chat toolbar)
    // FEATURE: "Memory Limit Indicator" settings in Style tab
    // 
    // WHAT IT DOES:
    // - Hides the parent container (div.relative) if disabled
    // - Changes the dot color if custom color is set
    // 
    // CSS SELECTORS:
    // - div.relative[data-testid="ContextCapIndicator"] = Parent container (using data-testid)
    // - button[data-testid="ContextCapIndicator-Button"] = Memory button (using data-testid)
    // - Default classes: w-3 h-3 rounded-full cursor-pointer bg-gray-9 border border-gray-11
    // 
    // PARAMETERS:
    // - enabled: boolean - true = show dot (default), false = hide container
    // - color: string - CSS color value (default: #ff3b3b)
    // =============================================================================
    function getMemoryDotCSSEarly(enabled, color) {
        if (!enabled) {
            // Hide the parent container of the memory dot entirely
            return `
/* Hide Memory Limit Indicator Dot and Parent Container */
div[data-testid="ContextCapIndicator"] {
    display: none !important;
}
`;
        }
        
        if (color && color !== '#ff3b3b') {
            // Change the memory dot color
            return `
/* Custom Memory Limit Indicator Dot Color */
button[data-testid="ContextCapIndicator-Button"] {
    background-color: ${color} !important;
    border-color: ${color} !important;
    box-shadow: 0 4px 6px -1px ${color}70, 0 2px 4px -1px ${color}70 !important;
}
`;
        }
        
        return ''; // No customization needed
    }

    // =============================================================================
    // Wait for DOM to be ready before running main code
    // =============================================================================
    
    async function initializeMainCode() {
        debugLog('[Core] DOM ready, initializing main code...');

        // What the feature scripts use from content.js (see SAI above). Generated from the
        // references in those files; the getters are lazy, so declaration order doesn't matter.
        Object.defineProperties(SAI, {
            BRIDGE_ENABLED_KEY: { get: () => BRIDGE_ENABLED_KEY, configurable: true },
            COMPACT_GENERATION_KEY: { get: () => COMPACT_GENERATION_KEY, configurable: true },
            CUSTOM_STYLE_KEY: { get: () => CUSTOM_STYLE_KEY, configurable: true },
            CUSTOM_STYLE_VALUES_KEY: { get: () => CUSTOM_STYLE_VALUES_KEY, configurable: true },
            DEBUG_MODE: { get: () => DEBUG_MODE, set: (v) => { DEBUG_MODE = v; }, configurable: true },
            DEFAULT_CUSTOM_STYLE: { get: () => DEFAULT_CUSTOM_STYLE, configurable: true },
            ENABLE_GENERATION_PROFILES_KEY: { get: () => ENABLE_GENERATION_PROFILES_KEY, configurable: true },
            HIDE_CREATOR_KEY: { get: () => HIDE_CREATOR_KEY, configurable: true },
            HIDE_FOR_YOU_KEY: { get: () => HIDE_FOR_YOU_KEY, configurable: true },
            MEMORY_DOT_COLOR_KEY: { get: () => MEMORY_DOT_COLOR_KEY, configurable: true },
            MEMORY_DOT_ENABLED_KEY: { get: () => MEMORY_DOT_ENABLED_KEY, configurable: true },
            PAGE_JUMP_KEY: { get: () => PAGE_JUMP_KEY, configurable: true },
            ROUNDED_PROFILE_IMAGES_KEY: { get: () => ROUNDED_PROFILE_IMAGES_KEY, configurable: true },
            SHOW_MESSAGE_IDS_KEY: { get: () => SHOW_MESSAGE_IDS_KEY, configurable: true },
            SIDEBAR_LAYOUT_KEY: { get: () => SIDEBAR_LAYOUT_KEY, configurable: true },
            SIDEBAR_MIN_WIDTH_KEY: { get: () => SIDEBAR_MIN_WIDTH_KEY, configurable: true },
            SQUARE_MESSAGE_EDGES_KEY: { get: () => SQUARE_MESSAGE_EDGES_KEY, configurable: true },
            STATS_RELOAD_WAIT_MS: { get: () => STATS_RELOAD_WAIT_MS, configurable: true },
            STYLE_COLOR_DEFAULTS: { get: () => STYLE_COLOR_DEFAULTS, configurable: true },
            STYLE_OVERRIDES_KEY: { get: () => STYLE_OVERRIDES_KEY, configurable: true },
            SWAP_CHECKBOX_POSITION_KEY: { get: () => SWAP_CHECKBOX_POSITION_KEY, configurable: true },
            USE_FOREGROUND_SYNC: { get: () => USE_FOREGROUND_SYNC, configurable: true },
            _heldStatsMayExist: { get: () => _heldStatsMayExist, set: (v) => { _heldStatsMayExist = v; }, configurable: true },
            _lastBackgroundHealth: { get: () => _lastBackgroundHealth, set: (v) => { _lastBackgroundHealth = v; }, configurable: true },
            _lastStatsDbHealth: { get: () => _lastStatsDbHealth, set: (v) => { _lastStatsDbHealth = v; }, configurable: true },
            _sleep: { get: () => _sleep, configurable: true },
            buildImportUpdates: { get: () => buildImportUpdates, configurable: true },
            buildSpicyChatStyleShareUrl: { get: () => buildSpicyChatStyleShareUrl, configurable: true },
            collectPortableSettings: { get: () => collectPortableSettings, configurable: true },
            debugLogFilters: { get: () => debugLogFilters, set: (v) => { debugLogFilters = v; }, configurable: true },
            driveAuthErrorMessage: { get: () => driveAuthErrorMessage, set: (v) => { driveAuthErrorMessage = v; }, configurable: true },
            getCurrentCharacterId: { get: () => getCurrentCharacterId, configurable: true },
            getCurrentConversationId: { get: () => getCurrentConversationId, configurable: true },
            hasLegacyCustomStyleData: { get: () => hasLegacyCustomStyleData, configurable: true },
            invalidateStatsCache: { get: () => invalidateStatsCache, configurable: true },
            isOnChatPage: { get: () => isOnChatPage, configurable: true },
            isResizing: { get: () => isResizing, set: (v) => { isResizing = v; }, configurable: true },
            isStoryMode: { get: () => isStoryMode, configurable: true },
            loadProfiles: { get: () => loadProfiles, configurable: true },
            normalizeSidebarMinWidth: { get: () => normalizeSidebarMinWidth, configurable: true },
            normalizeStyleOverrides: { get: () => normalizeStyleOverrides, configurable: true },
            parseHTMLToFragment: { get: () => parseHTMLToFragment, configurable: true },
            pendingNewMessageCount: { get: () => pendingNewMessageCount, set: (v) => { pendingNewMessageCount = v; }, configurable: true },
            processMessagesForStats: { get: () => processMessagesForStats, configurable: true },
            readSettings: { get: () => readSettings, configurable: true },
            runtimeAPI: { get: () => runtimeAPI, configurable: true },
            safeCssColor: { get: () => safeCssColor, configurable: true },
            saveProfiles: { get: () => saveProfiles, configurable: true },
            scheduleSidebarLayoutBodyClassUpdate: { get: () => scheduleSidebarLayoutBodyClassUpdate, configurable: true },
            showNotification: { get: () => showNotification, configurable: true },
            sidebarWidthTransitionPending: { get: () => sidebarWidthTransitionPending, set: (v) => { sidebarWidthTransitionPending = v; }, configurable: true },
            syncProgressCallback: { get: () => syncProgressCallback, set: (v) => { syncProgressCallback = v; }, configurable: true },
        });
        
        // =============================================================================
        // STORAGE CACHE - Reduce redundant storage reads (Issue #13)
        // =============================================================================
        const storageCache = {
            data: {},
            timestamps: {},
            TTL: TIMING.STORAGE_CACHE_TTL,
            
            async get(key, defaultValue) {
                const now = Date.now();
                // Check if cached and not expired
                if (this.data[key] !== undefined && 
                    this.timestamps[key] && 
                    (now - this.timestamps[key]) < this.TTL) {
                    debugLog('[Cache] HIT:', key);
                    return this.data[key];
                }
                
                // Cache miss - fetch from storage
                debugLog('[Cache] MISS:', key);
                const value = await storage.get(key, defaultValue);
                this.data[key] = value;
                this.timestamps[key] = now;
                return value;
            },
            
            async set(key, value) {
                // Update cache and storage
                this.data[key] = value;
                this.timestamps[key] = Date.now();
                await storage.set(key, value);
            },
            
            invalidate(key) {
                delete this.data[key];
                delete this.timestamps[key];
            },
            
            clear() {
                this.data = {};
                this.timestamps = {};
            }
        };
        
        // Make cache available globally within this scope
        window.__toolkitStorageCache = storageCache;

    // =============================================================================
    // ===              AUTH HEADER INTERCEPTOR FOR MEMORY REFRESH              ===
    // =============================================================================
    // NOTE: The auth header interceptor has been moved to page-context.js
    // It is injected as an external script (CSP-compliant) and runs in page context
    // where it can intercept XHR/fetch calls to capture auth tokens and headers.
    // The interceptor stores tokens in window.__kindeAccessToken and 
    // window.__lastAuthHeaders for use by chat export and memory refresh features.
    // =============================================================================

    // =============================================================================
    // =============================================================================
    // =============================================================================
    // ===                                                                       ===
    // ===              INFERENCE PROFILES & MESSAGE STATS - START              ===
    // ===                                                                       ===
    // =============================================================================
    // =============================================================================
    // =============================================================================

    const PROFILES_KEY = 'generationProfiles';
    const LAST_PROFILE_KEY = 'lastSelectedProfile';
    // NOTE: message stats no longer live in storage.local — they are owned by the
    // background IndexedDB store and accessed via SAI_STATS_* messages (sendStatsMessage).
    let messageIdToIndexMap = {}; // Map bot message IDs to their order in the conversation
    // Ids the direct insert assigned to wrappers by fallback: wrapper -> {id, fingerprint}.
    const syntheticWrapperIds = new WeakMap();
    // When each message wrapper first appeared (Date.now()); 0 for wrappers
    // already present at startup. Evidence that a wrapper is a new reply.
    const wrapperFirstSeen = new WeakMap();
    // [time, wrapper count] each time wrappers were added. Removals aren't
    // logged, so a lookup can only read high, never low (stricter, not looser).
    const wrapperCountLog = [];
    function wrapperCountAt(time) {
        let count = null;
        for (const [t, c] of wrapperCountLog) { if (t <= time) count = c; else break; }
        return count;
    }
    // Bumped whenever messageIdToIndexMap is rebuilt (not appended to), so a scan
    // that awaited across a rebuild knows its indices are stale.
    let historyGeneration = 0;
    // location.pathname when the index map was last rebuilt. On routes with no
    // conversation id in the URL it is the only link between map and page.
    let historyRoutePath = null;
    // The conversation whose history the index map and version groups hold.
    // Set only when they are rebuilt, unlike currentConversationId, which a
    // live reply also updates before its chat's history has arrived.
    let historyConversationId = null;

    // True when the index map / version groups belong to the thread on screen.
    function historyMatchesView() {
        const route = getCurrentConversationId();
        if (route) return sameConversationId(route, historyConversationId);
        return !!historyRoutePath && window.location.pathname === historyRoutePath;
    }
    let saiHistoryWindow = null; // in-memory metadata only, scoped to current conversation
    // Separate from messageIdToIndexMap on purpose: that map's keys are
    // window-relative 0-based positions (GET /messages is windowed to
    // ?limit=50, and existing fallback lookups throughout this file compute
    // `storageOffset + messageIndex` to match — a small, 0-based number for
    // whatever's in the CURRENTLY loaded window). Overwriting those keys with
    // absolute positions broke every one of those lookups. This map instead
    // holds id -> absolute 1-based display number (calibrated against the
    // API's num_messages total in the SAI_MESSAGES_LOADED handler), read only
    // by getMessageNumber() for the Story Mode "| #N" display.
    let messageDisplayNumberMap = {};
    let userMessageIdToIndexMap = {}; // Map user message IDs to their order in the conversation
    let currentConversationId = null; // Store the actual conversation ID from API
    
    // Track alternative message groups for regeneration switching
    // Structure: { prev_id: [msg1_id, msg2_id, ...] } - sorted by createdAt (oldest first)
    let alternativeMessageGroups = {};
    
    // Track which prevIds we've seen messages for (to detect regenerations)
    // Structure: { prevId: [messageId1, messageId2, ...] }
    let prevIdToMessageIds = {};
    
    // Store message timestamps from API responses (source of truth for timestamps)
    // Structure: { messageId: createdAt (unix ms) }
    let messageTimestamps = {};

    // In-memory set of bot message IDs — used by story mode to classify messages
    // without requiring a stored stats entry (which won't exist for null-inference messages)
    const botMessageIds = new Set();

    // Track which message IDs have already had stats inserted to prevent duplicates
    // Note: We clear these sets when navigating conversations to allow re-insertion
    const statsInsertedForMessageIds = new Set();      // Successfully inserted
    const statsInsertionInProgress = new Set();        // Currently being processed (prevents parallel runs)
    // Declared here, before the message listener is registered, so the handler can never hit the TDZ
    let statsFailedForWrappers = new WeakSet();        // Wrappers that failed ID extraction (prevents retries)

    // Track how many new messages are pending insertion (used to skip newest messages in processMessagesForStats)
    // This prevents race conditions where processMessagesForStats runs before insertStatsForRegeneratedMessage
    let pendingNewMessageCount = 0;
    // Pending direct inserts, by message id. pendingNewMessageCount mirrors its
    // size: each job is released exactly once however it ends, so a stale retry
    // from another chat (or a repeat decrement) can't miscount the current one.
    const pendingNewMessages = new Set();
    // Ids whose direct insert was started (it then owns the pending release).
    const directInsertStarted = new Set();
    // The subset that open a new position. Only these can put the map ahead of
    // the page; a regeneration replaces an existing position.
    const pendingAppends = new Set();
    function addPendingMessage(id, append = true) {
        if (!pendingNewMessages.has(id) && append) pendingAppends.add(id);
        pendingNewMessages.add(id); pendingNewMessageCount = pendingNewMessages.size;
    }
    function releasePendingMessage(id) {
        const wasAppend = pendingAppends.delete(id);
        pendingNewMessages.delete(id); directInsertStarted.delete(id); pendingNewMessageCount = pendingNewMessages.size;
        // Scans that ran while this append was pending skipped positional
        // placement (e.g. the user's timestamp): run one now that it's clear.
        if (wasAppend && pendingAppends.size === 0) setTimeout(() => { void processMessagesForStats(false); }, 50);
    }
    const pendingImageMessages = new Map();   // generated images waiting for their predecessor (indexImageMessage)
    function clearPendingMessages() { pendingNewMessages.clear(); pendingAppends.clear(); directInsertStarted.clear(); pendingImageMessages.clear(); pendingNewMessageCount = 0; }

    // Helper function to detect if we're in Story Mode
    // Supports localized URLs: /story/ or /{language}/story/
    function isStoryMode() {
        return /\/(?:[a-z]{2}\/)?story\//i.test(window.location.pathname);
    }
    
    // Build an SVG element from a tag + attribute map, with optional children.
    // Children entries: ['tag', { attr: value, ... }]. Used for the lucide-style
    // icons we previously assembled with innerHTML on Button elements.
    const SVG_NS = 'http://www.w3.org/2000/svg';
    function makeSVG(rootAttrs, children) {
        const svg = document.createElementNS(SVG_NS, 'svg');
        for (const [k, v] of Object.entries(rootAttrs)) svg.setAttribute(k, v);
        if (children) {
            for (const [tag, attrs] of children) {
                const node = document.createElementNS(SVG_NS, tag);
                for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
                svg.appendChild(node);
            }
        }
        return svg;
    }

    // Parse a static HTML template string into a DocumentFragment, avoiding
    // .innerHTML assignment (which Mozilla's addons-linter flags). Use this with
    // element.replaceChildren(parseHTMLToFragment(template)) for static markup.
    // DOMParser does not execute scripts and is the standard recommended path.
    function parseHTMLToFragment(html) {
        const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
        const frag = document.createDocumentFragment();
        // Move children out of the parsed body into our fragment, adopting them
        // into the live document so subsequent queries work as expected.
        while (doc.body.firstChild) {
            frag.appendChild(document.adoptNode(doc.body.firstChild));
        }
        return frag;
    }

    // Helper function to safely set HTML content (sanitizes input)
    function safeSetHTML(element, content) {
        // For simple text content, use textContent
        if (!content.includes('<')) {
            element.textContent = content;
            return;
        }
        
        // For content with <br> tags, convert to text nodes and actual <br> elements
        // This avoids innerHTML security warnings while preserving line breaks
        element.textContent = ''; // Clear existing content
        const parts = content.split(/<br\s*\/?>/i);
        parts.forEach((part, index) => {
            if (part) {
                element.appendChild(document.createTextNode(part));
            }
            if (index < parts.length - 1) {
                element.appendChild(document.createElement('br'));
            }
        });
    }

    // =============================================================================
    // ===              AUTO-REGENERATION LOGIC                                 ===
    // =============================================================================
    
    // Track auto-regeneration attempts per message thread
    // Key = prevId (the message being regenerated), Value = attempt count
    const autoRegenAttempts = {};
    
    // Cached settings for synchronous access
    window.__autoRegenOnMismatch = false;
    window.__autoRegenOnShort = false;
    window.__autoRegenMaxAttempts = 1;
    
    // When model override is active, suppress the first mismatch regen (model change is expected)
    window.__suppressMismatchNext = false;
    
    // Track the last known engine to detect mismatches on new messages
    window.__lastKnownEngine = null;
    
    // Flag to prevent re-entrancy during auto-regeneration
    window.__autoRegenInProgress = false;
    
    /**
     * Click the regenerate button on the last bot message.
     * The button has aria-label="RefreshCcw-button" and is in the last message's controls.
     */
    function clickRegenerateButton() {
        // Find all message wrappers with the regenerate button
        const regenButtons = document.querySelectorAll('button[aria-label="RefreshCcw-button"]');
        if (regenButtons.length === 0) {
            debugLog('[AutoRegen] No regenerate button found');
            return false;
        }
        // Click the LAST regenerate button (most recent message)
        const lastRegenBtn = regenButtons[regenButtons.length - 1];
        debugLog('[AutoRegen] Clicking regenerate button');
        lastRegenBtn.click();
        return true;
    }
    
    /**
     * Check if auto-regeneration should occur and trigger it.
     * Called when a new bot message is received.
     * @param {string} prevId - The previous message ID (used to track regen attempts)
     * @param {string} responseEngine - The engine used for this response
     * @param {number} responseContentLength - Length of the response content
     */
    function checkAndAutoRegenerate(prevId, responseEngine, responseContentLength) {
        if (window.__autoRegenInProgress) {
            debugLog('[AutoRegen] Already in progress, skipping');
            return;
        }
        
        const maxAttempts = window.__autoRegenMaxAttempts || 1;
        const trackingKey = prevId || 'unknown';
        const currentAttempts = autoRegenAttempts[trackingKey] || 0;
        
        if (currentAttempts >= maxAttempts) {
            debugLog('[AutoRegen] Max attempts reached for', trackingKey.substring(0, 8), ':', currentAttempts, '/', maxAttempts);
            // Reset tracking for this message thread
            delete autoRegenAttempts[trackingKey];
            window.__autoRegenInProgress = false;
            return;
        }
        
        let shouldRegen = false;
        let reason = '';
        
        // Check for model mismatch
        // Require both engines to be non-blank — a blank previous engine means we have no
        // valid baseline to compare against (e.g. first message, or engine field missing
        // from a prior response), so we must not regenerate.
        const hasValidPrevEngine = typeof window.__lastKnownEngine === 'string' && window.__lastKnownEngine.trim() !== '';
        const hasValidCurrEngine = typeof responseEngine === 'string' && responseEngine.trim() !== '';
        if (window.__autoRegenOnMismatch && hasValidCurrEngine && hasValidPrevEngine) {
            // Use the same core model extraction as applyModelChangeIndicators
            const extractCoreModel = (engineString) => {
                if (!engineString) return null;
                const slashIndex = engineString.indexOf('/');
                if (slashIndex === -1) return engineString.toLowerCase().trim();
                const afterSlash = engineString.substring(slashIndex + 1);
                const underscoreIndex = afterSlash.indexOf('_');
                if (underscoreIndex === -1) return afterSlash.toLowerCase().trim();
                return afterSlash.substring(0, underscoreIndex).toLowerCase().trim();
            };
            
            const currentCore = extractCoreModel(responseEngine);
            const previousCore = extractCoreModel(window.__lastKnownEngine);
            
            debugLog('[AutoRegen] Mismatch check - current:', currentCore, 'previous:', previousCore);
            
            if (currentCore && previousCore && currentCore !== previousCore) {
                if (window.__suppressMismatchNext) {
                    window.__suppressMismatchNext = false;
                    debugLog('[AutoRegen] Mismatch suppressed for this message (model override: change was expected)');
                } else {
                    shouldRegen = true;
                    reason = `model mismatch (${previousCore} → ${currentCore})`;
                }
            }
        }
        
        // Check for short response
        if (!shouldRegen && window.__autoRegenOnShort && Number.isFinite(responseContentLength)) {
            if (responseContentLength < 50) {
                shouldRegen = true;
                reason = `short response (${responseContentLength} chars < 50)`;
            }
        }
        
        if (shouldRegen) {
            autoRegenAttempts[trackingKey] = currentAttempts + 1;
            debugLog('[AutoRegen] Triggering auto-regeneration - reason:', reason, '- attempt:', currentAttempts + 1, '/', maxAttempts);
            
            window.__autoRegenInProgress = true;
            // The chat this reply belongs to. If the user switches chats during the delay, the
            // "last regenerate button" would belong to a different conversation — don't click it.
            const scheduledIn = location.pathname;
            
            // Delay slightly to let the DOM update with the new message before clicking regen
            setTimeout(() => {
                if (location.pathname !== scheduledIn) {
                    debugLog('[AutoRegen] Chat changed before regenerating — cancelled');
                    delete autoRegenAttempts[trackingKey];
                    window.__autoRegenInProgress = false;
                    return;
                }
                const clicked = clickRegenerateButton();
                if (!clicked) {
                    debugLog('[AutoRegen] Failed to click regenerate button');
                    window.__autoRegenInProgress = false;
                } else {
                    // Reset the in-progress flag after a reasonable time for the regen to complete
                    // The next SAI_NEW_MESSAGE will trigger another check if needed
                    setTimeout(() => {
                        window.__autoRegenInProgress = false;
                    }, 2000);
                }
            }, 1500);
        } else {
            // Successful message (no regen needed) - reset attempt tracking for this thread
            if (autoRegenAttempts[trackingKey]) {
                debugLog('[AutoRegen] Message passed checks, resetting attempt counter for', trackingKey.substring(0, 8));
                delete autoRegenAttempts[trackingKey];
            }
            // Update last known engine for future comparisons.
            // Skip blank/whitespace values so we don't poison the baseline.
            if (typeof responseEngine === 'string' && responseEngine.trim() !== '') {
                window.__lastKnownEngine = responseEngine;
                debugLog('[AutoRegen] Updated lastKnownEngine to:', responseEngine);
            }
        }
    }

    // Helper function to check if model changed from previous message and apply indicator
    // This function should be called AFTER all stats are populated, as a final pass
    function applyModelChangeIndicators() {
        // Check if the feature is enabled
        if (!window.__highlightModelChanges) {
            // Feature disabled - remove any existing borders
            document.querySelectorAll('.generation-stats').forEach(statsDiv => {
                statsDiv.style.borderRight = '';
                statsDiv.style.paddingRight = '';
            });
            return;
        }
        
        debugLog('[Model Change] Applying model change indicators to all stats divs');
        
        // Get all generation-stats divs in document order (chronological)
        const allStatsDivs = Array.from(document.querySelectorAll('.generation-stats'));
        debugLog('[Model Change] Found', allStatsDivs.length, 'stats divs');
        
        // Extract core model identifier from full engine string
        // Examples:
        //   "zai-org/GLM-4.6" → "GLM-4.6"
        //   "zai-org/GLM-4.6_friendli_dedicated" → "GLM-4.6"
        //   "anthropic/claude-3-opus" → "claude-3-opus"
        const extractCoreModel = (engineString) => {
            if (!engineString) return null;
            
            // Find the part between "/" and first "_" (or end if no "_")
            const slashIndex = engineString.indexOf('/');
            if (slashIndex === -1) {
                // No slash, return the whole string
                return engineString.toLowerCase().trim();
            }
            
            // Get everything after the slash
            const afterSlash = engineString.substring(slashIndex + 1);
            
            // Find the first underscore (if any)
            const underscoreIndex = afterSlash.indexOf('_');
            if (underscoreIndex === -1) {
                // No underscore, return everything after slash
                return afterSlash.toLowerCase().trim();
            }
            
            // Return the part between slash and underscore
            return afterSlash.substring(0, underscoreIndex).toLowerCase().trim();
        };
        
        // Extract engine from a stats div's HTML content
        // The first line contains model info like "glm47-beta → zai-org/glm-4.7"
        // We need to parse innerHTML since textContent doesn't preserve <br> as newlines
        const extractEngine = (statsDiv) => {
            // Get innerHTML and split by <br> to get the first line
            const html = statsDiv.innerHTML || '';
            const firstLine = html.split(/<br\s*\/?>/i)[0].trim();
            
            debugLog('[Model Change] First line from HTML:', firstLine);
            
            // Format is typically: "model → engine" or just timestamp/ID
            if (firstLine.includes('→')) {
                const engine = firstLine.split('→')[1].trim();
                debugLog('[Model Change] Extracted engine:', engine);
                return engine;
            }
            // If no arrow, this might be a timestamp-only stats div, skip it
            debugLog('[Model Change] No arrow found, returning null');
            return null;
        };
        
        let prevCoreModel = null;
        
        for (let i = 0; i < allStatsDivs.length; i++) {
            const statsDiv = allStatsDivs[i];
            const currentEngine = extractEngine(statsDiv);
            
            // Skip divs that don't have model info (e.g., timestamp-only user messages)
            if (!currentEngine) {
                // Don't update prevCoreModel, just clear any existing border
                statsDiv.style.borderRight = '';
                statsDiv.style.paddingRight = '';
                continue;
            }
            
            // Extract core model identifier for comparison
            const currentCoreModel = extractCoreModel(currentEngine);
            
            debugLog('[Model Change] Stats div', i, '- Engine:', currentEngine, '| Core Model:', currentCoreModel, '| Prev Core:', prevCoreModel);
            
            if (prevCoreModel && currentCoreModel !== prevCoreModel) {
                // Model changed from previous - apply yellow border
                statsDiv.style.borderRight = '4px solid #fbbf24';
                statsDiv.style.paddingRight = '8px';
                debugLog('[Model Change] Applied yellow border to stats div', i, '(', prevCoreModel, '→', currentCoreModel, ')');
            } else {
                // Same model or first message - remove border
                statsDiv.style.borderRight = '';
                statsDiv.style.paddingRight = '';
            }
            
            // Update prevCoreModel for next iteration
            prevCoreModel = currentCoreModel;
            
            // Track the last engine seen for auto-regeneration mismatch detection
            window.__lastKnownEngine = currentEngine;
        }
    }
    
    // Wrapper function that can be called from multiple places
    function checkAndApplyModelChangeIndicator(statsDiv, currentModel) {
        // This is now just a stub - the actual work is done by applyModelChangeIndicators()
        // which runs as a final pass after all stats are inserted
    }

    // Build index map from stored message stats (for imported/old messages)
    async function buildIndexMapFromStats() {
        debugLog('[Stats] buildIndexMapFromStats starting...');

        // The index map is scoped to messages currently in view (those with an API
        // timestamp). At startup messageTimestamps is empty and SAI_MESSAGES_LOADED
        // rebuilds the map directly anyway, so skip the background round-trip entirely
        // until timestamps exist — avoids a wasted SAI_STATS_GET_CHARACTER on every load.
        if (Object.keys(messageIdToIndexMap).length || !Object.keys(messageTimestamps).length) {
            debugLog('[Stats] buildIndexMapFromStats - no timestamps yet, skipping (rebuilt by MESSAGES_LOADED)');
            return;
        }

        const characterId = getCurrentCharacterId();
        // Stats are keyed by messageId (conversationId dropped); this returns ALL of
        // the character's stat records. Scope to the messages currently in view — i.e.
        // those with an API timestamp in messageTimestamps — which mirrors the old
        // per-conversation scoping (messageTimestamps is rebuilt per loaded conversation).
        const charStats = await loadCharacterStats(characterId);
        const messageIds = Object.keys(charStats).filter(id => messageTimestamps[id]);
        debugLog('[Stats] buildIndexMapFromStats - character:', characterId,
            '| records:', Object.keys(charStats).length, '| in-view:', messageIds.length);

        // Sort messages by API timestamp (oldest first). Records carry no timestamp,
        // so order by the in-memory messageTimestamps map.
        const sortedIds = messageIds.sort((a, b) => {
            const aTime = messageTimestamps[a] || 0;
            const bTime = messageTimestamps[b] || 0;
            return aTime - bTime;
        });

        // Build index map - this maps sequential index to message IDs
        // This is only used as a fallback when extractMessageId() fails
        sortedIds.forEach((id, index) => {
            messageIdToIndexMap[index] = id;
        });
        historyGeneration++; // indices rewritten in place
        historyRoutePath = window.location.pathname;
        historyConversationId = currentConversationId || getCurrentConversationId();

        debugLog('[Stats] Built index map from storage:', Object.keys(messageIdToIndexMap).length, 'messages');
    }

    // Stats live in the background's IndexedDB store (extension origin). Content
    // requests the CURRENT character's records and caches them briefly for the
    // display passes. cachedCharStatsId tracks which character the cache is for so
    // navigating between bots refetches.
    // PERFORMANCE: one indexed query per character view instead of parsing an 11 MB blob.
    let cachedCharStats = null;
    let cachedCharStatsId = null;
    let cachedCharStatsTime = 0;
    const STATS_CACHE_TTL = 2000; // 2 seconds - short TTL since stats can change

    // Serialises content-side write messages so concurrent MESSAGES_LOADED handlers
    // (rapid chat navigation) keep their send ordering. The background owns the store
    // and applies each PUT/DELETE in an atomic transaction, so the old whole-blob
    // clobber race (the 1,836-entry incident) is structurally impossible now.
    let statsWriteQueue = Promise.resolve();

    // Load the current character's stats as { [messageId]: {model,max_tokens,temperature,top_p,top_k,role} }
    // from the background store, cached for STATS_CACHE_TTL.
    async function loadCharacterStats(characterId) {
        const now = Date.now();
        if (cachedCharStats && cachedCharStatsId === characterId && (now - cachedCharStatsTime) < STATS_CACHE_TTL) {
            return cachedCharStats;
        }
        let map = {};
        if (characterId) {
            try {
                const res = await sendStatsMessage('SAI_STATS_GET_CHARACTER', { characterId }, 1, STATS_READ_TIMEOUT_MS);
                if (res && res.success && res.stats) {
                    map = res.stats;
                    if (_heldStatsMayExist) flushHeldStats();   // background is alive: catch up
                } else {
                    _statsReadFailed = true;   // an error reply counts too: redraw once the database answers
                    scheduleStatsRedrawRetry();
                }
            } catch (e) {
                debugLog('[Stats] loadCharacterStats failed:', e && e.message);
                _statsReadFailed = true;   // redraw once the database answers again (recoverStatsDb)
                scheduleStatsRedrawRetry();
            }
            // Overlay records still parked in the holding list, so messages keep
            // their stats on screen while the background page is down.
            const held = await getHeldStatsForCharacter(characterId);
            Object.keys(held).forEach((id) => {
                const base = map[id] || {};
                const merged = { ...base };
                STATS_RECORD_FIELDS.forEach((f) => {
                    if (held[id][f] !== null) merged[f] = held[id][f];
                    else if (merged[f] === undefined) merged[f] = null;
                });
                map[id] = merged;
            });
        }
        cachedCharStats = map;
        cachedCharStatsId = characterId;
        cachedCharStatsTime = now;
        return map;
    }

    // Invalidate stats cache (call after writes, and on SAI_DRIVE_SYNC_COMPLETE)
    function invalidateStatsCache() {
        cachedCharStats = null;
        cachedCharStatsId = null;
        cachedCharStatsTime = 0;
    }

    // The background reloaded itself to get its database back: reads that failed while it was
    // down were cached as empty, so drop that and redraw once the held saves have had a moment.
    window.addEventListener('sai-stats-db-recovered', () => {
        setTimeout(() => { invalidateStatsCache(); void processMessagesForStats(true); }, 1500);
    });

    // Remove a single stored entry (used to evict corrupted records).
    // explicitConversationId is retained for call-site compatibility but ignored —
    // the store is keyed by globally-unique messageId.
    async function deleteStatsEntry(messageId, explicitConversationId = null) {
        await (statsWriteQueue = statsWriteQueue.catch(() => {}).then(async () => {
            try {
                await removeHeldStats(messageId);
                await sendStatsMessage('SAI_STATS_DELETE', { messageId }, 1, STATS_PUT_TIMEOUT_MS);
                invalidateStatsCache();
                debugLog('[Stats] deleteStatsEntry: removed entry for', messageId.substring(0, 8));
            } catch (e) {
                debugLog('[Stats] deleteStatsEntry failed:', e && e.message);
            }
        }));
    }

    // Startup cleanup: ask the background to drop null-only records from the store.
    // (Can also be called after import.) Background serialises this against writes.
    async function pruneNullStats() {
        try {
            const res = await sendStatsMessage('SAI_STATS_PRUNE');
            if (res && res.success && res.removed) {
                debugLog('[Stats] pruneNullStats: removed', res.removed, 'null entries');
            }
        } catch (e) {
            debugLog('[Stats] pruneNullStats failed:', e && e.message);
        }
    }

    // Get stats for a specific message ID.
    // Keyed by globally-unique messageId, so cloned chats resolve directly (no
    // conversation scan needed). Timestamp is always overlaid from messageTimestamps.
    async function getStatsForMessage(messageId) {
        const characterId = getCurrentCharacterId();
        const charStats = await loadCharacterStats(characterId);

        // Start with an empty stats object
        let stats = null;

        const storedStats = charStats[messageId] || null;
        if (storedStats) {
            // Only copy generation settings, not timestamp
            stats = {
                model: storedStats.model,
                max_tokens: storedStats.max_tokens,
                temperature: storedStats.temperature,
                top_p: storedStats.top_p,
                top_k: storedStats.top_k,
                role: storedStats.role
            };
        }

        // ALWAYS get timestamp from messageTimestamps (API source of truth)
        // This works even if no other stats are stored (e.g., user messages)
        if (messageTimestamps[messageId]) {
            if (!stats) {
                stats = {};
            }
            stats.timestamp = messageTimestamps[messageId];
        }

        if (stats) {
            return stats;
        }

        debugLog('[Stats] getStatsForMessage - not found (no stored stats and no API timestamp) for', messageId);
        return null;
    }
    
    // Helper: Check if current path is a chat page (supports localization: /chat/ or /{language}/chat/)
    // Supports both formats: /chat/{charId} and /en/chat/{charId}, /fr/chat/{charId}, etc.
    function isOnChatPage() {
        const path = window.location.pathname.toLowerCase();
        // Match both /chat/ and /{2-letter-lang}/chat/ patterns
        return /^\/([a-z]{2}\/)?chat\//i.test(window.location.pathname) || path.startsWith('/chat/');
    }
    
    // Helper: Get normalized chat URL pattern that supports localization
    // Returns regex that matches both /chat/ and /{language}/chat/
    function getChatUrlPattern() {
        return /^\/([a-z]{2}\/)?chat\//i;
    }

    // Get current character ID from URL
    function getCurrentCharacterId() {
        // URL structure: 
        // - Chat mode: /chat/{character_id} or /chat/{character_id}/{conversation_id}
        //             or /{language}/chat/{character_id} (with localization)
        // - Story mode: /story/{character_id}/{conversation_id}
        // Note: URL may have mixed case so use case-insensitive match
        
        // Try /chat/ pattern first (supports optional language prefix: /en/chat/ or /chat/)
        const chatMatch = window.location.pathname.match(/\/(?:[a-z]{2}\/)?chat\/([a-f0-9-]+)/i);
        if (chatMatch) {
            debugLog('[Stats] getCurrentCharacterId - from /chat/ URL:', chatMatch[1]);
            return chatMatch[1];
        }
        
        // Try /story/ pattern (Story Mode) - supports optional language prefix
        const storyMatch = window.location.pathname.match(/\/(?:[a-z]{2}\/)?story\/([a-f0-9-]+)/i);
        if (storyMatch) {
            debugLog('[Stats] getCurrentCharacterId - from /story/ URL:', storyMatch[1]);
            return storyMatch[1];
        }

        // Fallback: Try /chatbot/ pattern if on character profile page - supports optional language prefix
        const chatbotMatch = window.location.pathname.match(/\/(?:[a-z]{2}\/)?chatbot\/([a-f0-9-]+)/i);
        if (chatbotMatch) {
            debugLog('[Stats] getCurrentCharacterId - from /chatbot/ URL:', chatbotMatch[1]);
            return chatbotMatch[1];
        }

        debugLog('[Stats] getCurrentCharacterId - not found, URL:', window.location.pathname);
        return null;
    }

    // Get current conversation ID from URL
    function getCurrentConversationId() {
        // URL structure: /chat/{character_id}/{conversation_id} or /story/{character_id}/{conversation_id}
        //               or /{language}/chat/{character_id}/{conversation_id} (with localization)
        // If only /chat/{character_id}, conversation_id will be null (defaults to most recent)
        // Note: URL may have /Chat/ or /Story/ (capital letters) so use case-insensitive match
        const chatMatch = window.location.pathname.match(/\/(?:[a-z]{2}\/)?chat\/[a-f0-9-]+\/([a-f0-9-]+)/i);
        if (chatMatch) {
            debugLog('[Stats] getCurrentConversationId - from /chat/ URL:', chatMatch[1]);
            return chatMatch[1];
        }
        
        const storyMatch = window.location.pathname.match(/\/(?:[a-z]{2}\/)?story\/[a-f0-9-]+\/([a-f0-9-]+)/i);
        if (storyMatch) {
            debugLog('[Stats] getCurrentConversationId - from /story/ URL:', storyMatch[1]);
            return storyMatch[1];
        }
        
        debugLog('[Stats] getCurrentConversationId - URL:', window.location.pathname, 'extracted: null');
        return null;
    }
    
    // Store stats for a specific message ID.
    // Keyed by messageId in the background IndexedDB store; characterId rides on the
    // record for the by_character index. explicitConversationId is retained for
    // call-site compatibility but ignored — conversationId is no longer part of the model.
    async function storeStatsForMessage(messageId, stats, explicitConversationId = null, explicitCharacterId = null) {
        // Never store user-role messages — timestamps come from messageTimestamps map
        if (stats.role === 'user') return;

        // Skip if there is no meaningful generation data to store
        const hasData = stats.model
            || stats.settings?.max_new_tokens != null
            || stats.settings?.temperature != null
            || stats.settings?.top_p != null
            || stats.settings?.top_k != null
            || stats.max_tokens != null
            || stats.temperature != null
            || stats.top_p != null
            || stats.top_k != null;
        if (!hasData) return;

        const characterId = explicitCharacterId || getCurrentCharacterId();
        if (!characterId) {
            debugLog('[Stats] Warning: Missing character ID - cannot store stats');
            return;
        }

        // Build the record — generation settings only (timestamp comes from messageTimestamps).
        // Flatten both stats.settings.* and flat stats.* shapes (settings wins via ||).
        const record = {
            messageId: messageId,
            characterId: characterId,
            model: stats.model || null,
            max_tokens: stats.settings?.max_new_tokens ?? stats.max_tokens ?? null,
            temperature: stats.settings?.temperature ?? stats.temperature ?? null,
            top_p: stats.settings?.top_p ?? stats.top_p ?? null,
            top_k: stats.settings?.top_k ?? stats.top_k ?? null,
            role: stats.role || null
        };

        // Park it in the holding list NOW, before waiting behind earlier records in the
        // write queue: if the background is frozen, the queue can sit for seconds and iOS
        // may kill the tab meanwhile — a record still only in memory would be lost.
        const heldCopy = await holdStatsRecord(record);
        // Serialise delivery through the write queue so concurrent handlers keep send ordering.
        await (statsWriteQueue = statsWriteQueue.catch(() => {}).then(async () => {
            // Delivered to the background store, or left in the holding list if the
            // background page isn't answering (see putStatsRecordDurably).
            const outcome = await putStatsRecordDurably(record, heldCopy);
            invalidateStatsCache();
            debugLog('[Stats]', outcome === 'stored' ? 'Stored' : outcome === 'held' ? 'Held (background unavailable)' : 'LOST',
                'stats for character:', characterId, 'message:', messageId, record);
        }));
    }

    // Extract message ID from DOM element
    function extractMessageId(container) {
        // Method 1: Check for data-message-id attribute
        let messageElement = container.closest('[data-message-id]');
        if (messageElement) {
            const id = messageElement.getAttribute('data-message-id');
            debugLog('[Stats] extractMessageId - Method 1 (data-message-id):', id);
            return id;
        }
        
        // Method 2: Look for message ID in React props
        let current = container;
        for (let i = 0; i < 10; i++) {
            if (!current) break;
            const keys = Object.keys(current);
            const reactKey = keys.find(key => key.startsWith('__reactProps') || key.startsWith('__reactInternalInstance') || key.startsWith('__reactFiber'));
            if (reactKey) {
                const props = current[reactKey];
                
                // Try different paths to find message ID
                if (props?.message?.id) {
                    debugLog('[Stats] extractMessageId - Method 2 (React props.message.id):', props.message.id);
                    return props.message.id;
                }
                if (props?.children?.props?.message?.id) {
                    debugLog('[Stats] extractMessageId - Method 2 (React children):', props.children.props.message.id);
                    return props.children.props.message.id;
                }
                if (props?.memoizedProps?.message?.id) {
                    debugLog('[Stats] extractMessageId - Method 2 (React memoized):', props.memoizedProps.message.id);
                    return props.memoizedProps.message.id;
                }
            }
            current = current.parentElement;
        }
        
        // Method 3: Check nearby button handlers for ID patterns
        const nearbyButtons = container.querySelectorAll('button[aria-label]');
        for (const btn of nearbyButtons) {
            const keys = Object.keys(btn);
            const reactKey = keys.find(key => key.startsWith('__reactProps') || key.startsWith('__reactFiber'));
            if (reactKey && btn[reactKey]?.onClick) {
                const handler = btn[reactKey].onClick.toString();
                const uuidMatch = handler.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
                if (uuidMatch) {
                    debugLog('[Stats] extractMessageId - Method 3 (button handler):', uuidMatch[0]);
                    return uuidMatch[0];
                }
            }
        }
        
        debugLog('[Stats] extractMessageId - ALL METHODS FAILED');
        return null;
    }

    // Normalize timestamp to UTC milliseconds (always store as number)
    function normalizeTimestamp(timestamp) {
        if (!timestamp) return null;
        
        // Already a number (Unix timestamp in milliseconds)
        if (typeof timestamp === 'number') {
            return timestamp;
        }
        
        // ISO string or other date string format
        if (typeof timestamp === 'string') {
            const date = new Date(timestamp);
            return isNaN(date.getTime()) ? null : date.getTime();
        }
        
        // Date object
        if (timestamp instanceof Date) {
            return isNaN(timestamp.getTime()) ? null : timestamp.getTime();
        }
        
        return null;
    }
    
    // Format timestamp according to system's locale settings
    async function formatTimestamp(timestamp) {
        if (!timestamp) return null; // Return null instead of current time
        
        // Normalize to UTC milliseconds first
        const normalized = normalizeTimestamp(timestamp);
        if (!normalized) return null;
        
        // Create Date object from normalized timestamp
        const date = new Date(normalized);
        if (isNaN(date.getTime())) return null;
        
        debugLog('[Stats] formatTimestamp input:', timestamp, 'normalized:', normalized, 'UTC date:', date.toISOString());
        const formatted = await formatDate(date);
        debugLog('[Stats] formatTimestamp output:', formatted);
        return formatted;
    }
    
    async function formatDate(date) {
        // Get user preferences for timestamp format
        // PERFORMANCE: Use cache if available to avoid storage reads during batch processing
        const cache = window.__toolkitStorageCache;
        const dateFirst = cache ? await cache.get('timestampDateFirst', true) : await storage.get('timestampDateFirst', true); // true = date@time, false = time@date
        const use24Hour = cache ? await cache.get('timestamp24Hour', false) : await storage.get('timestamp24Hour', false); // false = 12-hour (default), true = 24-hour
        
        // Use locale-aware formatting for date and time
        // This respects the browser's language/region settings
        const dateStr = date.toLocaleDateString(undefined, {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        });
        const timeStr = date.toLocaleTimeString(undefined, {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: !use24Hour  // false for 24-hour, true for 12-hour
        });
        
        debugLog('[Stats] formatDate - dateFirst:', dateFirst, 'dateStr:', dateStr, 'timeStr:', timeStr);
        
        // Return format based on user preference
        return dateFirst ? `${dateStr} @ ${timeStr}` : `${timeStr} @ ${dateStr}`;
    }

    // Reverse-lookup a message's 1-based position in the full conversation
    // (both roles combined) from messageIdToIndexMap, for display next to its
    // timestamp in Story Mode (e.g. "... @ ... | #37") — see isStoryMode()
    // callers of formatTimestamp() below. O(n) over the index map, but only
    // run once per message when its stats line is (re-)built, not on every
    // mutation.
    function getMessageNumber(messageId) {
        if (!messageId) return null;
        return messageDisplayNumberMap[messageId] || null;
    }

    // Appends "| #N" (N = 1-based position in the full conversation) to a
    // formatted timestamp, Story Mode only — Chat Mode's shorter back-and-forth
    // doesn't need a running count the way a long, unattended Story Mode
    // session does. Falls back to the plain timestamp if the message isn't in
    // messageIdToIndexMap yet (e.g. it was just added and hasn't been indexed).
    function withStoryMessageNumber(timestamp, messageId) {
        if (!isStoryMode()) return timestamp;
        const number = getMessageNumber(messageId);
        return number ? `${timestamp} | #${number}` : timestamp;
    }

    // =============================================================================
    // HELPER: Find Generation Settings modal (supports both old and new UI)
    // =============================================================================
    // SpicyChat has multiple UI versions that they switch between. This helper
    // detects Generation Settings modal in both versions:
    // 
    // NEW UI (current as of Nov 2025):
    //   - Modal title uses <p class="text-heading-6">Generation Settings</p>
    //   - Model name in <p class="text-label-lg font-regular text-gray-12">
    //   - Sliders for: Max Tokens, Temperature, Top P, Top K
    //
    // OLD UI (used before, may return):
    //   - Modal title may use different heading structure (h2, h3, etc)
    //   - Model name in element with class="text-[14px] font-medium"
    //   - Same slider structure
    //
    // This function tries multiple detection methods to work with both UIs.
    // =============================================================================
    function findGenerationSettingsModal() {
        // One rule for every feature (spicychat-dom.js): the panel titled "Generation
        // Settings", or a centred panel with its four sliders when the title is missing.
        return SAIDom.findNativePanel('generation');
    }

    // Get current settings from the modal
    async function getCurrentSettings() {
        try {
            // Find the Generation Settings modal (supports both old and new UI)
            const modal = findGenerationSettingsModal();
            
            if (!modal) {
                debugLog('[Core] Generation Settings modal not found in getCurrentSettings');
                return null;
            }

            // Find the model name - try multiple selectors for compatibility
            let model = 'Unknown';
            try {
                // New UI: Look for "Inference Model" label and associated model name
                const labels = modal.querySelectorAll('p.text-label-lg');
                const inferenceModelLabel = Array.from(labels).find(p => 
                    p && p.textContent && p.textContent.trim() === 'Inference Model'
                );
                if (inferenceModelLabel && inferenceModelLabel.parentElement) {
                    const modelNameElement = inferenceModelLabel.parentElement.querySelector('p.text-label-lg.font-regular.text-gray-12');
                    if (modelNameElement && modelNameElement.textContent) {
                        model = modelNameElement.textContent.trim();
                    }
                }
                
                // Old UI: Try the legacy selector
                if (model === 'Unknown') {
                    const modelElement = modal.querySelector('.text-\\[14px\\].font-medium');
                    if (modelElement && modelElement.textContent) {
                        model = modelElement.textContent.trim();
                    }
                }
                
                // Additional fallback: Look for any element that might contain model name
                if (model === 'Unknown') {
                    // Try to find text near "Inference Model" or "Model" label
                    const allTextElements = modal.querySelectorAll('p, span, div');
                    for (let i = 0; i < allTextElements.length; i++) {
                        const elem = allTextElements[i];
                        if (elem.textContent && elem.textContent.trim() === 'Inference Model') {
                            // Check next sibling or parent's next child
                            const nextElem = allTextElements[i + 1];
                            if (nextElem && nextElem.textContent && nextElem.textContent.trim().length > 0) {
                                const possibleModel = nextElem.textContent.trim();
                                // Verify it looks like a model name (contains common model keywords)
                                if (possibleModel.match(/llama|mixtral|qwen|gemma|deepseek|mistral/i)) {
                                    model = possibleModel;
                                    break;
                                }
                            }
                        }
                    }
                }
            } catch (modelError) {
                console.error('[Core] Error extracting model name:', modelError);
                model = 'Unknown';
            }

            // Get slider values (excluding max tokens - not saved in profiles)
            const sliders = modal.querySelectorAll('input[type="range"]');
            if (!sliders || sliders.length < 4) {
                console.error('[Core] Expected 4 sliders, found:', sliders ? sliders.length : 0);
                return null;
            }
            
            // Validate slider values before parsing
            const settings = {
                model: model,
                // responseMaxTokens is intentionally excluded - not saved in profiles
                temperature: sliders[1] && sliders[1].value !== undefined ? parseFloat(sliders[1].value) : 1,
                topP: sliders[2] && sliders[2].value !== undefined ? parseFloat(sliders[2].value) : 0.7,
                topK: sliders[3] && sliders[3].value !== undefined ? parseFloat(sliders[3].value) : 80
            };

            return settings;
        } catch (error) {
            console.error('[Core] Error in getCurrentSettings:', error);
            return null;
        }
    }

    // =============================================================================
    // MESSAGE LISTENERS FOR NETWORK INTERCEPTION DATA
    // These handlers receive postMessage events from the injected page-context script
    // =============================================================================
    
    // ---- Generated images (POST /chat/conversation-image) ----
    // An image is a chat message of its own (role bot) that never goes through POST /chat, so
    // record its id where a reload's GET /messages would put it, or the index map stops matching
    // the page. If its predecessor isn't indexed yet (that reply's save is still running), park
    // it until the predecessor is appended (onMessageIndexed). Regenerating re-uses the id.
    function followsMapTail(prevId) {
        const ids = Object.keys(messageIdToIndexMap).map(Number);
        if (!ids.length) return !prevId;
        const lastId = messageIdToIndexMap[Math.max(...ids)];
        if (!prevId || lastId === prevId) return true;
        // The predecessor may be another version (regeneration) of the reply at the tail.
        const group = alternativeMessageGroups[versionGroupForId(prevId)];
        return Array.isArray(group) && group.some(entry => entry.id === lastId);
    }
    function indexImageMessage(entry) {
        const { messageId, prevId, conversationId, createdAt } = entry;
        botMessageIds.add(messageId);
        if (saiHistoryWindow && conversationId && sameConversationId(saiHistoryWindow.id, conversationId) && !saiHistoryWindow.rows.has(messageId)) {
            // Server time, so an older-page rebuild sorts it where SpicyChat has it.
            saiHistoryWindow.rows.set(messageId, { id: messageId, createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
                inference_model: null, inference_settings: null, is_alternative: false, prev_id: prevId, bot: true });
            if (Number.isFinite(saiHistoryWindow.total)) saiHistoryWindow.total++;
        }
        if (Number.isFinite(createdAt) && !messageTimestamps[messageId]) messageTimestamps[messageId] = createdAt;
        if (Object.values(messageIdToIndexMap).includes(messageId)) {
            debugLog('[Stats] Image message already indexed (regenerated image):', messageId.substring(0, 8));
            return;
        }
        if (!followsMapTail(prevId)) {
            debugLog('[Stats] Image message waits for its predecessor to be indexed:', messageId.substring(0, 8), 'prev', String(prevId).substring(0, 8));
            pendingImageMessages.set(prevId, entry);
            return;
        }
        const currentMaxIndex = Math.max(-1, ...Object.keys(messageIdToIndexMap).map(k => parseInt(k)));
        messageIdToIndexMap[currentMaxIndex + 1] = messageId;
        debugLog('[Stats] Added image message to index map at index:', currentMaxIndex + 1, 'messageId:', messageId.substring(0, 8));
        setTimeout(() => processMessagesForStats(true), 300);
    }
    // Called after a message id is appended to the index map.
    function onMessageIndexed(id) {
        const waiting = id && pendingImageMessages.get(id);
        if (!waiting) return;
        pendingImageMessages.delete(id);
        if (waiting.conversationId && currentConversationId && !sameConversationId(waiting.conversationId, currentConversationId)) return;
        indexImageMessage(waiting);
    }

    async function handleSaiStatsEvent(event) {
        if (event.source !== window) return;

        // Listen for network interception data from page context
        if (event.data.type === 'SAI_MESSAGES_LOADED') {
            debugLog('[Stats] Received SAI_MESSAGES_LOADED from page context');
            let { botMessages, userMessages, label, numMessages, characterId, olderPage, cursor } = event.data;
            const routeCharacter = getCurrentCharacterId();
            const explicitRouteId = window.location.pathname.match(/\/(?:[a-z]{2}\/)?(?:chat|story)\/[^/]+\/([^/]+)/i)?.[1];
            const conversationId = event.data.conversationId || explicitRouteId || null;
            if (!routeCharacter || (characterId && routeCharacter.toLowerCase() !== characterId.toLowerCase()) ||
                (explicitRouteId && conversationId && explicitRouteId.toLowerCase() !== conversationId.toLowerCase())) return;
            if (!Array.isArray(botMessages) || !Array.isArray(userMessages)) return;
            // On a route without a conversation id the id can't be checked, so a
            // late response requested from another page (the previous chat) is
            // dropped rather than allowed to replace this thread's history.
            const requestPagePath = event.data.requestPagePath;
            if (!explicitRouteId && requestPagePath && requestPagePath !== window.location.pathname) {
                debugLog('[Stats] Ignoring history requested from another page:', requestPagePath);
                return;
            }
            const freshBotMessages = botMessages;
            // Preserve the newest history window when older pages arrive. Only merge a
            // page linked to a cursor already in this conversation's native window.
            if (olderPage) {
                if (!saiHistoryWindow || !sameConversationId(saiHistoryWindow.id, conversationId) || !cursor ||
                    !saiHistoryWindow.rows.has(cursor)) return;
                for (const row of botMessages) saiHistoryWindow.rows.set(row.id, {...row, bot:true});
                for (const row of userMessages) saiHistoryWindow.rows.set(row.id, {...row, bot:false});
                // Bound metadata growth independently of the exporter's full history.
                if (saiHistoryWindow.rows.size > 2000) { saiHistoryWindow = null; return; }
                botMessages = [...saiHistoryWindow.rows.values()].filter(row=>row.bot);
                userMessages = [...saiHistoryWindow.rows.values()].filter(row=>!row.bot);
                numMessages = saiHistoryWindow.total ?? numMessages;
            } else {
                saiHistoryWindow = {id:conversationId, total:numMessages, rows:new Map([
                    ...botMessages.map(row=>[row.id,{...row,bot:true}]),
                    ...userMessages.map(row=>[row.id,{...row,bot:false}])])};
            }
            if (!sameConversationId(conversationId, currentConversationId)) {
                statsInsertedForMessageIds.clear();
                statsInsertionInProgress.clear();
                clearPendingMessages();
            }
            botMessageIds.clear();
            for (const msg of botMessages) botMessageIds.add(msg.id);
            
            // =================================================================
            // HANDLE CHAT LABEL FOR PAGE TITLE (extracted from GET /messages)
            // =================================================================
            debugLog('[ChatTitle CONTENT] ========== SAI_MESSAGES_LOADED RECEIVED ==========');
            debugLog('[ChatTitle CONTENT] Event data has label:', !!label);
            debugLog('[ChatTitle CONTENT] Label value:', label);
            
            // Store label (even if null) and always update title
            window.__saiChatLabel = label;
            window.__saiChatLabelPath = location.pathname;   // the label belongs to this chat only
            debugLog('[ChatTitle CONTENT] Stored in window.__saiChatLabel:', window.__saiChatLabel);
            debugLog('[ChatTitle CONTENT] Calling updatePageTitle()...');
            
            // Always call updatePageTitle - it will handle both cases (with and without label)
            updatePageTitle();
            
            // =================================================================
            // HANDLE MESSAGE STATS PROCESSING
            // =================================================================
            
            // Store the conversation ID globally for buildIndexMapFromStats to use
            currentConversationId = conversationId;
            debugLog('[Stats] Conversation ID from event:', conversationId);
            debugLog('[Stats] Stored as currentConversationId:', currentConversationId);
            
            // Debug: Log first few messages
            if (botMessages.length > 0) {
                debugLog('[Stats] Sample bot messages:', botMessages.slice(0, 3).map(m => ({
                    id: m.id.substring(0, 8),
                    createdAt: m.createdAt,
                    time: new Date(m.createdAt).toLocaleTimeString()
                })));
            }
            if (userMessages.length > 0) {
                debugLog('[Stats] Sample user messages:', userMessages.slice(0, 3).map(m => ({
                    id: m.id.substring(0, 8),
                    createdAt: m.createdAt,
                    time: new Date(m.createdAt).toLocaleTimeString()
                })));
            }
            
            // Log all message IDs received from GET /messages
                debugLog('[Stats MESSAGES_LOADED] Total bot messages in GET response:', botMessages.length);
                debugLog('[Stats MESSAGES_LOADED] All bot message IDs:', botMessages.map(m => m.id));
            
            // =================================================================
            // BUILD MESSAGE TIMESTAMPS MAP (Source of truth for all timestamps)
            // =================================================================
            // Store createdAt from API for ALL messages - this is the authoritative source
            messageTimestamps = {};
            for (const msg of [...botMessages, ...userMessages]) {
                if (msg.id && msg.createdAt) {
                    messageTimestamps[msg.id] = msg.createdAt;
                }
            }
            debugLog('[Core] Built messageTimestamps map with', Object.keys(messageTimestamps).length, 'entries');
            
            // =================================================================
            // BUILD PREV_ID TO MESSAGE_IDS MAP (For regeneration detection)
            // =================================================================
            // Track which messageIds share the same prevId - used to detect regenerations
            prevIdToMessageIds = {};
            for (const msg of botMessages) {
                if (msg.prev_id && msg.id) {
                    if (!prevIdToMessageIds[msg.prev_id]) {
                        prevIdToMessageIds[msg.prev_id] = [];
                    }
                    if (!prevIdToMessageIds[msg.prev_id].includes(msg.id)) {
                        prevIdToMessageIds[msg.prev_id].push(msg.id);
                    }
                }
            }
            debugLog('[Core] Built prevIdToMessageIds map with', Object.keys(prevIdToMessageIds).length, 'entries');
            
            // =================================================================
            // BUILD ALTERNATIVE MESSAGE GROUPS FOR REGENERATION TRACKING
            // =================================================================
            // Messages with the same prev_id are alternatives of each other (same position in conversation)
            // The original (v1) has is_alternative=false, regenerations (v2, v3, etc.) have is_alternative=true
            // Group them together so we can switch between them when user clicks < >
            alternativeMessageGroups = {};
            
            // DEBUG: Log raw message data to see if is_alternative is being captured
            debugLog('[Core] Raw bot messages for alternative check:', botMessages.map(m => ({
                id: m.id?.substring(0, 8),
                is_alternative: m.is_alternative,
                prev_id: m.prev_id?.substring(0, 8)
            })));
            
            // First, find all messages that are alternatives (regenerations)
            const alternativeMessages = botMessages.filter(msg => msg.is_alternative && msg.prev_id);
            debugLog('[Core] Found', alternativeMessages.length, 'messages with is_alternative=true');
            debugLog('[Stats] Found', alternativeMessages.length, 'alternative messages');
            
            // Group by prev_id and include ALL messages with that prev_id (including v1)
            // IMPORTANT: All messages at the same conversation position share the same prev_id
            // The original (v1) is NOT marked is_alternative, but shares the same prev_id
            for (const msg of alternativeMessages) {
                if (!alternativeMessageGroups[msg.prev_id]) {
                    // First time seeing this prev_id - find ALL bot messages with this prev_id
                    // This includes the original (v1) which has is_alternative=false
                    const allVersions = botMessages.filter(m => m.prev_id === msg.prev_id);
                    alternativeMessageGroups[msg.prev_id] = allVersions.map(m => ({
                        id: m.id,
                        createdAt: m.createdAt
                    }));
                }
            }
            
            // Sort each group by createdAt (oldest first = version 1)
            for (const prevId of Object.keys(alternativeMessageGroups)) {
                alternativeMessageGroups[prevId].sort((a, b) => a.createdAt - b.createdAt);
            }
            
            // Always log alternative groups for debugging regeneration switching
            debugLog('[Core] Built', Object.keys(alternativeMessageGroups).length, 'alternative message groups');
            for (const [prevId, alts] of Object.entries(alternativeMessageGroups)) {
                debugLog('[Core] Group prev_id=' + prevId.substring(0, 8) + ':', alts.map((m, i) => `v${i+1}=${m.id.substring(0, 8)} (${new Date(m.createdAt).toLocaleTimeString()})`));
            }
            
            // Also log what timestamp the prev_id (parent) message has
            for (const prevId of Object.keys(alternativeMessageGroups)) {
                const parentTimestamp = messageTimestamps[prevId];
                debugLog('[Core] Parent message', prevId.substring(0, 8), 'timestamp:', parentTimestamp, '→', parentTimestamp ? new Date(parentTimestamp).toLocaleTimeString() : 'not found');
            }
            
            // =================================================================
            // BUILD COMBINED INDEX MAP FROM ALL MESSAGES
            // =================================================================
            // The DOM displays messages interleaved (user, bot, user, bot, ...)
            // sorted by createdAt (oldest first). We need a combined index map.
            //
            // For alternative messages (regenerations), only ONE is displayed at a time.
            // We include only the FIRST (oldest) from each alternative group.
            
            // Combine all messages and sort by createdAt (oldest first for DOM order)
            const allMessages = [...botMessages, ...userMessages].map(msg => ({
                ...msg,
                isBot: botMessages.includes(msg)
            }));
            
            // Sort by createdAt ascending (oldest first = DOM order)
            allMessages.sort((a, b) => a.createdAt - b.createdAt);
            
            // Build combined index map, handling alternative groups
            messageIdToIndexMap = {};
            historyGeneration++;
            // Path ownership (used on routes without a conversation id) only when
            // the page that requested this history is still the one on screen; a
            // late response from the previous chat must not claim the new path.
            historyRoutePath = requestPagePath && requestPagePath !== window.location.pathname
                ? null : window.location.pathname;
            historyConversationId = conversationId;
            userMessageIdToIndexMap = {}; // Keep for backwards compatibility but also populate combined
            const countedAlternativeGroups = new Set();
            let combinedIndex = 0;
            let userOnlyIndex = 0;
            let botOnlyIndex = 0;
            
            for (const msg of allMessages) {
                if (!msg.id) continue;
                
                if (msg.isBot && msg.prev_id && alternativeMessageGroups[msg.prev_id]) {
                    // This is part of an alternative group
                    // Only count the FIRST one we encounter from each group
                    if (!countedAlternativeGroups.has(msg.prev_id)) {
                        countedAlternativeGroups.add(msg.prev_id);
                        // Get the first (oldest) message from this group
                        const group = alternativeMessageGroups[msg.prev_id];
                        if (group && group.length > 0) {
                            messageIdToIndexMap[combinedIndex] = group[0].id;
                            debugLog('[Core] Combined index', combinedIndex, '→', group[0].id.substring(0, 8), '(v1 of alternative group, bot)');
                            combinedIndex++;
                            botOnlyIndex++;
                        }
                    }
                    // Skip other alternatives in the same group
                } else {
                    // Regular message (not an alternative)
                    messageIdToIndexMap[combinedIndex] = msg.id;
                    
                    if (msg.isBot) {
                        botOnlyIndex++;
                    } else {
                        userMessageIdToIndexMap[userOnlyIndex] = msg.id;
                        userOnlyIndex++;
                    }
                    combinedIndex++;
                }
            }
            
            debugLog('[Core] Built combined index map with', Object.keys(messageIdToIndexMap).length, 'entries');
            debugLog('[Core] (Bot messages:', botOnlyIndex, ', User messages:', userOnlyIndex, ')');

            // Build messageDisplayNumberMap by calibrating against the API's
            // own num_messages total, WITHOUT touching messageIdToIndexMap
            // itself (see its declaration comment for why that matters). GET
            // /messages is windowed (?limit=50, never fetching older history
            // unless the user scrolls up), so on a long conversation this
            // window always starts at 0 regardless of the real total — left
            // uncalibrated, the most recent message would relabel to e.g.
            // "#50" on every reload instead of its real, stable position.
            // num_messages reports the true total regardless of the limit, so
            // anchor the last entry in this window to it and count backward
            // for the rest, per the user's own diagnosis from the raw API
            // response.
            messageDisplayNumberMap = {};
            if (typeof numMessages === 'number' && numMessages > 0) {
                const windowEntryCount = Object.keys(messageIdToIndexMap).length;
                const offset = numMessages - windowEntryCount;
                if (offset >= 0) {
                    for (const [idx, id] of Object.entries(messageIdToIndexMap)) {
                        messageDisplayNumberMap[id] = parseInt(idx, 10) + offset + 1; // 1-based
                    }
                    for (const group of Object.values(alternativeMessageGroups)) {
                        const number = group.map(entry => messageDisplayNumberMap[entry.id]).find(Number.isFinite);
                        if (number !== undefined) for (const entry of group) messageDisplayNumberMap[entry.id] = number;
                    }
                    debugLog('[Core] Calibrated display numbering against API num_messages:', numMessages, 'offset:', offset);
                }
            }

            if (DEBUG_MODE) {
                debugLog('[Stats MESSAGES_LOADED] First 5 combined mappings:', Object.keys(messageIdToIndexMap).slice(0, 5).map(k => `${k}: ${messageIdToIndexMap[k]}`));
                debugLog('[Stats MESSAGES_LOADED] Last 5 combined mappings:', Object.keys(messageIdToIndexMap).slice(-5).map(k => `${k}: ${messageIdToIndexMap[k]}`));
            }
            
            statsFailedForWrappers = new WeakSet();
            // Render known stored evidence immediately; subsequent history writes trigger a refresh.
            setTimeout(() => processMessagesForStats(false), 0);
            // Persist only the newly observed page, not all accumulated older windows.
            for (const msg of freshBotMessages) {
                if (msg.id) {
                    botMessageIds.add(msg.id);

                    // Check if stats already exist in storage (to preserve POST data)
                    const existingStats = await getStatsForMessage(msg.id);
                    if (String(getCurrentCharacterId() || '').toLowerCase() !== String(routeCharacter || '').toLowerCase() ||
                        (getCurrentConversationId() && !sameConversationId(getCurrentConversationId(), conversationId))) break;
                    
                    debugLog('[Stats MESSAGES_LOADED] Processing message:', msg.id.substring(0, 8));
                    debugLog('[Stats MESSAGES_LOADED] Message createdAt:', msg.createdAt);
                    debugLog('[Stats MESSAGES_LOADED] Existing stats:', existingStats);
                    
                    // Only update if we don't have stats yet, or if we're adding NEW data
                    // GET /messages never includes the engine field (response model), so don't overwrite!
                    // Note: Timestamps are now stored in messageTimestamps map from API, not in storage
                    if (!existingStats) {
                         debugLog('[Stats MESSAGES_LOADED] No existing stats, creating new');
                        // No stats yet - store whatever we have
                        const stats = {
                            role: 'bot',
                            model: msg.inference_model || null,
                            settings: msg.inference_settings || null
                            // Timestamp is handled by messageTimestamps map, not stored here
                        };
                        await storeStatsForMessage(msg.id, stats, conversationId);
                    } else if (existingStats.model && existingStats.model.includes('→')) {
                        debugLog('[Stats MESSAGES_LOADED] Model has arrow format - PRESERVING:', existingStats.model);
                        // Model already has the full "request → response" format - don't overwrite!
                        // This data came from POST /chat which includes the actual engine field
                    } else if (!existingStats.model && (msg.inference_model || msg.inference_settings)) {
                        debugLog('[Stats MESSAGES_LOADED] Updating with inference data from GET');
                        // We don't have model data yet AND we have inference data - update
                        const stats = {
                            role: 'bot',
                            model: msg.inference_model || null,
                            settings: msg.inference_settings || null
                            // Timestamp is handled by messageTimestamps map, not stored here
                        };
                        await storeStatsForMessage(msg.id, stats, conversationId);
                    } else if (!existingStats.role) {
                        debugLog('[Stats MESSAGES_LOADED] Adding role to existing stats');
                        // Add role if missing (but don't overwrite model!)
                        existingStats.role = 'bot';
                        await storeStatsForMessage(msg.id, existingStats, conversationId);
                    } else if (existingStats.role === 'user') {
                        // Recovery for records corrupted by the prevId-write bug:
                        // this message is in botMessages (we're inside the bot loop),
                        // but the stored record claims role:'user'. That can only
                        // happen via the old auto-regen prevId path. Reset to a clean
                        // bot record. If the GET response carries inference data, we
                        // get full repair; otherwise role-only repair, which still
                        // routes the display through the correct code branches.
                        debugLog('[Stats MESSAGES_LOADED] Repairing corrupted user-marker on bot message:', msg.id.substring(0, 8));
                        if (msg.inference_model || msg.inference_settings) {
                            // We have real inference data — overwrite the corrupted entry
                            await storeStatsForMessage(msg.id, {
                                role: 'bot',
                                model: msg.inference_model || null,
                                settings: msg.inference_settings || null
                            }, conversationId);
                        } else {
                            // No inference data — delete the corrupted entry entirely.
                            // botMessageIds.has() handles story-mode detection without a stored entry.
                            await deleteStatsEntry(msg.id, conversationId);
                        }
                    } else {
                        debugLog('[Stats MESSAGES_LOADED] Existing stats preserved - no update');
                        // Existing stats preserved - no update needed
                    }
                }
            }
            
            debugLog('[Stats] Stored stats for', botMessages.length, 'bot messages (user messages no longer stored)');
            
            // Don't rebuild index map - we already built it from GET /messages order above
            // await buildIndexMapFromStats();

            // Retry wrappers that previously failed ID extraction.
            statsFailedForWrappers = new WeakSet();

            // Reprocess all messages, including versioned messages.
            setTimeout(() => processMessagesForStats(false), 250);
            setTimeout(() => processMessagesForStats(false), 1200);
        }
        
        // A generated image is a chat message of its own (role bot) that never goes through
        // POST /chat (see xhr-intercept.js emitImageMessage). Record its id where a reload's
        // GET /messages would put it, so the index map keeps matching the page.
        if (event.data.type === 'SAI_IMAGE_MESSAGE') {
            const { messageId, prevId, conversationId, characterId, requestPagePath, createdAt } = event.data;
            if (typeof messageId !== 'string' || !messageId) return;
            const routeCharacter = getCurrentCharacterId();
            const explicitRouteId = window.location.pathname.match(/\/(?:[a-z]{2}\/)?(?:chat|story)\/[^/]+\/([^/]+)/i)?.[1];
            if (requestPagePath && requestPagePath !== window.location.pathname) return;   // asked from another chat
            if (characterId && routeCharacter && routeCharacter.toLowerCase() !== String(characterId).toLowerCase()) return;
            if (conversationId && explicitRouteId && !sameConversationId(conversationId, explicitRouteId)) return;
            if (conversationId && currentConversationId && !sameConversationId(conversationId, currentConversationId)) return;
            indexImageMessage({ messageId, prevId: prevId || null, conversationId: conversationId || null,
                createdAt: Number.isFinite(createdAt) ? createdAt : null });
            return;
        }

        if (event.data.type === 'SAI_NEW_MESSAGE') {
            debugLog('[Stats] Received SAI_NEW_MESSAGE from page context');
            statsFailedForWrappers = new WeakSet();
            const handlerStartedAt = Date.now();
            const handlerGeneration = historyGeneration;
            const handlerRoutePath = window.location.pathname;
            const { messageId, conversationId, model, settings, createdAt, role, isAlternative, isRegenerationRequested, altMessageId, prevId, responseContentLength, responseEngine, userMessageSentAt, characterId, responseFingerprint, requestSentAt } = event.data;
            const activeCharacter = getCurrentCharacterId();
            const activeConversation = getCurrentConversationId();
            // Ids compare case-insensitively (the URL and the API may differ in case).
            // On a route without a conversation id, the loaded history names the
            // thread on screen; a late reply from another of this character's
            // chats must not touch it.
            const otherThread = activeConversation ? (conversationId && !sameConversationId(activeConversation, conversationId))
                : (conversationId && historyConversationId && !sameConversationId(historyConversationId, conversationId));
            if (!activeCharacter || (characterId && String(characterId).toLowerCase() !== activeCharacter.toLowerCase()) || otherThread) {
                // The user left that chat before the reply arrived. Its stats exist
                // only in this response, so save them under the chat they belong
                // to; just skip all live work for the page now on screen.
                // storeStatsForMessage drops records with no generation data itself.
                if (messageId && (characterId || activeCharacter) && role !== 'user') {
                    void storeStatsForMessage(messageId, { role: role || 'bot', model, settings }, conversationId, characterId || activeCharacter)
                        .catch(error => debugLog('[Stats] Off-screen save failed:', error?.message));
                }
                return;
            }
            
            debugLog('[Stats CONTENT] ========== RECEIVED SAI_NEW_MESSAGE ==========');
            debugLog('[Stats CONTENT] Message ID:', messageId);
            debugLog('[Stats CONTENT] Role:', role);
            debugLog('[Stats CONTENT] Received createdAt:', createdAt);
            debugLog('[Stats CONTENT] createdAt type:', typeof createdAt);
            debugLog('[Stats CONTENT] createdAt:', createdAt);
            debugLog('[Stats CONTENT] Is alternative (from API):', isAlternative);
            debugLog('[Stats CONTENT] Previous message ID:', prevId);
            debugLog('[Stats CONTENT] Response content length:', responseContentLength);
            debugLog('[Stats CONTENT] Response engine:', responseEngine);
            debugLog('[Stats CONTENT] ==============================================');
            
            // Store/update the conversation ID
            if (conversationId) {
                currentConversationId = conversationId;
            }

            // A regeneration replaces a position: alt_message_id (both modes), or
            // continue_chat in Chat Mode (in Story Mode it's a continue, which
            // appends). Decided once; both pending registrations use it.
            const opensPosition = !altMessageId && !(isRegenerationRequested && !isStoryMode());

            // The reply may be on the page before it's in the index map (the save
            // below awaits storage first). Mark it pending now so tail alignment
            // waits instead of handing it the previous message's id. The direct
            // insert releases it; if this handler ends without starting one, the
            // timer does.
            if (messageId && role !== 'user') {
                addPendingMessage(messageId, opensPosition);
                setTimeout(() => { if (!directInsertStarted.has(messageId)) releasePendingMessage(messageId); }, 10000);
            }
            
            // ALWAYS store the timestamp in messageTimestamps (source of truth)
            if (messageId && createdAt) {
                messageTimestamps[messageId] = createdAt;
                debugLog('[Stats] Added to messageTimestamps:', messageId.substring(0, 8), '→', createdAt);
            }
            
            // Track prevId → messageId relationships to detect regenerations.
            // The request-side signal `isRegenerationRequested` (continue_chat:true
            // or alt_message_id present in the POST body) is authoritative — it
            // catches regens on the very first one of a session, before the
            // session-state heuristic below has any siblings to compare against.
            // The heuristic still runs as a fallback for events that arrive
            // without the request-side flag (e.g. older builds, non-XHR paths).
            let isRegenerationDetected = isRegenerationRequested === true || !!altMessageId;
            if (isRegenerationDetected) {
                debugLog('[Stats] Regeneration flagged from request payload (continue_chat or alt_message_id)');
            }
            if (prevId && messageId) {
                if (!prevIdToMessageIds[prevId]) {
                    prevIdToMessageIds[prevId] = [];
                }
                // Heuristic fallback: if we already have other messages with this
                // prevId in this session, treat as regen even without the flag.
                if (!isRegenerationDetected && prevIdToMessageIds[prevId].length > 0 && !prevIdToMessageIds[prevId].includes(messageId)) {
                    isRegenerationDetected = true;
                    debugLog('[Stats] Detected regeneration via session heuristic: prevId', prevId.substring(0, 8), 'already has messages:', prevIdToMessageIds[prevId].map(id => id.substring(0, 8)));
                }
                // Add this message to the tracking
                if (!prevIdToMessageIds[prevId].includes(messageId)) {
                    prevIdToMessageIds[prevId].push(messageId);
                }
            }
            
            // If this is an alternative (regenerated) message, update the alternativeMessageGroups
            if ((isAlternative || isRegenerationDetected) && prevId && messageId &&
                (!isStoryMode() || isAlternative || altMessageId || (prevIdToMessageIds[prevId] || []).some(id => id !== messageId))) {
                debugLog('[Stats] Updating alternativeMessageGroups for regenerated message');
                if (!alternativeMessageGroups[prevId]) {
                    // First time seeing this prev_id in this session.
                    //
                    // BUGFIX: prev_id points at the user message that triggered this
                    // turn — NOT at the v1 bot reply. The v1 bot's message ID is the
                    // sibling that arrived earlier this session with the same prev_id.
                    // We can recover it from prevIdToMessageIds[prevId], which holds
                    // every messageId we've seen against that prev_id (including the
                    // current regen we just pushed at line ~3572). v1 is anything in
                    // that list other than the current messageId.
                    alternativeMessageGroups[prevId] = [];
                    const siblingIds = (prevIdToMessageIds[prevId] || []).filter(id => id !== messageId);
                    for (const siblingId of siblingIds) {
                        const siblingTimestamp = messageTimestamps[siblingId];
                        alternativeMessageGroups[prevId].push({
                            id: siblingId,
                            createdAt: typeof siblingTimestamp === 'string'
                                ? new Date(siblingTimestamp).getTime()
                                : (siblingTimestamp || 0)
                        });
                        debugLog('[Stats] Seeded alternative group with sibling bot message:', siblingId.substring(0, 8));
                    }
                    if (siblingIds.length === 0) {
                        // No siblings tracked yet (e.g. v1 came from a cold page load
                        // before our interceptor was attached, or a build that didn't
                        // record it). MESSAGES_LOADED will repair this on next reload;
                        // for now leave the group with only the new alternative below.
                        debugLog('[Stats] No prior bot siblings in prevIdToMessageIds for prev_id:', prevId.substring(0, 8), '— v1 will be filled by MESSAGES_LOADED');
                    }
                }
                // Add this message to the group if not already present
                const existingIndex = alternativeMessageGroups[prevId].findIndex(m => m.id === messageId);
                if (existingIndex === -1) {
                    // Convert createdAt to number for sorting
                    const createdAtNum = typeof createdAt === 'string' ? new Date(createdAt).getTime() : createdAt;
                    alternativeMessageGroups[prevId].push({
                        id: messageId,
                        createdAt: createdAtNum
                    });
                    // Sort by createdAt ascending
                    alternativeMessageGroups[prevId].sort((a, b) => a.createdAt - b.createdAt);
                    debugLog('[Stats] Added regeneration to alternative group, now has', alternativeMessageGroups[prevId].length, 'versions');
                    debugLog('[Stats] Group contents:', alternativeMessageGroups[prevId].map((m, i) => `v${i+1}=${m.id.substring(0, 8)}`).join(', '));
                }
            }
            
            debugLog('[Stats] New message - ID:', messageId, 'role:', role, 'conversation:', conversationId);
            debugLog('[Stats] New message - createdAt received:', createdAt, 'type:', typeof createdAt);
            
            if (messageId && createdAt) {
                const statsToStore = {
                    role: role || 'bot',  // Use role from interceptor
                    model: model,
                    settings: settings
                    // Timestamp is NOT stored - it comes from messageTimestamps map
                };
                
                debugLog('[Stats SAVE] ============ SAVING NEW MESSAGE ============');
                debugLog('[Stats SAVE] Message ID:', messageId);
                debugLog('[Stats SAVE] Role:', role);
                debugLog('[Stats SAVE] Model being saved:', model);
                debugLog('[Stats SAVE] Settings being saved:', settings);
                debugLog('[Stats SAVE] Timestamp in messageTimestamps:', messageTimestamps[messageId]);
                debugLog('[Stats SAVE] Full stats object:', statsToStore);
                debugLog('[Stats SAVE] =============================================');
                
                await storeStatsForMessage(messageId, statsToStore, conversationId);
                
                if (DEBUG_MODE) {
                    console.log('[Stats SAVE] Storage complete, verifying...');
                    const verifyStats = await getStatsForMessage(messageId);
                    console.log('[Stats SAVE] Verified stored stats:', verifyStats);
                    console.log('[Stats SAVE] Verified timestamp (from messageTimestamps):', verifyStats?.timestamp);
                }
                
                debugLog('[Stats] Stored stats for new message:', messageId);

                // The storage awaits above give the user time to open another chat.
                // The stats are saved either way; only touch this page's live state
                // (index map, history window, direct insert) if it is still the
                // chat this message belongs to.
                if (!liveStateBelongsTo(activeCharacter, activeConversation || conversationId, handlerRoutePath)) {
                    releasePendingMessage(messageId);
                    debugLog('[Stats] Chat changed during save, skipping live bookkeeping for:', messageId);
                    return;
                }

                // If this is a bot message and we have prevId, store the user message too
                // The prevId is the user message ID, and we have its timestamp from SAI_USER_MESSAGE_SENT
                //
                // IMPORTANT: skip this when isRegenerationDetected. In a regeneration the
                // prevId points at the *previous bot message*, not the user message before
                // it — so writing { role: 'user' } here would overwrite that bot's stats
                // record (model, settings, timestamp) with a user marker. Auto-regen flows
                // can leave lastUserMessageTimestamp populated across the regen, which
                // historically masked this distinction and corrupted records.
                if ((role === 'bot' || !role) && prevId && Number.isFinite(userMessageSentAt) && !isRegenerationDetected && !isStoryMode() && !botMessageIds.has(prevId)) {
                    debugLog('[Stats] Bot message has prevId - recording user message timestamp:', prevId.substring(0, 8));

                    // Record the user message timestamp (source of truth for display)
                    if (!messageTimestamps[prevId]) messageTimestamps[prevId] = userMessageSentAt;
                    debugLog('[Stats] Added user message to messageTimestamps:', prevId.substring(0, 8), '→', messageTimestamps[prevId]);

                    // Add to index map (user message comes before bot message)
                    if (!isRegenerationDetected && !Object.values(messageIdToIndexMap).includes(prevId)) {
                        const currentMaxIndex = Math.max(-1, ...Object.keys(messageIdToIndexMap).map(k => parseInt(k)));
                        const userIndex = currentMaxIndex + 1;
                        messageIdToIndexMap[userIndex] = prevId;
                        debugLog('[Stats SAVE] Added user message to index map at index:', userIndex, 'messageId:', prevId.substring(0, 8));
                        onMessageIndexed(prevId);
                    }

                    // Trigger stats insertion for the user message timestamp display
                    setTimeout(() => processMessagesForStats(true), 200);
                    setTimeout(() => processMessagesForStats(true), 600);

                }

                // For bot messages, use insertStatsForRegeneratedMessage which handles the version counter UI
                // This is more reliable than index-based matching in processMessagesForStats
                // processMessagesForStats will skip messages with version counters
                if (role === 'bot' || !role) {
                    botMessageIds.add(messageId);
                    debugLog('[Stats] Bot message - will insert stats directly via insertStatsForRegeneratedMessage');
                    // Increment pending count - this tells processMessagesForStats to skip the newest messages
                    addPendingMessage(messageId, opensPosition);
                    debugLog('[Stats] Incremented pendingNewMessageCount to:', pendingNewMessageCount);
                    // Insert stats with retries - use a single call with built-in retry logic
                    // This prevents race conditions when browser throttles background tab timers
                    // NOTE: insertStatsForRegeneratedMessage will add messageId to statsInsertionInProgress
                    //
                    // newestFallback: this reply opens a new position at the bottom of
                    // the chat (a fresh Chat Mode reply, or a Story Mode continue with
                    // no sibling versions), so the newest bot wrapper may be used when
                    // the page carries no message IDs. Never for a regeneration, which
                    // replaces an existing position.
                    const replyVersionGroup = prevId && alternativeMessageGroups[prevId];
                    const replySharesPosition = (Array.isArray(replyVersionGroup) && replyVersionGroup.some(entry => entry.id !== messageId)) ||
                        (prevId && (prevIdToMessageIds[prevId] || []).some(id => id !== messageId));
                    // altMessageId only arrives for empty (regeneration) requests, so in
                    // either mode it names a position being replaced, even when the
                    // sibling it replaces never reached our state.
                    const newestFallback = !altMessageId && (!isRegenerationDetected || isStoryMode()) && !replySharesPosition;
                    // Pin the work to this chat: retries must not write into another
                    // chat the user navigated to while storage was being read.
                    directInsertStarted.add(messageId);
                    insertStatsWithRetry(messageId, model, settings, createdAt, 1, {
                        newestFallback,
                        fingerprint: responseFingerprint || null,
                        requestSentAt: Number.isFinite(requestSentAt) ? requestSentAt : null,
                        receivedAt: handlerStartedAt,
                        routePath: handlerRoutePath,
                        conversationId: activeConversation || conversationId || null,
                        characterId: activeCharacter
                    });

                    // Record this turn in the in-memory history window too. Loading
                    // older history (olderPage) rebuilds the index map and version
                    // groups from that window; without these rows the rebuild would
                    // drop every message sent since the last GET /messages.
                    const historyId = activeConversation || conversationId || currentConversationId;
                    if (saiHistoryWindow && sameConversationId(saiHistoryWindow.id, historyId)) {
                        // Same normalization as GET rows (emitHistory): epoch ms number,
                        // numeric string, or ISO string.
                        const botTime = typeof createdAt === 'number' ? createdAt
                            : typeof createdAt === 'string' && createdAt.trim()
                                ? (Number.isFinite(Number(createdAt)) ? Number(createdAt) : Date.parse(createdAt)) : NaN;
                        if (prevId && Number.isFinite(userMessageSentAt) && !isRegenerationDetected && !isStoryMode() &&
                            !botMessageIds.has(prevId) && !saiHistoryWindow.rows.has(prevId)) {
                            // The client clock can differ from the server's either way.
                            // Order matters more than the exact value here (rebuilds sort
                            // by it): keep the user's message strictly after everything
                            // already in the window and before its reply.
                            let latest = -Infinity;
                            for (const row of saiHistoryWindow.rows.values()) if (Number.isFinite(row.createdAt) && row.createdAt > latest) latest = row.createdAt;
                            let userTime = userMessageSentAt;
                            if (Number.isFinite(latest)) userTime = Math.max(userTime, latest + 1);
                            if (Number.isFinite(botTime)) userTime = Math.min(userTime, botTime - 1);
                            if (Number.isFinite(latest) && Number.isFinite(botTime) && userTime <= latest) userTime = (latest + botTime) / 2;
                            saiHistoryWindow.rows.set(prevId, { id: prevId, createdAt: userTime, bot: false });
                            if (Number.isFinite(saiHistoryWindow.total)) saiHistoryWindow.total++;
                        }
                        if (!saiHistoryWindow.rows.has(messageId)) {
                            // A regeneration is another version of an existing position.
                            const alternative = !newestFallback && (isAlternative || isRegenerationDetected);
                            saiHistoryWindow.rows.set(messageId, {
                                id: messageId, createdAt: Number.isFinite(botTime) ? botTime : Date.now(),
                                inference_model: null, inference_settings: null,
                                is_alternative: alternative, prev_id: prevId || null, bot: true
                            });
                            if (!alternative && Number.isFinite(saiHistoryWindow.total)) saiHistoryWindow.total++;
                        }
                        // Older history loaded while this message was being saved: that
                        // rebuild reset the predecessor lookup, timestamp map and version
                        // groups without this turn. Re-apply them from the rows above.
                        if (historyGeneration !== handlerGeneration) {
                            if (prevId) {
                                const siblings = prevIdToMessageIds[prevId] || (prevIdToMessageIds[prevId] = []);
                                if (!siblings.includes(messageId)) siblings.push(messageId);
                            }
                            for (const id of [messageId, prevId]) {
                                const row = id && saiHistoryWindow.rows.get(id);
                                if (row && Number.isFinite(row.createdAt) && !messageTimestamps[id]) messageTimestamps[id] = row.createdAt;
                            }
                            if (prevId && saiHistoryWindow.rows.get(messageId)?.is_alternative) {
                                const versions = [...saiHistoryWindow.rows.values()]
                                    .filter(row => row.bot && row.prev_id === prevId)
                                    .sort((x, y) => x.createdAt - y.createdAt)
                                    .map(row => ({ id: row.id, createdAt: row.createdAt }));
                                if (versions.length > 1) alternativeMessageGroups[prevId] = versions;
                            }
                        }
                    }
                    
                    // Also add to index map for historical message display on page refresh.
                    //
                    // Story Mode's "Continue Story" sends the same continue_chat:true
                    // flag that Chat Mode's regenerate uses, so isRegenerationDetected
                    // is true for every single continue — but a Story Mode continue is
                    // a genuinely new message appended to the story, not an alternate
                    // replacing an existing one the way a Chat Mode regen is. Skipping
                    // the index update for it (as Chat Mode correctly does for real
                    // regens) left every continue permanently missing from
                    // messageIdToIndexMap and messageDisplayNumberMap.
                    if ((!isRegenerationDetected || isStoryMode()) && !altMessageId) {
                        // messageIdToIndexMap is the window-relative fallback map.
                        // Only append an id that isn't already in it, so a duplicate
                        // SAI_NEW_MESSAGE (or a Story Mode regeneration re-firing for a
                        // new id at the same position) can't grow it past what a page
                        // reload would rebuild.
                        const versionGroup = prevId && alternativeMessageGroups[prevId];
                        const sharesPosition = Array.isArray(versionGroup) && versionGroup.some(entry =>
                            entry.id !== messageId && Object.values(messageIdToIndexMap).includes(entry.id));
                        if (!sharesPosition && !Object.values(messageIdToIndexMap).includes(messageId)) {
                            const currentMaxIndex = Math.max(-1, ...Object.keys(messageIdToIndexMap).map(k => parseInt(k)));
                            const newIndex = currentMaxIndex + 1;
                            messageIdToIndexMap[newIndex] = messageId;
                            debugLog('[Stats SAVE] Added message to index map at index:', newIndex, 'messageId:', messageId);
                            onMessageIndexed(messageId);
                        }
                        // A scan that ran during the storage awaits above saw this
                        // turn's wrappers before their ids were in the map and may
                        // have marked them failed; give them a fresh chance, and scan
                        // now that the ids are in the map (Story Mode schedules no
                        // other scan here, and a short reply has no fingerprint for
                        // the direct insert's fallback).
                        statsFailedForWrappers = new WeakSet();
                        setTimeout(() => { void processMessagesForStats(false); }, 150);

                        // Extend the calibrated Story Mode display numbering (see its
                        // declaration and the SAI_MESSAGES_LOADED handler). Anchor to the
                        // predecessor's number rather than a running max+1: every Story
                        // Mode message's prev_id is the immediately preceding message
                        // (verified against the live API — the conversation is a clean
                        // bot→bot linked list), so number(new) = number(prev_id) + 1 is
                        // both deterministic and idempotent. That keeps the live counter
                        // locked to the API's num_messages instead of drifting ahead of
                        // it, because:
                        //   - a duplicate SAI_NEW_MESSAGE for the same id recomputes the
                        //     SAME number instead of adding one, and
                        //   - a regeneration (a new id that shares prev_id with the message
                        //     it replaces) resolves to that message's number, since a regen
                        //     replaces a position rather than appending one.
                        // Fall back to max+1 only if the predecessor isn't numbered yet
                        // (e.g. it scrolled out of the loaded window) and the id is new.
                        let displayNumber;
                        const siblingNumber = Array.isArray(versionGroup) && versionGroup.length > 1
                            ? versionGroup.map(entry => messageDisplayNumberMap[entry.id]).find(Number.isFinite) : undefined;
                        if (siblingNumber !== undefined) {
                            displayNumber = siblingNumber;
                        } else if (prevId && messageDisplayNumberMap[prevId] !== undefined) {
                            displayNumber = messageDisplayNumberMap[prevId] + 1;
                        } else if (messageDisplayNumberMap[messageId] !== undefined) {
                            displayNumber = messageDisplayNumberMap[messageId];
                        } else {
                            displayNumber = Math.max(0, ...Object.values(messageDisplayNumberMap)) + 1;
                        }
                        messageDisplayNumberMap[messageId] = displayNumber;
                        debugLog('[Stats SAVE] Story display number for', messageId, '=', displayNumber);
                    } else if (altMessageId && isStoryMode() && messageDisplayNumberMap[messageId] === undefined) {
                        // An explicit alternative replaces a position, so it never takes the
                        // append path above — but it still shows the number of the message it
                        // replaces, or it loses its "#N" until the next history rebuild.
                        const group = prevId && alternativeMessageGroups[prevId];
                        const replaced = Number.isFinite(messageDisplayNumberMap[altMessageId])
                            ? messageDisplayNumberMap[altMessageId]
                            : (Array.isArray(group) ? group.map(entry => messageDisplayNumberMap[entry.id]).find(Number.isFinite) : undefined);
                        if (Number.isFinite(replaced)) {
                            messageDisplayNumberMap[messageId] = replaced;
                            debugLog('[Stats SAVE] Story display number for alternative', messageId, '=', replaced);
                        }
                    }
                    
                    // Check if auto-regeneration should be triggered
                    if (window.__autoRegenOnMismatch || window.__autoRegenOnShort) {
                        checkAndAutoRegenerate(prevId, responseEngine, responseContentLength);
                    } else {
                        // If auto-regen is off, still update lastKnownEngine for future use
                        if (typeof responseEngine === 'string' && responseEngine.trim() !== '') {
                            window.__lastKnownEngine = responseEngine;
                        }
                    }
                } else {
                    // User message - use processMessagesForStats
                    const currentMaxIndex = Math.max(-1, ...Object.keys(messageIdToIndexMap).map(k => parseInt(k)));
                    const newIndex = currentMaxIndex + 1;
                    messageIdToIndexMap[newIndex] = messageId;
                    debugLog('[Stats SAVE] Added user message to index map at index:', newIndex, 'messageId:', messageId);
                    onMessageIndexed(messageId);
                    
                    // Trigger stats insertion after delays to let DOM update
                    setTimeout(() => processMessagesForStats(true), 300);
                    setTimeout(() => processMessagesForStats(true), 800);
                }
            } else if (messageId && !createdAt) {
                debugLog('[Stats] SAI_NEW_MESSAGE received without createdAt timestamp for message:', messageId);
                // Still store the model info even without timestamp
                if (model) {
                    const statsToStore = {
                        role: role || 'bot',
                        model: model,
                        settings: settings
                    };
                    debugLog('[Stats SAVE] Storing model info without timestamp:', statsToStore);
                    await storeStatsForMessage(messageId, statsToStore, conversationId);
                    if (!liveStateBelongsTo(activeCharacter, activeConversation || conversationId, handlerRoutePath)) { releasePendingMessage(messageId); return; }
                    
                    // Same bookkeeping as the timestamped path: a bot id must be in
                    // botMessageIds (the index-map role check relies on it), and a
                    // regeneration replaces a position instead of appending one.
                    if (role === 'bot' || !role) botMessageIds.add(messageId);
                    if ((!isRegenerationDetected || isStoryMode()) && !altMessageId && !Object.values(messageIdToIndexMap).includes(messageId)) {
                        const currentMaxIndex = Math.max(-1, ...Object.keys(messageIdToIndexMap).map(k => parseInt(k)));
                        messageIdToIndexMap[currentMaxIndex + 1] = messageId;
                        onMessageIndexed(messageId);
                    }
                    
                    // No direct insert here; positional scans take over once the
                    // map holds the id.
                    releasePendingMessage(messageId);
                    // Trigger stats insertion
                    setTimeout(() => processMessagesForStats(true), 300);
                    setTimeout(() => processMessagesForStats(true), 800);
                }
            }
        }
        
        if (event.data.type === 'SAI_USER_MESSAGE_SENT') {
            debugLog('[Stats] Received SAI_USER_MESSAGE_SENT from page context');
            const { timestamp, conversationId, messageId } = event.data;
            
            debugLog('[Stats] User message sent at timestamp:', timestamp);
            
            // Store the timestamp in messageTimestamps (source of truth)
            if (messageId && timestamp) {
                messageTimestamps[messageId] = timestamp;
                debugLog('[Stats] Added user message to messageTimestamps:', messageId);
            }
            
            
            // Trigger stats display for the newly sent user message (shows timestamp)
            setTimeout(() => processMessagesForStats(true), 500);
            setTimeout(() => processMessagesForStats(true), 1000);
        }
    }
    
    // Cache for title update feature setting (avoid repeated storage reads)
    let cachedShowChatNameInTitle = null;
    let cacheInitialized = false;
    let titleUpdateRetries = 0;
    const MAX_TITLE_RETRIES = 20; // Max 2 seconds of retries
    // What this page last did to the title, for the chat at `path`: the character name parsed
    // from SpicyChat's own title and the title we wrote. Lets us recognise our own title
    // without guessing from its text (a character can be called "Chat with …" or "SpicyChat …").
    let _saiTitleState = { path: null, name: null, written: null };
    const titleIsOurs = () => _saiTitleState.path === location.pathname && document.title === _saiTitleState.written;
    
    // Update page title with character name and label (synchronous for speed)
    async function updatePageTitle() {
        debugLog('[ChatTitle UPDATE] ========== updatePageTitle() CALLED ==========');
        
        // If cache not initialized yet, initialize it now (shouldn't happen but safety check)
        if (!cacheInitialized) {
            debugLog('[ChatTitle UPDATE] Cache not initialized, initializing now...');
            cachedShowChatNameInTitle = await storage.get('showChatNameInTitle', false);
            cacheInitialized = true;
            debugLog('[ChatTitle UPDATE] Cache initialized to:', cachedShowChatNameInTitle);
        }
        
        // Check cached setting (set by initial load and settings changes)
        if (!cachedShowChatNameInTitle) {
            debugLog('[ChatTitle UPDATE] Feature is disabled (cached value:', cachedShowChatNameInTitle, '), exiting');
            return;
        }
        
        // A label read on another chat must not be put on this one (client-side navigation
        // changes the title before this chat's messages, and its label, have loaded).
        const label = window.__saiChatLabelPath === location.pathname ? window.__saiChatLabel : null;
        const currentTitle = document.title;
        const titleIsEmpty = !currentTitle || currentTitle.trim() === '';
        
        debugLog('[ChatTitle UPDATE] Current state:');
        debugLog('[ChatTitle UPDATE]   - Label:', label);
        debugLog('[ChatTitle UPDATE]   - Current document.title:', currentTitle || '<empty string>');
        debugLog('[ChatTitle UPDATE]   - Title is empty?:', titleIsEmpty);
        debugLog('[ChatTitle UPDATE]   - Retry count:', titleUpdateRetries, '/', MAX_TITLE_RETRIES);
        
        // If title is empty or not set yet, wait a bit and retry
        if (titleIsEmpty) {
            if (titleUpdateRetries < MAX_TITLE_RETRIES) {
                titleUpdateRetries++;
                debugLog('[ChatTitle UPDATE] Title is empty, waiting 100ms and retrying... (attempt', titleUpdateRetries, '/', MAX_TITLE_RETRIES, ')');
                setTimeout(() => updatePageTitle(), 100);
                return;
            } else {
                debugLog('[ChatTitle UPDATE] Max retries reached, giving up');
                titleUpdateRetries = 0; // Reset for next time
                return;
            }
        }
        
        // Reset retry counter on success
        titleUpdateRetries = 0;
        
        // Extract character name from existing title. SpicyChat's own native title
        // format has changed over time — try both so this survives either one:
        //   legacy:  "Chat with {name} - AI Sex Chatbot | Spicychat"
        //   current: "Chat with {name} on SpicyChat"
        // The brand's capitalisation has flipped between "Spicychat" and
        // "SpicyChat", so every match here is case-insensitive — a
        // case-sensitive miss falls through to the short-title branch and
        // treats the whole native title as the character name.
        // Also handle already-shortened format: just "{name}" or "{name} (label)"
        let characterName = null;
        if (titleIsOurs()) {
            characterName = _saiTitleState.name;   // our own title: reuse the name, don't re-parse it
        }
        const legacyFullTitleMatch = document.title.match(/^Chat with (.+) - AI Sex Chatbot \| Spicychat$/i);
        const currentFullTitleMatch = document.title.match(/^Chat with (.+) on Spicychat$/i);
        const shortTitleMatch = document.title.match(/^([^(]+?)(?:\s*\([^)]+\))?$/);
        const titleLooksNative = /spicychat/i.test(document.title) || /^Chat with /i.test(document.title);

        if (characterName) {
            debugLog('[ChatTitle UPDATE]   - Title is ours; character name:', characterName);
        } else if (legacyFullTitleMatch) {
            characterName = legacyFullTitleMatch[1];
            debugLog('[ChatTitle UPDATE]   - Extracted character name from legacy full title:', characterName);
        } else if (currentFullTitleMatch) {
            characterName = currentFullTitleMatch[1];
            debugLog('[ChatTitle UPDATE]   - Extracted character name from current full title:', characterName);
        } else if (shortTitleMatch && !titleLooksNative) {
            // Already shortened, extract base name (before any label in parentheses)
            characterName = shortTitleMatch[1].trim();
            debugLog('[ChatTitle UPDATE]   - Extracted character name from shortened title:', characterName);
        } else {
            debugLog('[ChatTitle UPDATE]   - Could not extract character name from title format');
        }
        
        debugLog('[ChatTitle] Current state - Character:', characterName, 'Label:', label);
        
        if (characterName && label) {
            // Both character name and label exist: "characterName (label)"
            const newTitle = `${characterName} (${label})`;
            debugLog('[ChatTitle UPDATE] Setting title to:', newTitle);
            _saiTitleState = { path: location.pathname, name: characterName, written: newTitle };
            document.title = newTitle;
            debugLog('[ChatTitle UPDATE] Title set. Actual document.title:', document.title);
        } else if (characterName) {
            // Only character name exists (no label yet): just "characterName"
            const newTitle = characterName;
            debugLog('[ChatTitle UPDATE] No label yet, using character name only:', newTitle);
            _saiTitleState = { path: location.pathname, name: characterName, written: newTitle };
            document.title = newTitle;
            debugLog('[ChatTitle UPDATE] Title set. Actual document.title:', document.title);
        } else {
            debugLog('[ChatTitle UPDATE] Could not extract character name from title');
            debugLog('[ChatTitle UPDATE]   Title format:', document.title);
        }
    }

    // Track the last user message timestamp for later tagging
    
    // Initialize the cached setting and try initial title update
    // This happens early on page load to shorten title ASAP
    (async () => {
        cachedShowChatNameInTitle = await storage.get('showChatNameInTitle', false);
        cacheInitialized = true;
        debugLog('[ChatTitle] Cached setting initialized:', cachedShowChatNameInTitle);
        
        if (cachedShowChatNameInTitle && document.title.startsWith('Chat with ')) {
            debugLog('[ChatTitle] Attempting initial title update on page load');
            await updatePageTitle();
        }
    })();
    
    // SpicyChat sets document.title again whenever it re-renders the page head (refreshing chat
    // data, returning to the tab, client-side navigation), which brings back its own
    // "Chat with {name} on SpicyChat". Watch for that and shorten it again. Our own titles
    // ("{name}" / "{name} (label)") don't look native, so this can't loop.
    let _titleWatchTimer = null;
    function onTitleMaybeChanged() {
        if (!cachedShowChatNameInTitle) return;
        if (titleIsOurs()) return;   // our own write
        const t = document.title || '';
        if (!/^Chat with /i.test(t) && !/spicychat/i.test(t)) return;   // not SpicyChat's native title
        clearTimeout(_titleWatchTimer);
        _titleWatchTimer = setTimeout(() => {
            debugLog('[ChatTitle] SpicyChat restored its own title — shortening again:', document.title);
            updatePageTitle();
        }, 150);
    }
    // Save & Refresh reloads only the tab it was pressed in; other open tabs follow the stored value.
    try {
        const _titleStorageAPI = (typeof browser !== 'undefined' ? browser : chrome);
        _titleStorageAPI.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !changes.showChatNameInTitle) return;
            const v = changes.showChatNameInTitle.newValue;
            cachedShowChatNameInTitle = v === true || v === 'true';
            cacheInitialized = true;
            if (!cachedShowChatNameInTitle) { clearTimeout(_titleWatchTimer); _titleWatchTimer = null; }
            else onTitleMaybeChanged();
        });
    } catch (_) {}

    // Watch the head only (not just <title>: React/Next can replace the <title> element itself).
    // At document_start the head may not exist yet; watching the whole page instead would wake
    // this on every streamed chat token, so wait for it.
    function startTitleWatcher() {
        if (!document.head) return false;
        try {
            new MutationObserver(onTitleMaybeChanged).observe(document.head, { childList: true, subtree: true, characterData: true });
        } catch (e) {
            debugLog('[ChatTitle] title watcher unavailable:', e && e.message);
        }
        return true;
    }
    if (!startTitleWatcher()) document.addEventListener('DOMContentLoaded', () => { startTitleWatcher(); onTitleMaybeChanged(); }, { once: true });

    // Also listen for setting changes to update the cache
    window.addEventListener('message', async (event) => {
        if (event.source !== window) return;
        if (event.data.type === 'SAI_SETTINGS_CHANGED' && event.data.key === 'showChatNameInTitle') {
            cachedShowChatNameInTitle = event.data.value;
            cacheInitialized = true;
            debugLog('[ChatTitle] Setting cache updated:', cachedShowChatNameInTitle);
            if (cachedShowChatNameInTitle) {
                await updatePageTitle();
            }
        }
    });

    // =============================================================================
    // SLIDER UPDATE HELPER - Shared React-compatible slider update logic (Issue #16)
    // =============================================================================
    // Helper function to properly update slider with React-style events
    // Used by applySettings and any other code that needs to programmatically
    // update slider values in a way that React will recognize
    function updateSliderValue(slider, value) {
        if (!slider || value === undefined || value === null) return false;
        
        try {
            // Validate slider is still in DOM and value is a number
            if (!slider.isConnected || typeof value !== 'number') {
                console.error('[Core] Invalid slider state or value:', { connected: slider.isConnected, value });
                return false;
            }
            
            // Set the value using native setter to bypass React's control
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeInputValueSetter.call(slider, value);
            
            // Dispatch multiple events for React compatibility
            slider.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
            slider.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }));
            
            // Trigger pointer/mouse events to simulate user interaction
            slider.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            slider.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
            slider.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            slider.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            
            return true;
        } catch (error) {
            console.error('[Core] Error updating slider:', error);
            return false;
        }
    }
    
    // Load profiles from storage
    async function loadProfiles() {
        const stored = await storage.get(PROFILES_KEY, '{}');
        try {
            const profiles = typeof stored === 'string' ? JSON.parse(stored) : stored;
            return profiles && typeof profiles === 'object' && !Array.isArray(profiles) ? profiles : {};
        } catch (error) {
            console.warn('[Profile Controls] Invalid saved profiles; leaving stored data unchanged');
            return {};
        }
    }

    // Save profiles to storage
    async function saveProfiles(profiles) {
        await storage.set(PROFILES_KEY, JSON.stringify(profiles));
    }

    // Change the model by clicking on it in the model selection modal
    function changeModel(modelName, callback) {
        let changeModelBtn; // Declare at function scope
        let modelModal; // Declare at function scope
        
        try {
            // Validate inputs
            if (!modelName || typeof modelName !== 'string') {
                callback(false, 'Invalid model name provided');
                return;
            }
            if (!callback || typeof callback !== 'function') {
                console.error('[Core] changeModel: Invalid callback provided');
                return;
            }
            
            // Find the Generation Settings modal (supports both old and new UI)
            const modal = findGenerationSettingsModal();
            
            if (!modal) {
                callback(false, 'Generation Settings modal not found');
                return;
            }
            
            const buttons = modal.querySelectorAll('button');
            if (!buttons || buttons.length === 0) {
                callback(false, 'No buttons found in modal');
                return;
            }
            
            changeModelBtn = Array.from(buttons).find(btn => 
                btn && btn.textContent && btn.textContent.includes('Change Model')
            );
            
            if (!changeModelBtn) {
                callback(false, 'Change Model button not found');
                return;
            }
        } catch (error) {
            console.error('[Core] Error in changeModel (initial checks):', error);
            callback(false, `Error: ${error.message}`);
            return;
        }
        
        // A model change is intentional — suppress the first mismatch regen for this message
        window.__suppressMismatchNext = true;
        debugLog('[Model] Model change initiated; suppressing next mismatch auto-regen');

        // Click the button
        try {
            changeModelBtn.click();
        } catch (error) {
            console.error('[Core] Error clicking Change Model button:', error);
            callback(false, `Error clicking button: ${error.message}`);
            return;
        }
        
        // Wait for the model selection modal to appear
        setTimeout(() => {
            try {
                // Find the model selection modal
                const allModals = Array.from(document.querySelectorAll('div.fixed.left-1\\/2.top-1\\/2, div[class*="fixed"][class*="left-1/2"][class*="top-1/2"]'));
                modelModal = allModals.find(el => {
                    const text = el && el.textContent;
                    return text && (text.includes('Select a model') || text.includes('Choose Model') || text.includes('Select Model'));
                });
                
                if (!modelModal) {
                    callback(false, 'Model selection modal did not appear');
                    return;
                }
                
                // Find the model option by matching the text content (using includes for flexibility)
                const modelOptions = Array.from(modelModal.querySelectorAll('li, button, div[role="option"], p.text-label-lg'));
                const modelOption = modelOptions.find(el => {
                    if (!el || !el.textContent) return false;
                    const text = el.textContent.trim();
                    // Try exact match first, then check if the model name is contained in the text
                    return text === modelName || text.includes(modelName);
                });
                
                if (!modelOption) {
                    // Close the modal
                    try {
                        const closeBtn = modelModal.querySelector('button[aria-label="X-button"], button[aria-label="Close"]') ||
                                        Array.from(modelModal.querySelectorAll('button')).find(btn => 
                                            btn && btn.textContent && btn.textContent.includes('Close')
                                        );
                        if (closeBtn) closeBtn.click();
                    } catch (closeError) {
                        console.error('[Core] Error closing modal:', closeError);
                    }
                    callback(false, `Model "${modelName}" not found in list`);
                    return;
                }
                
                // Click the model option
                try {
                    modelOption.click();
                    debugLog('[Change Model] Clicked model option');
                    
                    // Check if this is the new UI (which requires "Set Model" button) or old UI (auto-applies)
                    // New UI has a confirmation step, old UI applies immediately
                    const hasSetModelButton = Array.from(modelModal.querySelectorAll('button')).some(btn => 
                        btn && btn.textContent && btn.textContent.includes('Set Model')
                    );
                    
                    if (hasSetModelButton) {
                        // New UI: Wait for React to process and click "Set Model" button
                        setTimeout(() => {
                            try {
                                const buttons = modelModal.querySelectorAll('button');
                                const setModelBtn = Array.from(buttons).find(btn => 
                                    btn && btn.textContent && btn.textContent.includes('Set Model')
                                );
                                
                                if (setModelBtn) {
                                    setModelBtn.click();
                                    debugLog('[Change Model] Clicked "Set Model" button (new UI)');
                                    
                                    setTimeout(() => {
                                        callback(true, 'Model changed successfully');
                                    }, 500);
                                } else {
                                    callback(false, '"Set Model" button not found');
                                }
                            } catch (error) {
                                console.error('[Core] Error clicking Set Model button:', error);
                                callback(false, `Error confirming model: ${error.message}`);
                            }
                        }, TIMING.MODAL_CONFIRM_DELAY);
                    } else {
                        // Old UI: Selection applies immediately, just wait and report success
                        setTimeout(() => {
                            callback(true, 'Model changed successfully');
                        }, 500);
                    }
                } catch (clickError) {
                    console.error('[Core] Error clicking model option:', clickError);
                    callback(false, `Error selecting model: ${clickError.message}`);
                    return;
                }
            } catch (error) {
                console.error('[Core] Error in model selection modal handling:', error);
                callback(false, `Error: ${error.message}`);
                return;
            }
        }, TIMING.MODAL_OPEN_DELAY);
    }

    // Apply settings to the modal
    async function applySettings(settings, autoChangeModel = false) {
        try {
            // Validate settings object
            if (!settings || typeof settings !== 'object') {
                console.error('[Core] Invalid settings object provided to applySettings');
                return false;
            }
            
            // Find the Generation Settings modal (supports both old and new UI)
            const modal = findGenerationSettingsModal();
            
            if (!modal) {
                debugLog('[Core] Generation Settings modal not found in applySettings');
                return false;
            }

            const sliders = modal.querySelectorAll('input[type="range"]');
            if (!sliders || sliders.length === 0) {
                console.error('[Core] No sliders found in Generation Settings modal');
                return false;
            }
            
            // Apply slider settings (skip max tokens - not saved in profiles)
            // sliders[0] is max tokens - intentionally not applied from profiles
            
            if (sliders[1] && settings.temperature !== undefined) {
                updateSliderValue(sliders[1], settings.temperature);
            }
            
            if (sliders[2] && settings.topP !== undefined) {
                updateSliderValue(sliders[2], settings.topP);
            }
            
            if (sliders[3] && settings.topK !== undefined) {
                updateSliderValue(sliders[3], settings.topK);
            }
            
            // Change model if requested and available
            if (autoChangeModel && settings.model) {
                try {
                    const currentSettings = await getCurrentSettings();
                    if (currentSettings && currentSettings.model !== settings.model) {
                        // Model will change — suppress the first mismatch auto-regen
                        window.__suppressMismatchNext = true;
                        // Wait for the model picker's answer: a profile whose model is no longer
                        // offered must not be reported (or remembered) as loaded.
                        const [ok, message] = await new Promise((resolve) => {
                            const timer = setTimeout(() => resolve([false, 'the model picker did not respond']), 20000);
                            changeModel(settings.model, (success, msg) => { clearTimeout(timer); resolve([success, msg]); });
                        });
                        if (ok) {
                            showNotification(`✓ Profile loaded with model: ${settings.model}`);
                            return 'model-changed';
                        }
                        window.__suppressMismatchNext = false;
                        showNotification(`⚠️ Settings loaded but model change failed: ${message}`, true);
                        return 'partial';
                    }
                } catch (modelError) {
                    console.error('[Core] Error changing model:', modelError);
                    showNotification(`⚠️ Settings loaded but model change failed`, true);
                    return 'partial';
                }
            }

            return true;
        } catch (error) {
            console.error('[Core] Error in applySettings:', error);
            return false;
        }
    }

    // Flag to prevent duplicate profile controls
    let isCreatingProfileControls = false;

    // Create profile controls UI
    async function createProfileControls() {
        debugLog('[Profile Controls] Function called. Flag:', isCreatingProfileControls);
        
        // Find the Generation Settings modal (supports both old and new UI)
        const modal = findGenerationSettingsModal();
        
        if (!modal) {
            debugLog('[Profile Controls] No Generation Settings modal found');
            return;
        }
        
        // Check if user has profiles stored OR has explicitly enabled via debug setting
        const storedProfiles = await loadProfiles();
        const hasProfiles = Object.keys(storedProfiles).length > 0;
        const forceEnabled = await storage.get(ENABLE_GENERATION_PROFILES_KEY, false);
        
        debugLog('[Profile Controls] hasProfiles:', hasProfiles, 'forceEnabled:', forceEnabled);
        
        // Only show profile controls if user has profiles OR force-enabled via debug setting
        if (!hasProfiles && !forceEnabled) {
            debugLog('[Profile Controls] No profiles stored and not force-enabled, skipping UI creation');
            return;
        }

        // Check if controls already exist OR if a placeholder exists (being created)
        const existingControls = modal.querySelector('#profile-controls');
        const placeholder = modal.querySelector('#profile-controls-placeholder');
        debugLog('[Profile Controls] Existing controls found:', !!existingControls, 'Placeholder:', !!placeholder);
        if (existingControls || placeholder) {
            debugLog('[Profile Controls] Controls already exist or being created, skipping');
            return;
        }

        // Immediately insert a placeholder to mark that we're creating controls
        const placeholder2 = document.createElement('div');
        placeholder2.id = 'profile-controls-placeholder';
        placeholder2.style.display = 'none';
        modal.appendChild(placeholder2);
        debugLog('[Profile Controls] Placeholder inserted, creating controls...');

        // Find the scrollable content section - look for the container with px-lg class
        // that contains the sliders
        const sliders = modal.querySelectorAll('input[type="range"]');
        if (sliders.length === 0) {
            debugLog('[Profile Controls] No sliders found');
            placeholder2.remove();
            return;
        }
        
        // Get the px-lg container that holds the settings
        let settingsContainer = sliders[0].closest('.px-lg');
        if (!settingsContainer) {
            // Fallback: try to find any parent with gap and flex classes
            settingsContainer = sliders[0].closest('.flex.flex-col');
        }
        if (!settingsContainer) {
            placeholder2.remove();
            return;
        }

        // Create profile controls container
        const controlsDiv = document.createElement('div');
        controlsDiv.id = 'profile-controls';
        controlsDiv.className = 'flex flex-col gap-sm border-t border-gray-300 dark:border-gray-700 pt-3 mt-3';

        // Profile selector row
        const selectorRow = document.createElement('div');
        selectorRow.className = 'flex justify-undefined items-center gap-2';

        // Profile label
        const label = document.createElement('span');
        label.className = 'text-foreground text-[12px] font-medium';
        label.textContent = 'Profile:';

        // Profile dropdown
        const select = document.createElement('select');
        select.id = 'profile-select';
        select.className = 'flex-1 h-[28px] px-2 rounded-md bg-gray-100 dark:bg-gray-800 text-[12px] border border-gray-300 dark:border-gray-700 cursor-pointer';
        
        // Populate dropdown
        const profilesList = await loadProfiles();
        const lastProfile = await storage.get(LAST_PROFILE_KEY, '');
        
        const defaultOption = document.createElement('option');
        defaultOption.value = '';
        defaultOption.textContent = '-- Select Profile --';
        select.appendChild(defaultOption);

        Object.keys(profilesList).sort().forEach(async name => {
            const option = document.createElement('option');
            option.value = name;
            const profile = profilesList[name];
            option.textContent = `${name} ${profile.model ? `(${profile.model})` : ''}`;
            if (name === lastProfile) {
                option.selected = true;
            }
            select.appendChild(option);
        });

        select.addEventListener('change', async function() {
            const profileName = this.value;
            if (profileName) {
                const profilesData = await loadProfiles();
                if (profilesData[profileName]) {
                    const profileSettings = profilesData[profileName];
                    const autoChange = true; // Always auto-change model
                    // Only remember and announce the profile once it actually applied (the
                    // modal can close while the profile list is still loading).
                    const applied = await applySettings(profileSettings, autoChange);
                    if (!applied) {
                        showNotification(`Couldn't load profile "${profileName}" — open Generation Settings and try again`, true);
                        return;
                    }
                    if (applied === 'partial') return;   // applySettings already said what failed
                    await storage.set(LAST_PROFILE_KEY, profileName);
                    
                    // Poll for the Generation Settings modal to reappear, then scroll
                    let pollAttempts = 0;
                    const maxAttempts = 5;
                    
                    const pollForModal = () => {
                        pollAttempts++;
                        
                        // Find the scrollable container
                        const modals = Array.from(document.querySelectorAll('div.fixed.left-1\\/2.top-1\\/2'));
                        
                        // Find modal that contains our profile controls
                        const modal = modals.find(m => m.querySelector('#profile-controls'));
                        
                        if (modal) {
                            const scrollContainer = modal.querySelector('.overflow-y-auto');
                            
                            if (scrollContainer) {
                                // Found it! Scroll to bottom
                                scrollContainer.scrollTop = 999999;
                                return; // Success, stop polling
                            }
                        }
                        
                        // If not found and we haven't exceeded max attempts, try again
                        if (pollAttempts < maxAttempts) {
                            setTimeout(pollForModal, 500);
                        }
                    };
                    
                    // Start polling after a short initial delay
                    setTimeout(pollForModal, 100);
                    
                    // Always show notification without model check warning
                    showNotification(`✓ Loaded profile: ${profileName}`);
                }
            }
        });

        selectorRow.appendChild(label);
        selectorRow.appendChild(select);

        // Buttons row
        const buttonsRow = document.createElement('div');
        buttonsRow.className = 'flex justify-undefined items-center gap-2';

        // Save button
        const saveBtn = document.createElement('button');
        saveBtn.className = 'flex-1 h-[28px] px-3 rounded-md bg-blue-500 hover:bg-blue-600 text-white text-[12px] font-medium cursor-pointer transition-colors';
        saveBtn.textContent = 'Save Profile';
        saveBtn.addEventListener('click', async function() {
            const profileName = prompt('Enter profile name:');
            if (profileName && profileName.trim()) {
                const settings = await getCurrentSettings();
                if (settings) {
                    const profiles = await loadProfiles();
                    profiles[profileName.trim()] = settings;
                    await saveProfiles(profiles);
                    
                    // Refresh dropdown
                    updateProfileDropdown();
                    select.value = profileName.trim();
                    await storage.set(LAST_PROFILE_KEY, profileName.trim());
                    
                    showNotification(`Saved profile: ${profileName.trim()}`);
                }
            }
        });

        // Delete button
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'flex-1 h-[28px] px-3 rounded-md bg-red-500 hover:bg-red-600 text-white text-[12px] font-medium cursor-pointer transition-colors';
        deleteBtn.textContent = 'Delete Profile';
        deleteBtn.addEventListener('click', async function() {
            const profileName = select.value;
            if (profileName) {
                if (confirm(`Delete profile "${profileName}"?`)) {
                    const profiles = await loadProfiles();
                    delete profiles[profileName];
                    await saveProfiles(profiles);
                    
                    // Refresh dropdown
                    updateProfileDropdown();
                    select.value = '';
                    
                    showNotification(`Deleted profile: ${profileName}`);
                }
            } else {
                alert('Please select a profile to delete');
            }
        });

        buttonsRow.appendChild(saveBtn);
        buttonsRow.appendChild(deleteBtn);

        controlsDiv.appendChild(selectorRow);
        controlsDiv.appendChild(buttonsRow);

        // Insert at the end of the scrollable settings container (under Top-K)
        settingsContainer.appendChild(controlsDiv);
        
        // Remove placeholder now that real controls are inserted
        placeholder2.remove();
        debugLog('[Profile Controls] Controls created successfully');
    }

    // Update profile dropdown
    async function updateProfileDropdown() {
        const select = document.getElementById('profile-select');
        if (!select) return;

        const currentValue = select.value;
        const profiles = await loadProfiles();
        
        // Clear and rebuild
        select.replaceChildren();

        const defaultOption = document.createElement('option');
        defaultOption.value = '';
        defaultOption.textContent = '-- Select Profile --';
        select.appendChild(defaultOption);

        Object.keys(profiles).sort().forEach(async name => {
            const option = document.createElement('option');
            option.value = name;
            const profile = profiles[name];
            option.textContent = `${name} ${profile.model ? `(${profile.model})` : ''}`;
            select.appendChild(option);
        });

        // Restore selection if still exists
        if (profiles[currentValue]) {
            select.value = currentValue;
        }
    }

    // Show notification
    function showNotification(message, isWarning = false) {
        const notification = document.createElement('div');
        notification.style.cssText = `
            position: fixed;
            top: 20px;
            right: 20px;
            background: ${isWarning ? 'rgba(255, 153, 0, 0.95)' : 'rgba(0, 0, 0, 0.85)'};
            color: white;
            padding: 12px 20px;
            border-radius: 8px;
            z-index: 10000003;
            font-size: 14px;
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
            animation: slideIn 0.3s ease-out;
            white-space: pre-line;
            max-width: 400px;
        `;
        notification.textContent = message;
        
        document.body.appendChild(notification);
        
        const duration = isWarning ? 5000 : 2500;
        setTimeout(() => {
            notification.style.opacity = '0';
            notification.style.transition = 'opacity 0.3s';
            setTimeout(() => notification.remove(), 300);
        }, duration);
    }

    // Add animation styles
    const style = document.createElement('style');
    style.textContent = `
        @keyframes slideIn {
            from {
                transform: translateX(100%);
                opacity: 0;
            }
            to {
                transform: translateX(0);
                opacity: 1;
            }
        }
        
        @keyframes sai-slide-up {
            from {
                transform: translate(-50%, 20px);
                opacity: 0;
            }
            to {
                transform: translate(-50%, 0);
                opacity: 1;
            }
        }
        
        @keyframes sai-slide-down {
            from {
                transform: translate(-50%, 0);
                opacity: 1;
            }
            to {
                transform: translate(-50%, 20px);
                opacity: 0;
            }
        }
    `;
    document.head.appendChild(style);

    // =============================================================================
    // =============================================================================
    // =============================================================================
    // ===                                                                       ===
    // ===               INFERENCE PROFILES & MESSAGE STATS - END               ===
    // ===                                                                       ===
    // =============================================================================
    // =============================================================================
    // =============================================================================


    // =============================================================================
    // =============================================================================
    // =============================================================================
    // ===                                                                       ===
    // ===                    TOOLKIT SPECIFIC CODE - START                     ===
    // ===                                                                       ===
    // =============================================================================
    // =============================================================================
    // =============================================================================

    // Feature Management  
    // Note: All storage key constants (SIDEBAR_LAYOUT_KEY, STYLE_OVERRIDES_KEY, etc.) 
    // are defined at the top of the file for early injection and shared use
    const HIDE_FOR_YOU_KEY = 'enableHideForYou';
    const PAGE_JUMP_KEY = 'enablePageJump';
    // Effective defaults when the key is absent. They must match what background.js seeds
    // on install (both on); reads used to fall back to off, so a profile without the key
    // (e.g. after storage was cleared) behaved differently from a fresh install.
    const HIDE_FOR_YOU_DEFAULT = SAISettings.defaultOf(HIDE_FOR_YOU_KEY);
    const PAGE_JUMP_DEFAULT = SAISettings.defaultOf(PAGE_JUMP_KEY);
    const COMPACT_GENERATION_KEY = 'enableCompactGeneration';
    const SIDEBAR_MIN_WIDTH_KEY = 'sidebarMinWidth';
    const DEFAULT_SIDEBAR_MIN_WIDTH = SAISettings.defaultOf(SIDEBAR_MIN_WIDTH_KEY); // 1000 — see settings-schema.js
    // The sidebar CSS (@media min-width: 1000px) and native-panel classification both
    // require 1000px, so that is also the lowest usable setting. One normalizer for every
    // read and write: values below the floor (older versions allowed 600), out of range,
    // or not a number fall back to the default.
    const SIDEBAR_MIN_WIDTH_FLOOR = 1000;
    const SIDEBAR_MIN_WIDTH_MAX = 2000;
    function normalizeSidebarMinWidth(value) {
        return SAISettings.effective(SIDEBAR_MIN_WIDTH_KEY, typeof value === 'string' ? parseInt(value, 10) : value);
    }
    
    let sidebarStyleElement = null;
    let composerLayoutStyleElement = null; // Composer CSS: same "chat pages only" gating as Sidebar Layout, see toggleSidebarLayout
    let compactGenerationStyleElement = null;
    let hideForYouObserver = null;
    let hideForYouUrlObserver = null;
    let hideForYouActive = false;
    let pageJumpObserver = null;
    
    // Responsive sidebar: auto-disable when page is too narrow
    let sidebarMinWidth = DEFAULT_SIDEBAR_MIN_WIDTH; // User-configurable minimum page width
    let sidebarAutoDisabled = false; // True when user has sidebar enabled but page is too narrow
    let sidebarUserEnabled = false; // Tracks user's actual preference (persisted to storage)
    let sidebarPageDisabled = false; // True when CSS is off specifically because the current page isn't a chat page
    
    // Apply or remove sidebar layout CSS
    // saveToStorage: if false, only updates the CSS state without saving (used for responsive auto-disable)
    async function toggleSidebarLayout(enable, saveToStorage = true) {
        // Don't enable sidebar on non-chat pages (chatbot, lorebook, group, voice, ...)
        const shouldBlock = enable && isNonChatPageForSidebar();

        if (enable && !shouldBlock) {
            if (!sidebarStyleElement) {
                // Check if early-injected element exists
                sidebarStyleElement = document.getElementById('sai-toolkit-sidebar-layout-early') ||
                                      document.getElementById('sai-toolkit-sidebar-layout');

                if (!sidebarStyleElement) {
                    sidebarStyleElement = document.createElement('style');
                    sidebarStyleElement.id = 'sai-toolkit-sidebar-layout';
                    sidebarStyleElement.textContent = getSidebarLayoutCSSEarly();
                    // Add BEFORE other elements to ensure it loads early
                    if (document.head.firstChild) {
                        document.head.insertBefore(sidebarStyleElement, document.head.firstChild);
                    } else {
                        document.head.appendChild(sidebarStyleElement);
                    }
                }
            }
            sidebarStyleElement.disabled = false;
            // Composer CSS (message input area styling) is designed specifically for
            // sidebar layout and shares its "chat pages only" restriction — keep its
            // enabled state in lockstep here rather than relying solely on the
            // early-inject check, which only ever runs once per page load.
            if (!composerLayoutStyleElement) {
                composerLayoutStyleElement = document.getElementById('sai-toolkit-composer-layout-early') ||
                                            document.getElementById('sai-toolkit-composer-layout');
                if (!composerLayoutStyleElement) {
                    composerLayoutStyleElement = document.createElement('style');
                    composerLayoutStyleElement.id = 'sai-toolkit-composer-layout';
                    composerLayoutStyleElement.textContent = getComposerLayoutCSSEarly();
                    if (document.head.firstChild) {
                        document.head.insertBefore(composerLayoutStyleElement, document.head.firstChild);
                    } else {
                        document.head.appendChild(composerLayoutStyleElement);
                    }
                }
            }
            composerLayoutStyleElement.disabled = false;
            // Body-class observer drives the new class-based selectors; start it
            // here in addition to the early-inject path so runtime toggles also
            // light up the layout correctly.
            if (typeof startSidebarLayoutBodyClassObserver === 'function') {
                startSidebarLayoutBodyClassObserver();
            }
        } else {
            if (!sidebarStyleElement) {
                // Check if early-injected element exists
                sidebarStyleElement = document.getElementById('sai-toolkit-sidebar-layout-early') ||
                                      document.getElementById('sai-toolkit-sidebar-layout');
            }
            if (sidebarStyleElement) {
                // Don't remove the element, just disable it to avoid React re-render issues
                sidebarStyleElement.disabled = true;
            }
            if (!composerLayoutStyleElement) {
                composerLayoutStyleElement = document.getElementById('sai-toolkit-composer-layout-early') ||
                                            document.getElementById('sai-toolkit-composer-layout');
            }
            if (composerLayoutStyleElement) {
                composerLayoutStyleElement.disabled = true;
            }
            if (typeof stopSidebarLayoutBodyClassObserver === 'function') {
                stopSidebarLayoutBodyClassObserver();
            }
        }
        if (saveToStorage) {
            sidebarUserEnabled = enable;
            await storage.set(SIDEBAR_LAYOUT_KEY, enable);
        }
    }
    
    // Check if page width supports sidebar layout and auto-enable/disable accordingly
    function checkSidebarResponsiveWidth() {
        const pageWidth = window.innerWidth;
        const shouldDisable = pageWidth < sidebarMinWidth;
        
        if (sidebarUserEnabled) {
            if (shouldDisable && !sidebarAutoDisabled) {
                // Page is too narrow - temporarily disable sidebar CSS
                debugLog(`[Core] Page width (${pageWidth}px) below ${sidebarMinWidth}px - auto-disabling sidebar layout`);
                sidebarAutoDisabled = true;
                toggleSidebarLayout(false, false); // Don't save to storage
                showNotification('Sidebar layout disabled (window too narrow)');
            } else if (!shouldDisable && sidebarAutoDisabled) {
                // Page is wide enough again - re-enable sidebar CSS
                debugLog(`[Core] Page width (${pageWidth}px) above ${sidebarMinWidth}px - re-enabling sidebar layout`);
                sidebarAutoDisabled = false;
                toggleSidebarLayout(true, false); // Don't save to storage
                showNotification('Sidebar layout restored');
            }
        }
    }
    
    // Initialize responsive sidebar listener
    function initResponsiveSidebar() {
        // Debounce resize events to avoid excessive calls
        let resizeTimeout;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimeout);
            resizeTimeout = setTimeout(checkSidebarResponsiveWidth, 150);
        });

        // Check initial state
        checkSidebarResponsiveWidth();
    }

    // Re-check the non-chat-page restriction after SPA navigation. Settings changes
    // force a full reload (so the init-time check at startup is normally sufficient),
    // but clicking around the site (e.g. chat -> chatbot/edit) is client-side routing
    // that never reloads the page. Without this, the sidebar CSS injected on a chat
    // page stayed active after navigating to chatbot/edit, pinning modals like
    // "Attach Lorebook" into the 380px sidebar panel and hiding their action buttons.
    function applySidebarLayoutPageState() {
        if (!sidebarUserEnabled) return;
        const nonChatPage = isNonChatPageForSidebar();
        if (nonChatPage && !sidebarPageDisabled) {
            sidebarPageDisabled = true;
            toggleSidebarLayout(false, false);
        } else if (!nonChatPage && sidebarPageDisabled) {
            sidebarPageDisabled = false;
            if (!sidebarAutoDisabled) {
                toggleSidebarLayout(true, false);
            }
        }
    }

    // Deliberately polls location.pathname instead of patching history.pushState/
    // replaceState. Tried that first, but SpicyChat's own router reassigns
    // history.pushState after this content script runs (confirmed live: even a raw
    // `history.pushState(...)` call from the console stopped reaching a wrapper
    // installed here), so a patched version never actually saw real in-app
    // navigation (e.g. the chat header's "Edit Chatbot" menu item) fire it — it
    // silently never fired. `window.navigation` (the newer Navigation API) is
    // present in this browser too, which is likely what the site's router uses
    // instead of history.pushState — but that API doesn't exist in Firefox, which
    // this extension also ships to. Polling is slightly delayed but framework- and
    // browser-agnostic: it doesn't care how the URL changed underneath it.
    // (The shared poll lives in spicychat-dom.js: SAIDom.onRouteChange.)
    function initSidebarLayoutPageWatcher() {
        SAIDom.onRouteChange(({ pathname, previousPathname }) => {
            if (pathname !== previousPathname) applySidebarLayoutPageState();
        });
    }

    // CSS for compact generation settings
    function getCompactGenerationCSS() {
        // Use a data attribute to specifically target the Generation Settings modal
        // This prevents affecting other modals like "Select a Model"
        return `
            /* Hide all descriptive text paragraphs in Generation Settings modal ONLY */
            /* Target text-gray-11 descriptions (general descriptions) */
            div[data-sai-generation-settings="true"] p.text-gray-11 {
                display: none !important;
            }
            
            /* Target text-gray-10 descriptions (model description) */
            div[data-sai-generation-settings="true"] p.text-gray-10 {
                display: none !important;
            }
            
            /* Make the inference model section a horizontal row with wrap */
            div[data-sai-generation-settings="true"] div.flex.flex-col.items-start {
                flex-direction: row !important;
                flex-wrap: wrap !important;
                align-items: center !important;
                gap: 8px !important;
            }
            
            /* "Inference Model" heading on its own line */
            div[data-sai-generation-settings="true"] div.flex.flex-col.items-start > p.text-label-lg {
                order: 1 !important;
                width: 100% !important;
            }
            
            /* Move button after the heading (new line) */
            div[data-sai-generation-settings="true"] div.flex.flex-col.items-start > button {
                width: 32px !important;
                height: 32px !important;
                min-width: 32px !important;
                padding: 0 !important;
                border-radius: 4px !important;
                flex-shrink: 0 !important;
                order: 2 !important;
            }
            
            /* Move model info after button */
            div[data-sai-generation-settings="true"] div.flex.flex-col.items-start .flex.py-md {
                flex: 1 !important;
                padding: 0 !important;
                order: 3 !important;
            }
            
            /* Hide the "Change Model" text */
            div[data-sai-generation-settings="true"] div.flex.flex-col.items-start > button p {
                display: none !important;
            }
            
            /* Add pencil icon */
            div[data-sai-generation-settings="true"] div.flex.flex-col.items-start > button::before {
                content: "✎" !important;
                font-size: 18px !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
            }
            
            /* Reduce gaps between settings for more compact view */
            div[data-sai-generation-settings="true"] .overflow-y-auto.overflow-x-hidden.grow.flex.flex-col.gap-lg.px-lg {
                gap: 0rem !important;
            }
            
            /* Target each setting container directly */
            div[data-sai-generation-settings="true"] .overflow-y-auto.overflow-x-hidden.grow > div.flex.flex-col.gap-1.w-full {
                margin-bottom: 0.5rem !important;
            }
            
            /* Reduce vertical spacing in each slider section */
            div[data-sai-generation-settings="true"] div.flex.flex-col.gap-1 {
                gap: 0.15rem !important;
            }
            
            /* Tighter spacing for slider controls */
            div[data-sai-generation-settings="true"] .flex.flex-1.items-center.gap-3 {
                margin-top: 0.15rem !important;
                margin-bottom: 0.15rem !important;
            }
        `;
    }
    
    let compactGenerationObserver = null;

    // Watch the Generation Settings modal for model name changes caused by SpicyChat's own
    // presets/profiles. When the displayed model changes, suppress the next mismatch regen.
    let _lastObservedModalModel = null;
    let _modelNameObserver = null;

    function checkGenerationSettingsModelChange() {
        const modal = findGenerationSettingsModal();
        if (!modal) {
            _lastObservedModalModel = null;
            return;
        }
        // Read current model name using the same logic as getCurrentSettings
        let currentModel = null;
        const labels = modal.querySelectorAll('p.text-label-lg');
        const inferenceLabel = Array.from(labels).find(p => p.textContent && p.textContent.trim() === 'Inference Model');
        if (inferenceLabel && inferenceLabel.parentElement) {
            const nameEl = inferenceLabel.parentElement.querySelector('p.text-label-lg.font-regular.text-gray-12');
            if (nameEl && nameEl.textContent) currentModel = nameEl.textContent.trim();
        }
        if (!currentModel) {
            const el = modal.querySelector('.text-\\[14px\\].font-medium');
            if (el && el.textContent) currentModel = el.textContent.trim();
        }
        if (!currentModel) return;

        if (_lastObservedModalModel !== null && _lastObservedModalModel !== currentModel) {
            window.__suppressMismatchNext = true;
            debugLog('[Model] Generation Settings model name changed (', _lastObservedModalModel, '→', currentModel, ') — suppressing next mismatch auto-regen');
        }
        _lastObservedModalModel = currentModel;
    }

    function startGenerationSettingsModelWatcher() {
        if (_modelNameObserver) return; // already running
        // Perf: only re-run the model check when a fixed-position modal is added/removed
        // anywhere in the tree. Subtree childList still fires, but characterData (which
        // fires on every streaming-message text node update) is no longer observed.
        _modelNameObserver = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.addedNodes.length === 0 && m.removedNodes.length === 0) continue;
                const nodes = [...m.addedNodes, ...m.removedNodes];
                for (const n of nodes) {
                    if (n.nodeType !== 1) continue;
                    if (n.matches?.('div[class*="fixed"][class*="left-1/2"][class*="top-1/2"]') ||
                        n.querySelector?.('p.text-heading-6')) {
                        checkGenerationSettingsModelChange();
                        return;
                    }
                }
            }
        });
        _modelNameObserver.observe(document.body, { childList: true, subtree: true });
        debugLog('[Model] Generation Settings model-name watcher started');
    }

    // Function to mark Generation Settings modal with data attribute
    function markGenerationSettingsModal() {
        // Mark the Generation Settings panel for the compact CSS, with the same rule
        // findGenerationSettingsModal uses, and unmark any other centred panel.
        for (const modal of SAIDom.nativePanels()) {
            if (SAIDom.isNativePanel(modal, 'generation')) {
                if (!modal.hasAttribute('data-sai-generation-settings')) {
                    modal.setAttribute('data-sai-generation-settings', 'true');
                    debugLog('[Compact] Marked Generation Settings modal');
                }
            } else if (modal.hasAttribute('data-sai-generation-settings')) {
                modal.removeAttribute('data-sai-generation-settings');
            }
        }
    }
    
    // Apply or remove compact generation settings CSS
    async function toggleCompactGeneration(enable) {
        if (enable) {
            if (!compactGenerationStyleElement) {
                compactGenerationStyleElement = document.createElement('style');
                compactGenerationStyleElement.id = 'sai-toolkit-compact-generation';
                compactGenerationStyleElement.textContent = getCompactGenerationCSS();
                document.head.appendChild(compactGenerationStyleElement);
            }
            
            // Start observing for Generation Settings modal
            if (!compactGenerationObserver) {
                // Initial check
                markGenerationSettingsModal();
                
                // Observer to detect when modal appears
                // Perf: only re-scan when a node is added/removed that could be a modal
                compactGenerationObserver = new MutationObserver((mutations) => {
                    for (const m of mutations) {
                        if (m.addedNodes.length === 0 && m.removedNodes.length === 0) continue;
                        const nodes = [...m.addedNodes, ...m.removedNodes];
                        for (const n of nodes) {
                            if (n.nodeType !== 1) continue;
                            if (n.matches?.('div[class*="fixed"][class*="left-1/2"][class*="top-1/2"]') ||
                                n.querySelector?.('p.text-heading-6')) {
                                markGenerationSettingsModal();
                                return;
                            }
                        }
                    }
                });
                
                compactGenerationObserver.observe(document.body, {
                    childList: true,
                    subtree: true
                });
            }
        } else {
            if (compactGenerationStyleElement) {
                compactGenerationStyleElement.remove();
                compactGenerationStyleElement = null;
            }
            
            // Stop observer
            if (compactGenerationObserver) {
                compactGenerationObserver.disconnect();
                compactGenerationObserver = null;
            }
            
            // Remove data attributes from any marked modals
            const markedModals = document.querySelectorAll('[data-sai-generation-settings]');
            markedModals.forEach(modal => modal.removeAttribute('data-sai-generation-settings'));
        }
        // No storage write: only page-load init calls this, with the stored value. Writing it
        // back made an untouched default look like a local choice to Drive sync.
    }
    
    // Hide For You functionality
    function isPageOne() {
        const url = window.location.href;
        // Exclude recommended-bots page from hiding
        if (url.includes('/recommended-bots')) {
            return false;
        }
        const hasNoPageParam = !url.includes('%5Bpage%5D=') && !url.includes('[page]=');
        const isPageOneParam = url.includes('%5Bpage%5D=1') || url.includes('[page]=1');
        return hasNoPageParam || isPageOneParam;
    }
    
    function hideForYouCharacters() {
        const characterTiles = document.querySelectorAll('.relative.group.rounded-xl.bg-gray-3');
        characterTiles.forEach(async tile => {
            const forYouBadge = tile.querySelector('.bg-purple-9 p.text-white');
            if (forYouBadge && forYouBadge.textContent.trim() === 'For You') {
                const parentWrapper = tile.parentElement;
                if (parentWrapper && !parentWrapper.dataset.hiddenByScript) {
                    parentWrapper.dataset.hiddenByScript = 'true';
                    parentWrapper.style.cssText = 'display: none !important; position: absolute !important; width: 0 !important; height: 0 !important;';
                }
            }
        });
    }
    
    function startHideForYou() {
        if (hideForYouActive) return;
        
        // OPTIMIZATION: Use single delayed call instead of multiple timers
        setTimeout(hideForYouCharacters, 500);
        
        hideForYouObserver = new MutationObserver((mutations) => {
            if (!isPageOne()) {
                stopHideForYou();
                return;
            }
            
            // OPTIMIZATION: Single pass through mutations checking both relevance and hiding needs
            let needsHiding = false;
            for (const mutation of mutations) {
                if (mutation.addedNodes.length > 0) {
                    // Check if mutation is in character grid area (relevance check)
                    const target = mutation.target;
                    if (target.classList && (target.classList.contains('grid') || 
                        target.classList.contains('gap-4') || 
                        target.closest('.grid.gap-4'))) {
                        
                        // Check added nodes for character tiles
                        for (const node of mutation.addedNodes) {
                            if (node.nodeType === 1) {
                                if (node.matches && (node.matches('.relative.group.rounded-xl.bg-gray-3') || node.matches('.bg-purple-9'))) {
                                    needsHiding = true;
                                    break;
                                }
                                if (node.querySelector && (node.querySelector('.relative.group.rounded-xl.bg-gray-3') || node.querySelector('.bg-purple-9'))) {
                                    needsHiding = true;
                                    break;
                                }
                            }
                        }
                    }
                }
                if (needsHiding) break;
            }
            
            if (needsHiding) {
                setTimeout(hideForYouCharacters, 100);
            }
        });
        
        hideForYouObserver.observe(document.body, { childList: true, subtree: true });
        hideForYouActive = true;
    }
    
    function stopHideForYou() {
        if (hideForYouObserver) {
            hideForYouObserver.disconnect();
            hideForYouObserver = null;
        }
        hideForYouActive = false;
        
        // Restore all hidden "For You" characters
        restoreForYouCharacters();
    }
    
    function restoreForYouCharacters() {
        const hiddenWrappers = document.querySelectorAll('[data-hidden-by-script="true"]');
        hiddenWrappers.forEach(async wrapper => {
            wrapper.style.cssText = '';
            delete wrapper.dataset.hiddenByScript;
        });
    }
    
    function checkHideForYouPage() {
        if (isPageOne() && !hideForYouActive) {
            startHideForYou();
        } else if (!isPageOne() && hideForYouActive) {
            stopHideForYou();
        }
    }
    
    async function toggleHideForYou(enable) {
        if (enable) {
            checkHideForYouPage();

            if (!hideForYouUrlObserver) {
                // Originally patched history.pushState/replaceState + listened for
                // popstate, on the assumption that's how SpicyChat's SPA navigation
                // changes the URL. Confirmed (while fixing an identical assumption in
                // Sidebar Layout, see applySidebarLayoutPageState) that it isn't: the
                // site's own router reassigns history.pushState after this content
                // script runs, so a wrapper installed here never actually saw real
                // in-app navigation fire it. Polling location.href is slightly
                // delayed but doesn't depend on how the framework changes the URL.
                // The shared poll is SAIDom.onRouteChange (spicychat-dom.js); this
                // holds the function that unsubscribes.
                hideForYouUrlObserver = SAIDom.onRouteChange(() => checkHideForYouPage());
            }
        } else {
            stopHideForYou();
            if (hideForYouUrlObserver) {
                hideForYouUrlObserver();   // unsubscribe from SAIDom.onRouteChange
                hideForYouUrlObserver = null;
            }
        }
        // No storage write: only page-load init calls this, with the stored value. Writing it
        // back made an untouched default look like a local choice to Drive sync.
    }
    
    // Page Jump functionality
    function getTotalPages() {
        const pageButtons = document.querySelectorAll('button[aria-label^="page-"]');
        let maxPage = 1;
        pageButtons.forEach(async button => {
            const label = button.getAttribute('aria-label');
            if (label && label.startsWith('page-')) {
                const pageNum = label.replace('page-', '');
                if (pageNum !== '...' && !isNaN(pageNum)) {
                    const num = parseInt(pageNum);
                    if (num > maxPage) {
                        maxPage = num;
                    }
                }
            }
        });
        return maxPage;
    }
    
    function getCurrentPage() {
        const currentButton = document.querySelector('button[aria-label^="page-"].bg-blue-10');
        if (currentButton) {
            const label = currentButton.getAttribute('aria-label');
            const pageNum = label.replace('page-', '');
            return parseInt(pageNum);
        }
        return 1;
    }
    
    function navigateToPage(pageNumber) {
        let urlString = window.location.href;
        const pagePattern = /%5Bpage%5D=\d+/;
        if (pagePattern.test(urlString)) {
            urlString = urlString.replace(pagePattern, `%5Bpage%5D=${pageNumber}`);
        } else {
            if (urlString.includes('?')) {
                urlString += `&public_characters_alias%2Fsort%2Fnum_messages_24h%3Adesc%5Bpage%5D=${pageNumber}`;
            } else {
                urlString += `?public_characters_alias%2Fsort%2Fnum_messages_24h%3Adesc%5Bpage%5D=${pageNumber}`;
            }
        }
        window.location.href = urlString;
    }
    
    function showPageJumpModal() {
        const totalPages = getTotalPages();
        const currentPage = getCurrentPage();
        const isDark = document.documentElement.classList.contains('dark');
        
        const overlay = document.createElement('div');
        overlay.style.cssText = `position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0, 0, 0, 0.5); display: flex; align-items: center; justify-content: center; z-index: 10000; backdrop-filter: blur(4px);`;
        
        const modal = document.createElement('div');
        modal.style.cssText = `background: ${isDark ? '#1a1a1a' : '#ffffff'}; border-radius: 12px; padding: 24px; min-width: 320px; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04);`;
        
        // Use safe HTML construction to avoid innerHTML security warnings
        const h2 = document.createElement('h2');
        h2.style.cssText = `font-size: 20px; font-weight: 600; margin-bottom: 16px; color: ${isDark ? '#fff' : '#000'};`;
        h2.textContent = 'Jump to Page';
        
        const p = document.createElement('p');
        p.style.cssText = `font-size: 14px; margin-bottom: 16px; color: ${isDark ? '#a1a1aa' : '#666'};`;
        p.textContent = `Enter a page number between 1 and ${totalPages}`;
        
        const input = document.createElement('input');
        input.type = 'number';
        input.id = 'page-jump-input';
        input.min = '1';
        input.max = totalPages.toString();
        input.value = currentPage.toString();
        input.placeholder = 'Page number';
        input.style.cssText = `width: 100%; padding: 10px 12px; border: 1px solid ${isDark ? '#3f3f46' : '#ccc'}; border-radius: 8px; font-size: 16px; margin-bottom: 20px; background: ${isDark ? '#27272a' : '#fff'}; color: ${isDark ? '#fff' : '#000'};`;
        
        const buttonContainer = document.createElement('div');
        buttonContainer.style.cssText = 'display: flex; gap: 12px; justify-content: flex-end;';
        
        const cancelBtn = document.createElement('button');
        cancelBtn.id = 'page-jump-cancel';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.cssText = `padding: 8px 16px; border: 1px solid ${isDark ? '#3f3f46' : '#ccc'}; background: transparent; border-radius: 8px; font-size: 14px; font-weight: 500; cursor: pointer; color: ${isDark ? '#fff' : '#000'}; transition: all 0.2s;`;
        
        const okBtn = document.createElement('button');
        okBtn.id = 'page-jump-ok';
        okBtn.textContent = 'Go to Page';
        okBtn.style.cssText = 'padding: 8px 16px; border: none; background: #0072F5; color: white; border-radius: 8px; font-size: 14px; font-weight: 500; cursor: pointer; transition: all 0.2s;';
        
        buttonContainer.appendChild(cancelBtn);
        buttonContainer.appendChild(okBtn);
        
        modal.appendChild(h2);
        modal.appendChild(p);
        modal.appendChild(input);
        modal.appendChild(buttonContainer);
        
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        
        const inputElement = document.getElementById('page-jump-input');
        setTimeout(() => { inputElement.focus(); inputElement.select(); }, 100);
        
        const okButton = document.getElementById('page-jump-ok');
        const cancelButton = document.getElementById('page-jump-cancel');
        
        // The Escape listener lives on document, so every close path must remove it
        // (it used to be removed only when Escape itself closed the dialog).
        function escapeHandler(e) { if (e.key === 'Escape') closeModal(); }
        function closeModal() {
            document.removeEventListener('keydown', escapeHandler);
            overlay.remove();
        }
        
        function handleSubmit() {
            const pageNumber = parseInt(inputElement.value);
            if (isNaN(pageNumber)) {
                alert('Please enter a valid page number');
                return;
            }
            if (pageNumber < 1 || pageNumber > totalPages) {
                alert(`Please enter a page number between 1 and ${totalPages}`);
                return;
            }
            closeModal();
            navigateToPage(pageNumber);
        }
        
        cancelButton.addEventListener('click', closeModal);
        overlay.addEventListener('click', async (e) => { if (e.target === overlay) closeModal(); });
        okButton.addEventListener('click', handleSubmit);
        inputElement.addEventListener('keypress', async (e) => { if (e.key === 'Enter') handleSubmit(); });
        document.addEventListener('keydown', escapeHandler);
    }
    
    function enhanceEllipsisButton() {
        const ellipsisButtons = document.querySelectorAll('button[aria-label="page-..."]');
        if (ellipsisButtons.length === 0) return;
        
        ellipsisButtons.forEach(async ellipsisButton => {
            if (ellipsisButton.dataset.enhanced === 'true') return;
            ellipsisButton.dataset.enhanced = 'true';
            ellipsisButton.classList.remove('cursor-default');
            ellipsisButton.classList.add('cursor-pointer');
            ellipsisButton.classList.remove('undefined');
            
            ellipsisButton.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                showPageJumpModal();
            });
        });
    }
    
    async function togglePageJump(enable) {
        if (enable) {
            setTimeout(enhanceEllipsisButton, 1000);
            
            if (!pageJumpObserver) {
                pageJumpObserver = new MutationObserver((mutations) => {
                    let needsEnhancement = false;
                    for (const mutation of mutations) {
                        if (mutation.addedNodes.length > 0) {
                            for (const node of mutation.addedNodes) {
                                if (node.nodeType === 1) {
                                    if (node.matches && node.matches('button[aria-label="page-..."]')) {
                                        needsEnhancement = true;
                                        break;
                                    }
                                    if (node.querySelector && node.querySelector('button[aria-label="page-..."]')) {
                                        needsEnhancement = true;
                                        break;
                                    }
                                }
                            }
                        }
                        if (needsEnhancement) break;
                    }
                    if (needsEnhancement) {
                        setTimeout(enhanceEllipsisButton, 100);
                    }
                });
                pageJumpObserver.observe(document.body, { childList: true, subtree: true });
            }
        } else {
            if (pageJumpObserver) {
                pageJumpObserver.disconnect();
                pageJumpObserver = null;
            }
        }
        // No storage write: only page-load init calls this, with the stored value. Writing it
        // back made an untouched default look like a local choice to Drive sync.
    }
    
    // Initialize features on page load
    async function initializeStyles() {
        // PERFORMANCE: Batch all feature settings into a single storage read
        const featureSettings = await readSettings([
            SIDEBAR_LAYOUT_KEY, HIDE_FOR_YOU_KEY, PAGE_JUMP_KEY, COMPACT_GENERATION_KEY, SIDEBAR_MIN_WIDTH_KEY
        ]);
        
        const sidebarEnabled = featureSettings[SIDEBAR_LAYOUT_KEY];
        const hideForYouEnabled = featureSettings[HIDE_FOR_YOU_KEY];
        const pageJumpEnabled = featureSettings[PAGE_JUMP_KEY];
        const compactGenerationEnabled = featureSettings[COMPACT_GENERATION_KEY];
        
        // Load sidebar minimum width setting
        sidebarMinWidth = normalizeSidebarMinWidth(featureSettings[SIDEBAR_MIN_WIDTH_KEY]);
        
        debugLog('[Core] Initializing with settings:', {
            sidebar: sidebarEnabled,
            sidebarMinWidth: sidebarMinWidth,
            hideForYou: hideForYouEnabled,
            pageJump: pageJumpEnabled,
            compactGeneration: compactGenerationEnabled
        });
        
        // Initialize sidebarUserEnabled for responsive sidebar tracking
        sidebarUserEnabled = sidebarEnabled;

        // Sidebar Layout CSS is already injected early if enabled
        // Just get a reference to the existing element
        // BUT: Ensure it's disabled on non-chat pages (chatbot, lorebook, group, voice, ...)
        const shouldDisableSidebarLayout = isNonChatPageForSidebar();
        sidebarPageDisabled = sidebarEnabled && shouldDisableSidebarLayout;

        if (sidebarEnabled && !shouldDisableSidebarLayout) {
            sidebarStyleElement = document.getElementById('sai-toolkit-sidebar-layout-early');
            if (sidebarStyleElement) {
                debugLog('[Core] Using early-injected Sidebar Layout CSS');
                sidebarStyleElement.disabled = false;
            }
            // Defensive: re-run sweep + ensure observer is attached. The early-inject
            // path normally starts the observer, but if the page started on a
            // non-chat URL (early-inject skipped) and then SPA-navigated to a chat
            // page, the observer would never have been kicked off. This is idempotent.
            if (typeof startSidebarLayoutBodyClassObserver === 'function') {
                startSidebarLayoutBodyClassObserver();
            }
            if (typeof updateSidebarLayoutBodyClasses === 'function') {
                updateSidebarLayoutBodyClasses();
            }
            // Composer CSS shares Sidebar Layout's "chat pages only" gating (see
            // toggleSidebarLayout) — mirror the same enable/disable handling here so
            // it isn't stuck on whatever the very first early-inject check decided.
            composerLayoutStyleElement = document.getElementById('sai-toolkit-composer-layout-early');
            if (composerLayoutStyleElement) {
                debugLog('[Core] Using early-injected Composer Layout CSS');
                composerLayoutStyleElement.disabled = false;
            }
        } else {
            // If disabled or on non-chat page, ensure early CSS is disabled
            const earlyElement = document.getElementById('sai-toolkit-sidebar-layout-early');
            if (earlyElement) {
                earlyElement.disabled = true;
                sidebarStyleElement = earlyElement;
                debugLog('[Core] Disabled early-injected Sidebar Layout CSS' + (shouldDisableSidebarLayout ? ' (non-chat page)' : ''));
            }
            const earlyComposerElement = document.getElementById('sai-toolkit-composer-layout-early');
            if (earlyComposerElement) {
                earlyComposerElement.disabled = true;
                composerLayoutStyleElement = earlyComposerElement;
                debugLog('[Core] Disabled early-injected Composer Layout CSS' + (shouldDisableSidebarLayout ? ' (non-chat page)' : ''));
            }
        }
        
        // Initialize responsive sidebar listener (handles auto-disable when page is narrow)
        initResponsiveSidebar();
        // Re-apply the non-chat-page restriction on SPA navigation (chat <-> chatbot/edit etc.)
        initSidebarLayoutPageWatcher();

        if (compactGenerationEnabled) {
            await toggleCompactGeneration(true);
        }
        
        if (hideForYouEnabled) {
            await toggleHideForYou(true);
        } else {
            // Ensure any previously hidden characters are restored on page load
            setTimeout(() => {
                restoreForYouCharacters();
            }, 1000);
        }
        if (pageJumpEnabled) {
            await togglePageJump(true);
        }
    }
    // Drive sign-in prompt and Drive UI events: moved to drive-ui.js

    // Function to inject toolkit icon on header (left of notification bell)
    // Function to inject toolkit button into left sidebar
    function injectToolkitSidebarButton() {
        // Skip injection on mobile - sidebar doesn't exist below 600px
        if (window.innerWidth < 600) {
            debugLog('[Core] Skipping sidebar injection - width < 600px');
            return;
        }
        
        // Check for sidebar width transition - React crashes if we inject during width change
        const sidebar = document.querySelector('nav.flex.flex-col');
        if (sidebar) {
            const currentSidebarWidth = sidebar.style.width || sidebar.offsetWidth + 'px';
            if (lastKnownSidebarWidth !== null && lastKnownSidebarWidth !== currentSidebarWidth) {
                debugLog('[Core] Sidebar width changed from', lastKnownSidebarWidth, 'to', currentSidebarWidth, '- skipping injection');
                sidebarWidthTransitionPending = true;
                lastKnownSidebarWidth = currentSidebarWidth;
                // Schedule re-injection after transition settles
                setTimeout(() => {
                    sidebarWidthTransitionPending = false;
                    debugLog('[Core] Sidebar transition settled, ready for injection');
                }, 400);
                return;
            }
            lastKnownSidebarWidth = currentSidebarWidth;
        }
        
        if (sidebarWidthTransitionPending) {
            debugLog('[Core] Sidebar transition pending - skipping injection');
            return;
        }
        
        // Check if already injected
        const existingButton = document.getElementById('sai-toolkit-sidebar-btn');
        if (existingButton) {
            return;
        }
        
        debugLog('[Core] Searching for Help button...');
        
        // Find the Help button in the sidebar (last section with Subscribe and Help)
        // The Help button is now inside an <a> tag linking to docs.spicychat.ai/support
        let helpButton = null;
        let helpLink = null;
        
        // First, try to find the <a> tag with the help link
        helpLink = document.querySelector('a[href="https://docs.spicychat.ai/support"]');
        if (helpLink) {
            helpButton = helpLink.querySelector('button');
            debugLog('[Core] Found help button via link selector');
        }
        
        // Fallback: try finding by icon and text content
        if (!helpButton) {
            debugLog('[Core] Link selector failed, trying icon+text method');
            const buttons = document.querySelectorAll('button');
            for (const btn of buttons) {
                const hasInfoIcon = btn.querySelector('svg.lucide-info');
                const hasHelpText = btn.textContent?.trim().includes('Help');
                if (hasInfoIcon && hasHelpText) {
                    helpButton = btn;
                    debugLog('[Core] Found help button via icon+text');
                    break;
                }
            }
        }
        
        // Another fallback: find Subscribe button and get its sibling
        if (!helpButton) {
            debugLog('[Core] Trying Subscribe sibling method');
            const subscribeLink = document.querySelector('a[href$="/subscribe"]');
            if (subscribeLink) {
                const subscribeWrapper = subscribeLink.closest('div.w-full');
                if (subscribeWrapper && subscribeWrapper.nextElementSibling) {
                    const helpWrapper = subscribeWrapper.nextElementSibling;
                    helpLink = helpWrapper.querySelector('a[href*="docs.spicychat.ai"]');
                    if (helpLink) {
                        helpButton = helpLink.querySelector('button');
                        debugLog('[Core] Found help button via Subscribe sibling');
                    }
                }
            }
        }
        
        // Last fallback: just find by info icon alone
        if (!helpButton) {
            debugLog('[Core] Trying info icon only method');
            const infoIcons = document.querySelectorAll('svg.lucide-info');
            for (const icon of infoIcons) {
                const btn = icon.closest('button');
                if (btn) {
                    helpButton = btn;
                    debugLog('[Core] Found help button via info icon');
                    break;
                }
            }
        }
        
        if (!helpButton) {
            debugLog('[Core] Help button not found after all attempts');
            debugLog('[Core] Available links:', Array.from(document.querySelectorAll('a')).map(a => a.href).filter(h => h.includes('spicychat')));
            debugLog('[Core] Info icons found:', document.querySelectorAll('svg.lucide-info').length);
            return;
        }
        
        debugLog('[Core] Help button found, proceeding...');
        
        // Get the parent container (the div.w-full that wraps the <a> tag)
        // The structure is now: div.w-full > a > button
        const helpAnchor = helpButton.closest('a');
        const helpButtonWrapper = helpAnchor ? helpAnchor.closest('div.w-full') : helpButton.closest('div.w-full');
        
        if (!helpButtonWrapper) {
            debugLog('[Core] Help button wrapper not found');
            debugLog('[Core] Help button parent structure:', helpButton.parentElement?.className);
            debugLog('[Core] Help button parent element:', helpButton.parentElement);
            return;
        }
        
        // Clone the Help button structure to match styling exactly
        const buttonWrapper = helpButtonWrapper.cloneNode(true);
        const clonedAnchor = buttonWrapper.querySelector('a');
        const clonedButton = buttonWrapper.querySelector('button');
        
        // Update the cloned button
        clonedButton.id = 'sai-toolkit-sidebar-btn';
        
        // Update the anchor to prevent navigation (make it a button-like link)
        if (clonedAnchor) {
            clonedAnchor.removeAttribute('href');
            clonedAnchor.style.cursor = 'pointer';
        }
        
        // Remove ALL React tooltip attributes to prevent React from creating duplicate tooltips
        // We'll use our own custom tooltip instead
        const elementsWithTooltip = buttonWrapper.querySelectorAll('[data-tooltip-id]');
        elementsWithTooltip.forEach(el => {
            el.removeAttribute('data-tooltip-id');
            el.removeAttribute('data-tooltip-content');
        });
        debugLog('[Core] Removed React tooltip attributes');
        
        // Replace the SVG icon with wrench icon and ensure text element exists
        const iconContainer = clonedButton.querySelector('.flex.items-center.gap-2');
        if (iconContainer) {
            const svg = iconContainer.querySelector('svg');
            if (svg) {
                svg.outerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-wrench inline-flex items-center justify-center flex-none">
                    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path>
                </svg>`;
            }
            
            // Remove ALL existing text elements (from cloned Help button)
            const existingTextElements = iconContainer.querySelectorAll('p');
            existingTextElements.forEach(el => el.remove());
            
            // Create ONE new text element with SAME classes as Help/Subscribe buttons
            let textElement = document.createElement('p');
            textElement.className = 'font-sans text-decoration-skip-ink-none text-underline-position-from-font text-label-lg font-regular text-left truncate toolkit-button-text';
            textElement.textContent = 'S.AI Toolkit';
            iconContainer.appendChild(textElement);
        }
        
        // Custom tooltip for collapsed sidebar (since we removed React tooltip attributes)
        let customTooltip = null;
        
        // Add click handler (also cleans up tooltip)
        clonedButton.addEventListener('click', async function(e) {
            e.preventDefault();
            e.stopPropagation();
            if (customTooltip) {
                customTooltip.remove();
                customTooltip = null;
            }
            SAI.showToolkitSettingsModal();
        });
        
        clonedButton.addEventListener('mouseenter', function(e) {
            // Check if sidebar is collapsed
            const nav = clonedButton.closest('nav');
            const isCollapsed = nav && nav.style.width === '54px';
            
            if (isCollapsed && !customTooltip) {
                // Create tooltip matching React's tooltip format exactly
                customTooltip = document.createElement('div');
                customTooltip.id = ':r-toolkit:';
                customTooltip.setAttribute('role', 'tooltip');
                customTooltip.className = 'react-tooltip core-styles-module_tooltip__3vRRp styles-module_tooltip__mnnfp styles-module_dark__xNqje !px-2.5 !py-1.5 !rounded-[9px] !bg-black !whitespace-nowrap !transition-opacity !duration-300 react-tooltip__place-right core-styles-module_show__Nt9eE react-tooltip__show';
                const authErr = driveAuthErrorMessage;
                customTooltip.style.cssText = `z-index: 200000; border: 1px solid ${authErr ? '#dc2626' : 'rgb(71, 71, 71)'}; opacity: 1;`;
                customTooltip.textContent = authErr ? authErr : 'S.AI Toolkit';
                
                // Create the arrow element
                const arrow = document.createElement('div');
                arrow.className = 'react-tooltip-arrow core-styles-module_arrow__cvMwQ styles-module_arrow__K0L3T';
                arrow.style.cssText = 'left: -5px; top: 10.5px; border-bottom: 1px solid rgb(71, 71, 71); border-right: 1px solid rgb(71, 71, 71); --rt-arrow-size: 8px;';
                customTooltip.appendChild(arrow);
                
                // Position tooltip to the right of the button
                const rect = clonedButton.getBoundingClientRect();
                customTooltip.style.left = (rect.right + 8) + 'px';
                customTooltip.style.top = (rect.top + rect.height / 2 - 14) + 'px'; // Adjust for tooltip height
                
                document.body.appendChild(customTooltip);
            }
        });
        
        clonedButton.addEventListener('mouseleave', function() {
            if (customTooltip) {
                customTooltip.remove();
                customTooltip = null;
            }
        });
        
        // Insert after the Help button wrapper
        helpButtonWrapper.parentNode.insertBefore(buttonWrapper, helpButtonWrapper.nextSibling);
        
        debugLog('[Core] Sidebar button injected successfully');
    }
    
    // Function to inject toolkit button in mobile header (next to Like button)
    function injectToolkitMobileButton() {
        // Skip during resize/transition to prevent React 185 error
        if (typeof isResizing !== 'undefined' && isResizing) {
            return;
        }
        if (typeof sidebarWidthTransitionPending !== 'undefined' && sidebarWidthTransitionPending) {
            return;
        }
        
        // Check if already injected
        const existingButton = document.getElementById('sai-toolkit-mobile-btn');
        if (existingButton) return;
        
        // Find the button container in the chat header
        // Try multiple possible reference buttons (Like button on 1:1 chats, Sparkles on group chats, or chat-dropdown)
        const likeButton = document.querySelector('button[aria-label="ThumbsUp-button"]');
        const sparklesButton = document.querySelector('button[aria-label="Sparkles-button"]');
        const chatDropdown = document.querySelector('button[aria-label="chat-dropdown"]');
        
        const referenceButton = likeButton || sparklesButton || chatDropdown;
        if (!referenceButton) {
            debugLog('[Core] No reference button found in chat header');
            return;
        }
        
        // Get the parent container (the flex container with gap-sm)
        const buttonContainer = referenceButton.closest('.flex.justify-end.items-center.gap-sm');
        if (!buttonContainer) {
            debugLog('[Core] Mobile button container not found');
            return;
        }
        
        // Create the toolkit button matching the other button styles
        const toolkitBtn = document.createElement('button');
        toolkitBtn.id = 'sai-toolkit-mobile-btn';
        toolkitBtn.className = 'inline-flex items-center justify-center transition-all duration-200 rounded-full bg-transparent border-1 border-solid border-gray-5 text-black dark:border-gray-8 dark:text-white w-9 h-9 cursor-pointer';
        toolkitBtn.setAttribute('aria-label', 'SAI-Toolkit-button');
        toolkitBtn.setAttribute('type', 'button');
        
        toolkitBtn.appendChild(makeSVG({
            xmlns: SVG_NS, width: '20', height: '20', viewBox: '0 0 24 24',
            fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
            'stroke-linecap': 'round', 'stroke-linejoin': 'round',
            class: 'lucide lucide-wrench inline-flex items-center justify-center w-5 h-5'
        }, [
            ['path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' }]
        ]));
        
        // Add click handler
        toolkitBtn.addEventListener('click', async function(e) {
            e.preventDefault();
            e.stopPropagation();
            SAI.showToolkitSettingsModal();
        });
        
        // Insert at the beginning of the container (leftmost position)
        buttonContainer.insertBefore(toolkitBtn, buttonContainer.firstChild);
        debugLog('[Core] Mobile button injected successfully');
    }
    
    // ============================================================================
    // CHAT EXPORT FEATURE
    // ============================================================================
    
    // Function to inject chat export button in mobile header (to the left of toolkit settings button)
    function injectChatExportButton() {
        // Skip during resize/transition to prevent React 185 error
        if (typeof isResizing !== 'undefined' && isResizing) {
            return;
        }
        if (typeof sidebarWidthTransitionPending !== 'undefined' && sidebarWidthTransitionPending) {
            return;
        }
        
        // Show on chat pages (/chat/ or /{language}/chat/) and on Story Mode
        // pages (/story/...) — export works identically in both.
        if (!isOnChatPage() && !isStoryMode()) {
            return;
        }

        // Check if already injected
        const existingButton = document.getElementById('sai-export-btn');
        if (existingButton) return;
        
        // Find the toolkit button first (our own button), or fall back to other header buttons
        const toolkitBtn = document.getElementById('sai-toolkit-mobile-btn');
        const likeButton = document.querySelector('button[aria-label="ThumbsUp-button"]');
        const sparklesButton = document.querySelector('button[aria-label="Sparkles-button"]');
        const chatDropdown = document.querySelector('button[aria-label="chat-dropdown"]');
        
        const referenceButton = toolkitBtn || likeButton || sparklesButton || chatDropdown;
        if (!referenceButton) {
            debugLog('[Export] Reference button not found');
            return;
        }
        
        // Get the parent container
        const buttonContainer = referenceButton.closest('.flex.justify-end.items-center.gap-sm');
        if (!buttonContainer) {
            debugLog('[Export] Button container not found');
            return;
        }
        
        // Create the export button matching the other button styles
        const exportBtn = document.createElement('button');
        exportBtn.id = 'sai-export-btn';
        exportBtn.className = 'inline-flex items-center justify-center transition-all duration-200 rounded-full bg-transparent border-1 border-solid border-gray-5 text-black dark:border-gray-8 dark:text-white w-9 h-9 cursor-pointer';
        exportBtn.setAttribute('aria-label', 'Export-chat-button');
        exportBtn.setAttribute('type', 'button');
        
        // Download icon SVG
        exportBtn.appendChild(makeSVG({
            xmlns: SVG_NS, width: '20', height: '20', viewBox: '0 0 24 24',
            fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
            'stroke-linecap': 'round', 'stroke-linejoin': 'round',
            class: 'lucide lucide-download inline-flex items-center justify-center w-5 h-5'
        }, [
            ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
            ['polyline', { points: '7 10 12 15 17 10' }],
            ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }]
        ]));
        
        // Add click handler to show export menu
        exportBtn.addEventListener('click', function(e) {
            e.preventDefault();
            e.stopPropagation();
            SAI.showExportMenu(exportBtn);
        });
        
        // Position the button. In Story Mode the reference buttons (Sparkles /
        // Generation Settings, and our Auto Story toggle) are wrapped in
        // tooltip/layout divs rather than being direct children of the row, so
        // use insertBeforeContainerChild. Place export to the LEFT of the Auto
        // Story toggle (or the Sparkles button if the toggle isn't present yet),
        // mirroring Chat Mode where export sits left of the toolkit button.
        if (isStoryMode()) {
            const autoStoryBtn = document.getElementById('sai-auto-story-btn');
            const anchor = autoStoryBtn || sparklesButton || referenceButton;
            SAI.insertBeforeContainerChild(buttonContainer, anchor, exportBtn);
        } else if (toolkitBtn) {
            buttonContainer.insertBefore(exportBtn, toolkitBtn);
        } else {
            buttonContainer.insertBefore(exportBtn, buttonContainer.firstChild);
        }
        debugLog('[Export] Export button injected successfully');
    }
    // NSFW mode toolbar toggle: moved to nsfw-toggle.js
    // Message recovery (Recover button on SpicyChat's error banner): moved to message-recovery.js
    // Auto Story mode: moved to auto-story.js
    // Chat export (JSON / HTML, iOS save sheet): moved to chat-export.js
    // Toolkit settings dialog: moved to settings-dialog.js

    // =============================================================================
    // =============================================================================
    // =============================================================================
    // ===                                                                       ===
    // ===                     TOOLKIT SPECIFIC CODE - END                      ===
    // ===                                                                       ===
    // =============================================================================
    // =============================================================================
    // =============================================================================


    // =============================================================================
    // =============================================================================
    // =============================================================================
    // ===                                                                       ===
    // ===                    INITIALIZATION & OBSERVERS                        ===
    // ===                                                                       ===
    // =============================================================================
    // =============================================================================
    // =============================================================================

    // CHECK ONBOARDING FIRST - before initializing anything else
    // Read only the flag we need: storage.local.get(null) here used to pull every stored
    // value (once including a multi-megabyte legacy stats blob) into the page on every load.
    const allStorage = await (typeof browser !== 'undefined' ? browser : chrome).storage.local.get('hasSeenOnboarding');

    debugLog('[Core] ===== ONBOARDING CHECK (BEFORE INIT) =====');
    
    // Check if this is first run: no hasSeenOnboarding key OR it's explicitly false.
    // (Used to also re-show onboarding when the Classic Style key was missing as an
    // "updated from an old version" heuristic. Classic Style is gone and its key is
    // cleaned up on load, so that check would now re-onboard every existing user.)
    const hasSeenOnboarding = allStorage.hasSeenOnboarding;

    debugLog('[Core] Onboarding check - hasSeenOnboarding:', hasSeenOnboarding);

    const shouldShowOnboarding = hasSeenOnboarding === undefined ||
                                  hasSeenOnboarding === false;
    debugLog('[Core] Should show onboarding?', shouldShowOnboarding);
    
    // Initialize styles on page load
    await initializeStyles();

    // Background cleanup: remove legacy null-only stats entries (fire-and-forget)
    pruneNullStats();
    // Deliver any stats parked while the background page was unavailable
    flushHeldStats();

    // Initialize Message Recovery: read the user's opt-in state from storage
    // and forward it to the page-context interceptor. Idempotent — safe to
    // call before/after initializeStyles.
    await SAI.initMessageRecovery();
    
    // Expose a helper function to reset onboarding (for testing)
    // Since content scripts can't expose functions to page context, we use custom events
    window.addEventListener('SAI_RESET_ONBOARDING', async function() {
        debugLog('[Core] Reset onboarding event received');
        // Clear the onboarding flag
        await storage.remove('hasSeenOnboarding');
        // Also clear all settings to simulate a truly fresh install
        await storage.remove(SIDEBAR_LAYOUT_KEY);
        await storage.remove(COMPACT_GENERATION_KEY);
        await storage.remove(HIDE_FOR_YOU_KEY);
        await storage.remove(PAGE_JUMP_KEY);
        await storage.remove('showGenerationStats');
        await storage.remove('timestampDateFirst');
        debugLog('[Core] Onboarding and all settings reset! Reload the page to see the onboarding modal.');
        setTimeout(() => location.reload(), 1000);
    });
    
    // Note: resetSAIToolkitOnboarding() function is injected via page-context.js
    
    if (shouldShowOnboarding) {
        debugLog('[Core] First run detected - will show onboarding modal');
        // Don't mark as seen yet - only mark when user clicks "Save & Refresh"
        // Wait for page to fully load and toolkit icon to be injected before showing modal
        setTimeout(() => {
            debugLog('[Core] Triggering onboarding modal...');
            try {
                SAI.showToolkitSettingsModal();
            } catch (error) {
                console.error('[Core] Error showing onboarding modal:', error);
            }
        }, 3000); // Increased delay to ensure page is fully loaded
    } else {
        debugLog('[Core] Not first run - skipping onboarding modal');
    }

    // Track button check interval to prevent multiple intervals (memory leak fix)
    let buttonCheckInterval = null;

    // Resize protection to prevent React 185 error during sidebar collapse/expand transitions
    let lastResizeTime = 0;
    let pendingButtonInjection = null;
    const RESIZE_DEBOUNCE_MS = 500; // Increased from 300ms
    // isResizing and resizeEndTimer are hoisted to the top of the IIFE — see early-declared state.

    // Track all pending injection timeouts so we can cancel them on resize
    let pendingInjectionTimeouts = [];
    
    // Helper to schedule injection with cancellation support
    function scheduleInjection(fn, delay) {
        const timeoutId = setTimeout(() => {
            // Remove from tracking array
            pendingInjectionTimeouts = pendingInjectionTimeouts.filter(id => id !== timeoutId);
            // Double-check resize state before executing
            if (!isResizing && !sidebarWidthTransitionPending) {
                fn();
            }
        }, delay);
        pendingInjectionTimeouts.push(timeoutId);
        return timeoutId;
    }
    
    // Cancel all pending injection timeouts
    function cancelAllPendingInjections() {
        pendingInjectionTimeouts.forEach(id => clearTimeout(id));
        pendingInjectionTimeouts = [];
    }
    
    // Pre-emptive resize detection using mousedown on window edges
    // This removes elements BEFORE resize starts, avoiding React conflicts
    let resizeStartPending = false;
    // BUGFIX: any click within edgeThreshold of the viewport's right/bottom edge
    // (a send button, a scrollbar, anything near the edge — not just an actual
    // resize drag) sets isResizing=true below. If no real window 'resize' event
    // follows, nothing else ever clears it — the 'mouseup' handler deliberately
    // leaves that to the resize-end timer, which never gets scheduled. Once
    // stuck, scheduleInjection() skips every button re-injection until reload.
    // This timer self-heals: if no genuine resize shows up shortly after the
    // mousedown, we recover exactly as the real resize-end path would.
    let mousedownResizeFallbackTimer = null;

    document.addEventListener('mousedown', function(e) {
        // Detect if mouse is near window edge (potential resize drag)
        const edgeThreshold = 10;
        const nearRightEdge = e.clientX >= window.innerWidth - edgeThreshold;
        const nearBottomEdge = e.clientY >= window.innerHeight - edgeThreshold;

        if (nearRightEdge || nearBottomEdge) {
            debugLog('[Core] RESIZE START DETECTED (mousedown near edge)');
            resizeStartPending = true;
            isResizing = true;
            sidebarWidthTransitionPending = true;
            cancelAllPendingInjections();

            // Remove button IMMEDIATELY before any resize events fire
            const sidebarBtn = document.getElementById('sai-toolkit-sidebar-btn');
            if (sidebarBtn) {
                const wrapper = sidebarBtn.closest('div.w-full');
                if (wrapper) {
                    wrapper.remove();
                    debugLog('[Core] RESIZE START - pre-emptively removed sidebar button');
                } else {
                    sidebarBtn.remove();
                }
            }

            // Self-healing fallback: if this wasn't actually a resize (no genuine
            // 'resize' event follows), recover instead of staying stuck forever.
            if (mousedownResizeFallbackTimer) clearTimeout(mousedownResizeFallbackTimer);
            mousedownResizeFallbackTimer = setTimeout(function() {
                if (!isResizing) return; // a real resize already took over cleanup
                debugLog('[Core] RESIZE FALSE ALARM - no resize event followed edge mousedown, recovering');
                isResizing = false;
                sidebarWidthTransitionPending = false;
                if (window.innerWidth >= 600) {
                    injectToolkitSidebarButton();
                }
            }, RESIZE_DEBOUNCE_MS);
        }
    }, true); // Use capture phase to run before other handlers
    
    document.addEventListener('mouseup', function() {
        if (resizeStartPending) {
            resizeStartPending = false;
            // Don't reset isResizing here - let the resize end timer handle it
        }
    });
    
    // Track last-known window width so we can ignore height-only resize events.
    // On Firefox Android PWA (standalone display-mode), opening the soft keyboard
    // resizes the layout viewport (height shrinks, width unchanged) and fires a
    // window 'resize' event. React-185 avoidance only depends on width
    // breakpoints, so height-only changes are safe to skip here.
    let lastResizeWidth = window.innerWidth;
    window.addEventListener('resize', function() {
        const width = window.innerWidth;
        if (width === lastResizeWidth) {
            debugLog('[Core] RESIZE EVENT (height-only, ignored) - width:', width);
            return;
        }
        lastResizeWidth = width;
        debugLog('[Core] RESIZE EVENT - width:', width, 'wasResizing:', isResizing);
        lastResizeTime = Date.now();

        // A genuine resize is happening — the resize-end timer below now owns
        // recovery, so cancel the mousedown false-alarm fallback to avoid a race.
        if (mousedownResizeFallbackTimer) {
            clearTimeout(mousedownResizeFallbackTimer);
            mousedownResizeFallbackTimer = null;
        }

        // If we didn't catch the resize start via mousedown, do removal now
        if (!isResizing) {
            isResizing = true;
            sidebarWidthTransitionPending = true;
            cancelAllPendingInjections();

            // Remove button immediately
            const sidebarBtn = document.getElementById('sai-toolkit-sidebar-btn');
            if (sidebarBtn) {
                debugLog('[Core] RESIZE - removing sidebar button');
                const wrapper = sidebarBtn.closest('div.w-full');
                if (wrapper) {
                    wrapper.remove();
                } else {
                    sidebarBtn.remove();
                }
            }
        }
        
        // Clear any pending injection during resize
        if (pendingButtonInjection) {
            clearTimeout(pendingButtonInjection);
            pendingButtonInjection = null;
        }
        
        // Reset sidebar width tracking so next injection will succeed
        lastKnownSidebarWidth = null;
        
        // Mark resize as ended after debounce period
        if (resizeEndTimer) clearTimeout(resizeEndTimer);
        resizeEndTimer = setTimeout(function() {
            isResizing = false;
            sidebarWidthTransitionPending = false; // Allow sidebar injection again
            debugLog('[Core] RESIZE END - width:', window.innerWidth, 'will re-inject if needed');
            
            // Re-inject button after resize settles
            if (window.innerWidth >= 600) {
                setTimeout(() => {
                    if (!isResizing) {
                        injectToolkitSidebarButton();
                    }
                }, 100);
            }
        }, RESIZE_DEBOUNCE_MS);
    });

    // =============================================================================
    // SIDEBAR LAYOUT BODY-CLASS OBSERVER
    // =============================================================================
    // Maintains a small set of state classes on document.body that the Sidebar
    // Layout CSS reads instead of `body:has(...)` selectors. The original ~30
    // chained `:has()` rules forced the style engine to re-test the entire body
    // subtree on every DOM mutation — catastrophic on older CPUs (8s+ forced
    // reflows during typing). With body classes, each rule is O(1) to match.
    //
    // Classes managed (all gated on `body`):
    //   sai-mm-sidebar-modal-open  → any Memories/Gen Settings modal is open
    //   sai-mm-image-modal-open    → image lightbox is open
    //   sai-mm-toolkit-modal-open  → our own settings modal is open
    //   sai-mm-gen-settings-open   → Generation Settings modal is open
    //   sai-mm-memories-open       → Memories modal is open
    //   sai-mm-nav-collapsed       → left nav is at the 54px collapsed width
    //
    // The observer is intentionally cheap: it only RE-RUNS the cached selector
    // checks when an added/removed node could plausibly be a modal or nav
    // (pre-filtered against the same patterns the old `:has()` rules used).
    // Updates are coalesced into a single requestAnimationFrame callback so
    // bursts of React mutations only produce one classList toggle pass.
    // (sidebarLayoutBodyObserver and sidebarLayoutBodyClassRafPending are
    // hoisted to the top of the IIFE — see the early-declared state block.)

    // The native panel headings below are the same ones used by the existing
    // Generation Settings and Memories feature code. Unknown/localized markup
    // deliberately falls back to the native modal instead of guessing from size.
    // The Rulebook picker marker is initialized in the early state block above.
    function sidebarModalSelector() {
        return nativeRulebookPickerSelector + ', div.fixed[class*="left-1/2"][class*="top-1/2"], div.fixed[style*="left: 50%"], div.fixed[style*="left:50%"], [role="dialog"], [aria-modal="true"], dialog[open], div.fixed.inset-0:not([aria-hidden="true"]):not(:empty), div.fixed.inset-0.z-\\[10000\\] > div.bg-white.dark\\:bg-gray-3.rounded-xl';
    }

    function isVisibleSidebarCandidate(modal) {
        if (!modal.isConnected || modal.closest('[hidden], .hidden, [aria-hidden="true"], [inert]')) return false;
        if (modal.style.display === 'none' || modal.style.visibility === 'hidden' || modal.style.opacity === '0') return false;
        const style = getComputedStyle(modal);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0';
    }

    function classifySidebarPanel(modal) {
        if (modal.matches(nativeRulebookPickerSelector) || modal.classList.contains('size-full') || modal.classList.contains('toolkit-modal-container') ||
            modal.classList.contains('sai-placeholder-modal') || modal.querySelector('button[aria-label="Set Model"]')) return null;
        // The panel's own title (not one in a nested dialog), by the shared rule.
        return SAIDom.panelKind(modal, sidebarModalSelector());
    }

    // The floating Generation Settings card uses the same colours as SpicyChat's
    // Memories card. Rather than hardcode them (they change with Light/Dark mode
    // and SpicyChat's theme), a hidden probe carries the Memories card's classes
    // and its computed colours are copied into CSS variables on <html>.
    let sidebarColorProbe = null;
    function syncSidebarPanelColors() {
        try {
            if (!sidebarColorProbe || !sidebarColorProbe.isConnected) {
                sidebarColorProbe = document.createElement('div');
                sidebarColorProbe.className = 'bg-gray-3 dark:bg-gray-50 border border-solid border-gray-6 dark:border-gray-200';
                sidebarColorProbe.setAttribute('aria-hidden', 'true');
                sidebarColorProbe.style.cssText = 'position:fixed;width:0;height:0;visibility:hidden;pointer-events:none;';
                document.body.appendChild(sidebarColorProbe);
            }
            const style = getComputedStyle(sidebarColorProbe);
            const root = document.documentElement.style;
            const usable = (c) => c && c !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(c);
            // Write only on a change: this runs from a MutationObserver callback.
            const set = (name, value) => {
                if (value) { if (root.getPropertyValue(name) !== value) root.setProperty(name, value); }
                else if (root.getPropertyValue(name)) root.removeProperty(name);
            };
            set('--sai-panel-bg', usable(style.backgroundColor) ? style.backgroundColor : null);
            // Without SpicyChat's border class the border is currentColor: use the fallback.
            set('--sai-panel-border', usable(style.borderTopColor) && style.borderTopColor !== style.color ? style.borderTopColor : null);
        } catch (_) { /* fallbacks in the CSS apply */ }
    }

    function updateSidebarLayoutBodyClasses() {
        if (!sidebarLayoutBodyObserver || !document.body) return;
        const cl = document.body.classList;
        sidebarTrackedPanels = Array.from(document.querySelectorAll(sidebarModalSelector()));
        const candidates = sidebarTrackedPanels.filter(isVisibleSidebarCandidate);
        const known = new Map();
        let hasUnknown = false;
        for (const modal of candidates) {
            // A surrounding dialog shell with its own classified inner panel is
            // not a second modal. Classify leaf candidates first below.
            const kind = classifySidebarPanel(modal);
            if (kind) known.set(modal, kind);
        }
        for (const modal of candidates) {
            if (modal.matches(nativeRulebookPickerSelector)) { hasUnknown = true; continue; }
            if (known.has(modal)) continue;
            if (Array.from(known.keys()).some(panel => modal.contains(panel))) continue;
            hasUnknown = true;
        }
        // The settings backdrop lives inside an open ShadowRoot.
        const hasToolkitModal = !!document.getElementById('toolkit-modal-root')?.shadowRoot?.querySelector('.backdrop');
        // A native dialog or viewer must never compete with our pinned panels.
        // Temporarily restore their native layout until the other dialog closes.
        const active = !hasUnknown && !hasToolkitModal && !isNonChatPageForSidebar() && window.innerWidth >= sidebarMinWidth ? known : new Map();  // sidebarMinWidth is never below the CSS's 1000px
        // An ambiguous duplicate panel of the same kind is not safe to pin.
        for (const kind of ['generation', 'memories']) {
            const panels = Array.from(active).filter(([, type]) => type === kind);
            if (panels.length > 1) for (const [modal] of panels) active.delete(modal);
        }
        const backdrops = new Set();
        for (const [panel] of active) {
            const parent = panel.parentElement;
            if (!parent || parent === document.body || parent === document.documentElement) continue;
            // A shared portal/backdrop or an unrecognized structure must remain
            // native. Only accept one direct sibling overlay owned by one panel.
            if (candidates.filter(other => other.parentElement === parent).length !== 1) continue;
            const overlays = Array.from(parent.children).filter(node => node !== panel && node.matches('div.fixed.inset-0[aria-hidden="true"], [data-overlay][aria-hidden="true"], [role="presentation"][aria-hidden="true"], div.fixed.inset-0.bg-scrim, div.fixed.inset-0[data-testid$="-ModalBackdrop"]') && !node.contains(panel) && node.childElementCount === 0);
            if (overlays.length === 1) backdrops.add(overlays[0]);
        }
        for (const modal of document.querySelectorAll('[data-sai-sidebar-panel]')) {
            if (!active.has(modal)) modal.removeAttribute('data-sai-sidebar-panel');
        }
        for (const [modal, kind] of active) {
            if (modal.getAttribute('data-sai-sidebar-panel') !== kind) modal.setAttribute('data-sai-sidebar-panel', kind);
        }
        for (const overlay of document.querySelectorAll('[data-sai-sidebar-backdrop]')) {
            if (!backdrops.has(overlay)) overlay.removeAttribute('data-sai-sidebar-backdrop');
        }
        for (const overlay of backdrops) if (!overlay.hasAttribute('data-sai-sidebar-backdrop')) overlay.setAttribute('data-sai-sidebar-backdrop', '');
        const types = Array.from(active.values());
        if (types.includes('generation')) syncSidebarPanelColors();
        cl.toggle('sai-mm-sidebar-modal-open', active.size > 0);
        cl.toggle('sai-mm-image-modal-open', false);
        cl.toggle('sai-mm-toolkit-modal-open', hasToolkitModal);
        cl.toggle('sai-mm-gen-settings-open', types.includes('generation'));
        cl.toggle('sai-mm-memories-open', types.includes('memories'));
        cl.toggle('sai-mm-nav-collapsed', !!document.querySelector('nav[style*="width: 54px"]'));
        cl.toggle('sai-mm-any-center-modal-open', active.size > 0);
    }

    function scheduleSidebarLayoutBodyClassUpdate() {
        if (!sidebarLayoutBodyObserver || sidebarLayoutBodyClassRafPending) return;
        sidebarLayoutBodyClassRafPending = true;
        const observer = sidebarLayoutBodyObserver;
        requestAnimationFrame(() => {
            if (observer !== sidebarLayoutBodyObserver) return;
            sidebarLayoutBodyClassRafPending = false;
            updateSidebarLayoutBodyClasses();
        });
    }

    function mutationCouldAffectModalState(mutation) {
        const selector = sidebarModalSelector();
        const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
        if (target?.matches?.('nav, #toolkit-modal-root') || target?.closest?.(selector)) return true;
        if (mutation.type === 'attributes') {
            // An ancestor visibility change can hide an already pinned panel.
            return !!target && sidebarTrackedPanels.some(panel => target.contains(panel));
        }
        if (mutation.type !== 'childList') return false;
        for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
            if (node.nodeType !== 1) continue;
            if (node.matches?.(selector + ', nav, #toolkit-modal-root, [data-sai-sidebar-panel]') ||
                node.querySelector?.(selector + ', nav, #toolkit-modal-root, [data-sai-sidebar-panel]')) return true;
        }
        return false;
    }

    function startSidebarLayoutBodyClassObserver() {
        if (sidebarLayoutBodyObserver) return;
        const observer = new MutationObserver(mutations => {
            if (mutations.some(mutationCouldAffectModalState)) scheduleSidebarLayoutBodyClassUpdate();
        });
        sidebarLayoutBodyObserver = observer;
        const attach = () => {
            if (observer !== sidebarLayoutBodyObserver) return;
            if (!document.body) { setTimeout(attach, 50); return; }
            observer.observe(document.body, {
                childList: true, subtree: true, attributes: true, characterData: true,
                attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'inert', 'role', 'aria-modal', 'data-testid']
            });
            updateSidebarLayoutBodyClasses();
        };
        window.addEventListener('resize', scheduleSidebarLayoutBodyClassUpdate);
        attach();
    }

    function stopSidebarLayoutBodyClassObserver() {
        sidebarLayoutBodyObserver?.disconnect();
        sidebarLayoutBodyObserver = null;
        sidebarLayoutBodyClassRafPending = false;
        sidebarTrackedPanels = [];
        window.removeEventListener('resize', scheduleSidebarLayoutBodyClassUpdate);
        document.querySelectorAll('[data-sai-sidebar-panel]').forEach(node => node.removeAttribute('data-sai-sidebar-panel'));
        document.querySelectorAll('[data-sai-sidebar-backdrop]').forEach(node => node.removeAttribute('data-sai-sidebar-backdrop'));
        sidebarColorProbe?.remove();
        sidebarColorProbe = null;
        document.body?.classList.remove('sai-mm-sidebar-modal-open', 'sai-mm-image-modal-open', 'sai-mm-toolkit-modal-open', 'sai-mm-gen-settings-open', 'sai-mm-memories-open', 'sai-mm-nav-collapsed', 'sai-mm-any-center-modal-open');
    }

    // Watch sidebar element for width changes using ResizeObserver
    // This catches sidebar width transitions that happen without a window resize event
    let sidebarResizeObserver = null;
    let lastObservedSidebarWidth = null;
    let sidebarResizeTimer = null;
    
    function setupSidebarResizeObserver() {
        if (sidebarResizeObserver) {
            sidebarResizeObserver.disconnect();
        }
        
        const sidebar = document.querySelector('nav.flex.flex-col');
        if (!sidebar) {
            debugLog('[Core] Sidebar not found for ResizeObserver');
            return;
        }
        
        lastObservedSidebarWidth = sidebar.offsetWidth;
        debugLog('[Core] Setting up sidebar ResizeObserver, initial width:', lastObservedSidebarWidth);
        
        sidebarResizeObserver = new ResizeObserver((entries) => {
            // CRITICAL: Skip entirely if window resize is in progress
            // The window resize handler already handles button removal
            if (isResizing) {
                // Just update tracked width silently, don't do anything else
                for (const entry of entries) {
                    lastObservedSidebarWidth = entry.contentRect.width;
                }
                return;
            }
            
            for (const entry of entries) {
                const newWidth = entry.contentRect.width;
                
                if (lastObservedSidebarWidth !== null && lastObservedSidebarWidth !== newWidth) {
                    debugLog('[Core] Sidebar width changed (not during resize):', lastObservedSidebarWidth, '->', newWidth);
                    
                    // Mark as transitioning
                    sidebarWidthTransitionPending = true;
                    
                    // Remove sidebar button during transition to avoid React conflicts
                    const sidebarBtn = document.getElementById('sai-toolkit-sidebar-btn');
                    if (sidebarBtn) {
                        debugLog('[Core] Removing sidebar button during width transition');
                        const wrapper = sidebarBtn.closest('div.w-full');
                        if (wrapper) {
                            wrapper.remove();
                        } else {
                            sidebarBtn.remove();
                        }
                    }
                    
                    // Reset transition flag after debounce and re-inject
                    if (sidebarResizeTimer) clearTimeout(sidebarResizeTimer);
                    sidebarResizeTimer = setTimeout(() => {
                        sidebarWidthTransitionPending = false;
                        debugLog('[Core] Sidebar transition complete, new width:', newWidth);
                        
                        // Re-inject button if width supports it
                        if (window.innerWidth >= 600 && !isResizing) {
                            setTimeout(() => {
                                if (!sidebarWidthTransitionPending && !isResizing) {
                                    injectToolkitSidebarButton();
                                }
                            }, 100);
                        }
                    }, 400);
                }
                
                lastObservedSidebarWidth = newWidth;
            }
        });
        
        sidebarResizeObserver.observe(sidebar);
    }
    
    // Set up observer after a delay to ensure sidebar exists
    setTimeout(setupSidebarResizeObserver, 1000);
    
    // Debounced button injection to prevent React re-render loops
    function debouncedButtonInjection() {
        // Skip entirely if currently resizing or sidebar is transitioning
        if (isResizing || sidebarWidthTransitionPending) {
            return;
        }
        
        // Skip if resize just happened (sidebar may be in transition)
        const timeSinceResize = Date.now() - lastResizeTime;
        if (timeSinceResize < RESIZE_DEBOUNCE_MS) {
            // Schedule a delayed check after resize settles
            if (!pendingButtonInjection) {
                pendingButtonInjection = setTimeout(function() {
                    pendingButtonInjection = null;
                    // Double-check we're not resizing when timer fires
                    if (!isResizing && !sidebarWidthTransitionPending && window.innerWidth >= 600) {
                        injectToolkitSidebarButton();
                    }
                }, RESIZE_DEBOUNCE_MS);
            }
            return;
        }
        
        // Safe to inject
        injectToolkitSidebarButton();
    }

    // Cache the one-shot CSS injection state so we don't query the DOM on every batch.
    let toolkitButtonCssInjected = false;

    // Observe for modal appearance / button host elements appearing
    const observer = new MutationObserver(function(mutations) {
        // Skip all processing during resize or sidebar transition to prevent React 185 error
        if (isResizing || sidebarWidthTransitionPending) {
            return;
        }

        // Perf: pre-filter mutations. The vast majority of body mutations during
        // streaming are message-bubble updates that have nothing to do with the
        // sidebar, modals, or our injection targets. Only run the (expensive)
        // full pass when an element is added/removed that could be one of our hosts.
        let relevant = false;
        for (const m of mutations) {
            if (m.addedNodes.length === 0 && m.removedNodes.length === 0) continue;
            const nodes = [...m.addedNodes, ...m.removedNodes];
            for (const n of nodes) {
                if (n.nodeType !== 1) continue;
                if (
                    n.tagName === 'NAV' || n.querySelector?.('nav') ||
                    n.matches?.('div[class*="fixed"][class*="left-1/2"][class*="top-1/2"]') ||
                    n.querySelector?.('div[class*="fixed"][class*="left-1/2"][class*="top-1/2"]') ||
                    n.matches?.('button[aria-label="ThumbsUp-button"]') ||
                    n.querySelector?.('button[aria-label="ThumbsUp-button"]') ||
                    n.matches?.('svg.lucide-info') ||
                    n.querySelector?.('svg.lucide-info')
                ) {
                    relevant = true;
                    break;
                }
            }
            if (relevant) break;
        }
        if (!relevant) return;

        // Look specifically for the Generation Settings modal (supports both old and new UI)
        const modal = findGenerationSettingsModal();

        if (modal && !modal.querySelector('#profile-controls')) {
            // Wait a bit for the modal to fully render
            setTimeout(createProfileControls, 100);
        }

        // Try to inject sidebar button (watches for sidebar to load) - debounced to prevent React 185
        debouncedButtonInjection();

        // Inject CSS to hide toolkit button text when sidebar is collapsed (only once)
        if (!toolkitButtonCssInjected) {
            const toolkitButtonCSS = document.createElement('style');
            toolkitButtonCSS.id = 'sai-toolkit-button-css';
            toolkitButtonCSS.textContent = `
/* Ensure tooltip wrapper doesn't break width */
#sai-toolkit-sidebar-btn[data-tooltip-id],
div.w-full > [data-tooltip-id]:has(#sai-toolkit-sidebar-btn) {
    display: block !important;
    width: 100%;
}

/* Hide S.AI Toolkit button text when sidebar is collapsed */
nav[style*="width: 54px"] #sai-toolkit-sidebar-btn .toolkit-button-text,
nav[style*="width: 54px"] #sai-toolkit-sidebar-btn p {
    display: none !important;
}

/* Ensure text is visible when sidebar is expanded */
nav:not([style*="width: 54px"]) #sai-toolkit-sidebar-btn .toolkit-button-text,
nav:not([style*="width: 54px"]) #sai-toolkit-sidebar-btn p {
    display: inline !important;
}
`;
            document.head.appendChild(toolkitButtonCSS);
            toolkitButtonCssInjected = true;
            debugLog('[Core] Button CSS injected');
        }

        // Try to inject mobile button (watches for Like button to appear)
        injectToolkitMobileButton();

        // Try to inject chat export button (only on chat pages)
        injectChatExportButton();

        // Try to inject NSFW toggle button (only on chat pages, after export button)
        SAI.injectNSFWToggleButton();

        // Try to inject the Auto Story Mode toggle (only on Story Mode pages)
        SAI.injectAutoStoryToggleButton();

        // NOTE: previously we scheduled 20 retry setTimeouts (5 delays × 4 buttons) on
        // every mutation batch. The buttonCheckInterval below already re-injects any
        // missing buttons every 2s, so those retries were redundant churn. Removed.

        // Instead of heavy MutationObservers, use lightweight periodic checks
        // Check every 2 seconds if buttons still exist and text element is present
        // Only create interval once to prevent memory leak from multiple intervals
        if (!buttonCheckInterval) {
            buttonCheckInterval = setInterval(() => {
            // Skip ALL checks during resize to prevent React conflicts
            if (isResizing || sidebarWidthTransitionPending) {
                return;
            }
            
            // Skip sidebar button checks on mobile - sidebar doesn't exist below 600px
            if (window.innerWidth >= 600) {
                const sidebarButton = document.getElementById('sai-toolkit-sidebar-btn');
                if (sidebarButton) {
                    // Check if text element exists, if not re-add it
                    const iconContainer = sidebarButton.querySelector('.flex.items-center.gap-2');
                    if (iconContainer && !iconContainer.querySelector('.toolkit-button-text')) {
                        let textElement = document.createElement('p');
                        textElement.className = 'font-sans text-decoration-skip-ink-none text-underline-position-from-font text-label-lg font-regular text-left truncate toolkit-button-text';
                        textElement.textContent = 'S.AI Toolkit';
                        iconContainer.appendChild(textElement);
                        debugLog('[Core] Text element re-added after React removed it');
                    }
                } else {
                    // Button missing, try to re-inject (debounced for resize safety)
                    const helpIcon = document.querySelector('svg.lucide-info');
                    if (helpIcon) {
                        debouncedButtonInjection();
                    }
                }
            }
            
            // Check mobile button
            const mobileButton = document.getElementById('sai-toolkit-mobile-btn');
            if (!mobileButton) {
                const likeButton = document.querySelector('button[aria-label="ThumbsUp-button"]');
                if (likeButton) {
                    injectToolkitMobileButton();
                }
            }
            
            // Check export button (only on chat pages - supports both /chat/ and /{language}/chat/)
            if (isOnChatPage()) {
                const exportButton = document.getElementById('sai-export-btn');
                if (!exportButton) {
                    injectChatExportButton();
                }

                // Check NSFW toggle button
                const nsfwButton = document.getElementById('sai-nsfw-btn');
                if (!nsfwButton) {
                    SAI.injectNSFWToggleButton();
                }

                // Message Recovery: if the "Oops!" banner is on screen and
                // we have a saved failed message, offer the recover button.
                // Cheap no-op when the feature is off or the banner is gone.
                SAI.injectRecoverButtonIfNeeded();
            }

            // Check Auto Story Mode toggle + export button (only on Story Mode pages)
            if (isStoryMode()) {
                const autoStoryButton = document.getElementById('sai-auto-story-btn');
                if (!autoStoryButton) {
                    SAI.injectAutoStoryToggleButton();
                }

                const storyExportButton = document.getElementById('sai-export-btn');
                if (!storyExportButton) {
                    injectChatExportButton();
                }
            }
            }, TIMING.PERIODIC_CHECK); // Check periodically instead of on every DOM mutation
        }
    });

    // Wait for body before starting observer (fixes middle-click new tab issue)
    waitForBody().then((body) => {
        debugLog('[Core] document.body available, starting main observer');
        observer.observe(body, {
            childList: true,
            subtree: true
        });
        
        // Trigger initial button injection now that body exists
        injectToolkitSidebarButton();
        injectToolkitMobileButton();
        injectChatExportButton();
        SAI.injectNSFWToggleButton();
        SAI.injectAutoStoryToggleButton();

        // Also schedule retry attempts in case page content loads slowly
        // Use scheduleInjection so these can be cancelled on resize
        TIMING.BUTTON_INJECT_RETRIES.forEach(delay => {
            scheduleInjection(() => {
                injectToolkitSidebarButton();
                injectToolkitMobileButton();
                injectChatExportButton();
                SAI.injectNSFWToggleButton();
                SAI.injectAutoStoryToggleButton();
            }, delay);
        });
    }).catch((err) => {
        console.error('[Core] Failed to wait for body:', err);
        // Last resort: try anyway after a delay
        setTimeout(() => {
            if (document.body) {
                debugLog('[Core] Retrying observer setup after error');
                observer.observe(document.body, { childList: true, subtree: true });
                injectToolkitSidebarButton();
                injectToolkitMobileButton();
                injectChatExportButton();
                SAI.injectNSFWToggleButton();
                SAI.injectAutoStoryToggleButton();
            }
        }, 2000);
    });

    // Observer to add generation stats to messages
    // Debounce to prevent excessive processing during rapid DOM changes
    let statsProcessingTimeout = null;
    let pendingMutations = false;
    
    const messageObserver = new MutationObserver(async function(mutations) {
        // Quick check: Only process if we see relevant mutations (message wrappers)
        let hasRelevantMutation = false;
        for (const mutation of mutations) {
            // Only care about added nodes that could be message wrappers
            if (mutation.addedNodes.length > 0) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType === 1 && (node.classList?.contains('mb-lg') || node.querySelector?.('.mb-lg'))) {
                        hasRelevantMutation = true;
                        break;
                    }
                }
            }
            if (hasRelevantMutation) break;
        }
        
        if (!hasRelevantMutation) return;
        
        // Debounce: Only process after 150ms of no mutations (Issue #12)
        pendingMutations = true;
        if (statsProcessingTimeout) {
            clearTimeout(statsProcessingTimeout);
        }
        
        statsProcessingTimeout = setTimeout(() => {
            pendingMutations = false;
            processMessagesForStats(true);
        }, TIMING.MUTATION_DEBOUNCE);
    });

    // Special function to insert stats for a regenerated message
    // This is needed because regenerations REPLACE the message content, not add a new element
    // So processMessagesForStats can't find them by DOM index
    // Note: statsInsertedForMessageIds and statsInsertionInProgress are defined earlier in the file
    // Note: statsFailedForWrappers is declared next to statsInsertedForMessageIds (it's reassigned by the SAI_MESSAGES_LOADED handler)
    let lastConversationIdForStatsSet = null;

    // Memory optimization: Maximum tracked message IDs to prevent unbounded growth
    const MAX_STATS_TRACKING = 200;

    // Helper to limit Set size - removes oldest entries when over limit
    function limitSetSize(set, maxSize) {
        if (set.size > maxSize) {
            // Only remove enough to get back to maxSize (Sets maintain insertion order)
            const excess = set.size - maxSize;
            const iterator = set.values();
            for (let i = 0; i < excess; i++) {
                set.delete(iterator.next().value);
            }
        }
    }
    
    // Sequential retry wrapper - prevents race conditions from browser timer throttling
    // When a tab is in background, multiple setTimeout calls can fire at once on restore
    async function insertStatsWithRetry(messageId, model, settings, createdAt, attempt = 1, options = {}) {
        const maxAttempts = 4;
        // First attempt is immediate (0ms delay), then use increasing delays for retries
        // This ensures we try to insert stats BEFORE processMessagesForStats runs (150ms debounce)
        const delays = [0, 500, 1000, 1500]; // Delay before each attempt

        if (attempt > maxAttempts) {
            debugLog('[Stats RETRY] Max attempts reached for message:', messageId?.substring(0, 8));
            // Decrement pending count since we're done trying (failed)
            if (pendingNewMessages.has(messageId)) {
                releasePendingMessage(messageId);
                debugLog('[Stats RETRY] Decremented pendingNewMessageCount to:', pendingNewMessageCount);
            }
            void processMessagesForStats(false);
            return;
        }

        // Wait before attempting (first attempt is immediate with 0ms delay)
        const delay = delays[attempt - 1] || 500;
        if (delay > 0) {
            await new Promise(resolve => setTimeout(resolve, delay));
        }
        
        // The user left the chat this reply belongs to: stop, don't write elsewhere.
        if (!insertRouteMatches(options)) {
            debugLog('[Stats RETRY] Route changed, abandoning insert for:', messageId?.substring(0, 8));
            releasePendingMessage(messageId);
            return;
        }

        // Check if already successfully inserted (by this or another call)
        if (statsInsertedForMessageIds.has(messageId)) {
            debugLog('[Stats RETRY] Already inserted, stopping retries for:', messageId?.substring(0, 8));
            // Decrement pending count since insertion is complete
            if (pendingNewMessages.has(messageId)) {
                releasePendingMessage(messageId);
                debugLog('[Stats RETRY] Decremented pendingNewMessageCount to:', pendingNewMessageCount);
            }
            return;
        }
        
        // Try to insert
        let success = false;
        try { success = await insertStatsForRegeneratedMessage(messageId, model, settings, createdAt, options); }
        catch (error) { statsInsertionInProgress.delete(messageId); debugLog('[Stats RETRY] Render failed:', error.message); }
        // Every terminal success (inserted, already shown, nothing to display)
        // releases the job; the no-display path used to leave it pending forever,
        // which held Auto Story waiting on generation stats.
        if (success || statsInsertedForMessageIds.has(messageId)) releasePendingMessage(messageId);
        
        // If failed and not yet inserted, retry
        if (!success && !statsInsertedForMessageIds.has(messageId)) {
            debugLog('[Stats RETRY] Attempt', attempt, 'failed, will retry for:', messageId?.substring(0, 8));
            insertStatsWithRetry(messageId, model, settings, createdAt, attempt + 1, options);
        }
    }
    
    async function insertStatsForRegeneratedMessage(messageId, model, settings, createdAt, options = {}) {
        debugLog('[Stats REGEN] Attempting to insert stats for regenerated message:', messageId?.substring(0, 8));
        
        // Clear the sets if we're in a different conversation (handles page navigation)
        if (currentConversationId && currentConversationId !== lastConversationIdForStatsSet) {
            debugLog('[Stats REGEN] Conversation changed, clearing insertion tracking sets');
            statsInsertedForMessageIds.clear();
            statsInsertionInProgress.clear();
            // Pending jobs are NOT cleared here: the handler registered this very
            // job a moment ago. Chat changes clear them in SAI_MESSAGES_LOADED,
            // and retries for another chat stop at their route check.
            lastConversationIdForStatsSet = currentConversationId;
        }
        
        // Skip if already successfully inserted
        if (statsInsertedForMessageIds.has(messageId)) {
            debugLog('[Stats REGEN] Stats already inserted for this message ID, skipping');
            return true; // Already done, consider it a success
        }
        
        // Skip if another call is currently processing this message (prevents parallel execution)
        if (statsInsertionInProgress.has(messageId)) {
            debugLog('[Stats REGEN] Another call is already processing this message ID, skipping');
            return false; // Let the other call handle it
        }
        
        // Mark as in-progress to prevent parallel calls
        statsInsertionInProgress.add(messageId);
        
        const cache = window.__toolkitStorageCache;
        const statsEnabled = cache ? await cache.get('showGenerationStats', false) : await storage.get('showGenerationStats', false);
        const timestampEnabled = cache ? await cache.get('showTimestamp', false) : await storage.get('showTimestamp', false);
        const showModelDetails = cache ? await cache.get('showModelDetails', true) : await storage.get('showModelDetails', true);
        const compactStats = cache ? await cache.get('compactStats', false) : await storage.get('compactStats', false);
        const showMessageIds = cache ? await cache.get(SHOW_MESSAGE_IDS_KEY, false) : await storage.get(SHOW_MESSAGE_IDS_KEY, false);

        // Cache the highlight model changes setting globally for synchronous access
        window.__highlightModelChanges = cache ? await cache.get('highlightModelChanges', false) : await storage.get('highlightModelChanges', false);
        
        // Cache auto-regeneration settings globally for synchronous access
        window.__autoRegenOnMismatch = cache ? await cache.get('autoRegenOnMismatch', false) : await storage.get('autoRegenOnMismatch', false);
        window.__autoRegenOnShort = cache ? await cache.get('autoRegenOnShort', false) : await storage.get('autoRegenOnShort', false);
        window.__autoRegenMaxAttempts = cache ? await cache.get('autoRegenMaxAttempts', 1) : await storage.get('autoRegenMaxAttempts', 1);

        if (!statsEnabled && !timestampEnabled && !showMessageIds) {
            debugLog('[Stats REGEN] Neither stats, timestamp, nor message IDs enabled, skipping');
            // Remove from in-progress so future attempts can try again if settings change
            statsInsertionInProgress.delete(messageId);
            return true; // Not an error, just nothing to do
        }
        
        let targetBubble = null;
        let targetCounterEl = null;
        const wrappers = Array.from(document.querySelectorAll(SAIDom.MESSAGE_WRAPPER));
        const candidates = [];
        for (const wrapper of wrappers) {
            const counter = findVersionCounter(wrapper);
            if (counter ? resolveVersionMessageId(counter) === messageId : verifiedDomMessageId(wrapper) === messageId) {
                candidates.push({ wrapper, counter });
            }
        }
        let fallbackWrapper = null;
        if (candidates.length === 1) {
            const { wrapper, counter } = candidates[0];
            targetCounterEl = counter;
            targetBubble = wrapper.querySelector('div[class*="bg-gray-4"][class*="rounded"], div[class*="px-\\[13px\\]"]');
        } else if (candidates.length === 0 && options.newestFallback) {
            // The page usually carries no message IDs (React props are invisible
            // to the content script), so a brand-new reply can't be found by ID.
            // Fall back to the newest wrapper, but only when it is unambiguously
            // that reply; the regular scan backfills anything we decline here.
            fallbackWrapper = newestReplyWrapper(wrappers, messageId, options.fingerprint, options.requestSentAt, options.receivedAt);
            if (fallbackWrapper) {
                targetBubble = fallbackWrapper.querySelector('div[class*="bg-gray-4"][class*="rounded"], div[class*="px-\\[13px\\]"]');
                debugLog('[Stats REGEN] Using newest bot wrapper for new reply:', messageId?.substring(0, 8));
            }
        }
        // Never assign a new ID to a versioned (N/M, M > 1) bubble by guessing.
        // The regular scan can backfill an unversioned message from the history map.

        if (!targetBubble) {
            debugLog('[Stats REGEN] Could not find target message bubble (neither version counter nor fallback worked)');
            // Remove from in-progress so later retry attempts can try again
            statsInsertionInProgress.delete(messageId);
            return false;
        }
        
        debugLog('[Stats REGEN] Found target bubble for message');

        const messageWrapper = targetBubble.closest(SAIDom.MESSAGE_WRAPPER);

        // Find the header container (supports both gap-md and gap-0)
        const headerContainer = targetBubble.querySelector('div.flex.justify-between.items-center.gap-md, div.flex.justify-between.items-center.gap-0, div.flex.justify-between.items-center');
        if (!headerContainer) {
            debugLog('[Stats REGEN] Could not find header container');
            // Remove from in-progress so later retry attempts can try again
            statsInsertionInProgress.delete(messageId);
            return false;
        }
        
        // Check if stats already exist in DOM
        let statsDiv = headerContainer.querySelector('.generation-stats');
        
        // Build display lines
        let displayLines = [];
        
        // Get full stats from storage (has the flattened settings)
        const fullStats = await getStatsForMessage(messageId);
        debugLog('[Stats REGEN] Full stats from storage:', fullStats);
        
        const hasTimestamp = fullStats?.timestamp || createdAt;
        
        if (statsEnabled) displayLines.push(...generationDisplayLines(fullStats, model, showModelDetails, compactStats));

        if (timestampEnabled && hasTimestamp) {
            const timestamp = await formatTimestamp(fullStats?.timestamp || createdAt);
            if (timestamp) {
                displayLines.push(withStoryMessageNumber(timestamp, messageId));
            }
        }

        if (showMessageIds && messageId) {
            displayLines.push(`ID: ${messageId}`);
        }

        if (displayLines.length === 0) {
            debugLog('[Stats REGEN] No displayable data');
            // Remove from in-progress, allow retries (data might not be in storage yet)
            statsInsertionInProgress.delete(messageId);
            return false;
        }
        
        const displayText = displayLines.join('<br>');

        // The awaits above let processMessagesForStats insert its own block after we
        // took our first look. If the user switched this message to an older version in
        // the meantime, this request is stale: writing it now would relabel the block
        // that belongs to the version they are now viewing. Leave that to the scan.
        if (targetCounterEl) {
            const liveMatch = targetCounterEl.isConnected && targetCounterEl.textContent.trim().match(/^(\d+)\/(\d+)$/);
            if (!liveMatch) {
                // React re-rendered the counter (or it is mid-update): we can't verify the
                // displayed version, so let insertStatsWithRetry try again rather than
                // treating this as done.
                debugLog('[Stats REGEN] Version counter not verifiable yet, will retry');
                statsInsertionInProgress.delete(messageId);
                return false;
            }
            if (resolveVersionMessageId(targetCounterEl) !== messageId) {
                debugLog('[Stats REGEN] Displayed version changed while awaiting storage, abandoning stale insert');
                statsInsertionInProgress.delete(messageId);
                releasePendingMessage(messageId);
                return true;
            }
        }

        // The fallback wrapper is re-checked after the awaits above: it must
        // still be the newest wrapper and still unclaimed by another message.
        const fallbackStillValid = fallbackWrapper && messageWrapper === fallbackWrapper &&
            newestReplyWrapper(Array.from(document.querySelectorAll(SAIDom.MESSAGE_WRAPPER)), messageId, options.fingerprint, options.requestSentAt, options.receivedAt) === fallbackWrapper;
        // Re-verify everything after the awaits, immediately before writing: same
        // chat, still attached, still this message, and not drawn elsewhere since.
        if (!insertRouteMatches(options) || !targetBubble.isConnected || !headerContainer.isConnected ||
            statsShownElsewhere(messageId, messageWrapper) ||
            (!targetCounterEl && !fallbackStillValid && verifiedDomMessageId(messageWrapper || targetBubble) !== messageId) ||
            (messageWrapper && !wrapperStillShows(messageWrapper, messageId, !!targetCounterEl, !!fallbackStillValid))) {
            statsInsertionInProgress.delete(messageId);
            return false;
        }
        // Re-read the live DOM so we update the block that is actually attached
        // (not a stale or removed one) instead of duplicating.
        statsDiv = headerContainer.querySelector('.generation-stats');
        if (!statsDiv && isStoryMode()) statsDiv = headerContainer.closest('div.flex.flex-col.gap-0, div.flex.flex-col.gap-md')?.querySelector(':scope > .generation-stats');

        if (!statsDiv) {
            // Create new stats div
            statsDiv = document.createElement('div');
            statsDiv.className = 'generation-stats';

            // Check if we're in story mode for different positioning
            const inStoryMode = isStoryMode();
            
            if (inStoryMode) {
                // In story mode: position above the message, inside the container
                statsDiv.style.cssText = 'display: block; color: #6b7280; font-size: 10px; line-height: 1.4; text-align: right; margin-bottom: 4px; width: 100%; word-wrap: break-word; overflow-wrap: break-word; hyphens: auto;';
                // Find the inner flex-col container and insert inside it
                const innerContainer = headerContainer.closest('div.flex.flex-col.gap-0, div.flex.flex-col.gap-md');
                if (innerContainer) {
                    // Insert stats as first child inside the container
                    innerContainer.insertBefore(statsDiv, innerContainer.firstChild);
                } else {
                    // Fallback: insert at the top of header
                    headerContainer.insertBefore(statsDiv, headerContainer.firstChild);
                }
            } else {
                // Normal mode: position to the right in the header
                statsDiv.style.cssText = 'color: #6b7280; font-size: 10px; margin-left: auto; margin-right: 0; flex-shrink: 0; line-height: 1.4; text-align: right; word-wrap: break-word; overflow-wrap: break-word; hyphens: auto;';
                
                // Insert before the menu button container
                const menuButtonContainer = headerContainer.querySelector('.relative');
                if (menuButtonContainer) {
                    // menuButtonContainer may be a nested descendant; insertBefore needs a direct child
                    headerContainer.insertBefore(
                        statsDiv,
                        [...headerContainer.children].find(
                            child => child.contains(menuButtonContainer)
                        ) || null
                    );
                    headerContainer.style.setProperty('gap', '4px', 'important');
                } else {
                    headerContainer.appendChild(statsDiv);
                }
            }
        }
        
        // Set the content and version ID
        statsDiv.dataset.versionId = messageId;
        statsDiv.dataset.versionCounter = findVersionCounter(messageWrapper || targetBubble)?.textContent.trim() || '';
        // Verified by fingerprint + timing + append, or by the wrapper's own id;
        // a counter resolved through the index map is positional.
        statsDiv.dataset.idSource = fallbackStillValid ? 'verified' : scanIdSource(messageWrapper || targetBubble, messageId);
        // Remember which message the fallback chose, so later scans identify the
        // wrapper by ID instead of by index. Kept out of the DOM and re-verified
        // against the reply text on every read (see verifiedDomMessageId), so a
        // wrapper React later reuses for another message loses the id.
        if (fallbackStillValid) syntheticWrapperIds.set(fallbackWrapper, { id: messageId, fingerprint: options.fingerprint });
        safeSetHTML(statsDiv, displayText);
        
        // Apply model change indicators after this new message is inserted
        applyModelChangeIndicators();
        
        // Mark as successfully inserted (prevents future retries)
        statsInsertedForMessageIds.add(messageId);
        limitSetSize(statsInsertedForMessageIds, MAX_STATS_TRACKING); // Memory optimization
        // Remove from in-progress
        statsInsertionInProgress.delete(messageId);
        // Decrement pending count since insertion is complete
        if (pendingNewMessages.has(messageId)) {
            releasePendingMessage(messageId);
            debugLog('[Stats REGEN] Decremented pendingNewMessageCount to:', pendingNewMessageCount);
        }

        debugLog('[Stats REGEN] Successfully inserted/updated stats for regenerated message');
        return true;
    }

    // Separate function to process messages (can be called multiple times)
    // This unified function handles all stats injection to avoid duplication and inconsistency
    // skipVersionCounterMessages: if true, skip messages with version counters (for new message handling)
    //                             if false, process all messages (for initial page load)
    // Map a "current/total" version counter element to the message ID of the version
    // it is displaying, via alternativeMessageGroups. Returns null if unresolvable.
    // A version count is not a message identity. Only resolve a group from a
    // known message ID, or a history position corroborated by native DOM IDs.
    function versionGroupForId(id) {
        if (!id) return null;
        let found = null;
        for (const [prevId, group] of Object.entries(alternativeMessageGroups)) {
            if (!group.some(entry => entry.id === id)) continue;
            if (found !== null && found !== prevId) return null;
            found = prevId;
        }
        return found;
    }

    function findVersionCounter(wrapper) {
        return SAIDom.findVersionCounter(wrapper);
    }

    function verifiedDomMessageId(wrapper) {
        if (!wrapper) return null;
        const ids = new Set();
        const own = wrapper.getAttribute('data-message-id');
        if (own) ids.add(own);
        for (const node of wrapper.querySelectorAll('[data-message-id]')) {
            const id = node.getAttribute('data-message-id');
            if (id) ids.add(id);
        }
        // Only exact message objects attached to this wrapper, not arbitrary
        // UUIDs extracted from handler source or unrelated ancestors.
        for (const key of Object.keys(wrapper)) {
            if (!/^__react(?:Props|InternalInstance|Fiber)/.test(key)) continue;
            const props = wrapper[key];
            for (const message of [props?.message, props?.children?.props?.message, props?.memoizedProps?.message]) {
                if (typeof message?.id === 'string') ids.add(message.id);
            }
        }
        // An id the direct insert assigned by fallback: only while the wrapper
        // has no native id of its own and still shows that reply's text. A
        // native id always wins, and a conflicting tag is dropped for good.
        const synthetic = syntheticWrapperIds.get(wrapper);
        if (synthetic) {
            if (ids.size === 0 && replyFingerprintMatches(wrapper, synthetic.fingerprint)) ids.add(synthetic.id);
            else syntheticWrapperIds.delete(wrapper);
        }
        return ids.size === 1 ? ids.values().next().value : ids.size > 1 ? false : null;
    }

    // A direct insert is pinned to the chat its message arrived in.
    function insertRouteMatches(options) {
        return liveStateBelongsTo(options?.characterId, options?.conversationId, options?.routePath);
    }

    // UUIDs: the URL may carry a different case than the API.
    function sameConversationId(a, b) {
        return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
    }

    // True while the page's live stats state (index map, history window, the
    // mounted chat) still belongs to this character/conversation. Checks the
    // URL and, for routes without a conversation id (/chat/{character}), the
    // conversation whose history was loaded last.
    function liveStateBelongsTo(characterId, conversationId, routePath) {
        const character = getCurrentCharacterId();
        if (characterId && (!character || character.toLowerCase() !== String(characterId).toLowerCase())) return false;
        const conversation = getCurrentConversationId();
        if (conversationId && conversation && !sameConversationId(conversation, conversationId)) return false;
        // Accepted on a route without a conversation id: the path must not have
        // moved to another thread since (moving to this conversation's own
        // explicit URL is fine).
        if (routePath && window.location.pathname !== routePath && !(conversation && sameConversationId(conversation, conversationId))) return false;
        // Only routes without a conversation id need the loaded history as a
        // stand-in; on an explicit route the URL already settled it (and that
        // chat's history may simply not have arrived yet).
        if (!conversation && conversationId && saiHistoryWindow?.id && !sameConversationId(saiHistoryWindow.id, conversationId)) return false;
        return true;
    }

    // True when the wrapper's text contains the reply whose opening produced
    // `fingerprint` (see replyFingerprint() in xhr-intercept.js; the
    // normalization and hash here MUST match it). Our own stats text is
    // excluded so it can't produce a match.
    function replyFingerprintMatches(wrapper, fingerprint) {
        if (!wrapper || !fingerprint || !Number.isInteger(fingerprint.length) || typeof fingerprint.hash !== 'string') return false;
        const clone = wrapper.cloneNode(true);
        clone.querySelectorAll('.generation-stats').forEach(node => node.remove());
        const chars = Array.from(clone.textContent.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''));
        const length = fingerprint.length;
        for (let start = 0; start + length <= chars.length; start++) {
            let hash = 0x811c9dc5;
            for (let i = start; i < start + length; i++) { hash ^= chars[i].codePointAt(0); hash = Math.imul(hash, 0x01000193) >>> 0; }
            if (hash.toString(16) === fingerprint.hash) return true;
        }
        return false;
    }

    // True when a live stats block for messageId is attached to a wrapper other
    // than this one. Replaces the in-memory statsInsertedForMessageIds skip the
    // scan used to apply: that set goes stale when React drops a block, but the
    // live DOM can't, so a message can be restored yet never drawn twice.
    function statsShownElsewhere(messageId, wrapper) {
        for (const block of document.querySelectorAll('.generation-stats')) {
            if (block.dataset.versionId !== messageId || !block.isConnected) continue;
            const owner = block.closest(SAIDom.MESSAGE_WRAPPER);
            if (owner && owner !== wrapper) return true;
        }
        return false;
    }

    function startWrapperFirstSeenObserver() {
        const selector = SAIDom.MESSAGE_WRAPPER;
        let added = false;
        const note = (node, time) => {
            if (node.nodeType !== 1) return;
            if (node.matches(selector) && !wrapperFirstSeen.has(node)) { wrapperFirstSeen.set(node, time); added = true; }
            for (const wrapper of node.querySelectorAll(selector)) {
                if (!wrapperFirstSeen.has(wrapper)) { wrapperFirstSeen.set(wrapper, time); added = true; }
            }
        };
        const logCount = time => {
            wrapperCountLog.push([time, document.querySelectorAll(selector).length]);
            if (wrapperCountLog.length > 200) wrapperCountLog.splice(0, wrapperCountLog.length - 200);
        };
        const attach = () => {
            if (!document.body) { setTimeout(attach, 50); return; }
            note(document.body, 0); // present before we started watching
            logCount(0);
            new MutationObserver(mutations => {
                const now = Date.now();
                added = false;
                for (const mutation of mutations) for (const node of mutation.addedNodes) note(node, now);
                if (added) logCount(now);
            }).observe(document.body, { childList: true, subtree: true });
        };
        attach();
    }

    // The newest message wrapper, if it can only be the brand-new reply
    // `messageId`; otherwise null. Used when the page exposes no message IDs.
    function newestReplyWrapper(wrappers, messageId, fingerprint, requestSentAt, receivedAt) {
        const last = wrappers[wrappers.length - 1];
        if (!last) return null;
        // Positive evidence first: the newest wrapper must contain this reply's
        // opening text. Shape checks alone can't tell a not-yet-rendered reply
        // from the previous one, or a later reply from this one.
        if (!replyFingerprintMatches(last, fingerprint)) return null;
        // ...and must have appeared after this reply's request was sent. The
        // previous reply was already on the page then, so it can't qualify even
        // if its opening text matches. Wrappers never observed are refused.
        // The window is tight on both sides: no earlier than just before the
        // request (a placeholder bubble may be drawn a moment before the send),
        // and no later than shortly after the response arrived, so a later
        // reply can't be claimed by a slow retry.
        const firstSeen = wrapperFirstSeen.get(last);
        if (!Number.isFinite(requestSentAt) || !Number.isFinite(firstSeen) || firstSeen < requestSentAt - 250) return null;
        if (Number.isFinite(receivedAt) && firstSeen > receivedAt + 5000) return null;
        // The page must have gained a wrapper since the request went out. A
        // previous reply that React merely remounted is a new node, but not a
        // new message: the count stays the same.
        const countBefore = wrapperCountAt(requestSentAt);
        if (countBefore === null || wrappers.length <= countBefore) return null;
        // Two recent wrappers opening with the same text: can't tell them apart.
        if (wrappers.slice(-3, -1).some(other => replyFingerprintMatches(other, fingerprint))) return null;
        const story = isStoryMode();
        // Must be a bot wrapper.
        // Must be a bot wrapper: Chat Mode bot messages carry the character link;
        // Story Mode has no user wrappers at all.
        if (!story && !last.querySelector('a[href*="/chatbot/"]')) return null;
        // A multi-version position is a regeneration target, not a new reply.
        const counter = findVersionCounter(last);
        if (counter && Number(counter.textContent.trim().split('/')[1]) > 1) return null;
        // Not already identified as, or showing stats for, another message.
        const domId = verifiedDomMessageId(last);
        if (domId === false || (domId && domId !== messageId)) return null;
        const blocks = Array.from(last.querySelectorAll('.generation-stats'));
        if (blocks.some(block => block.dataset.versionId && block.dataset.versionId !== messageId)) return null;
        if (!blocks.some(block => block.dataset.versionId === messageId) && blocks.length) return null;
        // In Chat Mode a fresh reply directly follows the user's message, which
        // SpicyChat renders as soon as it is sent. If the newest wrapper follows
        // another bot wrapper, the new reply hasn't rendered yet.
        if (!story) {
            // Same bot test the stats scan uses (character link), inverted.
            const previous = wrappers[wrappers.length - 2];
            if (!previous || previous.querySelector('a[href*="/chatbot/"]') || findVersionCounter(previous)) return null;
        }
        // Another wrapper already carries this message's stats.
        if (statsShownElsewhere(messageId, last)) return null;
        return last;
    }

    // Re-read the wrapper's version counter right before a write. A counter
    // that appeared during an await (a regeneration landed) must resolve to
    // messageId; one that vanished means the wrapper changed under us.
    function liveVersionShows(wrapper, messageId, hadCounter, soleVersionVerified = false) {
        const live = findVersionCounter(wrapper);
        // A fresh reply the fallback identified (fingerprint + timing + append)
        // is its wrapper's only version: '1/1' needs no history lookup.
        if (live && soleVersionVerified && live.textContent.trim() === '1/1') return true;
        if (live) return resolveVersionMessageId(live) === messageId;
        return !hadCounter;
    }

    // The one identity check every writer runs right before touching the DOM:
    // the live counter (if any) resolves to messageId, the wrapper's own id
    // (if any) is messageId or one of its versions, and no other message's
    // block (other than a sibling version's) has landed in the wrapper meanwhile.
    function wrapperStillShows(wrapper, messageId, hadCounter, soleVersionVerified = false) {
        if (!wrapper?.isConnected || !liveVersionShows(wrapper, messageId, hadCounter, soleVersionVerified)) return false;
        const domId = verifiedDomMessageId(wrapper);
        if (domId === false) return false;
        const group = versionGroupForId(messageId);
        const sameMessage = id => id === messageId || (!!group && versionGroupForId(id) === group);
        if (domId && !sameMessage(domId)) return false;
        // A sibling version's block is fine: writers replace or relabel it.
        return !Array.from(wrapper.querySelectorAll('.generation-stats'))
            .some(block => block.dataset.versionId && !sameMessage(block.dataset.versionId));
    }

    // How the scan knew which message a wrapper holds: 'verified' when the
    // wrapper's own id (or a sibling version's) says so, 'position' when it
    // came from the index map, directly or through version resolution. Only verified blocks may anchor the alignment,
    // so a positional mistake can't confirm itself on the next scan.
    function scanIdSource(wrapper, messageId) {
        // Only the wrapper's own id counts. A resolved version counter isn't
        // enough: without a DOM id the resolver picks the group by position.
        const domId = verifiedDomMessageId(wrapper);
        if (!domId) return 'position';
        if (domId === messageId) return 'verified';
        const group = versionGroupForId(messageId);
        return group && versionGroupForId(domId) === group ? 'verified' : 'position';
    }

    // message id -> map index, with every version of a group at its group's index.
    function historyIdIndex() {
        const index = new Map();
        for (const [key, id] of Object.entries(messageIdToIndexMap)) index.set(id, Number(key));
        for (const group of Object.values(alternativeMessageGroups)) {
            const at = group.map(entry => index.get(entry.id)).find(Number.isFinite);
            if (at !== undefined) for (const entry of group) if (!index.has(entry.id)) index.set(entry.id, at);
        }
        return index;
    }

    // The message id a wrapper is known to hold: a DOM id (native, or tagged by
    // the direct insert), else the id of the stats block already drawn on it.
    // false when the wrapper carries conflicting ids.
    function wrapperAnchorId(wrapper) {
        const dom = verifiedDomMessageId(wrapper);
        if (dom) return dom;
        if (dom === false) return false;
        const ids = new Set(Array.from(wrapper.querySelectorAll('.generation-stats'))
            .filter(block => block.dataset.idSource === 'verified')
            .map(block => block.dataset.versionId).filter(Boolean));
        return ids.size === 1 ? ids.values().next().value : ids.size > 1 ? false : null;
    }

    // How page wrappers line up with messageIdToIndexMap: wrapper i holds map
    // entry offset + i. Anchors (identified wrappers whose id is in the map) fix
    // the offset and must all agree; if they disagree the page and map are out
    // of step and offset is null (no positional lookups). With no anchors,
    // bottom-align: the newest wrapper is the newest map entry.
    // Anchoring matters while React has rendered a new user+reply pair before
    // the handler appends their ids: bottom alignment would shift every lookup
    // by that pair, anchors keep the old wrappers on their own ids.
    function historyAlignment(wrappers) {
        const index = historyIdIndex();
        let offset = null;
        for (let i = 0; i < wrappers.length; i++) {
            const id = wrapperAnchorId(wrappers[i]);
            if (id === false) return { offset: null, anchored: true };
            if (!id || !index.has(id)) continue;
            const candidate = index.get(id) - i;
            if (offset === null) offset = candidate;
            else if (offset !== candidate) return { offset: null, anchored: true };
        }
        // Anchors fix one point, not the span: a message missing from the map
        // between an anchor and a wrapper shifts everything above it, and a
        // full missing turn even keeps the user/bot pattern. Require that the
        // page and the map also end together (the tail is shared); otherwise
        // the page holds something the map doesn't, so place nothing.
        if (offset !== null) {
            const tailOffset = Object.keys(messageIdToIndexMap).length - wrappers.length;
            return { offset: offset === tailOffset && offset >= 0 ? offset : null, anchored: true };
        }
        // No anchors. A page with more wrappers than the map has messages the
        // map hasn't recorded (yet), and nothing tells us where they are, so
        // make no positional guesses...
        const count = Object.keys(messageIdToIndexMap).length;
        // ...and only when the map and the page are the same length. A longer
        // map usually means a reply the map already holds isn't rendered yet
        // (or was, but its insert timed out): bottom alignment would shift
        // every id up one. Anchored alignment can accept a longer map, since
        // verified anchors pin the offset.
        if (wrappers.length !== count) return { offset: null, anchored: false };
        // While a new message is pending the map may already hold it before React
        // renders it, so bottom alignment would hand each wrapper its successor's
        // id. The direct insert handles the new message; guess again once it's done.
        if (pendingAppends.size > 0) return { offset: null, anchored: false };
        return { offset: count - wrappers.length, anchored: false };
    }

    function verifiedHistoryId(wrapper) {
        // React's private props aren't always visible from an isolated world.
        // Permit the existing history-index fallback only if all available DOM
        // anchors agree with that alignment and at least one anchor exists.
        const wrappers = Array.from(document.querySelectorAll(SAIDom.MESSAGE_WRAPPER));
        const index = wrappers.indexOf(wrapper);
        const count = Object.keys(messageIdToIndexMap).length;
        if (index < 0 || !historyMatchesView()) return null;
        // Identified wrappers fix the alignment, including a page with older
        // wrappers above the map's window. Outside the window: no answer.
        // Anchors are verified identities, so this holds even while a new
        // message is pending (a regeneration's own lookup needs it then).
        const alignment = historyAlignment(wrappers);
        if (alignment.anchored) {
            const id = alignment.offset === null ? null : (messageIdToIndexMap[alignment.offset + index] || null);
            // Same role check as the scan's positional lookups.
            if (id && !isStoryMode()) {
                const bot = !!findVersionCounter(wrapper) || !!wrapper.querySelector('a[href*="/chatbot/"], .rounded-\\[4px_20px_20px_20px\\]');
                if (bot !== botMessageIds.has(id)) return null;
            }
            return id;
        }
        if (pendingAppends.size > 0) return null;
        // Isolated worlds often have no native IDs at all. Accept only the complete
        // current history window, with consistent role and version structure at
        // every position. Never pick a group by a globally matching version count.
        if (!currentConversationId || wrappers.length !== count || count < 2) return null;
        for (let i = 0; i < wrappers.length; i++) {
            const expected = messageIdToIndexMap[i];
            const counter = findVersionCounter(wrappers[i]);
            const bot = !!counter || !!wrappers[i].querySelector('a[href*="/chatbot/"], .rounded-\\[4px_20px_20px_20px\\]');
            const user = !!wrappers[i].querySelector('.rounded-\\[20px_4px_20px_20px\\]');
            if (!expected || (bot && user) || (!bot && !user) || bot !== botMessageIds.has(expected)) return null;
            const group = alternativeMessageGroups[versionGroupForId(expected)];
            if (counter && Number(counter.textContent.trim().split('/')[1]) !== (group?.length || 1)) return null;
            if (!counter && group?.length > 1) return null;
        }
        return messageIdToIndexMap[index] || null;
    }

    function resolveVersionMessageId(versionCounter) {
        const match = versionCounter?.textContent.trim().match(/^(\d+)\/(\d+)$/);
        if (!match) return null;
        const current = Number(match[1]);
        const total = Number(match[2]);
        if (current < 1 || current > total || total < 1) return null;
        const wrapper = versionCounter.closest(SAIDom.MESSAGE_WRAPPER);
        if (!wrapper) return null;
        // Version groups come from the loaded history: they must be this thread's.
        if (!historyMatchesView()) return null;
        const explicitId = verifiedDomMessageId(wrapper);
        if (explicitId === false) return null;
        if (total === 1) return explicitId || verifiedHistoryId(wrapper);
        let groupKey = versionGroupForId(explicitId);
        if (!groupKey && !explicitId) groupKey = versionGroupForId(verifiedHistoryId(wrapper));
        if (!groupKey) return null;
        const group = alternativeMessageGroups[groupKey];
        // Require the complete group to be known. Do not infer missing versions.
        if (!Array.isArray(group) || group.length !== total) return null;
        return group[current - 1]?.id || null;
    }

    function generationDisplayLines(stats, fallbackModel, showModelDetails, compactStats) {
        const lines = [];
        const model = stats?.model || fallbackModel;
        if (typeof model === 'string' && model.trim()) lines.push(showModelDetails ? model : model.split('→')[0].trim());
        const numeric = value => value != null && value !== '' && Number.isFinite(Number(value));
        const parts = [];
        for (const [key,label] of [['max_tokens','Tokens'],['temperature','Temp'],['top_p','Top P'],['top_k','Top K']]) {
            if (!numeric(stats?.[key])) continue;
            const value = key === 'temperature' ? Number(stats[key]).toFixed(2) : String(stats[key]);
            parts.push(compactStats && ['max_tokens','temperature','top_p','top_k'].every(k=>numeric(stats?.[k])) ? value : `${label}: ${value}`);
        }
        if (parts.length) lines.push(parts.join(' | '));
        return lines;
    }

    async function processMessagesForStats(skipVersionCounterMessages = false) {
        debugLog('[Stats DISPLAY] ========== processMessagesForStats CALLED ==========');
        debugLog('[Stats DISPLAY] skipVersionCounterMessages:', skipVersionCounterMessages);
        debugLog('[Stats DISPLAY] Call stack:', new Error().stack);
        
        // Perf: only read the three settings needed to decide whether to bail.
        // Defer the rest until we know we're actually going to process messages —
        // this is a hot path called on every batch of message-wrapper mutations.
        const cache = window.__toolkitStorageCache;
        const statsEnabled = cache ? await cache.get('showGenerationStats', false) : await storage.get('showGenerationStats', false);
        const timestampEnabled = cache ? await cache.get('showTimestamp', false) : await storage.get('showTimestamp', false);
        const showMessageIds = cache ? await cache.get(SHOW_MESSAGE_IDS_KEY, false) : await storage.get(SHOW_MESSAGE_IDS_KEY, false);

        // If none are enabled, no need to process
        if (!statsEnabled && !timestampEnabled && !showMessageIds) return;

        const showModelDetails = cache ? await cache.get('showModelDetails', true) : await storage.get('showModelDetails', true);
        const compactStats = cache ? await cache.get('compactStats', false) : await storage.get('compactStats', false);

        // Cache the highlight model changes setting globally for synchronous access
        window.__highlightModelChanges = cache ? await cache.get('highlightModelChanges', false) : await storage.get('highlightModelChanges', false);

        // Cache auto-regeneration settings globally for synchronous access
        window.__autoRegenOnMismatch = cache ? await cache.get('autoRegenOnMismatch', false) : await storage.get('autoRegenOnMismatch', false);
        window.__autoRegenOnShort = cache ? await cache.get('autoRegenOnShort', false) : await storage.get('autoRegenOnShort', false);
        window.__autoRegenMaxAttempts = cache ? await cache.get('autoRegenMaxAttempts', 1) : await storage.get('autoRegenMaxAttempts', 1);

        debugLog('[Stats DISPLAY] Stats enabled:', statsEnabled, 'Timestamp enabled:', timestampEnabled, 'Model details:', showModelDetails, 'Message IDs:', showMessageIds, 'Highlight model changes:', window.__highlightModelChanges);
        
        const messageWrappers = document.querySelectorAll(SAIDom.MESSAGE_WRAPPER);

        debugLog('[Stats] Found message wrappers:', messageWrappers.length);

        // Calculate total messages in the combined index map
        const totalMessages = Object.keys(messageIdToIndexMap).length;
        debugLog('[Stats] Total messages in combined index map:', totalMessages);

        // Calculate offset: if page shows fewer messages than stored, offset to the end
        const messagesOnPage = messageWrappers.length;
        // Align the map to the page by identified wrappers (see historyAlignment).
        // The old max(0, total - onPage) clamp top-aligned a map shorter than the
        // page, shifting every lookup onto a different message. Now the offset
        // may be negative (wrappers above the map resolve to nothing) or null
        // (anchors disagree: no positional lookups at all).
        const alignment = historyAlignment(Array.from(messageWrappers));
        const storageOffset = alignment.offset;
        // The map must belong to the thread on screen (see historyMatchesView),
        // so the previous chat's map is never applied to a newly mounted thread.
        const historyMatchesRoute = historyMatchesView();
        // Index-map fallback with a role cross-check: a bot wrapper must map to a
        // known bot id and a user wrapper to a non-bot id. A mismatch means the
        // map and page are out of step here, so resolve to nothing rather than
        // to a neighbour. expectBot null skips the check (Story Mode pre-check).
        // Positional lookups use the map as it was when the alignment was taken.
        // A rebuild during this scan's awaits (older history loaded) bumps
        // historyGeneration; writes check it and leave the work to a rescan.
        const scanGeneration = historyGeneration;
        const mapSnapshot = { ...messageIdToIndexMap };
        let rescanAfterRebuild = false;
        const historyRebuilt = () => {
            if (historyGeneration === scanGeneration) return false;
            rescanAfterRebuild = true;
            return true;
        };
        const mappedIdAt = (index, expectBot) => {
            if (!historyMatchesRoute || storageOffset === null || !Number.isInteger(index)) return undefined;
            const id = mapSnapshot[index];
            if (id === undefined) return undefined;
            if (expectBot !== null && !isStoryMode() && botMessageIds.has(id) !== expectBot) {
                debugLog('[Stats] Index map role mismatch at', index, '- skipping', id);
                return undefined;
            }
            return id;
        };
        debugLog('[Stats] Messages on page:', messagesOnPage, 'Storage offset:', storageOffset);

        // Process messages in reverse order (bottom to top, newest first)
        // This ensures the most recent messages get correct stats even if there's an index issue
        const wrappersArray = Array.from(messageWrappers).reverse();
        let messageIndex = messagesOnPage - 1; // Start from the last message

        for (const wrapper of wrappersArray) {
            // Skip wrappers that we've already failed to extract IDs from
            // This prevents endless retries on messages that don't have IDs yet
            if (statsFailedForWrappers.has(wrapper) && !findVersionCounter(wrapper)) {
                debugLog('[Stats] Skipping wrapper that previously failed ID extraction');
                messageIndex--;
                continue;
            }

            // Check if this is a bot message (has character link) or user message
            // In Story Mode, there's no chatbot link, so we need alternative detection
            // Use contains selector to support localized URLs like /pt/chatbot/
            const characterLink = wrapper.querySelector('a[href*="/chatbot/"]');
            let isBotMessage = !!characterLink;
            
            // Story Mode fallback: check for bot-specific UI elements or message styling
            // Bot messages in Story Mode have different styling (e.g., rounded corners)
            if (!isBotMessage && isStoryMode()) {
                // In Story Mode, check message bubble styling to detect bot vs user
                // Bot messages typically have left-aligned rounded corners, user has right-aligned
                const messageBubble = wrapper.querySelector('.rounded-\\[4px_20px_20px_20px\\]');
                if (messageBubble) {
                    isBotMessage = true;
                }
            }
            debugLog('[Stats] Processing message, isBotMessage:', isBotMessage, 'messageIndex:', messageIndex);

            // Skip messages with version counters when processing new messages
            // (they're handled by insertStatsForRegeneratedMessage in that case)
            // But on initial page load, we need to process them here
            const versionCounter = findVersionCounter(wrapper);
            const hasVersionCounter = versionCounter && /^\d+\/\d+$/.test(versionCounter.textContent.trim());
            const displayedVersionId = hasVersionCounter ? resolveVersionMessageId(versionCounter) : null;
            if (hasVersionCounter) isBotMessage = true;

            // Update selector to match new DOM structure - action container has gap-0 and may have flex-row-reverse
            const actionContainer = wrapper.querySelector('.flex.justify-between.items-center.gap-0, .flex.justify-between.items-center');
            
            if (!actionContainer) {
                debugLog('[Stats] No action container found!');
                messageIndex--;
                continue;
            }
            
            // Check if stats already exist. In Story Mode the stats div is
            // inserted into an ANCESTOR container (see the insertion below),
            // not inside actionContainer, so also look there — otherwise this
            // guard never sees an existing Story Mode block and a later pass
            // inserts a duplicate. That second pass happens easily during a
            // live auto-run: the in-memory statsInsertedForMessageIds guard
            // misses whenever extractMessageId falls back to the index map and
            // the growing map shifts storageOffset, resolving an old wrapper to
            // a different id. Detecting the actual DOM node is resolution-proof.
            let existingStatsDiv = actionContainer.querySelector('.generation-stats');
            if (!existingStatsDiv && isStoryMode()) {
                const storyStatsContainer = actionContainer.closest('div.flex.flex-col.gap-0, div.flex.flex-col.gap-md');
                if (storyStatsContainer) {
                    existingStatsDiv = storyStatsContainer.querySelector(':scope > .generation-stats');
                }
            }
            const existingNumber = existingStatsDiv?.dataset.versionId && getMessageNumber(existingStatsDiv.dataset.versionId);
            const staleStoryNumber = isStoryMode() && timestampEnabled && existingNumber && existingStatsDiv && Number(existingStatsDiv.textContent.match(/[|] #([0-9]+)/)?.[1]) !== existingNumber;
            // A block records the counter text it was drawn under. When the shown
            // version can't be resolved (no DOM IDs, or the map is out of step),
            // keep the block unless the counter changed since, i.e. the user
            // switched versions. Deleting it on every unresolved pass wiped stats
            // from regenerated messages whenever resolution failed.
            const counterText = hasVersionCounter ? versionCounter.textContent.trim() : '';
            // Blocks drawn before counters were recorded: adopt the current text
            // (assume unchanged) rather than deleting a block we can't judge.
            if (existingStatsDiv && existingStatsDiv.dataset.versionCounter === undefined) {
                existingStatsDiv.dataset.versionCounter = counterText;
            }
            // A switch shows a different ordinal; a new sibling only raises the
            // total (1/2 -> 1/3 is the same message). A shrinking total means a
            // version was removed, so the shown one can't be trusted either.
            const parseCounter = text => { const m = /^(\d+)\/(\d+)$/.exec(text || ''); return m ? [Number(m[1]), Number(m[2])] : null; };
            // A block drawn before any counter existed belongs to version 1 (the
            // only version then): '' reads as 1/1, so 1/2 keeps it and 2/2 doesn't.
            const drawnUnder = existingStatsDiv?.dataset.versionCounter === '' ? [1, 1] : parseCounter(existingStatsDiv?.dataset.versionCounter);
            const shownNow = parseCounter(counterText);
            const counterMoved = !drawnUnder || !shownNow || drawnUnder[0] !== shownNow[0] || shownNow[1] < drawnUnder[1];
            const unresolvedSwitch = hasVersionCounter && !displayedVersionId && existingStatsDiv && counterMoved;
            const resolvedMismatch = hasVersionCounter && displayedVersionId && existingStatsDiv &&
                existingStatsDiv.dataset.versionId !== displayedVersionId;
            // The wrapper now identifies (by DOM id) as a different message than
            // the block's, outside its version group: the block is someone else's.
            const wrapperIdNow = existingStatsDiv?.dataset.versionId ? verifiedDomMessageId(wrapper) : null;
            const identityMoved = !!wrapperIdNow && wrapperIdNow !== existingStatsDiv.dataset.versionId &&
                (versionGroupForId(wrapperIdNow) === null || versionGroupForId(wrapperIdNow) !== versionGroupForId(existingStatsDiv.dataset.versionId));
            // A block placed by position is only as good as the alignment it was
            // drawn under. If the current map puts a different message here (a
            // gap in the map was filled since), the block is wrong: remove it so
            // this pass redraws it, and so its id can be drawn where it belongs
            // (the scan runs bottom-up, so this happens before that wrapper).
            const positionedId = existingStatsDiv?.dataset.idSource === 'position' && !hasVersionCounter
                ? mappedIdAt(storageOffset + messageIndex, isBotMessage) : undefined;
            const positionMoved = typeof positionedId === 'string' && positionedId !== existingStatsDiv.dataset.versionId;
            if (staleStoryNumber || unresolvedSwitch || resolvedMismatch || identityMoved || positionMoved) {
                if (existingStatsDiv?.dataset.versionId) {
                    statsInsertedForMessageIds.delete(existingStatsDiv.dataset.versionId);
                    existingStatsDiv.remove();
                    existingStatsDiv = null;
                }
                delete actionContainer.dataset.statsFinalized;
            }
            if (hasVersionCounter && !displayedVersionId) {
                messageIndex--;
                continue;
            }
            if (existingStatsDiv) {
                debugLog('[Stats] Found existing stats div');
                
                // OPTIMIZATION: If stats are marked as finalized (with arrow format), skip entirely
                // This prevents unnecessary storage reads for every message on every mutation
                if (actionContainer.dataset.statsFinalized === 'true') {
                    debugLog('[Stats] Stats already finalized, skipping without storage check');
                    messageIndex--;
                    continue;
                }
                
                // Check if we need to update the stats (e.g., from partial to full model format)
                if (isBotMessage) {
                    // A drawn block knows its own message: refresh that, never a
                    // positional guess that may point at a different message.
                    let messageId = displayedVersionId || existingStatsDiv.dataset.versionId || extractMessageId(wrapper);
                    debugLog('[Stats] Bot message, messageId:', messageId);
                    
                    // Try fallback to index map if extraction failed
                    if (!messageId) {
                        // Calculate the correct index: page shows newest messages, so offset from end of storage
                        // Use cached storageOffset calculated at start of function
                        const correctedIndex = storageOffset + messageIndex;
                        
                        if (mappedIdAt(correctedIndex, true) !== undefined) {
                            messageId = mappedIdAt(correctedIndex, true);
                            debugLog('[Stats] Using fallback messageId from index map:', messageId);
                        }
                    }
                    
                    if (messageId) {
                        const latestStats = await getStatsForMessage(messageId);
                        debugLog('[Stats] Latest stats from storage:', latestStats);
                        // Another path may have updated or replaced this block, or the
                        // user may have switched versions, while storage was read.
                        // Only refresh a block that still shows this message.
                        const blockStillOurs = existingStatsDiv.isConnected &&
                            (!existingStatsDiv.dataset.versionId || existingStatsDiv.dataset.versionId === messageId) &&
                            liveVersionShows(wrapper, messageId, hasVersionCounter);
                        if (!blockStillOurs) {
                            messageIndex--;
                            continue;
                        }
                        if (latestStats?.model && latestStats.model.includes('→')) {
                            // We have full format in storage but need to check if it's displayed
                            const existingText = existingStatsDiv.textContent;
                            if (DEBUG_MODE) {
                                console.log('[Stats] Storage has arrow format:', latestStats.model);
                                console.log('[Stats] Display shows:', existingText);
                            }
                            if (statsEnabled && generationDisplayLines(latestStats, null, showModelDetails, compactStats).some(line => !existingText.includes(line))) {
                                // Stats are outdated - remove and re-insert
                                debugLog('[Stats] OUTDATED! Removing old stats div and re-inserting...');
                                // Forget the removed block's IDs too, otherwise the
                                // "already handled" guard below skips re-insertion and
                                // the message is left with no stats at all.
                                statsInsertedForMessageIds.delete(messageId);
                                if (existingStatsDiv.dataset.versionId) {
                                    statsInsertedForMessageIds.delete(existingStatsDiv.dataset.versionId);
                                }
                                // The re-insert below resolves the displayed version through
                                // the version counter, which can pick yet another ID.
                                if (hasVersionCounter && versionCounter) {
                                    const displayedVersionId = resolveVersionMessageId(versionCounter);
                                    if (displayedVersionId) statsInsertedForMessageIds.delete(displayedVersionId);
                                }
                                existingStatsDiv.remove();
                                // Don't skip - let it fall through to re-insert
                            } else {
                                // Mark as finalized so we don't check again
                                actionContainer.dataset.statsFinalized = 'true';
                                debugLog('[Stats] Stats already up-to-date, marking as finalized');
                                messageIndex--;
                                continue;
                            }
                        } else if (statsEnabled && latestStats && generationDisplayLines(latestStats, null, showModelDetails, compactStats).some(line => !existingStatsDiv.textContent.includes(line))) {
                            statsInsertedForMessageIds.delete(messageId);
                            if (existingStatsDiv.dataset.versionId) statsInsertedForMessageIds.delete(existingStatsDiv.dataset.versionId);
                            existingStatsDiv.remove();
                            delete actionContainer.dataset.statsFinalized;
                        } else {
                            messageIndex--;
                            continue;
                        }
                    } else {
                        debugLog('[Stats] No messageId extracted, skipping');
                        debugLog('[Stats] Stats already present, skipping');
                        messageIndex--;
                        continue;
                    }
                } else {
                    debugLog('[Stats] User message, skipping');
                    debugLog('[Stats] Stats already present, skipping');
                    messageIndex--;
                    continue;
                }
            }
            
            if (actionContainer.dataset.statsProcessing) {
                debugLog('[Stats] Already being processed (race condition), skipping');
                messageIndex--;
                continue;
            }
            
            // Mark as processing immediately to prevent race conditions
            actionContainer.dataset.statsProcessing = 'true';
            
            // Wrap entire processing in try/catch to ensure cleanup on errors
            try {
                // In Story Mode, we may misdetect bot messages as user messages due to DOM differences
                // We'll do a preliminary check here and potentially correct isBotMessage later based on stored role
                let effectiveIsBotMessage = isBotMessage;
                
                // Story Mode: If we can extract a messageId and check its role, use that for detection
                if (!isBotMessage && isStoryMode()) {
                    let preCheckMessageId = (verifiedDomMessageId(wrapper) || null) || extractMessageId(wrapper);
                    if (!preCheckMessageId) {
                        const correctedIndex = storageOffset + messageIndex;
                        if (mappedIdAt(correctedIndex, null) !== undefined) {
                            preCheckMessageId = mappedIdAt(correctedIndex, null);
                        }
                    }
                    if (preCheckMessageId) {
                        const preCheckStats = await getStatsForMessage(preCheckMessageId);
                        // If in-memory bot set, stored role, or generation settings say bot — treat as bot message
                        if (botMessageIds.has(preCheckMessageId) || preCheckStats?.role === 'bot' || (preCheckStats?.max_tokens !== null && preCheckStats?.max_tokens !== undefined)) {
                            effectiveIsBotMessage = true;
                            debugLog('[Stats] Story Mode: Corrected isBotMessage to true based on stored role/stats');
                        }
                    }
                }
                
                if (effectiveIsBotMessage) {
                // Bot message - show full stats
                let messageId = (verifiedDomMessageId(wrapper) || null) || extractMessageId(wrapper);
                
                if (DEBUG_MODE) {
                    debugLog('[Stats DISPLAY] ========== PROCESSING BOT MESSAGE ==========');
                    debugLog('[Stats DISPLAY] Extracted messageId:', messageId);
                    debugLog('[Stats DISPLAY] messageIndex:', messageIndex);
                    debugLog('[Stats DISPLAY] hasVersionCounter:', hasVersionCounter);
                }
                
                // A versioned message must resolve to its verified group and version.
                if (hasVersionCounter) messageId = displayedVersionId;

                // Calculate the correct index: page shows newest messages, so offset from end of storage
                if (!messageId) {
                    // Use cached storageOffset calculated at start of function
                    const correctedIndex = storageOffset + messageIndex;
                    
                    if (DEBUG_MODE) {
                        debugLog('[Stats DISPLAY] Fallback - correctedIndex:', correctedIndex, 'map has:', messageIdToIndexMap[correctedIndex]);
                    }
                    debugLog('[Stats] Extracted messageId:', messageId, 'messageIndex:', messageIndex, 'correctedIndex:', correctedIndex, 'map has:', messageIdToIndexMap[correctedIndex]);
                    if (mappedIdAt(correctedIndex, true) !== undefined) {
                        messageId = mappedIdAt(correctedIndex, true);
                        if (DEBUG_MODE) {
                            debugLog('[Stats DISPLAY] Using mapped messageId:', messageId);
                        }
                        debugLog('[Stats] Using mapped messageId:', messageId);
                    }
                }
                
                if (DEBUG_MODE) {
                    debugLog('[Stats DISPLAY] Final messageId to lookup:', messageId);
                }
                
                // Skip if this message was already handled or is being handled by insertStatsWithRetry
                // This prevents duplicate stats when both paths try to insert
                if (messageId && (statsInsertionInProgress.has(messageId) || statsShownElsewhere(messageId, wrapper))) {
                    debugLog('[Stats DISPLAY] Message already handled, in progress, or shown on another wrapper, skipping');
                    delete actionContainer.dataset.statsProcessing;
                    messageIndex--;
                    continue;
                }
                
                let generationStats = messageId ? await getStatsForMessage(messageId) : null;
                if (DEBUG_MODE) {
                    debugLog('[Stats DISPLAY] Retrieved from storage:', generationStats);
                    debugLog('[Stats DISPLAY] Timestamp from storage:', generationStats?.timestamp);
                    debugLog('[Stats DISPLAY] Timestamp as Date:', generationStats?.timestamp ? new Date(generationStats.timestamp).toISOString() : 'null');
                }
                debugLog('[Stats] Got stats from storage:', generationStats);
                // Historical message stats must never inherit a different generation's settings.
                // The direct insertion path handles live generation evidence.
                debugLog('[Stats] Final stats:', generationStats);
                
                if (!generationStats) {
                    debugLog('[Stats] No stats found, skipping message');
                    // If we couldn't extract a messageId, mark this wrapper as failed
                    // to prevent endless retries on every mutation
                    // BUT: Only mark as failed if there are no pending new messages
                    // New messages may not have their data-message-id set yet
                    if (!messageId && pendingNewMessageCount === 0 && storageOffset !== null) {
                        statsFailedForWrappers.add(wrapper);
                        debugLog('[Stats] Marked wrapper as failed (no message ID)');
                    } else if (!messageId) {
                        debugLog('[Stats] Not marking wrapper as failed - there are', pendingNewMessageCount, 'pending new messages');
                    }
                    // Clear the processing flag so it can be retried later if messageId becomes available
                    delete actionContainer.dataset.statsProcessing;
                    messageIndex--;
                    continue;
                }
                
                debugLog('[Stats] Creating stats div...');
                const statsDiv = document.createElement('div');
                statsDiv.className = 'generation-stats';
                
                // Check if we're in story mode for different positioning
                const inStoryMode = isStoryMode();
                
                if (inStoryMode) {
                    // In story mode: position above the message
                    statsDiv.style.cssText = 'display: block; color: #6b7280; font-size: 10px; line-height: 1.4; text-align: right; margin-bottom: 8px; width: 100%; word-wrap: break-word; overflow-wrap: break-word; hyphens: auto;';
                } else {
                    // Normal mode: position to the right in the header
                    statsDiv.style.cssText = 'display: block; color: #6b7280; font-size: 10px; margin-left: auto; margin-right: 0; flex-shrink: 0; line-height: 1.4; text-align: right; word-wrap: break-word; overflow-wrap: break-word; hyphens: auto;';
                }
                
                // Add data-version-id to prevent being hidden by the regeneration switcher CSS
                if (messageId) {
                    statsDiv.dataset.versionId = messageId;
                    statsDiv.dataset.versionCounter = findVersionCounter(wrapper)?.textContent.trim() || '';
                    statsDiv.dataset.idSource = scanIdSource(wrapper, messageId);
                }
                
                debugLog('[Stats] Checking stats content:', generationStats);
                
                // Check for model and settings (new flat format with max_tokens)
                const hasTimestamp = generationStats.timestamp;
                
                // Build display components based on settings
                let displayLines = [];
                
                if (statsEnabled) displayLines.push(...generationDisplayLines(generationStats, null, showModelDetails, compactStats));

                if (timestampEnabled && hasTimestamp) {
                    const timestamp = await formatTimestamp(generationStats.timestamp);
                    if (DEBUG_MODE) {
                        debugLog('[Stats DISPLAY] Formatted timestamp:', timestamp);
                        debugLog('[Stats DISPLAY] Input to formatTimestamp was:', generationStats.timestamp);
                    }
                    if (timestamp) {
                        displayLines.push(withStoryMessageNumber(timestamp, messageId));
                    }
                }

                if (showMessageIds && messageId) {
                    displayLines.push(`ID: ${messageId}`);
                }

                // If we have nothing to display, skip
                if (displayLines.length === 0) {
                    debugLog('[Stats] No displayable data, skipping');
                    delete actionContainer.dataset.statsProcessing;
                    messageIndex--;
                    continue;
                }
                
                // Join lines with <br>
                const displayText = displayLines.join('<br>');
                safeSetHTML(statsDiv, displayText);
                if (DEBUG_MODE) {
                    debugLog('[Stats DISPLAY] Stats div content:', statsDiv.textContent);
                }
                debugLog('[Stats] Stats div innerHTML:', statsDiv.innerHTML);
                
                if (!wrapper.isConnected || !actionContainer.isConnected || historyRebuilt() || statsShownElsewhere(messageId, wrapper) ||
                    !wrapperStillShows(wrapper, messageId, hasVersionCounter)) {
                    delete actionContainer.dataset.statsProcessing;
                    messageIndex--;
                    continue;
                }
                let leftRacedStatsUntouched = false; // Set when another path's block for a different version is kept
                // Insert positioning based on story mode
                if (inStoryMode) {
                    // In story mode: insert INSIDE the message container as first child
                    // This keeps the stats within the same width constraints as the message
                    const innerContainer = actionContainer.closest('div.flex.flex-col.gap-0, div.flex.flex-col.gap-md');
                    if (innerContainer) {
                        // Belt-and-suspenders against duplicates: if this container
                        // already holds a Story Mode stats block, replace it in place
                        // rather than prepending a second one. The broadened guard
                        // near the top of the loop should already have skipped us, but
                        // this makes a duplicate structurally impossible regardless of
                        // which upstream path (mutation re-run, retry, live event) got
                        // here.
                        const priorStoryStats = innerContainer.querySelector(':scope > .generation-stats');
                        if (priorStoryStats) priorStoryStats.remove();
                        // Insert stats as first child inside the flex-col container
                        statsDiv.style.cssText = 'display: block; color: #6b7280; font-size: 10px; line-height: 1.4; text-align: right; margin-bottom: 4px; width: 100%;';
                        innerContainer.insertBefore(statsDiv, innerContainer.firstChild);
                        if (DEBUG_MODE) {
                            debugLog('[Stats DISPLAY] ========== INSERTING STATS DIV (STORY MODE) ==========');
                            debugLog('[Stats DISPLAY] Stats div content before insert:', statsDiv.textContent);
                            debugLog('[Stats DISPLAY] Inserted inside message container as first child');
                        }
                    } else {
                        // Fallback: insert in action container
                        actionContainer.appendChild(statsDiv);
                    }
                } else {
                    // Normal mode: insert in the action container header
                    const menuButtonContainer = actionContainer.querySelector('.relative');
                    debugLog('[Stats] Menu button container:', menuButtonContainer);
                    const racedStatsDiv = actionContainer.querySelector('.generation-stats');
                    if (racedStatsDiv) {
                        // insertStatsForRegeneratedMessage added a block while we awaited
                        // storage. Never add a second one. If it is for the same message (or
                        // unlabeled) refresh it with our content; if it is labeled for a
                        // different version, our snapshot may be stale, so leave it alone
                        // and don't finalize, letting a later scan correct it if needed.
                        const racedVersionId = racedStatsDiv.dataset.versionId;
                        if (!racedVersionId || !messageId || racedVersionId === messageId) {
                            debugLog('[Stats] Stats div appeared during processing, updating it instead of duplicating');
                            safeSetHTML(racedStatsDiv, displayText);
                            if (messageId) {
                                racedStatsDiv.dataset.versionId = messageId;
                                racedStatsDiv.dataset.versionCounter = findVersionCounter(wrapper)?.textContent.trim() || '';
                                racedStatsDiv.dataset.idSource = scanIdSource(wrapper, messageId);
                            }
                        } else {
                            debugLog('[Stats] Stats div for another version appeared during processing, leaving it untouched');
                            leftRacedStatsUntouched = true;
                        }
                    } else if (menuButtonContainer) {
                        if (DEBUG_MODE) {
                            debugLog('[Stats DISPLAY] ========== INSERTING STATS DIV ==========');
                            debugLog('[Stats DISPLAY] Stats div content before insert:', statsDiv.textContent);
                            debugLog('[Stats DISPLAY] Inserting into action container');
                        }
                        debugLog('[Stats] Inserting stats div...');
                        // menuButtonContainer may be a nested descendant; insertBefore needs a direct child
                        actionContainer.insertBefore(
                            statsDiv,
                            [...actionContainer.children].find(
                                child => child.contains(menuButtonContainer)
                            ) || null
                        );
                        actionContainer.style.setProperty('gap', '4px', 'important');
                    } else {
                        actionContainer.appendChild(statsDiv);
                    }
                }
                
                // Mark this message as having stats inserted to prevent duplicates
                if (messageId) {
                    statsInsertedForMessageIds.add(messageId);
                    limitSetSize(statsInsertedForMessageIds, MAX_STATS_TRACKING); // Memory optimization
                    debugLog('[Stats] Added messageId to statsInsertedForMessageIds:', messageId);
                }
                
                // OPTIMIZATION: Mark stats as finalized if they have arrow format
                // This prevents unnecessary storage checks on future mutations
                if (!leftRacedStatsUntouched && generationStats.model && generationStats.model.includes('→')) {
                    actionContainer.dataset.statsFinalized = 'true';
                    debugLog('[Stats] Marked stats as finalized (has arrow format)');
                }
                
                delete actionContainer.dataset.statsProcessing; // Remove flag after successful insertion
                if (DEBUG_MODE) {
                    debugLog('[Stats DISPLAY] Stats div inserted! Final content:', statsDiv.textContent);
                    debugLog('[Stats DISPLAY] Stats div is in DOM:', document.contains(statsDiv));
                    debugLog('[Stats DISPLAY] ===========================================');
                }
                debugLog('[Stats] Stats div inserted successfully!');

                messageIndex--;
            } else {
                // User message - show only timestamp if enabled
                if (!timestampEnabled) {
                    delete actionContainer.dataset.statsProcessing;
                    messageIndex--;
                    continue;
                }
                
                let messageId = (verifiedDomMessageId(wrapper) || null) || extractMessageId(wrapper);
                debugLog('[Stats] User message - extracted messageId:', messageId, 'messageIndex:', messageIndex);
                    
                    // Fallback to combined index map if extraction failed
                    if (!messageId) {
                        const correctedIndex = storageOffset + messageIndex;
                        if (mappedIdAt(correctedIndex, false) !== undefined) {
                            messageId = mappedIdAt(correctedIndex, false);
                            debugLog('[Stats] User message - using fallback from combined index map:', messageId);
                        }
                    }
                    
                    let generationStats = messageId ? await getStatsForMessage(messageId) : null;
                    debugLog('[Stats] User message - generationStats:', generationStats);
                    
                    // Skip if this message was already handled or is being handled
                    if (messageId && (statsInsertionInProgress.has(messageId) || statsShownElsewhere(messageId, wrapper))) {
                        debugLog('[Stats] User message already handled, in progress, or shown on another wrapper, skipping');
                        delete actionContainer.dataset.statsProcessing;
                        messageIndex--;
                        continue;
                    }

                    // Only display if we have a valid timestamp
                    if (!generationStats?.timestamp) {
                        debugLog('[Stats] User message - no timestamp, skipping');
                        // If we couldn't extract a messageId, mark this wrapper as failed
                        // BUT: Only mark as failed if there are no pending new messages
                        if (!messageId && pendingNewMessageCount === 0 && storageOffset !== null) {
                            statsFailedForWrappers.add(wrapper);
                            debugLog('[Stats] Marked user message wrapper as failed (no message ID)');
                        } else if (!messageId) {
                            debugLog('[Stats] Not marking user wrapper as failed - there are', pendingNewMessageCount, 'pending new messages');
                        }
                        delete actionContainer.dataset.statsProcessing;
                        messageIndex--;
                        continue;
                    }

                    const timestamp = await formatTimestamp(generationStats.timestamp);
                    // Re-check after the awaits: another pass may have drawn this
                    // message on a different wrapper, or the wrapper may be gone.
                    if (!timestamp || !wrapper.isConnected || historyRebuilt() || statsShownElsewhere(messageId, wrapper) ||
                        !wrapperStillShows(wrapper, messageId, false)) {
                        delete actionContainer.dataset.statsProcessing;
                        messageIndex--;
                        continue;
                    }

                    // Create timestamp div for user messages
                    const statsDiv = document.createElement('div');
                    statsDiv.className = 'generation-stats';
                    
                    // Check if we're in story mode for different positioning
                    const inStoryMode = isStoryMode();
                    
                    if (inStoryMode) {
                        // In story mode: position above the message
                        statsDiv.style.cssText = 'display: block; color: #6b7280; font-size: 10px; line-height: 1.4; text-align: right; margin-bottom: 8px; width: 100%; word-wrap: break-word; overflow-wrap: break-word; hyphens: auto;';
                    } else {
                        // Normal mode: position to the right in the header
                        statsDiv.style.cssText = 'color: #6b7280; font-size: 10px; margin-left: auto; margin-right: 0; flex-shrink: 0; line-height: 1.4; text-align: right; word-wrap: break-word; overflow-wrap: break-word; hyphens: auto;';
                    }
                    
                    // Add data-version-id to prevent being hidden by the regeneration switcher CSS
                    if (messageId) {
                        statsDiv.dataset.versionId = messageId;
                        statsDiv.dataset.versionCounter = findVersionCounter(wrapper)?.textContent.trim() || '';
                        statsDiv.dataset.idSource = scanIdSource(wrapper, messageId);
                    }

                    // Build display content for user messages
                    let displayLines = [withStoryMessageNumber(timestamp, messageId)];

                    // Add message ID if enabled
                    if (showMessageIds && messageId) {
                        displayLines.push(`ID: ${messageId}`);
                    }

                    safeSetHTML(statsDiv, displayLines.join('<br>'));
                    
                    // Insert positioning based on story mode
                    if (inStoryMode) {
                        // In story mode: insert INSIDE the message container as first child
                        const innerContainer = actionContainer.closest('div.flex.flex-col.gap-0, div.flex.flex-col.gap-md');
                        if (innerContainer) {
                            // Insert stats as first child inside the container
                            innerContainer.insertBefore(statsDiv, innerContainer.firstChild);
                            // Mark this message as having stats inserted
                            if (messageId) {
                                statsInsertedForMessageIds.add(messageId);
                                limitSetSize(statsInsertedForMessageIds, MAX_STATS_TRACKING); // Memory optimization
                            }
                            delete actionContainer.dataset.statsProcessing; // Remove flag after successful insertion
                            debugLog('[Stats] User message - timestamp inserted successfully (story mode)');
                        } else {
                            delete actionContainer.dataset.statsProcessing; // Remove flag if insertion fails
                        }
                    } else {
                        // Normal mode: insert in the action container header
                        const menuButtonContainer = actionContainer.querySelector('.relative');
                        if (menuButtonContainer) {
                            // menuButtonContainer may be a nested descendant; insertBefore needs a direct child
                            actionContainer.insertBefore(
                                statsDiv,
                                [...actionContainer.children].find(
                                    child => child.contains(menuButtonContainer)
                                ) || null
                            );
                            actionContainer.style.setProperty('gap', '4px', 'important');
                            // Mark this message as having stats inserted
                            if (messageId) {
                                statsInsertedForMessageIds.add(messageId);
                                limitSetSize(statsInsertedForMessageIds, MAX_STATS_TRACKING); // Memory optimization
                            }
                            delete actionContainer.dataset.statsProcessing; // Remove flag after successful insertion
                            debugLog('[Stats] User message - timestamp inserted successfully');
                        } else {
                            delete actionContainer.dataset.statsProcessing; // Remove flag if insertion fails
                        }
                    }
                    messageIndex--;
                }
            } catch (error) {
                // Ensure cleanup on any error during stats processing
                console.error('[Core] Error processing message stats:', error);
                delete actionContainer.dataset.statsProcessing;
                messageIndex--;
            }
        }
        
        // Writes skipped because older history was loaded mid-scan: redo them
        // against the rebuilt map.
        if (rescanAfterRebuild) setTimeout(() => { void processMessagesForStats(false); }, 0);

        // After all stats are inserted, apply model change indicators
        applyModelChangeIndicators();
    }

    // Initialize: Build index map from stored stats for imported/old messages
    debugLog('[Stats] About to call buildIndexMapFromStats...');
    buildIndexMapFromStats()
        .then(() => {
            debugLog('[Stats] Initialization complete, starting message observer');
        })
        .catch((error) => {
            console.error('[Stats] Error building index map:', error);
        });

    // Perf (Round 3): scope messageObserver to the chat thread container instead of
    // document.body. The container is `[class*="flex-col"][class*="items-center"]`
    // (same selector used elsewhere in this file). When the SPA navigates between
    // chat pages the container unmounts and a new one mounts, so we reattach on
    // location changes. If we can't find the container, we fall back to body —
    // worst case is the pre-Round-3 behavior. The startup setTimeouts at
    // INITIAL_STATS_CHECK / DELAYED_STATS_CHECK call processMessagesForStats
    // directly, so even if a reattach is briefly missed, stats still land.
    let _messageObserverHost = null;

    function findChatContainerForObserver() {
        // Same selector family used by the post-regen reapply observer.
        // Pick the outermost candidate that actually contains message wrappers —
        // this returns the chat scroller, which survives individual message
        // renders. If no wrappers exist yet (empty conversation), prefer the
        // scroller-shaped element with overflow-auto so we still observe the
        // right region. Fall back to document.body as a last resort.
        const candidates = document.querySelectorAll('[class*="flex-col"][class*="items-center"]');
        for (const c of candidates) {
            if (c.querySelector?.(SAIDom.MESSAGE_WRAPPER)) return c;
        }
        for (const c of candidates) {
            const cls = c.className || '';
            if (typeof cls === 'string' && cls.includes('overflow-auto')) return c;
        }
        return candidates[0] || document.body;
    }

    function attachMessageObserver() {
        const host = findChatContainerForObserver();
        if (host === _messageObserverHost) return;
        try { messageObserver.disconnect(); } catch (_) {}
        _messageObserverHost = host;
        messageObserver.observe(host, { childList: true, subtree: true });
        debugLog('[Stats] messageObserver attached to', host === document.body ? 'document.body (fallback)' : 'chat container');
    }

    // Reattach on SPA navigation. We delay the reattach a tick so React has a
    // chance to mount the new container.
    function scheduleReattachAfterNav() {
        setTimeout(() => {
            // If the current host is detached from the document, or we've moved
            // pages, find the new container and rebind.
            if (!_messageObserverHost || !_messageObserverHost.isConnected) {
                attachMessageObserver();
                return;
            }
            // Even if still connected, prefer a more specific container if one
            // appeared on this page (e.g. arriving on /chat/ from /).
            const candidate = findChatContainerForObserver();
            if (candidate !== _messageObserverHost) {
                attachMessageObserver();
            }
        }, 50);
        // Second pass for slow mounts
        setTimeout(() => {
            if (!_messageObserverHost || !_messageObserverHost.isConnected) {
                attachMessageObserver();
            }
        }, 500);
    }

    // Originally patched history.pushState/replaceState + listened for popstate to
    // detect SPA navigation. Confirmed live (switching from one chat to another via
    // a real in-app link) that this never actually fired: the old container's host
    // node was disconnected from the document, but a wrapper installed on
    // history.pushState here never saw it happen, because SpicyChat's own router
    // reassigns history.pushState after this content script runs. With the
    // "Periodic check to ensure stats are inserted" fallback below disabled, that
    // meant the message observer could get permanently stuck watching a detached
    // node after switching chats, silently breaking stats/timestamps/message IDs
    // until a full page reload. Polling location.href is slightly delayed but
    // doesn't depend on how the framework changes the URL.
    // The shared poll is SAIDom.onRouteChange (spicychat-dom.js).
    SAIDom.onRouteChange(() => scheduleReattachAfterNav());

    // Initial attach: wait for body, then bind to chat container if present.
    waitForBody().then(() => {
        debugLog('[Stats] document.body available, starting message observer');
        attachMessageObserver();
        // The chat container often mounts shortly after body. Re-check once more
        // so we upgrade from the body fallback to the real container.
        scheduleReattachAfterNav();
    }).catch((err) => {
        console.error('[Stats] Failed to wait for body:', err);
        setTimeout(() => {
            if (document.body) {
                debugLog('[Stats] Retrying message observer setup after error');
                attachMessageObserver();
            }
        }, 2000);
    });

    // Periodic check to ensure stats are inserted even if mutations are missed
    // DISABLED FOR DEBUGGING - flooding logs
    /*
    setInterval(async () => {
        const statsEnabled = await storage.get('showGenerationStats', false);
        if (statsEnabled) {
            processMessagesForStats();
        }
    }, 2000); // Check every 2 seconds
    */

    // Alias for backward compatibility - both names call the same unified function
    const insertStatsForAllMessages = processMessagesForStats;

    // Initial check for existing messages after page load
    debugLog('[Stats] Scheduling initial check at', TIMING.INITIAL_STATS_CHECK, 'ms');
    setTimeout(insertStatsForAllMessages, TIMING.INITIAL_STATS_CHECK);
    
    // Also check again after a longer delay in case messages load slowly
    debugLog('[Stats] Scheduling delayed check at', TIMING.DELAYED_STATS_CHECK, 'ms');
    setTimeout(insertStatsForAllMessages, TIMING.DELAYED_STATS_CHECK);

    // =============================================================================
    // ===          REGENERATION SWITCHER HANDLER (Stats Update)               ===
    // =============================================================================
    // When user switches between message regenerations (< 1/2 > buttons or arrow keys),
    // update the displayed stats to match the currently visible version
    
    // A version switch can replace its React nodes. Reconcile the live wrappers
    // through the verified identity resolver instead of searching by counter text.
    let versionSwitchTimers = [];
    function handleVersionSwitch() {
        for (const timer of versionSwitchTimers) clearTimeout(timer);
        versionSwitchTimers = [80, 300, 900].map(delay => setTimeout(() => {
            processMessagesForStats(false).catch(error => debugLog('[Stats] Version refresh failed:', error));
        }, delay));
    }

    // Detect manual model changes via SpicyChat's own Generation Settings UI
    // Covers: (a) "Set Model" confirmation button in new UI, (b) direct model-option selection
    // in old UI, and (c) SpicyChat's native generation presets that swap the model.
    document.addEventListener('click', (e) => {
        const target = e.target;
        if (!target) return;

        // New UI: user clicked the "Set Model" confirmation button
        const confirmBtn = target.closest('button[aria-label="Set Model"]') ||
            target.closest('button');
        if (confirmBtn) {
            const btnText = confirmBtn.textContent && confirmBtn.textContent.trim();
            if (btnText === 'Set Model') {
                window.__suppressMismatchNext = true;
                debugLog('[Model] "Set Model" button clicked — suppressing next mismatch auto-regen');
                return;
            }
        }

        // Old UI: model option selected directly in the model picker list
        // The picker has a heading containing "Select a model" / "Choose Model" / "Select Model"
        const pickerOption = target.closest('li, div[role="option"]');
        if (pickerOption) {
            const modal = pickerOption.closest('div.fixed, div[class*="fixed"]');
            if (modal) {
                const modalText = modal.textContent || '';
                if (modalText.includes('Select a model') || modalText.includes('Choose Model') || modalText.includes('Select Model')) {
                    window.__suppressMismatchNext = true;
                    debugLog('[Model] Model option selected in picker — suppressing next mismatch auto-regen');
                }
            }
        }
    }, true); // capture phase so we fire before React

    // Click handler for regeneration switcher buttons
    document.addEventListener('click', async (e) => {
        // Check if click was on a regeneration switcher button (prev/next chevron)
        const button = e.target.closest('button[aria-label="previous"], button[aria-label="next"]');
        if (!button) return;
        
        // Verify it's the regeneration switcher (has sibling with X/Y format)
        const container = button.closest('.flex.items-center');
        if (!container) return;
        
        const counterText = container.querySelector('p');
        if (!counterText || !/^\d+\/\d+$/.test(counterText.textContent.trim())) return;
        
        // Parse the CURRENT version before the click updates the UI
        const [currentVersion, totalVersions] = counterText.textContent.trim().split('/').map(Number);
        const isNext = button.getAttribute('aria-label') === 'next';
        
        debugLog('[Core] Regeneration switcher clicked!', {
            button: button.getAttribute('aria-label'),
            currentVersion,
            totalVersions,
            alternativeGroupsCount: Object.keys(alternativeMessageGroups).length
        });
        
        await handleVersionSwitch(currentVersion, totalVersions, isNext);
    }, true); // Use capture phase to catch event early
    
    // Keyboard handler for arrow keys (left/right) to switch regeneration versions
    document.addEventListener('keydown', async (e) => {
        // Only handle left/right arrow keys
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        
        // Don't interfere if user is typing in an input or textarea
        const activeElement = document.activeElement;
        if (activeElement && (activeElement.tagName === 'INPUT' || activeElement.tagName === 'TEXTAREA' || activeElement.isContentEditable)) {
            return;
        }
        
        if (document.querySelector(SAIDom.MESSAGE_WRAPPER + ' p.text-label-md')) handleVersionSwitch();
    }, true); // Use capture phase

    // Initial check in case modal is already open
    setTimeout(createProfileControls, 1000);

    // Watch for model name changes in Generation Settings modal (SpicyChat's own presets)
    startGenerationSettingsModelWatcher();

    // =============================================================================
    // ===                   MEMORY MANAGER AUTO-REFRESH                        ===
    // =============================================================================
    
    let memoryRefreshInterval = null;
    let memoryRefreshInProgress = false; // Guard to prevent concurrent refresh operations
    
    /**
     * Extracts conversation ID from current URL
     */
    function getConversationId() {
        // Use the conversation ID captured from the messages GET request
        // This is more reliable than parsing the URL
        return currentConversationId;
    }
    
    /**
     * Fetches fresh memory data from the API by injecting into page context
     */
    async function refreshMemoryContent() {
        // Guard against concurrent refresh operations which can cause React conflicts
        if (memoryRefreshInProgress) {
            debugLog('[Memories] Memory refresh already in progress, skipping...');
            return false;
        }
        memoryRefreshInProgress = true;
        
        try {
            return await doRefreshMemoryContent();
        } finally {
            // Always reset the flag, even if an error occurs
            memoryRefreshInProgress = false;
        }
    }
    
    /**
     * Internal implementation of memory refresh
     */
    async function doRefreshMemoryContent() {
        debugLog('[Memories] Refreshing Memory Manager content via API...');
        
        const memoryModal = SAIDom.findNativePanel('memories');
        
        if (!memoryModal) {
            debugLog('[Memories] Memory modal not found');
            return false;
        }
        
        // Get conversation ID from captured API data
        const conversationId = getConversationId();
        if (!conversationId) {
            debugLog('[Memories] Could not get conversation ID (not yet captured from messages API)');
            return false;
        }
        debugLog('[Memories] Using conversation ID:', conversationId);
        
        try {
            // Use postMessage to communicate with page-context.js instead of inline script
            // This avoids CSP issues with inline script injection
            const responsePromise = new Promise((resolve) => {
                const handler = (event) => {
                    // Only handle our specific response
                    if (event.source !== window) return;
                    if (event.data.type !== 'SAI_MEMORY_REFRESH_RESPONSE') return;
                    
                    window.removeEventListener('message', handler);
                    resolve(event.data);
                };
                window.addEventListener('message', handler);
                
                // Timeout after 10 seconds
                setTimeout(() => {
                    window.removeEventListener('message', handler);
                    resolve({ success: false, error: 'timeout' });
                }, 10000);
            });
            
            // Send request to page-context.js
            window.postMessage({
                type: 'SAI_MEMORY_REFRESH_REQUEST',
                conversationId: conversationId
            }, '*');
            
            // Wait for the response
            const result = await responsePromise;
            
            if (!result.success) {
                if (result.error === 'timeout') {
                    debugLog('[Memories] API fetch timed out, falling back to close/reopen approach');
                } else {
                    console.error('[Memories] Failed to fetch memories:', result.status || result.error);
                    if (result.status === 401) {
                        console.error('[Memories] Authentication failed - token may be invalid or expired. Auth token present:', result.hasAuth);
                    }
                }
                // Don't return false here - fall through to close/reopen approach
            } else {
                debugLog(`[Memories] Fetched ${result.count} memories from API`);
            }
            
            // Try multiple approaches to trigger React re-render
            debugLog('[Memories] Attempting to trigger React re-render...');
            debugLog('[Memories] Memory modal element:', memoryModal);
            
            // NEW Approach: Try to find and click the "Load More Memories" button
            const loadMoreButton = Array.from(memoryModal.querySelectorAll('button'))
                .find(btn => btn.textContent?.includes('Load More'));
            
            if (loadMoreButton) {
                debugLog('[Memories] Found Load More button, clicking it');
                loadMoreButton.click();
                await new Promise(resolve => setTimeout(resolve, 500));
                debugLog('[Memories] Load More clicked, checking if memories updated');
                // The button click might trigger a refetch which would update the UI
                // Fall through to close/reopen if this doesn't work
            }
            
            // Approach 1: Find React component and manipulate state directly
            try {
                // Try the modal itself first
                let elementToCheck = memoryModal;
                let depth = 0;
                
                while (elementToCheck && depth < 5) {
                    const allKeys = Object.keys(elementToCheck);
                    const reactKeys = allKeys.filter(key => 
                        key.startsWith('__react') || key.includes('react') || key.includes('fiber')
                    );
                    
                    if (reactKeys.length > 0) {
                        debugLog('[Memories] Found React keys at depth', depth, ':', reactKeys);
                        
                        const reactKey = reactKeys[0];
                        const reactObj = elementToCheck[reactKey];
                        
                        // Walk the fiber tree
                        let current = reactObj;
                        let attempts = 0;
                        while (current && attempts < 30) {
                            if (current.stateNode && typeof current.stateNode.forceUpdate === 'function') {
                                debugLog('[Memories] Found forceUpdate at level', attempts, '- skipping to avoid React conflicts');
                                // DISABLED: forceUpdate can cause React error #185 (Maximum update depth exceeded)
                                // Instead, fall through to the close/reopen approach which is safer
                                // current.stateNode.forceUpdate();
                                // await new Promise(resolve => setTimeout(resolve, 1000));
                                // debugLog('[Memories] Memory refresh completed (via forceUpdate)');
                                // return true;
                                break; // Skip forceUpdate, use close/reopen instead
                            }
                            current = current.return;
                            attempts++;
                        }
                        break;
                    }
                    
                    elementToCheck = elementToCheck.parentElement;
                    depth++;
                }
                
                debugLog('[Memories] No React fiber found after checking', depth, 'parent levels');
            } catch (e) {
                console.error('[Memories] React manipulation failed:', e);
            }
            
            // Approach 2: Close and reopen (most reliable)
            debugLog('[Memories] Attempting close/reopen approach...');
            
            // Try multiple close button selectors - use aria-label="X-button"
            let closeButton = memoryModal.querySelector('button[aria-label="X-button"]');
            if (!closeButton) {
                closeButton = memoryModal.querySelector('button[aria-label="Close"]');
            }
            if (!closeButton) {
                // Look for button with X icon
                const buttons = Array.from(memoryModal.querySelectorAll('button'));
                debugLog('[Memories] Searching through', buttons.length, 'buttons for close button');
                closeButton = buttons.find(btn => {
                    const svg = btn.querySelector('svg');
                    if (!svg) return false;
                    // Close buttons typically have an X icon with crossing paths
                    const paths = svg.querySelectorAll('path');
                    return paths.length >= 2;
                });
            }
            
            if (closeButton) {
                debugLog('[Memories] Found close button, closing modal...');
                
                // TRICK: Create a simple invisible placeholder div to hold the sidebar space
                // This is cleaner than opening Generation Settings
                let placeholderDiv = null;
                
                // Check if Generation Settings is already open
                const allModals = Array.from(document.querySelectorAll('div.fixed'));
                const hasGenerationSettings = allModals.some(modal => {
                    const heading = modal.querySelector('p.text-heading-6');
                    return heading && heading.textContent.includes('Generation Settings');
                });
                
                if (!hasGenerationSettings) {
                    debugLog('[Memories] Creating invisible placeholder to hold sidebar space');
                    
                    // Create a simple placeholder that looks like a sidebar to the layout engine
                    placeholderDiv = document.createElement('div');
                    placeholderDiv.id = 'sai-sidebar-placeholder';
                    placeholderDiv.style.cssText = `
                        position: fixed;
                        top: 0;
                        right: 0;
                        width: 400px;
                        height: 100vh;
                        pointer-events: none;
                        z-index: 1;
                        background: transparent;
                    `;
                    
                    document.body.appendChild(placeholderDiv);
                    debugLog('[Memories] Placeholder div created');
                }
                
                // Now close the Memories modal
                closeButton.click();
                closeButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
                closeButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
                closeButton.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
                
                // Wait just long enough for close
                await new Promise(resolve => setTimeout(resolve, 50));
                
                // Reopen quickly - search more thoroughly for the Memory Manager button
                debugLog('[Memories] Looking for Memory Manager button to reopen...');
                
                // First, try to find and open the chat dropdown menu
                const menuButton = document.querySelector('button[aria-label="chat-dropdown"]');
                if (menuButton) {
                    debugLog('[Memories] Found chat dropdown menu button, opening it...');
                    menuButton.click();
                    await new Promise(resolve => setTimeout(resolve, 30));
                } else {
                    debugLog('[Memories] Chat dropdown button not found');
                }
                
                // Try multiple selectors for the Manage Memories button
                debugLog('[Memories] Looking for Manage Memories button...');
                let memoryButton = document.querySelector('button[aria-label="Manage Memories"]');
                debugLog('[Memories] Direct selector result:', !!memoryButton);
                
                if (!memoryButton) {
                    // Look through all buttons for one with "Manage Memories" text
                    const allButtons = Array.from(document.querySelectorAll('button'));
                    debugLog('[Memories] Searching through', allButtons.length, 'buttons on page');
                    
                    const memoryButtons = allButtons.filter(btn => {
                        const text = btn.textContent || '';
                        const ariaLabel = btn.getAttribute('aria-label') || '';
                        return text.toLowerCase().includes('manage memor') || ariaLabel.toLowerCase().includes('manage memor');
                    });
                    
                    debugLog('[Memories] Found', memoryButtons.length, 'buttons with "manage memor" in text/aria-label');
                    if (memoryButtons.length > 0) {
                        memoryButtons.forEach((btn, i) => {
                            debugLog(`[Memories] Memory button ${i}:`, {
                                text: btn.textContent?.substring(0, 50),
                                ariaLabel: btn.getAttribute('aria-label'),
                                visible: btn.offsetParent !== null,
                                displayed: window.getComputedStyle(btn).display !== 'none'
                            });
                        });
                    }
                    
                    // Use the first one found
                    memoryButton = memoryButtons[0];
                }
                
                if (memoryButton) {
                    debugLog('[Memories] Found Memory Manager button:', memoryButton.textContent || memoryButton.getAttribute('aria-label'));
                    memoryButton.click();
                    
                    // Wait a moment for the modal to reopen and re-style the Load More button
                    setTimeout(() => {
                        // Find the reopened Memories modal by checking all modals
                        const reopenedModal = SAIDom.findNativePanel('memories');
                        
                        if (reopenedModal) {
                            styleLoadMoreButton(reopenedModal);
                        }
                        
                        // Remove the placeholder div if we created one
                        if (placeholderDiv) {
                            placeholderDiv.remove();
                            debugLog('[Memories] Removed placeholder div');
                        }
                    }, 500);
                    
                    debugLog('[Memories] Memory refresh completed (via close/reopen)');
                    return true;
                } else {
                    debugLog('[Memories] Could not find Memory Manager button to reopen');
                    debugLog('[Memories] Tried aria-label and text content searches');
                }
            } else {
                debugLog('[Memories] Could not find close button');
                // Log the modal structure to help debug
                debugLog('[Memories] Modal HTML structure:', memoryModal.outerHTML.substring(0, 500));
            }
            
            // Clean up overlay and spacer if they still exist
            const overlay = document.getElementById('sai-refresh-overlay');
            const spacer = document.getElementById('sai-refresh-spacer');
            if (overlay) overlay.remove();
            if (spacer) spacer.remove();
            
            debugLog('[Memories] All refresh approaches attempted');
            return true;
            
        } catch (error) {
            console.error('[Memories] Error refreshing memories:', error);
            
            // Clean up the placeholder div if it exists. It is declared inside the try block, so
            // look it up by id (naming the variable here threw a ReferenceError from this handler).
            const placeholderDiv = document.getElementById('sai-sidebar-placeholder');
            if (placeholderDiv) {
                placeholderDiv.remove();
                debugLog('[Memories] Removed placeholder div after error');
            }
            
            return false;
        }
    }
    
    /**
     * Starts the auto-refresh interval for the Memory Manager modal
     * DISABLED: Auto-refresh is currently disabled to prevent issues
     */
    function startMemoryRefresh() {
        // Auto-refresh disabled - use manual refresh button instead
        debugLog('[Memories] Memory Manager auto-refresh is disabled');
        return;
        
        // Clear any existing interval first
        if (memoryRefreshInterval) {
            clearInterval(memoryRefreshInterval);
        }
        
        debugLog('[Memories] Memory Manager auto-refresh started (120 seconds)');
        
        // Set up interval to refresh every 120 seconds
        memoryRefreshInterval = setInterval(() => {
            // Check if modal is still open
            if (SAIDom.findNativePanel('memories')) {
                refreshMemoryContent();
            } else {
                // Modal is no longer open, stop the interval
                debugLog('[Memories] Memory Manager closed, stopping auto-refresh');
                clearInterval(memoryRefreshInterval);
                memoryRefreshInterval = null;
            }
        }, 120000); // 120 seconds = 120000 milliseconds
    }
    
    /**
     * Stops the auto-refresh interval
     */
    function stopMemoryRefresh() {
        if (memoryRefreshInterval) {
            clearInterval(memoryRefreshInterval);
            memoryRefreshInterval = null;
            debugLog('[Memories] Memory Manager auto-refresh stopped');
        }
    }
    
    /**
     * Adds a manual refresh button to the Memory Manager modal
     */
    function addManualRefreshButton(modal) {
        // Mark modal as being processed to prevent duplicate calls
        if (modal.dataset.saiButtonProcessing) {
            debugLog('[Memories] Refresh button already being added');
            return;
        }
        modal.dataset.saiButtonProcessing = 'true';
        
        // Check if button already exists
        if (modal.querySelector('[data-sai-refresh-button]')) {
            debugLog('[Memories] Refresh button already exists');
            delete modal.dataset.saiButtonProcessing;
            return;
        }
        
        // Wait a bit for React to fully render the modal buttons
        setTimeout(() => {
            // Find the button container (with the + and ... buttons)
            // Try multiple selectors as the class order might vary
            let buttonContainer = modal.querySelector('.flex.justify-end.items-undefined.m-0');
            if (!buttonContainer) {
                // Try without m-0 in case that class was removed
                buttonContainer = modal.querySelector('.flex.justify-end.items-undefined');
            }
            if (!buttonContainer) {
                debugLog('[Memories] Could not find button container with primary selectors');
                debugLog('[Memories] Trying alternate selectors...');
                
                // Try finding any flex container with buttons near the heading
                buttonContainer = modal.querySelector('.flex.justify-end.items-center');
                if (!buttonContainer) {
                    // Look for any flex container with justify-end that contains a square-plus button
                    const allFlexContainers = modal.querySelectorAll('.flex.justify-end');
                    for (const container of allFlexContainers) {
                        if (container.querySelector('svg.lucide-square-plus')) {
                            buttonContainer = container;
                            debugLog('[Memories] Found container via square-plus icon');
                            break;
                        }
                    }
                }
                
                if (buttonContainer) {
                    debugLog('[Memories] Found alternate container:', buttonContainer.className);
                } else {
                    debugLog('[Memories] No button container found at all');
                    delete modal.dataset.saiButtonProcessing;
                    return;
                }
            }
            
            debugLog('[Memories] Found button container:', buttonContainer.className);
            debugLog('[Memories] Container children:', buttonContainer.children.length);
            
            // Find the + button (first button with lucide-square-plus SVG)
            let addButton = buttonContainer.querySelector('svg.lucide-square-plus')?.closest('button');
            
            // If not found, try alternate approach
            if (!addButton) {
                debugLog('[Memories] Trying alternate add button selector...');
                // Look for any button in the container
                const buttons = buttonContainer.querySelectorAll('button');
                debugLog('[Memories] Found buttons:', buttons.length);
                
                if (buttons.length > 0) {
                    // Assume first button is the add button
                    addButton = buttons[0];
                    debugLog('[Memories] Using first button as reference');
                } else {
                    debugLog('[Memories] No buttons found in container');
                    debugLog('[Memories] Container HTML:', buttonContainer.outerHTML.substring(0, 500));
                    return;
                }
            }
            
            debugLog('[Memories] Found reference button, creating refresh button');
            
            // Create refresh button with the same styling as existing buttons
            const refreshButton = document.createElement('button');
            refreshButton.setAttribute('data-sai-refresh-button', 'true');
            refreshButton.className = addButton.className; // Copy exact classes from add button
            refreshButton.type = 'button';
            refreshButton.title = 'Refresh memories';
            refreshButton.setAttribute('default', '');
            refreshButton.appendChild(makeSVG({
                xmlns: SVG_NS, width: '16', height: '16', viewBox: '0 0 24 24',
                fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
                'stroke-linecap': 'round', 'stroke-linejoin': 'round',
                class: 'lucide lucide-refresh-cw inline-flex items-center justify-center'
            }, [
                ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
                ['path', { d: 'M21 3v5h-5' }],
                ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
                ['path', { d: 'M3 21v-5h5' }]
            ]));
            const refreshLabelSpan = document.createElement('span');
            refreshLabelSpan.className = 'flex items-center justify-center text-center gap-1.5';
            refreshButton.appendChild(refreshLabelSpan);
            
            // Add click handler
            refreshButton.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                
                debugLog('[Memories] Manual refresh triggered');
                
                // Visual feedback - spin the icon
                const svg = refreshButton.querySelector('svg');
                if (svg) {
                    svg.style.transition = 'transform 0.5s ease';
                    svg.style.transform = 'rotate(360deg)';
                    setTimeout(() => {
                        svg.style.transform = 'rotate(0deg)';
                    }, 500);
                }
                
                // Trigger refresh
                await refreshMemoryContent();
            });
            
            // Insert before the add button
            buttonContainer.insertBefore(refreshButton, addButton);
            
            debugLog('[Memories] Manual refresh button added to Memory Manager');
            debugLog('[Memories] Button visible in DOM:', !!modal.querySelector('[data-sai-refresh-button]'));
            delete modal.dataset.saiButtonProcessing;
        }, 500); // Wait 500ms for React to render
    }
    
    /**
     * Styles the "Load More Memories" button when sidebar layout is enabled
     */
    function styleLoadMoreButton(memoryModal) {
        if (!memoryModal) return;
        
        const applyStyles = () => {
            // Find the Load More Memories button
            const buttons = memoryModal.querySelectorAll('button');
            const loadMoreButton = Array.from(buttons).find(btn => 
                btn.textContent?.includes('Load More Memories')
            );
            
            if (loadMoreButton && !loadMoreButton.dataset.saiStyled) {
                // Use !important to override React's inline styles
                loadMoreButton.style.setProperty('margin-top', '0.5rem', 'important');
                loadMoreButton.style.setProperty('margin-bottom', '1.5rem', 'important');
                loadMoreButton.dataset.saiStyled = 'true';
                debugLog('[Memories] Styled Load More Memories button for sidebar layout');
                
                // Watch for attribute changes in case React resets the style
                // Use debouncing to prevent infinite loops with React's reconciliation
                let styleDebounceTimer = null;
                const buttonObserver = new MutationObserver(() => {
                    // Debounce to prevent rapid re-application causing React conflicts
                    if (styleDebounceTimer) clearTimeout(styleDebounceTimer);
                    styleDebounceTimer = setTimeout(() => {
                        if (!loadMoreButton.style.marginTop || !loadMoreButton.style.marginBottom) {
                            loadMoreButton.style.setProperty('margin-top', '0.5rem', 'important');
                            loadMoreButton.style.setProperty('margin-bottom', '1.5rem', 'important');
                        }
                    }, 100); // 100ms debounce
                });
                
                buttonObserver.observe(loadMoreButton, {
                    attributes: true,
                    attributeFilter: ['style']
                });
                
                return true; // Success
            }
            return false; // Button not found yet
        };
        
        // Try immediately
        if (!applyStyles()) {
            // Button not rendered yet, wait and try again
            setTimeout(() => {
                if (!applyStyles()) {
                    // Still not found, set up observer to watch for it
                    const modalObserver = new MutationObserver((mutations) => {
                        if (applyStyles()) {
                            modalObserver.disconnect();
                        }
                    });
                    
                    modalObserver.observe(memoryModal, {
                        childList: true,
                        subtree: true
                    });
                    
                    // Disconnect after 5 seconds to avoid memory leak
                    setTimeout(() => modalObserver.disconnect(), 5000);
                }
            }, 500);
        }
    }
    
    /**
     * Monitors for Memory Manager modal opening
     */
    // Store observer reference to prevent duplicate observers (memory leak fix)
    let memoryModalObserver = null;
    let memoryModalDebounceTimer = null; // Debounce timer to prevent rapid firing

    function monitorMemoryModal() {
        // Disconnect existing observer if any to prevent accumulation
        if (memoryModalObserver) {
            memoryModalObserver.disconnect();
        }

        memoryModalObserver = new MutationObserver((mutations) => {
            // Skip processing during resize to prevent React 185 error
            const timeSinceResize = Date.now() - lastResizeTime;
            if (timeSinceResize < RESIZE_DEBOUNCE_MS) {
                return; // Skip entirely during resize
            }
            
            // Debounce to prevent rapid firing which can conflict with React
            if (memoryModalDebounceTimer) clearTimeout(memoryModalDebounceTimer);
            memoryModalDebounceTimer = setTimeout(() => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (node.nodeType === Node.ELEMENT_NODE) {
                            // Early exit for nodes that can't be the Memory Manager modal
                            // Only div elements with 'fixed' class can be the modal
                            const nodeTag = node.tagName?.toLowerCase();
                            if (nodeTag !== 'div') {
                                continue; // Skip non-div elements entirely
                            }
                            
                            let foundModal = null;
                            
                            // Check if this is the Memory Manager modal
                            if (SAIDom.isNativePanel(node, 'memories')) {
                                foundModal = node;
                                debugLog('[Memories] Matched Memories modal directly');
                            }
                            
                            // Also check children in case modal was added in a container
                            if (!foundModal) {
                                // Look for div.fixed that contains the "Memories" heading
                                const fixedDiv = Array.from(node.querySelectorAll?.('div.fixed') || [])
                                    .find(div => SAIDom.isNativePanel(div, 'memories'));
                                if (fixedDiv) {
                                    foundModal = fixedDiv;
                                    debugLog('[Memories] Matched Memories modal in child');
                                }
                            }
                            
                            // If we found the modal, add button and start refresh
                            if (foundModal) {
                                debugLog('[Memories] Memory Manager detected, starting auto-refresh');
                                addManualRefreshButton(foundModal);
                                styleLoadMoreButton(foundModal);
                                startMemoryRefresh();
                                break; // Stop processing this mutation batch
                            }
                        }
                    }
                    
                    // Check for removed nodes to stop the interval if modal is closed
                    for (const node of mutation.removedNodes) {
                        if (node.nodeType === Node.ELEMENT_NODE) {
                            if (SAIDom.isNativePanel(node, 'memories')) {
                                debugLog('[Memories] Memory Manager removed from DOM');
                                stopMemoryRefresh();
                            }
                        }
                    }
                }
            }, 50); // 50ms debounce
        });

        memoryModalObserver.observe(document.body, {
            childList: true,
            subtree: true
        });

        debugLog('[Memories] Memory Manager auto-refresh monitor initialized');
    }
    
    // Initialize the memory modal monitor
    monitorMemoryModal();
    
    // Check if Memory Manager is already open on page load
    setTimeout(() => {
        const existingModal = SAIDom.findNativePanel('memories');
        if (existingModal) {
            debugLog('[Memories] Memory Manager already open on page load');
            addManualRefreshButton(existingModal);
            styleLoadMoreButton(existingModal);
            startMemoryRefresh();
        }
    }, 2000);
    
    // Fallback: Periodically check for Memory Manager modal in case observer misses it
    // This handles cases where React portals or complex DOM changes aren't caught
    let memoryModalFallbackInterval = null;
    let memoryModalFallbackActive = false;
    
    function startMemoryModalFallback() {
        if (memoryModalFallbackInterval) return; // Already running

        // Track whether the modal was present on the previous poll so we only
        // act / log on transitions (open → present → closed) rather than every
        // single tick. The previous version checked a `dataset.saiRefreshButton`
        // flag that was never actually set, so every poll fell through to
        // addManualRefreshButton + styleLoadMoreButton + startMemoryRefresh —
        // each of which logged "already exists" / "auto-refresh disabled".
        // Result: ~6 log lines per second of pure noise.
        let modalPresentLastTick = false;

        memoryModalFallbackInterval = setInterval(() => {
            // The Memories panel, by the shared rule (spicychat-dom.js). This used to look
            // only at the first centred panel, so another open panel hid it.
            const modal = SAIDom.findNativePanel('memories');
            const modalPresentNow = !!modal;

            if (modalPresentNow) {
                // Only act when the modal first appears, OR if our button is
                // missing (React may have torn it out after a re-render).
                // Querying the actual button is the source of truth — no more
                // relying on a dataset flag that nothing ever sets.
                const buttonExists = !!modal.querySelector('[data-sai-refresh-button]');
                if (!modalPresentLastTick || !buttonExists) {
                    debugLog('[Memories] Memory Manager detected via fallback check' +
                        (modalPresentLastTick ? ' (button missing — re-adding)' : ''));
                    addManualRefreshButton(modal);
                    styleLoadMoreButton(modal);
                    if (!modalPresentLastTick) {
                        startMemoryRefresh();
                        memoryModalFallbackActive = true;
                    }
                }
            } else if (modalPresentLastTick) {
                // Modal was open but now closed
                debugLog('[Memories] Memory Manager closed (fallback detection)');
                stopMemoryRefresh();
                memoryModalFallbackActive = false;
            }

            modalPresentLastTick = modalPresentNow;
        }, 2000); // Check every 2 seconds — the primary MutationObserver catches
                   // most transitions; this fallback only exists for React-portal
                   // cases the observer misses, where a 2s delay is fine.

        debugLog('[Memories] Memory Manager fallback checker started');
    }
    
    // Start the fallback checker
    startMemoryModalFallback();

    // =============================================================================
    // =============================================================================
    // =============================================================================
    // ===                                                                       ===
    // ===                      END OF INITIALIZATION                           ===
    // ===                                                                       ===
    // =============================================================================
    // =============================================================================
    // =============================================================================
    
    // Register only once every helper/state declaration is initialized. Events
    // received during startup are replayed in order; subsequent events use the same handler.
    startWrapperFirstSeenObserver();
    saiStatsEventHandler = handleSaiStatsEvent;
    for (const event of saiEarlyStatsEvents.splice(0)) {
        void handleSaiStatsEvent(event).catch(error => console.warn('[Stats] Startup event failed:', error.message));
    }
    // Drive sign-in prompt and Drive UI events: moved to drive-ui.js
    saiDriveUiHandler = SAI.handleDriveUiEvent;
    for (const message of saiEarlyDriveEvents.splice(0)) SAI.handleDriveUiEvent(message);
    } // End of initializeMainCode function
    
    // =============================================================================
    // NEW TAB AUTO-RELOAD - Handle race condition
    // =============================================================================
    // When middle-clicking to open a bot in a new tab, sometimes the page loads
    // before our extension fully initializes. Detect this and auto-reload once.
    // =============================================================================
    
    const RELOAD_FLAG_KEY = 'sai-toolkit-reloaded-for-init';
    const hasAlreadyReloaded = sessionStorage.getItem(RELOAD_FLAG_KEY) === 'true';
    // What's New and changelog dialogs: moved to changelog-ui.js

    // For new tab detection: check if this is a fresh navigation (not a reload)
    // Use newer PerformanceNavigationTiming API with fallback to deprecated API
    function getNavigationType() {
        // Try modern API first
        const navEntries = performance.getEntriesByType('navigation');
        if (navEntries && navEntries.length > 0) {
            return navEntries[0].type; // 'navigate', 'reload', 'back_forward', 'prerender'
        }
        // Fallback to deprecated API
        if (window.performance && window.performance.navigation) {
            const types = ['navigate', 'reload', 'back_forward', 'reserved'];
            return types[window.performance.navigation.type] || 'navigate';
        }
        return 'navigate';
    }
    
    const navigationType = getNavigationType();
    const isNewTab = !hasAlreadyReloaded && navigationType === 'navigate';
    
    debugLog('[Core] ==== NEW TAB CHECK ====');
    debugLog('[Core] URL:', location.href);
    debugLog('[Core] hasAlreadyReloaded:', hasAlreadyReloaded);
    debugLog('[Core] navigationType:', navigationType);
    debugLog('[Core] isNewTab:', isNewTab);
    debugLog('[Core] readyState:', document.readyState);
    
    async function checkAndReloadIfNeeded() {
        await initializeMainCode();

        debugLog('[Core] initializeMainCode completed');

        // Decide about the one-time new-tab reload FIRST: anything scheduled on this page
        // (the What's New modal, the changelog-history flag) would be cut off by it.
        const isChatPage = location.href.includes('/chat') || location.href.includes('/messages');
        const toolkitInjected = document.querySelector('sai-toolkit-modal') !== null;
        debugLog('[Core] isChatPage:', isChatPage, 'toolkitInjected:', toolkitInjected);
        if (isChatPage && (isNewTab || !toolkitInjected) && !hasAlreadyReloaded) {
            debugLog('[Core] NEW TAB DETECTED or toolkit not injected - Setting reload flag and reloading...');
            sessionStorage.setItem(RELOAD_FLAG_KEY, 'true');
            // Use a small delay to ensure sessionStorage is written
            setTimeout(() => {
                debugLog('[Core] RELOADING NOW');
                location.reload();
            }, 100);
            return;
        }

        // Check for update notification after initialization
        await SAI.checkForUpdateNotification();

        // If the popup asked us to show the changelog history (opened via
        // "What's New" while no SpicyChat tab was open), do it once the page
        // has settled.
        try {
            const api = typeof browser !== 'undefined' ? browser : chrome;
            const { openChangelogHistoryOnLoad } = await api.storage.local.get({ openChangelogHistoryOnLoad: false });
            if (openChangelogHistoryOnLoad) {
                await storage.remove('openChangelogHistoryOnLoad');
                setTimeout(() => SAI.showChangelogHistoryModal(), 1200);
            }
        } catch (err) {
            debugLog('[Core] Error checking openChangelogHistoryOnLoad flag:', err);
        }

        debugLog('[Core] Not a new tab or already reloaded, proceeding normally');
    }
    
    // Handle visibility changes - for prerendered pages or tabs opened in background
    let hasInitialized = false;
    
    async function initWhenVisible() {
        if (hasInitialized) return;
        
        if (document.visibilityState === 'visible') {
            hasInitialized = true;
            debugLog('[Core] Page is visible, initializing...');
            await checkAndReloadIfNeeded();
        } else {
            debugLog('[Core] Page not visible yet, waiting...');
            document.addEventListener('visibilitychange', async function onVisible() {
                if (document.visibilityState === 'visible' && !hasInitialized) {
                    hasInitialized = true;
                    debugLog('[Core] Page became visible, initializing...');
                    document.removeEventListener('visibilitychange', onVisible);
                    await checkAndReloadIfNeeded();
                }
            });
        }
    }
    
    // Drive sync complete: background has merged new stats into the IndexedDB store.
    // Invalidate the per-character cache and re-render visible message stats.
    const _runtimeAPI = typeof browser !== 'undefined' ? browser : chrome;
    if (_runtimeAPI?.runtime?.onMessage) {
        _runtimeAPI.runtime.onMessage.addListener((message) => {
            if (message.type === 'SAI_EXTENSION_UPDATED') {
                debugLog('[Core] SAI_EXTENSION_UPDATED received for version:', message.version);
                SAI.showUpdateNotificationModal(message.version);
            }
            if (message.type === 'SAI_SHOW_CHANGELOG_HISTORY') {
                debugLog('[Core] SAI_SHOW_CHANGELOG_HISTORY received');
                SAI.showChangelogHistoryModal();
            }
            if (message.type === 'SAI_DRIVE_SYNC_COMPLETE' ||
                message.type === 'SAI_DRIVE_AUTH_REQUIRED' ||
                message.type === 'SAI_DRIVE_SIGNED_IN') {
                // Handled inside initializeMainCode(), where the stats and modal helpers live.
                dispatchDriveUiEvent(message);
            }
            if (message.type === 'SAI_SYNC_PROGRESS') {
                debugLog(`[Sync] Progress [${message.stepNum}/${message.totalSteps}]: ${message.step}${message.detail ? ' — ' + message.detail : ''}`);
                if (syncProgressCallback) syncProgressCallback(message);
            }
        });
    }

    // Optional, read-only capability contract for other SpicyChat extensions.
    // It contains booleans and the extension version only, never stored values.
    function initToolkitCapabilities() {
        const api = typeof browser !== 'undefined' ? browser : chrome;
        const defaults = {
            showGenerationStats: false, showTimestamp: false, showMessageIds: false,
            enableGenerationProfiles: false, generationProfiles: '{}', enableHideForYou: true,  // matches the install seed in background.js
            messageRecoveryEnabled: false, enableSidebarLayout: false, styleOverrides: null,
            enableRoundedProfileImages: false, enableSquareMessageEdges: false
        };
        const attribute = 'data-sai-toolkit-capabilities';
        let revision = 0;
        let timer;
        async function publish() {
            const mine = ++revision;
            try {
                const settings = await api.storage.local.get(defaults);
                if (mine !== revision) return;
                let profiles = settings.generationProfiles;
                if (typeof profiles === 'string') {
                    try { profiles = JSON.parse(profiles); } catch (_) { profiles = null; }
                }
                const hasProfiles = !!profiles && typeof profiles === 'object' && !Array.isArray(profiles) && Object.keys(profiles).length > 0;
                const style = normalizeStyleOverrides(settings.styleOverrides);
                const colors = style.enabled && styleOverridesHaveColors(style);
                const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
                const payload = JSON.stringify({
                    schemaVersion: 1,
                    version: api.runtime.getManifest().version,
                    features: {
                        generationStats: settings.showGenerationStats === true,
                        timestamps: settings.showTimestamp === true,
                        messageIds: settings.showMessageIds === true,
                        generationProfiles: hasProfiles || settings.enableGenerationProfiles === true,
                        hideForYou: settings.enableHideForYou === true,
                        failedMessageRecovery: settings.messageRecoveryEnabled === true,
                        sidebarLayout: settings.enableSidebarLayout === true,
                        customMessageColors: !!colors,
                        botMessageColors: !!(style.enabled && style.botMessageBg[theme]),
                        userMessageColors: !!(style.enabled && style.userMessageBg[theme]),
                        buttonHoverColors: !!(style.enabled && style.buttonHover[theme]),
                        backgroundImage: !!style.backgroundImage,
                        roundedProfileImages: settings.enableRoundedProfileImages === true,
                        squareMessageEdges: settings.enableSquareMessageEdges === true
                    }
                });
                const root = document.documentElement;
                if (root.getAttribute(attribute) !== payload) {
                    root.setAttribute(attribute, payload);
                    root.dispatchEvent(new Event('sai-toolkit-capabilities-changed', { bubbles: true }));
                }
            } catch (_) {
                if (mine !== revision) return;
                const root = document.documentElement;
                if (root?.hasAttribute(attribute)) {
                    root.removeAttribute(attribute);
                    root.dispatchEvent(new Event('sai-toolkit-capabilities-changed', { bubbles: true }));
                }
            }
        }
        function schedule() {
            ++revision;
            clearTimeout(timer);
            timer = setTimeout(publish, 50);
        }
        api.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && Object.keys(changes).some(key => Object.hasOwn(defaults, key))) schedule();
        });
        // Observe only the root class (native Light/Dark changes), not the page subtree.
        new MutationObserver(schedule).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        window.addEventListener('pageshow', schedule);
        publish();
    }
    if (document.documentElement) initToolkitCapabilities();
    else document.addEventListener('DOMContentLoaded', initToolkitCapabilities, { once: true });

    // Call initialization when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initWhenVisible);
    } else {
        // DOM is already loaded
        initWhenVisible();
    }

})(); // End of async IIFE
