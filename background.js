/**
 * Background service worker for S.AI Toolkit
 * Handles extension-wide tasks and Drive sync
 */

const storageAPI = typeof browser !== 'undefined' ? browser : chrome;

// Shared modules. The MV2 background page lists them before this file in the manifest; the MV3
// service worker has a single entry point, so it pulls them in here (classic importScripts,
// synchronous, before any listener below is registered).
if (typeof SAISettings === 'undefined' && typeof importScripts === 'function') {
    importScripts('settings-schema.js', 'extension-api.js');
}

// =============================================================================
// DRIVE SYNC
// =============================================================================
//
// Setup (one-time, per developer):
//   1. Google Cloud Console → create a project → enable the Drive API
//   2. APIs & Services → Credentials → Create OAuth client ID
//      Type: Web application
//      Authorised redirect URIs:
//        Chrome: https://<YOUR_CHROME_EXTENSION_ID>.chromiumapp.org/
//        Firefox: https://<YOUR_FIREFOX_EXTENSION_ID>.extensions.allizom.org/
//        (call browser.identity.getRedirectURL() at runtime to get the exact URI)
//   3. Paste the client ID below.
//   4. OAuth consent screen → set scope to drive.file (non-sensitive — no verification needed).
//
// The extension stores one file in the user's Drive: sai-toolkit-sync.json
// Only files created by this extension are visible to it (drive.file scope).

const DRIVE_CLIENT_ID       = '398869461517-v31635ukag9i28skpmf1e093dab9b37o.apps.googleusercontent.com';
const DRIVE_SCOPE           = 'https://www.googleapis.com/auth/drive.file';
// Relay redirect URI for the tab-based code flow (browsers where launchWebAuthFlow doesn't work, e.g. iOS).
// Must match an Authorised Redirect URI in Google Cloud Console.
const PKCE_RELAY_URL        = 'https://oauth-relay.onyxmizuna.eu/oauth-callback';
// OAuth token broker (Cloudflare Worker) that holds the client_secret and runs the
// authorization-code / refresh-token exchanges server-side. See spicychat/token-broker/.
// TODO: set this to your deployed Worker URL after `wrangler deploy`.
const TOKEN_BROKER_URL      = 'https://sai-token-broker.onyxmizuna-oauth-relay.workers.dev';
const DRIVE_FILE_NAME       = 'sai-toolkit-sync.json';
const STATS_KEY             = 'messageGenerationStats';
const BACKUP_FOLDER_NAME    = 'S.AI Toolkit';
const BACKUP_FILE_PREFIX    = 'sai-toolkit-backup-';
const AUTO_SYNC_ALARM_NAME  = 'driveAutoSync';

// Keys included in each Drive sync section: settings-schema.js decides (`sync` field), so a
// setting added there is synced, validated and backed up in one place.
// The retired Custom Style keys (enableCustomStyle/customStyleValues) are NOT synced: they're
// kept per-device only until the user exports + clears them, and pulling them back down from
// Drive would resurrect cleared data. Any copy already in the Drive file is dropped the next
// time Style is synced.
const SETTINGS_SYNC_KEYS = SAISettings.SYNC_KEYS.settings;
const STYLE_SYNC_KEYS = SAISettings.SYNC_KEYS.style;

function pickKeys(obj, keys) {
    const out = {};
    for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
    return out;
}

// ---- Stat-record merge helper ----
// Merges one {model,max_tokens,temperature,top_p,top_k,role} leaf: the "→" arrow
// (request → response) model wins; otherwise field-level merge. Used by mergeRecords
// for the IndexedDB store (both the per-message live write and the Drive-sync collapse).

function mergeMessageEntry(local, remote) {
    const localArrow  = !!local.model?.includes('→');
    const remoteArrow = !!remote.model?.includes('→');
    if (localArrow && !remoteArrow) return local;
    if (remoteArrow && !localArrow) return remote;
    return {
        model:       local.model       || remote.model       || null,
        max_tokens:  local.max_tokens  ?? remote.max_tokens  ?? null,
        temperature: local.temperature ?? remote.temperature ?? null,
        top_p:       local.top_p       ?? remote.top_p       ?? null,
        top_k:       local.top_k       ?? remote.top_k       ?? null,
        role:        local.role        || remote.role        || null
    };
}

// =============================================================================
// INDEXEDDB STATS STORE  (extension origin — the single owner of message stats)
// =============================================================================
//
// Why here: IndexedDB is partitioned by origin. The background (MV2 background
// page / MV3 service worker) runs at the EXTENSION origin; content scripts run
// at the spicychat.ai PAGE origin. Only the background's IndexedDB is the
// durable, shared extension-origin store, so the background OWNS the data and
// the content script reaches it via SAI_STATS_* runtime messages.
//
// Schema: store "stats" keyed by messageId (globally unique), with a
// "by_character" index. Records: { messageId, characterId, model, max_tokens,
// temperature, top_p, top_k, role }. conversationId is DROPPED — a cloned chat
// reuses message IDs under a new conversation, and stats are intrinsic to the
// message's generation, so messageId is the natural key.
//
// The Drive WIRE format stays nested (characterId -> conversationId -> messageId)
// for cross-version compatibility: import collapses the conversation level via
// mergeMessageEntry; export writes everything under a single "_default" bucket
// per character.

const IDB_NAME       = 'sai_toolkit_stats';
const IDB_VERSION    = 1;
const IDB_STORE      = 'stats';
const IDB_CHAR_INDEX = 'by_character';
const IDB_EXPORT_BUCKET = '_default';   // synthetic conversation bucket for the nested wire format
const STATS_MIGRATION_FLAG = 'statsMigratedToIDB';
const IDB_WRITE_CHUNK = 1000;           // merge batch size — keeps iOS/WebKit transactions small
const STATS_OPEN_TIMEOUT_MS = 8000;     // a healthy indexedDB.open resolves in ms; on Orion a
                                        // post-suspend open can hang forever with NO event firing
const STATS_MIGRATION_TIMEOUT_MS = 120000; // one-time first-run migration of the legacy blob can be
                                        // large; it gets its OWN generous cap (separate from the
                                        // per-op backstop) so a slow-but-progressing migration is
                                        // never killed — but a HUNG one still rejects + resets its gate
const STATS_RETRY_BACKOFF_MS = [250, 750]; // backoffs for getLiveStatsDB reopen + the merge-step retry

let _statsDbPromise = null;

function openStatsDB() {
    if (_statsDbPromise) return _statsDbPromise;
    const openPromise = new Promise((resolve, reject) => {
        let req;
        try {
            req = indexedDB.open(IDB_NAME, IDB_VERSION);
        } catch (e) {
            reject(e);
            return;
        }
        req.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
                const store = db.createObjectStore(IDB_STORE, { keyPath: 'messageId' });
                store.createIndex(IDB_CHAR_INDEX, 'characterId', { unique: false });
            }
        };
        req.onsuccess = () => {
            const db = req.result;
            // Drop the cached connection if THIS handle is force-closed (background teardown) or
            // superseded by a version change, so the next op reopens fresh — but only if it is
            // still the cached one. closeStatsDB() can close an OLD handle after a newer connection
            // has already been cached; without this identity guard the old handle's late onclose
            // would null the healthy new cache (benign — just an extra reopen — but avoidable).
            const dropIfCurrent = () => {
                if (!_statsDbPromise) return;
                _statsDbPromise.then(d => { if (d === db) _statsDbPromise = null; }).catch(() => {});
            };
            db.onclose = dropIfCurrent;
            db.onversionchange = () => { try { db.close(); } catch (_) {} dropIfCurrent(); };
            resolve(db);
        };
        req.onerror = () => reject(req.error);
    });
    // Time-box the open itself. The open is awaited OUTSIDE statsOp's per-op timeout, so a hung
    // open (Orion post-suspend: no onsuccess/onerror ever fires) would otherwise wedge the
    // serialized stats queue forever. On timeout/error, clear the cache so the next op reopens.
    _statsDbPromise = withStatsTimeout(openPromise, STATS_OPEN_TIMEOUT_MS, 'open')
        .catch(err => { _statsDbPromise = null; throw err; });
    return _statsDbPromise;
}

// Drop the cached IDB connection so it cannot straddle an OS-suspend window (the long Orion
// sign-in tab flow) and come back a zombie whose transactions never fire. Nulling the cache
// synchronously guarantees the next openStatsDB() opens fresh on the awake page; the old handle
// is closed best-effort (IndexedDB defers the actual close until in-flight txns finish).
function closeStatsDB() {
    const p = _statsDbPromise;
    _statsDbPromise = null;
    if (p) p.then(db => { try { db.close(); } catch (_) {} }).catch(() => {});
}

// A stat leaf carries data worth keeping iff it has a model or any non-null param.
// This is the single prune predicate used by idbExportNested and idbPrune.
function statLeafHasData(e) {
    return !!(e && (e.model || e.max_tokens != null || e.temperature != null
        || e.top_p != null || e.top_k != null));
}

// Build a normalised IDB record (the 6 stat fields + keys) from a nested-wire leaf.
function recordFromLeaf(messageId, characterId, leaf) {
    return {
        messageId:   messageId,
        characterId: characterId || null,
        model:       leaf.model       || null,
        max_tokens:  leaf.max_tokens  ?? null,
        temperature: leaf.temperature ?? null,
        top_p:       leaf.top_p       ?? null,
        top_k:       leaf.top_k       ?? null,
        role:        leaf.role        || null
    };
}

// Merge two records for the SAME messageId (used when collapsing/importing).
// Reuses mergeMessageEntry for the stat fields (arrow-model wins, field-level merge),
// then re-attaches the keys.
function mergeRecords(prev, incoming) {
    const m = mergeMessageEntry(prev, incoming);
    // Build a FRESH object — mergeMessageEntry returns one of its args by reference in
    // the arrow-model branches, and we must not mutate the shared in-memory snapshot.
    return {
        messageId:   incoming.messageId,
        characterId: incoming.characterId || prev.characterId || null,
        model:       m.model,
        max_tokens:  m.max_tokens,
        temperature: m.temperature,
        top_p:       m.top_p,
        top_k:       m.top_k,
        role:        m.role
    };
}

// Read every record into a { [messageId]: record } map (one getAll — safe vs the
// async-in-transaction auto-commit gotcha on WebKit).
function idbGetAllMap(db) {
    return new Promise((resolve, reject) => {
        const tx  = db.transaction(IDB_STORE, 'readonly');
        // A transaction can be aborted by the engine (storage pressure, forced close on
        // WebKit/SW teardown) without the request's onerror firing — reject so callers
        // (and statsOp/handlers) fail rather than hang forever.
        tx.onabort = () => reject(tx.error || new Error('idbGetAllMap aborted'));
        tx.onerror = () => reject(tx.error);
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => {
            const map = {};
            for (const r of req.result) map[r.messageId] = r;
            resolve(map);
        };
        req.onerror = () => reject(req.error);
    });
}

// Stats for one character as { [messageId]: {model,max_tokens,temperature,top_p,top_k,role} }
// (the exact shape getStatsForMessage expects). Uses the by_character index.
function idbGetCharacter(db, characterId) {
    return new Promise((resolve, reject) => {
        if (!characterId) { resolve({}); return; }
        const tx  = db.transaction(IDB_STORE, 'readonly');
        tx.onabort = () => reject(tx.error || new Error('idbGetCharacter aborted'));
        tx.onerror = () => reject(tx.error);
        const idx = tx.objectStore(IDB_STORE).index(IDB_CHAR_INDEX);
        const req = idx.getAll(IDBKeyRange.only(characterId));
        req.onsuccess = () => {
            const map = {};
            for (const r of req.result) {
                map[r.messageId] = {
                    model: r.model, max_tokens: r.max_tokens, temperature: r.temperature,
                    top_p: r.top_p, top_k: r.top_k, role: r.role
                };
            }
            resolve(map);
        };
        req.onerror = () => reject(req.error);
    });
}

// Merge for a LIVE single-message write. The incoming record reflects a fresh
// observation and is authoritative field-by-field — EXCEPT we never let a non-arrow
// model overwrite an existing "request → response" arrow model (the one field a stale
// content read could regress if a concurrent Drive sync merged the arrow in between the
// read and this write), and we never null out a param the store already knows. role
// takes the INCOMING value so a corrupted-marker repair (role 'user' → 'bot',
// content.js MESSAGES_LOADED) still applies — a prev-biased merge would wrongly keep the
// corrupt 'user'. (The sync/import path uses prev-biased mergeRecords instead.)
function mergeLiveWrite(prev, incoming) {
    const prevArrow = !!(prev.model && prev.model.includes('→'));
    const incArrow  = !!(incoming.model && incoming.model.includes('→'));
    return {
        messageId:   incoming.messageId,
        characterId: incoming.characterId || prev.characterId || null,
        model:       (prevArrow && !incArrow) ? prev.model : (incoming.model || prev.model || null),
        max_tokens:  incoming.max_tokens  ?? prev.max_tokens  ?? null,
        temperature: incoming.temperature ?? prev.temperature ?? null,
        top_p:       incoming.top_p       ?? prev.top_p       ?? null,
        top_k:       incoming.top_k       ?? prev.top_k       ?? null,
        role:        incoming.role || prev.role || null
    };
}

// Upsert ONE record, merging with any existing record for the same messageId via
// mergeLiveWrite. Merging (not raw overwriting) guarantees a stale content-side read can
// never clobber a richer arrow-model entry that a concurrent Drive-sync merge landed in
// the gap between the content read and this PUT. The get + put run in ONE transaction,
// with the put issued synchronously inside the get's onsuccess, so the transaction never
// auto-commits between them (WebKit-safe).
function idbMergePut(db, record) {
    return new Promise((resolve, reject) => {
        const tx     = db.transaction(IDB_STORE, 'readwrite');
        const store  = tx.objectStore(IDB_STORE);
        const getReq = store.get(record.messageId);
        getReq.onsuccess = () => {
            const prev = getReq.result;
            store.put(prev ? mergeLiveWrite(prev, record) : record);
        };
        getReq.onerror = () => reject(getReq.error);
        tx.oncomplete = () => resolve();
        tx.onerror    = () => reject(tx.error);
        tx.onabort    = () => reject(tx.error || new Error('idbMergePut aborted'));
    });
}

function idbDelete(db, messageId) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(messageId);
        tx.oncomplete = () => resolve();
        tx.onerror    = () => reject(tx.error);
        tx.onabort    = () => reject(tx.error || new Error('idbDelete aborted'));
    });
}

function idbClear(db) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror    = () => reject(tx.error);
        tx.onabort    = () => reject(tx.error || new Error('idbClear aborted'));
    });
}

// True iff two records carry identical stat fields + characterId (messageId is the key).
function recordsEqual(a, b) {
    return a.model === b.model
        && a.max_tokens === b.max_tokens
        && a.temperature === b.temperature
        && a.top_p === b.top_p
        && a.top_k === b.top_k
        && a.role === b.role
        && a.characterId === b.characterId;
}

// Merge a nested-wire stats object (characterId -> conversationId -> messageId -> leaf)
// into the store, COLLAPSING the conversation level by messageId. Never overwrites a
// richer entry — uses mergeMessageEntry semantics against the existing record. The merge
// is computed in memory, then ONLY records that are new or actually changed are written.
// Skipping unchanged records is essential on the first sync after migration: the remote
// is ~identical to what migration just imported, so this writes near-zero records instead
// of rewriting tens of thousands (which froze iOS/WebKit).
async function idbBulkMergeNested(db, nested, ctx) {
    if (!nested || typeof nested !== 'object') return 0;
    // Flatten the nested wire format (characterId -> conversationId -> messageId -> leaf), then
    // merge in bounded batches. Each batch re-reads and merges INSIDE its own write transaction
    // (idbMergeBatch), so a live write that lands between batches is merged with, never
    // overwritten by, an older snapshot. Between batches we stop if statsOp's watchdog gave up
    // on this op (ctx.cancelled), so an abandoned merge can't keep writing behind later ops.
    const records = [];
    for (const characterId of Object.keys(nested)) {
        const convs = nested[characterId];
        if (!convs || typeof convs !== 'object') continue;
        for (const convId of Object.keys(convs)) {
            const msgs = convs[convId];
            if (!msgs || typeof msgs !== 'object') continue;
            for (const messageId of Object.keys(msgs)) {
                const leaf = msgs[messageId];
                if (!statLeafHasData(leaf)) continue;
                records.push(recordFromLeaf(messageId, characterId, leaf));
            }
        }
    }
    let written = 0;
    for (let i = 0; i < records.length; i += IDB_WRITE_CHUNK) {
        if (ctx && ctx.cancelled) throw new Error('stats merge cancelled (timed out)');
        written += await idbMergeBatch(db, records.slice(i, i + IDB_WRITE_CHUNK));
    }
    return written;
}

// Assemble the nested wire format from the store, pruning empty leaves and writing
// everything under one synthetic conversation bucket per character.
async function idbExportNested(db) {
    const map = await idbGetAllMap(db);
    const out = {};
    for (const messageId of Object.keys(map)) {
        const r = map[messageId];
        if (!statLeafHasData(r)) continue;
        const characterId = r.characterId || IDB_EXPORT_BUCKET;
        if (!out[characterId]) out[characterId] = {};
        if (!out[characterId][IDB_EXPORT_BUCKET]) out[characterId][IDB_EXPORT_BUCKET] = {};
        out[characterId][IDB_EXPORT_BUCKET][messageId] = {
            model: r.model || null,
            max_tokens: r.max_tokens ?? null,
            temperature: r.temperature ?? null,
            top_p: r.top_p ?? null,
            top_k: r.top_k ?? null,
            role: r.role || null
        };
    }
    return out;
}

// Drop records that carry no meaningful data (legacy null-only entries).
async function idbPrune(db) {
    const map = await idbGetAllMap(db);
    const deadKeys = Object.keys(map).filter(id => !statLeafHasData(map[id]));
    if (!deadKeys.length) return 0;
    await new Promise((resolve, reject) => {
        const tx    = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        for (const id of deadKeys) store.delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror    = () => reject(tx.error);
        tx.onabort    = () => reject(tx.error || new Error('idbPrune aborted'));
    });
    return deadKeys.length;
}

// ---- Batch ops for the foreground-driven (MV2 / Orion) Drive sync ----
// The content script drives that sync and calls these one small batch at a time, so no single
// background message holds the whole store or the whole Drive file in memory, and a background
// page killed between batches loses nothing: each call is its own short transaction and is safe
// to repeat (merges are idempotent).

// Merge a batch of flat records with the SAME prev-biased rule as idbBulkMergeNested
// (mergeRecords), writing only records that are new or changed. One readwrite transaction;
// each get's onsuccess issues its put synchronously, so the transaction never auto-commits
// between them (WebKit-safe). Requests in one transaction run in order, so a messageId that
// appears twice in the batch merges against the first copy's write.
function idbMergeBatch(db, records) {
    return new Promise((resolve, reject) => {
        let written = 0;
        // Fold copies of the same message first (in input order). All get() requests are
        // queued before any onsuccess runs, so two gets for one key would both see the
        // original row and the second put would drop what the first merged in.
        const folded = new Map();
        for (const raw of records) {
            if (!raw || typeof raw.messageId !== 'string' || !raw.messageId) continue;
            if (!statLeafHasData(raw)) continue;
            const rec = recordFromLeaf(raw.messageId, typeof raw.characterId === 'string' ? raw.characterId : null, raw);
            const seen = folded.get(rec.messageId);
            folded.set(rec.messageId, seen ? mergeRecords(seen, rec) : rec);
        }
        const tx    = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        for (const incoming of folded.values()) {
            const getReq = store.get(incoming.messageId);
            getReq.onsuccess = () => {
                const prev = getReq.result;
                const next = prev ? mergeRecords(prev, incoming) : incoming;
                if (!prev || !recordsEqual(prev, next)) { store.put(next); written++; }
            };
        }
        tx.oncomplete = () => resolve(written);
        tx.onerror    = () => reject(tx.error);
        tx.onabort    = () => reject(tx.error || new Error('idbMergeBatch aborted'));
    });
}

// One page of records in messageId order, strictly after `after` (null = from the start).
function idbExportPage(db, after, limit) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        tx.onabort = () => reject(tx.error || new Error('idbExportPage aborted'));
        tx.onerror = () => reject(tx.error);
        const range = (after === null || after === undefined) ? null : IDBKeyRange.lowerBound(after, true);
        const req = tx.objectStore(IDB_STORE).getAll(range, limit);
        req.onsuccess = () => {
            const rows = req.result || [];
            resolve({
                records: rows.filter(statLeafHasData),
                last: rows.length ? rows[rows.length - 1].messageId : null,
                done: rows.length < limit
            });
        };
        req.onerror = () => reject(req.error);
    });
}

// ---- One-time migration: storage.local JSON blob -> IndexedDB ----
// Idempotent and gated by a flag. Every stats handler (and the Drive sync stats
// branch) awaits this before touching the store, so the DB is always populated
// before first access. The legacy blob under STATS_KEY is intentionally RETAINED
// one release as a safety net (a later release removes it).
let _statsMigrationPromise = null;
let _statsMigrationRunning = false;   // a legacy-blob bulk merge is running: health reports busy
function ensureStatsMigrated() {
    if (_statsMigrationPromise) return _statsMigrationPromise;
    // Set when the attempt is abandoned (timeout), so a late-running merge stops writing
    // batches and can't go on to delete the blob or mark itself complete.
    const ctx = { cancelled: false };
    _statsMigrationPromise = withStatsTimeout((async () => {
        // The legacy JSON blob (messageGenerationStats) is merged into the store whenever it is
        // present, even if the "migrated" flag is already set: the flag is not proof that THIS
        // blob was imported (older builds set it when the blob was missing or unreadable, and a
        // rollback to a pre-IDB build writes new stats into the blob). The merge never loses
        // data and is idempotent, and the blob is removed only after it fully succeeded — so a
        // multi-MB value stops weighing on every storage.local read (a real cost on Orion/iOS).
        const t0 = Date.now();
        const stored = await storageAPI.storage.local.get([STATS_KEY, STATS_MIGRATION_FLAG]);
        const raw = stored[STATS_KEY];
        if (!raw) {
            if (!stored[STATS_MIGRATION_FLAG]) await storageAPI.storage.local.set({ [STATS_MIGRATION_FLAG]: true });
            return;
        }
        let blob;
        try { blob = JSON.parse(raw); } catch (e) { blob = null; }
        if (!blob || typeof blob !== 'object') {
            // Unreadable: nothing can import it, but don't destroy it either.
            console.warn('[Stats IDB] legacy stats blob is not valid JSON — left in place');
            if (!stored[STATS_MIGRATION_FLAG]) await storageAPI.storage.local.set({ [STATS_MIGRATION_FLAG]: true });
            return;
        }
        const botCount = Object.keys(blob).length;
        if (botCount) {
            _statsMigrationRunning = true;   // only the long bulk merge, not the quick flag check
            const db = await getLiveStatsDB();
            // The legacy-blob migration is a long, message-silent bulk merge — the same suspendable
            // window as the Drive merge — but it runs at startup with no sync tabId. Resolve a (prefer
            // active) SpicyChat tab so a content-script heartbeat can keep the bg awake through it.
            // Best-effort: if none is open, runWithMergeHeartbeat proceeds and the withStatsTimeout cap
            // is the only backstop. Covers first-run / first-upgrade-from-pre-IDB on Orion.
            let _migTab = null;
            try {
                const tabs = await SAIExt.spicyTabs();
                const live = (tabs || []).find(t => t.active) || (tabs || [])[0];
                _migTab = live ? live.id : null;
            } catch (_) {}
            const n = await runWithMergeHeartbeat(_migTab, () => idbBulkMergeNested(db, blob, ctx));
            console.log(`[Stats IDB] merged ${n} message records from ${botCount} bots (legacy blob) in ${Date.now() - t0} ms`);
        }
        if (ctx.cancelled) throw new Error('stats migration cancelled (timed out)');
        await storageAPI.storage.local.set({ [STATS_MIGRATION_FLAG]: true });
        await storageAPI.storage.local.remove(STATS_KEY);
    })(), STATS_MIGRATION_TIMEOUT_MS, 'migrate').catch(err => {
        // Reset the gate so a later access rebuilds migration on a fresh connection. The
        // withStatsTimeout above is what makes this reset reliable: a HUNG migration (a zombie
        // txn mid-putAll after an OS suspend) now REJECTS at the cap instead of leaving this
        // promise pending forever — which would otherwise wedge every later stats op at the
        // per-op cap (the same hang, re-skinned). A slow-but-progressing migration is unaffected.
        ctx.cancelled = true;
        _statsMigrationPromise = null;
        console.warn('[Stats IDB] migration failed:', err && err.message);
        throw err;
    }).finally(() => { _statsMigrationRunning = false; });
    return _statsMigrationPromise;
}

// Kick off migration at startup so it is ready before the first message/sync.
ensureStatsMigrated().catch(() => {});

// Serialise ALL stats DB operations so a Drive-sync bulk merge (getAll snapshot ->
// putAll) can never interleave with a concurrent live PUT/DELETE for the same
// messageId. This closes the only write race the per-record model would otherwise
// leave open (the prior whole-blob clobber race is already gone). Reads run through
// the same queue so they observe a consistent post-write snapshot. Migration runs
// OUTSIDE this queue (statsOp awaits it first), so there is no deadlock.
let _statsOpQueue = Promise.resolve();

// A stats DB op must never hang forever. On Orion the MV2 background page can be
// OS-suspended mid-transaction; on resume WebKit may silently invalidate the cached
// IndexedDB connection WITHOUT firing db.onclose, so a transaction created on it fires
// no oncomplete/onerror/onabort and its Promise never settles. Because every op is
// serialized through _statsOpQueue, one such dead op would wedge the queue forever
// (this caused the "Merging data…" hang on Drive disconnect→reconnect: the long sign-in
// tab flow lets the page suspend with a live cached connection that then goes stale).
// The guards below make the layer self-healing.

const STATS_PROBE_TIMEOUT_MS = 4000;    // a live connection answers a trivial txn in ms
const STATS_OP_TIMEOUT_MS    = 60000;   // backstop only — real ops (incl. large chunked writes) finish well under this

// Invariant: getLiveStatsDB's worst-case open+probe retry budget must stay UNDER the per-op cap,
// or a slow-but-recovering post-suspend connection would be killed as a spurious op-timeout
// instead of recovering. Today: (8000+4000)*3 + (250+750) = 37000 < 60000. This guard fires only
// if a future tuning of any of these constants breaks that headroom — it never fires as shipped.
if ((STATS_OPEN_TIMEOUT_MS + STATS_PROBE_TIMEOUT_MS) * (STATS_RETRY_BACKOFF_MS.length + 1)
    + STATS_RETRY_BACKOFF_MS.reduce((a, b) => a + b, 0) >= STATS_OP_TIMEOUT_MS) {
    console.warn('[Stats IDB] config: getLiveStatsDB retry budget >= STATS_OP_TIMEOUT_MS — slow post-suspend recoveries may be killed as op-timeouts; raise STATS_OP_TIMEOUT_MS or lower the open/probe/backoff values.');
}

function withStatsTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('stats op timed out: ' + label)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Prove the connection is alive with a trivial, time-boxed transaction. A connection
// killed by an OS suspend hangs here (no event ever fires) and is rejected by the probe
// timeout, rather than hanging the real op forever.
function probeStatsDB(db) {
    return withStatsTimeout(new Promise((resolve, reject) => {
        let tx;
        try { tx = db.transaction(IDB_STORE, 'readonly'); }
        catch (e) { reject(e); return; }
        tx.oncomplete = () => resolve(true);
        tx.onabort    = () => reject(tx.error || new Error('probe aborted'));
        tx.onerror    = () => reject(tx.error);
        try { tx.objectStore(IDB_STORE).count(); } catch (e) { reject(e); }
    }), STATS_PROBE_TIMEOUT_MS, 'probe');
}

function statsDelay(ms) { return new Promise(r => setTimeout(r, ms)); }

// Open the DB and verify it actually responds. A post-suspend zombie connection (cached OR
// freshly opened) answers no events; probe it, and on failure reopen and RE-PROBE with a short
// backoff — because immediately post-resume even a just-reopened handle can still be stale until
// WebKit's storage subsystem recovers. Retrying here turns a second consecutive zombie into a
// ~few-second recovery instead of a 60s op-timeout, which is what lets the merge succeed on (or
// near) the first attempt on Orion rather than failing and needing a manual re-tap.
async function getLiveStatsDB() {
    let lastErr;
    for (let attempt = 0; attempt <= STATS_RETRY_BACKOFF_MS.length; attempt++) {
        let db = null;
        try {
            db = await openStatsDB();
            await probeStatsDB(db);
            return db;
        } catch (e) {
            lastErr = e;
            console.warn('[Stats IDB] connection check failed — reopening (attempt ' + (attempt + 1) + '):', e && e.message);
            if (db) { try { db.close(); } catch (_) {} }
            _statsDbPromise = null;
            if (attempt < STATS_RETRY_BACKOFF_MS.length) await statsDelay(STATS_RETRY_BACKOFF_MS[attempt]);
        }
    }
    throw lastErr;
}

// Run a stats DB operation: wait for migration, get a verified-live connection, then run
// fn(db) under a watchdog — all strictly ordered behind any prior op. The watchdog
// guarantees `run` always settles, so a never-settling transaction can no longer wedge
// the queue permanently; on failure the cached connection is dropped so the next op
// reopens fresh. Errors are isolated so one failure can't wedge the queue.
function statsOp(fn) {
    // Time-box the connection open/probe AND fn(db). On Orion a post-suspend `indexedDB.open`, or
    // a transaction on a zombie connection, can hang with NO event ever firing; because every op
    // is serialized through _statsOpQueue, an un-time-boxed hang here would wedge the queue forever
    // (the "Merging data…" hang — the merge op queues behind a dead op and never even starts, so no
    // probe/op-timeout log ever appears). Migration is the ONE thing run outside this race — see
    // below — because it has its own (longer) cap and capping it twice would re-introduce the wedge.
    // Fail fast while the database is known dead (see markStatsDbDead): each attempt would
    // otherwise spend ~37 s in getLiveStatsDB, and with every op serialized the backlog of saves,
    // display reads and sync steps grows faster than it drains.
    if (statsDbKnownDead()) return Promise.reject(new Error(STATS_DB_DEAD_ERROR));
    const run = _statsOpQueue.catch(() => {}).then(async () => {
        if (statsDbKnownDead()) throw new Error(STATS_DB_DEAD_ERROR);   // queued before it died
        _statsOpsActive++;
        try {
        // Run migration to completion BEFORE starting the per-op clock. A legitimate one-time
        // first-run migration of a large legacy blob can exceed STATS_OP_TIMEOUT_MS, and it is
        // already time-boxed by its own generous cap inside ensureStatsMigrated(). Boxing it here
        // too would kill a slow-but-valid migration AND leave its promise pending — re-wedging
        // every later op. (ensureStatsMigrated() can no longer hang, so awaiting it here is safe.)
        // Past migration, time-box open+probe+fn — the real never-settle hang targets.
        await ensureStatsMigrated();
        const ctx = { cancelled: false };
        return await withStatsTimeout((async () => {
            let db;
            try {
                db = await getLiveStatsDB();
            } catch (err) {
                // Every open + probe retry failed: this page's connection to WebKit's storage
                // process is gone, and reopening inside the same page doesn't bring it back.
                markStatsDbDead('connection check: ' + (err && err.message));
                throw new Error(STATS_DB_DEAD_ERROR);
            }
            markStatsDbLive();
            try {
                return await fn(db, ctx);
            } catch (err) {
                try { db.close(); } catch (_) {}
                throw err;
            }
        })(), STATS_OP_TIMEOUT_MS, 'op').catch(err => { ctx.cancelled = true; throw err; });
        } finally {
            _statsOpsActive--;
        }
    }).catch(err => {
        // Any failure/timeout: drop the cached connection so the next op reopens a fresh one
        // instead of reusing a (possibly dead) handle, and so the queue is never left chained to a
        // wedged op. Also clear a stuck migration gate on timeout — belt-and-suspenders so a
        // hung/abandoned migration is rebuilt next time rather than re-awaited forever.
        _statsDbPromise = null;
        if (err && /timed out/.test(err.message)) _statsMigrationPromise = null;
        throw err;
    });
    _statsOpQueue = run.catch(() => {});
    return run;
}

// ---- Dead stats database: detection and self-heal (Orion / iOS WebKit) ----
//
// On Orion the MV2 background page can survive an OS suspend while its connection to WebKit's
// IndexedDB storage process does not. The page keeps answering messages (so the keepalive ping
// says "alive"), but every open + probe hangs, and reopening inside the same page never recovers —
// only a fresh page does. Seen in the field as: pings answered, every SAI_STATS_* call timing out,
// saves piling up in the content script's holding list until the user force-quits Orion.
//
// So: once getLiveStatsDB gives up, mark the database dead (ops fail fast instead of each spending
// ~37 s), and reload this background page — rate-limited, and never while a Drive sync or a
// sign-in is running. After the reload the content script delivers its held saves.

const BG_BOOT_ID = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
const BG_BOOTED_AT = Date.now();
const STATS_DB_DEAD_ERROR = 'stats database unavailable';
const STATS_DEAD_HOLD_MS = 20000;            // fail-fast window; after it, the next op tries again
const STATS_HEALTH_TIMEOUT_MS = 45000;       // backstop only: getLiveStatsDB's own retry budget is ~37 s
const SELF_RELOAD_LOG_KEY = 'bgSelfReloads'; // [{ at, reason, from }] — kept for an hour
const SELF_RELOAD_MIN_GAP_MS = 3 * 60 * 1000;
const SELF_RELOAD_MAX_PER_HOUR = 3;
const SELF_RELOAD_STORAGE_TIMEOUT_MS = 3000;

let _statsDeadUntil = 0;
let _statsDeadReason = null;
let _statsOpsActive = 0;          // stats ops currently running (not just queued)
let _selfReloadScheduled = false;   // a reload was admitted; its final check runs in 300 ms
let _selfReloadCommitted = false;   // location.reload() was called: refuse new syncs / sign-ins
let _authStartedAt = 0;             // set synchronously when a tab sign-in starts (before any await)
// Reloads this page logged but called off: they never happened, so they don't count toward the
// rate limit. Kept in memory until removed from storage (retried while storage is failing).
const _cancelledReloadAts = new Set();
let _interactiveAuthActive = 0;     // interactive sign-ins in flight (launchWebAuthFlow or tab flow)
const SELF_RELOAD_GRACE_MS = 15000; // a reload that didn't happen by then was ignored by the browser
let _lastSelfReloadBlock = null;
let _keepalivePorts = 0;          // open 'sai-sync-keepalive' ports = a sync in progress

function statsDbKnownDead() { return Date.now() < _statsDeadUntil; }

function markStatsDbLive() {
    _statsDeadUntil = 0;
    _statsDeadReason = null;
}

// Returns requestSelfReload's outcome, so callers can tell the content script what happens next.
function markStatsDbDead(reason) {
    _statsDeadUntil = Date.now() + STATS_DEAD_HOLD_MS;
    _statsDeadReason = reason;
    _statsDbPromise = null;
    console.warn('[Stats IDB] database not responding (' + reason + ') — failing fast for ' + (STATS_DEAD_HOLD_MS / 1000) + ' s');
    return requestSelfReload('stats database dead: ' + reason);
}

function canSelfReloadPage() {
    // MV2 background page only. An MV3 service worker has no `document` (Chrome restarts it itself).
    return typeof document !== 'undefined' && typeof location !== 'undefined' && typeof location.reload === 'function';
}

// Why a reload must not happen right now, or null if it may.
// final: the last check right before location.reload() (see requestSelfReload).
async function selfReloadBlocker(force, final = false) {
    if (!canSelfReloadPage()) return 'not a background page';
    if (_selfReloadScheduled && !final) return null;   // already on its way; callers just report it
    if (syncInProgress || _keepalivePorts > 0) return 'Drive sync running';
    if (_authClaims.size) return 'Drive sign-in finishing';
    if (_interactiveAuthActive > 0 || _authWaiter || Date.now() - _authStartedAt < 10000) return 'Drive sign-in in progress';
    const got = await withStatsTimeout(storageAPI.storage.local.get([SYNC_LEASE_KEY, PENDING_AUTH_KEY, SELF_RELOAD_LOG_KEY]),
        SELF_RELOAD_STORAGE_TIMEOUT_MS, 'reload check');
    const now = Date.now();
    const lease = got[SYNC_LEASE_KEY];
    if (lease && lease.until > now) return 'Drive sync running';
    const pending = got[PENDING_AUTH_KEY];
    if (pending && now - (pending.startedAt || 0) < PENDING_AUTH_MAX_AGE_MS) return 'Drive sign-in in progress';
    if (force) return null;
    const recent = (Array.isArray(got[SELF_RELOAD_LOG_KEY]) ? got[SELF_RELOAD_LOG_KEY] : [])
        .filter(r => r && now - r.at < 60 * 60 * 1000)
        .filter(r => !(r.from === BG_BOOT_ID && _cancelledReloadAts.has(r.at)));   // called off: never happened
    if (_cancelledReloadAts.size) forgetSelfReloadEntry();   // retry a cleanup that failed earlier
    if (recent.length >= SELF_RELOAD_MAX_PER_HOUR) return 'reload limit reached (' + SELF_RELOAD_MAX_PER_HOUR + ' an hour)';
    if (recent.some(r => now - r.at < SELF_RELOAD_MIN_GAP_MS)) return 'reloaded less than ' + (SELF_RELOAD_MIN_GAP_MS / 60000) + ' min ago';
    return null;
}

// Always resolves: { reloading: true } or { reloading: false, blocked: '<why>' }.
// force (Debug Mode button) skips the rate limit, never the sync / sign-in guards.
async function requestSelfReload(reason, force = false) {
    if (_selfReloadScheduled) return { reloading: true };
    let blocked;
    try { blocked = await selfReloadBlocker(force); }
    catch (e) { blocked = 'storage not responding: ' + (e && e.message); }
    if (_selfReloadScheduled) return { reloading: true };
    if (blocked) {
        if (blocked !== _lastSelfReloadBlock) console.warn('[Stats IDB] not reloading the background page:', blocked);
        _lastSelfReloadBlock = blocked;
        return { reloading: false, blocked };
    }
    _selfReloadScheduled = true;
    _lastSelfReloadBlock = null;
    console.warn('[Stats IDB] reloading the background page to get a fresh database connection (' + reason + ')');
    let loggedAt = 0;
    try {
        await updateSelfReloadLog(async () => {
            const got = await withStatsTimeout(storageAPI.storage.local.get(SELF_RELOAD_LOG_KEY), SELF_RELOAD_STORAGE_TIMEOUT_MS, 'reload log');
            const now = Date.now();
            const covered = new Set(_cancelledReloadAts);
            const log = (Array.isArray(got[SELF_RELOAD_LOG_KEY]) ? got[SELF_RELOAD_LOG_KEY] : [])
                .filter(r => r && now - r.at < 60 * 60 * 1000)
                .filter(r => !(r.from === BG_BOOT_ID && covered.has(r.at)));   // drop called-off ones while here
            log.push({ at: now, reason: String(reason).slice(0, 200), from: BG_BOOT_ID });
            loggedAt = now;   // before the write: a late-acknowledged write still lands, and a
                              // called-off reload must be able to find and remove it
            await withStatsTimeout(storageAPI.storage.local.set({ [SELF_RELOAD_LOG_KEY]: log }), SELF_RELOAD_STORAGE_TIMEOUT_MS, 'reload log');
            for (const at of covered) _cancelledReloadAts.delete(at);   // only what this write removed
        });
    } catch (e) {
        // The log is what enforces the rate limit on the NEXT page: without it, a database that
        // is still dead after the reload could reload again and again. Automatic reloads need it.
        if (!force) {
            _selfReloadScheduled = false;
            // The write may still land after its deadline: make sure that row won't count.
            if (loggedAt) forgetSelfReloadEntry(loggedAt);
            const blockedLog = 'could not record the reload (' + (e && e.message) + ')';
            console.warn('[Stats IDB] not reloading the background page:', blockedLog);
            return { reloading: false, blocked: blockedLog };
        }
    }
    // Let the reply that announces the reload reach the content script first. Then check again
    // INSIDE the sync-lease lock, because a sync or sign-in may have started in the meantime;
    // the lock keeps a lease from being taken between that check and the reload, and once the
    // reload is committed new syncs and sign-ins are refused until the fresh page is up.
    setTimeout(() => {
        withLeaseLock(async () => {
            let blocked;
            try { blocked = await selfReloadBlocker(true, true); }
            catch (e) { blocked = 'storage not responding: ' + (e && e.message); }
            // Re-check the in-memory guards synchronously AFTER the storage read above: a sign-in
            // or sync may have started while it was outstanding. Nothing can interleave from here
            // to location.reload().
            if (!blocked) {
                if (syncInProgress || _keepalivePorts > 0) blocked = 'Drive sync running';
                else if (_authClaims.size || _interactiveAuthActive > 0 || _authWaiter || Date.now() - _authStartedAt < 10000) blocked = 'Drive sign-in in progress';
            }
            if (blocked) {
                _selfReloadScheduled = false;
                console.warn('[Stats IDB] background page reload called off:', blocked);
                if (loggedAt) forgetSelfReloadEntry(loggedAt);   // a reload that didn't happen doesn't count
                return;
            }
            _selfReloadCommitted = true;
            closeStatsDB();
            try { location.reload(); } catch (e) {
                _selfReloadCommitted = false;
                _selfReloadScheduled = false;
                console.warn('[Stats IDB] background page reload failed:', e && e.message);
                return;
            }
            // If this page is still running after the grace period, the browser ignored the
            // reload (possible on Orion). Undo the commitment so Drive sync and sign-in work again;
            // the log entry stays, so the rate limit keeps it from being retried in a loop.
            setTimeout(() => {
                if (!_selfReloadCommitted) return;
                _selfReloadCommitted = false;
                _selfReloadScheduled = false;
                _lastSelfReloadBlock = 'the browser ignored the reload';
                console.warn('[Stats IDB] the browser did not reload the background page — continuing without it');
            }, SELF_RELOAD_GRACE_MS);
        }).catch(() => { _selfReloadScheduled = false; });
    }, 300);
    return { reloading: true };
}

// Every read-modify-write of the reload log runs one at a time, so an append and a cleanup
// can't each rewrite the log from the same stale copy and undo each other.
let _selfReloadLogChain = Promise.resolve();
function updateSelfReloadLog(fn) {
    const run = _selfReloadLogChain.then(fn, fn);
    _selfReloadLogChain = run.catch(() => {});
    return run;
}

// Removes reloads this page logged but called off (_cancelledReloadAts) from the stored log.
function forgetSelfReloadEntry(at) {
    if (at) _cancelledReloadAts.add(at);
    if (!_cancelledReloadAts.size) return;
    updateSelfReloadLog(async () => {
        if (!_cancelledReloadAts.size) return;
        const covered = new Set(_cancelledReloadAts);
        const got = await withStatsTimeout(storageAPI.storage.local.get(SELF_RELOAD_LOG_KEY), SELF_RELOAD_STORAGE_TIMEOUT_MS, 'reload log');
        const log = Array.isArray(got[SELF_RELOAD_LOG_KEY]) ? got[SELF_RELOAD_LOG_KEY] : [];
        const kept = log.filter(r => !(r && r.from === BG_BOOT_ID && covered.has(r.at)));
        if (kept.length !== log.length) {
            await withStatsTimeout(storageAPI.storage.local.set({ [SELF_RELOAD_LOG_KEY]: kept }), SELF_RELOAD_STORAGE_TIMEOUT_MS, 'reload log');
        }
        // Clear a marker only once its row is gone. A row whose write timed out may still land
        // later, so a marker with no row yet is kept (it still keeps the row out of the rate
        // limit) until it is older than the hour the rate limit looks at.
        const removed = new Set(log.filter(r => r && r.from === BG_BOOT_ID && covered.has(r.at)).map(r => r.at));
        const now = Date.now();
        for (const a of covered) if (removed.has(a) || now - a > 60 * 60 * 1000) _cancelledReloadAts.delete(a);
    }).catch(() => {});
}

// Answer for SAI_STATS_HEALTH: { db: 'ok' | 'busy' | 'dead', reloading?, blocked?, error? }.
// 'busy' = a stats op is running right now; it will find out itself (and a probe would only wait
// behind its transaction and could misreport a long merge as a dead database).
async function checkStatsDbHealth() {
    if (statsDbKnownDead()) return { db: 'dead', error: _statsDeadReason, ...(await requestSelfReload('health check: ' + _statsDeadReason)) };
    if (_statsOpsActive > 0 || _statsMigrationRunning) return { db: 'busy' };
    // The same bounded open + probe + reopen sequence a stats op uses (~37 s at worst), so a
    // connection that recovers on a retry is never declared dead by a shorter health clock.
    let db;
    try {
        db = await withStatsTimeout(getLiveStatsDB(), STATS_HEALTH_TIMEOUT_MS, 'health');
    } catch (e) {
        if (_statsOpsActive > 0 || _statsMigrationRunning) return { db: 'busy' };
        const msg = e && e.message;
        // Only the backstop fired (should not happen): don't call a reload on a guess.
        if (/stats op timed out: health/.test(msg || '')) return { db: 'unknown', error: msg };
        return { db: 'dead', error: msg, ...(await markStatsDbDead('health check: ' + msg)) };
    }
    markStatsDbLive();
    return { db: 'ok' };
}

// Say in this page's console when it was started by a self-reload, for whoever reads the logs.
storageAPI.storage.local.get(SELF_RELOAD_LOG_KEY).then(got => {
    const log = got && got[SELF_RELOAD_LOG_KEY];
    const last = Array.isArray(log) && log[log.length - 1];
    if (last && Date.now() - last.at < 60000) console.log('[Stats IDB] background page restarted itself (' + last.reason + '); boot', BG_BOOT_ID);
}).catch(() => {});

// ---- OAuth token management ----
//
// Authorization Code + PKCE flow. We obtain a long-lived refresh token once and
// then mint short-lived access tokens silently via the token broker — no tab,
// no SSO-cookie dependence — so renewals work the same on Chrome, Firefox and
// Orion/iOS. The client_secret lives only in the Worker (see TOKEN_BROKER_URL
// and spicychat/token-broker/).

// PKCE helpers
function base64UrlEncode(buffer) {
    const bytes = new Uint8Array(buffer);
    let str = '';
    for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
    return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateCodeVerifier() {
    const bytes = new Uint8Array(64);
    crypto.getRandomValues(bytes);
    return base64UrlEncode(bytes);
}

async function computeCodeChallenge(verifier) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return base64UrlEncode(digest);
}

// Build the Google authorization URL for the code flow. access_type=offline +
// prompt=consent guarantee Google returns a refresh_token (it otherwise omits it
// on repeat authorizations for a client the user has already approved).
function buildAuthUrl(redirectURL, codeChallenge, state) {
    const params = new URLSearchParams({
        client_id:             DRIVE_CLIENT_ID,
        response_type:         'code',
        redirect_uri:          redirectURL,
        scope:                 DRIVE_SCOPE,
        code_challenge:        codeChallenge,
        code_challenge_method: 'S256',
        access_type:           'offline',
        // select_account: always show Google's account chooser, so a stale
        // Google session cookie in Safari's auth sheet can't silently pin the
        // flow to a dead/wrong session (previously only clearing cookies fixed it).
        prompt:                'select_account consent',
    });
    if (state) params.set('state', state);
    return `https://accounts.google.com/o/oauth2/auth?${params}`;
}

// Persist a Google token response. Refresh responses omit refresh_token, so only
// overwrite the stored refresh token when a new one is actually present.
async function storeTokenResponse(data) {
    const expiresIn = parseInt(data.expires_in || '3600', 10);
    const toStore = {
        driveAccessToken: data.access_token,
        driveTokenExpiry: Date.now() + (expiresIn - 60) * 1000,
    };
    if (data.refresh_token) toStore.driveRefreshToken = data.refresh_token;
    await storageAPI.storage.local.set(toStore);
    return data.access_token;
}

const BROKER_TIMEOUT_MS = 20000;
function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const c = new AbortController();
    setTimeout(() => c.abort(), ms);
    return c.signal;
}

// Exchange an authorization code for tokens via the broker (which adds the secret).
async function brokerExchange(code, codeVerifier, redirectUri) {
    const res = await fetch(`${TOKEN_BROKER_URL}/exchange`, {
        method: 'POST',
        signal: timeoutSignal(BROKER_TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: codeVerifier, redirect_uri: redirectUri }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        throw new Error(`Token exchange failed: ${data.error || ('HTTP ' + res.status)}`);
    }
    return data;
}

// Mint a fresh access token from a stored refresh token via the broker. Marks
// err.invalidGrant when the refresh token is dead (revoked / expired / password
// change) so the caller knows to fall back to interactive sign-in.
async function brokerRefresh(refreshToken) {
    const res = await fetch(`${TOKEN_BROKER_URL}/refresh`, {
        method: 'POST',
        signal: timeoutSignal(BROKER_TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        const err = new Error(`Token refresh failed: ${data.error || ('HTTP ' + res.status)}`);
        // Only Google's explicit invalid_grant means the refresh token is dead. Anything else (broker
        // misconfiguration, 5xx, rate limiting, invalid_client) is not the user's sign-in failing,
        // and deleting a good refresh token for it would force a needless re-consent.
        err.invalidGrant = data.error === 'invalid_grant';
        throw err;
    }
    return data;
}

// Tab-based code flow — fallback for browsers where launchWebAuthFlow doesn't work (e.g. Orion iOS).
// Opens Google sign-in in a tab and waits for the redirect to the relay URL, then exchanges ?code=.
//
// The sign-in can take minutes (typing a password, 2FA), and on Orion the background page is often
// suspended or killed meanwhile — which used to lose the PKCE verifier and the tab listener, so the
// redirect landed on a page nobody was watching and sign-in could never finish. The pending sign-in
// (verifier, auth tab, start time) is therefore persisted in storage.local, and the tab listener is
// registered at top level (onAuthTabUpdated below), so a restarted background still completes it.
// Callers waiting in THIS page instance get their promise resolved; if the page was restarted, the
// tokens are simply stored and the SpicyChat tabs are told (SAI_DRIVE_SIGNED_IN) so the user can retry.
const PENDING_AUTH_KEY = 'drivePendingAuth';
const PENDING_AUTH_MAX_AGE_MS = 30 * 60 * 1000;
let _authWaiter = null;            // { resolve, reject } for a sign-in started by this page instance
const _authClaims = new Set();   // OAuth attempts whose redirect is being completed

function settleAuthWaiter(err, token) {
    const w = _authWaiter;
    _authWaiter = null;
    if (!w) return false;
    if (err) w.reject(err); else w.resolve(token);
    return true;
}

// The pending attempt is saved BEFORE Google opens and kept until the tokens are stored, so
// a background restart at any point leaves enough behind to finish (see resumePendingAuth)
// or to fail cleanly. The OAuth `state` ties a redirect to its attempt even if the tab id
// wasn't recorded yet.
async function onAuthTabUpdated(tabId, changeInfo, tab) {
    const url = (tab && tab.url) || changeInfo.url || '';
    if (!url.startsWith(PKCE_RELAY_URL)) return;
    let urlObj;
    try { urlObj = new URL(url); } catch (_) { return; }
    const pending = (await storageAPI.storage.local.get(PENDING_AUTH_KEY))[PENDING_AUTH_KEY];
    if (!pending || Date.now() - pending.startedAt > PENDING_AUTH_MAX_AGE_MS) return;
    const state = urlObj.searchParams.get('state');
    if (state ? state !== pending.state : pending.tabId !== tabId) return;
    // Claimed per attempt, with no await between this check and the add: the onUpdated
    // event and the tabs.get() re-check can both reach here, and a Google code can only be
    // exchanged once. A stale tab from an older attempt fails the state check above and so
    // can't block the current one.
    const claim = pending.state || ('tab:' + tabId);
    if (_authClaims.has(claim)) return;
    _authClaims.add(claim);
    try {
        await completeAuthRedirect(tabId, urlObj, pending);
    } finally {
        _authClaims.delete(claim);
    }
}

async function completeAuthRedirect(tabId, urlObj, pending) {
    try {
        const code  = urlObj.searchParams.get('code');
        const error = urlObj.searchParams.get('error');
        if (error || !code) {
            console.warn('[Sync] tabFlow: no code in redirect —', error || 'missing code');
            await storageAPI.storage.local.remove(PENDING_AUTH_KEY);
            storageAPI.tabs.remove(tabId).catch(() => {});
            settleAuthWaiter(new Error('Google sign-in was cancelled or failed.'));
            return;
        }
        if (pending.exchangeStartedAt) {
            // An earlier background instance died mid-exchange. Google codes are single-use,
            // so retrying is pointless: ask for a fresh sign-in instead of failing silently.
            await storageAPI.storage.local.remove(PENDING_AUTH_KEY);
            storageAPI.tabs.remove(tabId).catch(() => {});
            const err = new Error('Google sign-in was interrupted — please sign in again.');
            if (!settleAuthWaiter(err)) notifyAuthRequired();
            return;
        }
        await storageAPI.storage.local.set({ [PENDING_AUTH_KEY]: { ...pending, tabId, exchangeStartedAt: Date.now() } });
        console.log('[Sync] tabFlow: code obtained — exchanging via broker');
        const data  = await brokerExchange(code, pending.verifier, PKCE_RELAY_URL);
        const token = await storeTokenResponse(data);
        await storageAPI.storage.local.remove(PENDING_AUTH_KEY);
        storageAPI.tabs.remove(tabId).catch(() => {});
        console.log('[Sync] tabFlow: tokens stored', data.refresh_token ? '(got refresh token)' : '(NO refresh token!)');
        if (!settleAuthWaiter(null, token)) {
            // Started by an earlier (since restarted) background instance: nobody is waiting here.
            SAIExt.broadcastToSpicyTabs({ type: 'SAI_DRIVE_SIGNED_IN' });
        }
    } catch (e) {
        console.error('[Sync] tabFlow: code exchange failed:', e.message);
        await storageAPI.storage.local.remove(PENDING_AUTH_KEY).catch(() => {});
        storageAPI.tabs.remove(tabId).catch(() => {});
        settleAuthWaiter(e);
    }
}

// On background start: a sign-in whose redirect landed while this page was dead never fires
// onUpdated again, so look at the auth tab once and finish (or fail) it now.
async function resumePendingAuth() {
    try {
        const pending = (await storageAPI.storage.local.get(PENDING_AUTH_KEY))[PENDING_AUTH_KEY];
        if (!pending) return;
        if (Date.now() - pending.startedAt > PENDING_AUTH_MAX_AGE_MS) {
            await storageAPI.storage.local.remove(PENDING_AUTH_KEY);
            return;
        }
        let tab = typeof pending.tabId === 'number' ? await storageAPI.tabs.get(pending.tabId).catch(() => null) : null;
        if (!tab && pending.state) {
            // Killed before the tab id was saved: find the relay tab carrying this attempt's state.
            const tabs = await storageAPI.tabs.query({}).catch(() => []);
            tab = (tabs || []).find(t => {
                if (!t.url || !t.url.startsWith(PKCE_RELAY_URL)) return false;
                try { return new URL(t.url).searchParams.get('state') === pending.state; } catch (_) { return false; }
            }) || null;
        }
        if (tab && tab.url && tab.url.startsWith(PKCE_RELAY_URL)) await onAuthTabUpdated(tab.id, {}, tab);
    } catch (err) {
        console.warn('[Sync] tabFlow: resume check failed:', err && err.message);
    }
}

function onAuthTabRemoved(tabId) {
    storageAPI.storage.local.get(PENDING_AUTH_KEY).then(got => {
        const pending = got[PENDING_AUTH_KEY];
        if (!pending || pending.tabId !== tabId) return;
        console.log('[Sync] tabFlow: auth tab was closed before completing');
        storageAPI.storage.local.remove(PENDING_AUTH_KEY).catch(() => {});
        settleAuthWaiter(new Error('Google sign-in was cancelled.'));
    }).catch(() => {});
}

// Top level, so a background restarted mid-sign-in still hears the redirect.
storageAPI.tabs.onUpdated.addListener(onAuthTabUpdated);
storageAPI.tabs.onRemoved.addListener(onAuthTabRemoved);
resumePendingAuth();

async function getAccessTokenTabFlow() {
    if (_selfReloadCommitted) throw new Error('The extension is restarting — try signing in again in a moment.');
    _authStartedAt = Date.now();   // before the first await: the stats self-reload waits for us
    const codeVerifier  = generateCodeVerifier();
    const codeChallenge = await computeCodeChallenge(codeVerifier);
    const state = generateCodeVerifier().slice(0, 32);
    const authUrl = buildAuthUrl(PKCE_RELAY_URL, codeChallenge, state);
    // A newer sign-in supersedes an older one still waiting in this page.
    settleAuthWaiter(new Error('Google sign-in was restarted.'));

    // Suspend-window guard: drop any cached IDB connection BEFORE the multi-second sign-in tab,
    // during which Orion can OS-suspend the background page, so nothing comes back a zombie.
    try { closeStatsDB(); } catch (_) {}

    const waiter = new Promise((resolve, reject) => { _authWaiter = { resolve, reject }; });
    // Saved before Google opens, so a redirect that beats tabs.create() still finds its verifier.
    const attempt = { verifier: codeVerifier, state, tabId: null, startedAt: Date.now() };
    await storageAPI.storage.local.set({ [PENDING_AUTH_KEY]: attempt });
    console.log('[Sync] tabFlow: opening Google sign-in tab — redirect URI:', PKCE_RELAY_URL);
    let tab;
    try {
        tab = await storageAPI.tabs.create({ url: authUrl });
    } catch (err) {
        console.error('[Sync] tabFlow: failed to create auth tab:', err.message);
        await storageAPI.storage.local.remove(PENDING_AUTH_KEY).catch(() => {});
        settleAuthWaiter(err);
        return waiter;
    }
    console.log('[Sync] tabFlow: auth tab created, id:', tab.id);
    // Record the tab id unless the redirect already completed (or replaced) this attempt.
    const now = (await storageAPI.storage.local.get(PENDING_AUTH_KEY))[PENDING_AUTH_KEY];
    if (now && now.state === state && now.tabId == null) {
        await storageAPI.storage.local.set({ [PENDING_AUTH_KEY]: { ...now, tabId: tab.id } });
    }
    // The redirect may have arrived before the tab id was saved (very fast SSO): re-check.
    try {
        const cur = await storageAPI.tabs.get(tab.id);
        if (cur && cur.url && cur.url.startsWith(PKCE_RELAY_URL)) onAuthTabUpdated(tab.id, {}, cur);
    } catch (_) {}
    return waiter;
}

async function getAccessToken(interactive) {
    const stored = await storageAPI.storage.local.get(['driveAccessToken', 'driveTokenExpiry', 'driveRefreshToken']);

    // 1) Valid cached access token (60s buffer before expiry).
    if (stored.driveAccessToken && stored.driveTokenExpiry && Date.now() < stored.driveTokenExpiry) {
        console.log('[Sync] getAccessToken: using cached token (expires in', Math.round((stored.driveTokenExpiry - Date.now()) / 1000), 's)');
        return stored.driveAccessToken;
    }

    // 2) Silent renewal via refresh token — no UI, works on every browser incl. Orion/iOS.
    if (stored.driveRefreshToken) {
        try {
            console.log('[Sync] getAccessToken: refreshing access token via broker');
            const data = await brokerRefresh(stored.driveRefreshToken);
            console.log('[Sync] getAccessToken: refreshed access token silently');
            return await storeTokenResponse(data);
        } catch (err) {
            console.warn('[Sync] getAccessToken: refresh failed —', err.message);
            if (err.invalidGrant) {
                // Refresh token is dead (revoked / 7-day testing expiry / password change).
                // Drop it so we re-run interactive consent below / on the next interactive call.
                await storageAPI.storage.local.remove(['driveRefreshToken', 'driveAccessToken', 'driveTokenExpiry']);
            } else if (!interactive) {
                // Transient broker/network error on a silent call — don't force a prompt.
                return null;
            }
            // else: fall through to interactive sign-in
        }
    }

    if (!interactive) {
        console.log('[Sync] getAccessToken: no valid token and not interactive — returning null');
        return null;
    }

    // 3) Interactive Authorization Code + PKCE sign-in (first run or after revocation).
    //    Counted while in flight, so the stats self-reload (requestSelfReload) never interrupts it.
    if (_selfReloadCommitted) throw new Error('The extension is restarting — try signing in again in a moment.');
    _interactiveAuthActive++;
    try {
        const identity = storageAPI.identity;
        if (!identity || typeof identity.launchWebAuthFlow !== 'function' || typeof identity.getRedirectURL !== 'function') {
            console.log('[Sync] getAccessToken: identity API unavailable — using the tab-based code flow');
            return await getAccessTokenTabFlow();
        }
        let redirectURL;
        try { redirectURL = identity.getRedirectURL(); }
        catch (err) {
            console.log('[Sync] getAccessToken: getRedirectURL threw — using the tab-based code flow:', err.message);
            return await getAccessTokenTabFlow();
        }
        const codeVerifier  = generateCodeVerifier();
        const codeChallenge = await computeCodeChallenge(codeVerifier);

        let responseURL;
        try {
            console.log('[Sync] getAccessToken: launching launchWebAuthFlow (code flow)');
            responseURL = await storageAPI.identity.launchWebAuthFlow({
                url: buildAuthUrl(redirectURL, codeChallenge),
                interactive: true
            });
            console.log('[Sync] getAccessToken: launchWebAuthFlow returned a response URL');
        } catch (err) {
            console.log('[Sync] getAccessToken: launchWebAuthFlow threw:', err.message);
            console.log('[Sync] getAccessToken: falling back to tab-based code flow');
            return await getAccessTokenTabFlow();
        }

        const code = new URL(responseURL).searchParams.get('code');
        if (!code) throw new Error('No authorization code in OAuth response.');
        console.log('[Sync] getAccessToken: code obtained — exchanging via broker');
        const data = await brokerExchange(code, codeVerifier, redirectURL);
        console.log('[Sync] getAccessToken: tokens stored', data.refresh_token ? '(got refresh token)' : '(NO refresh token!)');
        return await storeTokenResponse(data);
    } finally {
        _interactiveAuthActive--;
    }
}

// ---- Drive file operations ----

// Sentinel thrown when Drive returns 401 so runDriveSync can retry with fresh auth
const AUTH_EXPIRED = 'DRIVE_AUTH_EXPIRED';

// Prevent concurrent syncs (auto-sync firing while a manual sync is in progress, or vice versa)
let syncInProgress = false;

// MV2 builds (Firefox, Orion on iOS) run Drive sync from the content script (see
// runForegroundDriveSync in content.js) and use the background only for short, repeatable steps.
// On Orion the OS suspends or kills the background page mid-operation, and background fetch() of
// a large body has been seen to freeze its event loop, so a long background-orchestrated sync was
// the fragile part. MV3 (Chrome service worker) keeps the background-orchestrated _doSync path.
const IS_MV2 = storageAPI.runtime.getManifest().manifest_version === 2;

// Bracket a background-only IndexedDB merge with a content-script heartbeat. On Orion/iOS the
// background page is OS-suspended during a message-silent compute window (the merge), freezing its
// event loop AND its watchdog timers — only an INCOMING message from the always-alive foreground
// content script wakes it (a manual page refresh is what used to rescue it). We ask a content tab to
// ping us for the duration, so the merge runs to completion for EVERY path — manual sync, auto-sync,
// restore, import — not just the manual UI path. Best-effort: if no tab answers BEGIN we proceed
// anyway (statsOp's retry remains the backstop); END is always sent (finally) so the tab stops.
async function runWithMergeHeartbeat(tabId, fn) {
    let begun = false;
    if (tabId != null) {
        try { await storageAPI.tabs.sendMessage(tabId, { type: 'SAI_MERGE_HEARTBEAT_BEGIN' }); begun = true; } catch (_) {}
    }
    try {
        return await fn();
    } finally {
        if (begun) {
            try { await storageAPI.tabs.sendMessage(tabId, { type: 'SAI_MERGE_HEARTBEAT_END' }); } catch (_) {}
        }
    }
}

function friendlyError(err) {
    const msg = (err && err.message) ? err.message : String(err);
    if (msg.includes('timed out') || msg.includes('timeout'))
        return 'Sync timed out — please check your connection and try again.';
    if (msg.includes('XHR network error') || msg.includes('network error'))
        return 'Network error — please check your connection and try again.';
    if (msg === AUTH_EXPIRED || msg.includes('auth expired') || msg.includes('Auth expired'))
        return 'Your Google sign-in has expired — please sync again to re-authenticate.';
    if (msg.includes('cancelled') || msg.includes('canceled'))
        return 'Google sign-in was cancelled.';
    if (msg.includes('already in progress') || msg.includes('already running'))
        return 'A sync is already running — please wait a moment and try again.';
    if (msg.includes('401') || msg.includes('403') || msg.includes('access denied'))
        return 'Google Drive access was denied — please sign in again.';
    if (msg.includes('quota') || msg.includes('rate limit') || msg.includes('429'))
        return 'Google Drive is temporarily unavailable (rate limit) — please try again in a minute.';
    if (msg.includes('Drive read failed') || msg.includes('Drive update failed') || msg.includes('Drive create failed'))
        return `Google Drive error — please try again. (${msg})`;
    return msg;
}

async function clearCachedToken() {
    await storageAPI.storage.local.remove(['driveAccessToken', 'driveTokenExpiry', 'driveBackupFolderId']);
}

// Best-effort revoke at Google so Disconnect really severs the grant (otherwise
// Google keeps the old consent around and the next sign-in can reuse it).
async function revokeDriveTokens() {
    const { driveRefreshToken, driveAccessToken } =
        await storageAPI.storage.local.get(['driveRefreshToken', 'driveAccessToken']);
    const tok = driveRefreshToken || driveAccessToken; // revoking the refresh token kills both
    if (!tok) return;
    try {
        await fetch('https://oauth2.googleapis.com/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: tok }),
        });
        console.log('[Sync] revokeDriveTokens: revoke request sent');
    } catch (err) {
        console.warn('[Sync] revokeDriveTokens: revoke failed (ignored) —', err.message);
    }
}

// Non-interactive health check used by the Data tab to detect a dead sign-in
// BEFORE the user hits Sync. Returns:
//   { state: 'none' }                 — never connected / disconnected
//   { state: 'ok', email }            — token works against Drive
//   { state: 'expired', reason }      — had tokens, but none work silently
//   { state: 'unknown', reason }      — network/broker trouble; don't alarm the user
async function checkDriveAuthStatus() {
    const stored = await storageAPI.storage.local.get(['driveAccessToken', 'driveRefreshToken', 'driveFileId', 'driveLastSync']);
    const hadConnection = !!(stored.driveAccessToken || stored.driveRefreshToken || stored.driveFileId || stored.driveLastSync);
    if (!hadConnection) return { state: 'none' };

    const probe = async (token) => {
        const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
            { headers: { Authorization: `Bearer ${token}` } });
        if (res.status === 401) return { auth: false };
        if (!res.ok) return { auth: null, status: res.status };
        const data = await res.json().catch(() => ({}));
        return { auth: true, email: data.user && data.user.emailAddress };
    };

    // getAccessToken(false) returns null both for a dead refresh token (which it
    // deletes) and for a transient broker/network error (which leaves it in place).
    const noTokenState = async (reason) => {
        const { driveRefreshToken } = await storageAPI.storage.local.get('driveRefreshToken');
        return driveRefreshToken ? { state: 'unknown', reason: 'refresh temporarily failed' }
                                 : { state: 'expired', reason };
    };

    try {
        let token = await getAccessToken(false);
        if (!token) return await noTokenState('no usable token');
        let r = await probe(token);
        if (r.auth === false) {
            // Cached access token was rejected (revoked early, or Google's
            // clock disagrees). Drop it and try one silent refresh.
            await clearCachedToken();
            token = await getAccessToken(false);
            if (!token) return await noTokenState('refresh failed');
            r = await probe(token);
        }
        if (r.auth === true)  return { state: 'ok', email: r.email || null };
        if (r.auth === false) return { state: 'expired', reason: 'token rejected by Drive' };
        return { state: 'unknown', reason: `Drive HTTP ${r.status}` };
    } catch (err) {
        return { state: 'unknown', reason: err.message };
    }
}

async function findDriveFile(token, folderId) {
    console.log('[Sync] findDriveFile: checking cached file ID');
    const cached = await storageAPI.storage.local.get('driveFileId');
    if (cached.driveFileId) {
        console.log('[Sync] findDriveFile: cached ID found, verifying it still exists:', cached.driveFileId);
        const check = await fetch(
            `https://www.googleapis.com/drive/v3/files/${cached.driveFileId}?fields=id,parents`,
            { headers: { Authorization: `Bearer ${token}` } }
        );
        if (check.ok) {
            const info = await check.json();
            // Migrate file into toolkit folder if it lives elsewhere
            if (folderId && !(info.parents || []).includes(folderId)) {
                console.log('[Sync] findDriveFile: file not in toolkit folder — migrating');
                const currentParents = (info.parents || []).join(',');
                await fetch(
                    `https://www.googleapis.com/drive/v3/files/${cached.driveFileId}?addParents=${folderId}${currentParents ? `&removeParents=${currentParents}` : ''}`,
                    { method: 'PATCH', headers: { Authorization: `Bearer ${token}` } }
                ).catch(() => {});
                console.log('[Sync] findDriveFile: migration complete');
            }
            console.log('[Sync] findDriveFile: resolved via cache →', cached.driveFileId);
            return cached.driveFileId;
        }
        console.log('[Sync] findDriveFile: cached ID no longer valid (HTTP', check.status, ') — clearing cache');
        await storageAPI.storage.local.remove('driveFileId');
    }

    // Search within toolkit folder
    console.log('[Sync] findDriveFile: searching within toolkit folder');
    const q = encodeURIComponent(`name='${DRIVE_FILE_NAME}' and '${folderId}' in parents and trashed=false`);
    const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`,
        { headers: { Authorization: `Bearer ${token}` } }
    );
    if (res.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (!res.ok) throw new Error(`Drive search failed: ${res.status}`);
    const data = await res.json();
    if (data.files && data.files.length > 0) {
        const fileId = data.files[0].id;
        console.log('[Sync] findDriveFile: found in toolkit folder →', fileId);
        await storageAPI.storage.local.set({ driveFileId: fileId });
        return fileId;
    }

    // Fallback: search anywhere (catches files created before folder consolidation)
    console.log('[Sync] findDriveFile: not found in folder — running global search');
    const q2 = encodeURIComponent(`name='${DRIVE_FILE_NAME}' and trashed=false`);
    const res2 = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q2}&fields=files(id,parents)&pageSize=1`,
        { headers: { Authorization: `Bearer ${token}` } }
    );
    if (res2.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (!res2.ok) throw new Error(`Drive search failed: ${res2.status}`);
    const data2 = await res2.json();
    if (data2.files && data2.files.length > 0) {
        const fileId = data2.files[0].id;
        console.log('[Sync] findDriveFile: found via global search →', fileId, '— migrating to toolkit folder');
        const currentParents = (data2.files[0].parents || []).join(',');
        // Move into toolkit folder
        await fetch(
            `https://www.googleapis.com/drive/v3/files/${fileId}?addParents=${folderId}${currentParents ? `&removeParents=${currentParents}` : ''}`,
            { method: 'PATCH', headers: { Authorization: `Bearer ${token}` } }
        ).catch(() => {});
        await storageAPI.storage.local.set({ driveFileId: fileId });
        return fileId;
    }

    console.log('[Sync] findDriveFile: no existing sync file found — will create on first write');
    return null;
}

// MV3 only (see IS_MV2): a single fetch in the service worker.
async function readDriveFile(token, fileId, tabId) {
    const t0 = Date.now();
    const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
    console.log('[Sync] readDriveFile: single fetch download of', fileId);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (!res.ok) throw new Error(`Drive read failed: ${res.status}`);
    const text = await res.text();
    const parsed = JSON.parse(text);
    const bytes = text.length;

    const durationMs = Date.now() - t0;
    const format    = parsed._format || 'v1 (legacy)';
    const statsKeys = parsed.stats ? Object.keys(parsed.stats).length : 0;
    const sizeMB    = (bytes / 1048576).toFixed(2);
    const speedMBs  = durationMs > 0 ? (bytes / 1048576 / (durationMs / 1000)).toFixed(2) : '—';
    console.log(`[Sync] readDriveFile: complete — ~${sizeMB} MB in ${durationMs} ms (~${speedMBs} MB/s) | format: ${format} | bot-count: ${statsKeys}`);
    sendSyncProgress(tabId, 'Downloading from Drive…', 3, 5, `~${sizeMB} MB @ ~${speedMBs} MB/s`);
    return { data: parsed, bytes, durationMs };
}

// MV3 only (see IS_MV2).
async function writeDriveFile(token, fileId, data, folderId, tabId) {
    // Chrome MV3: fetch with a body works fine in service workers
    const body = JSON.stringify(data);
    const sizeKB = (body.length / 1024).toFixed(1);
    console.log('[Sync] writeDriveFile: payload', sizeKB, 'KB — fetch —', fileId ? 'updating ' + fileId : 'creating new file in folder ' + folderId);

    if (fileId) {
        console.log('[Sync] writeDriveFile: sending PATCH request…');
        const t0 = Date.now();
        const res = await fetch(
            `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`,
            { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body }
        );
        const durationMs = Date.now() - t0;
        console.log('[Sync] writeDriveFile: PATCH response HTTP', res.status, 'in', durationMs, 'ms');
        if (res.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
        if (!res.ok) throw new Error(`Drive update failed: ${res.status}`);
        return fileId;
    }

    // Create new file via multipart upload
    const boundary = 'sai_toolkit_drive_boundary';
    const metaObj = { name: DRIVE_FILE_NAME, mimeType: 'application/json' };
    if (folderId) metaObj.parents = [folderId];
    const multipart = [
        `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '',
        JSON.stringify(metaObj),
        `--${boundary}`, 'Content-Type: application/json', '',
        body,
        `--${boundary}--`
    ].join('\r\n');

    console.log('[Sync] writeDriveFile: sending POST (create) request…');
    const t0create = Date.now();
    const res = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
        { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart }
    );
    const durationMs = Date.now() - t0create;
    console.log('[Sync] writeDriveFile: POST response HTTP', res.status, 'in', durationMs, 'ms');
    if (res.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (!res.ok) throw new Error(`Drive create failed: ${res.status}`);
    const created = await res.json();
    await storageAPI.storage.local.set({ driveFileId: created.id });
    console.log('[Sync] writeDriveFile: created new file →', created.id);
    return created.id;
}

// ---- Drive backup folder and backup files ----

async function getOrCreateToolkitFolder(token) {
    const cached = await storageAPI.storage.local.get('driveBackupFolderId');
    if (cached.driveBackupFolderId) {
        console.log('[Sync] getOrCreateToolkitFolder: verifying cached folder ID', cached.driveBackupFolderId);
        const check = await fetch(
            `https://www.googleapis.com/drive/v3/files/${cached.driveBackupFolderId}?fields=id`,
            { headers: { Authorization: `Bearer ${token}` } }
        );
        if (check.ok) {
            console.log('[Sync] getOrCreateToolkitFolder: folder OK →', cached.driveBackupFolderId);
            return cached.driveBackupFolderId;
        }
        console.log('[Sync] getOrCreateToolkitFolder: cached folder not found (HTTP', check.status, ') — searching');
        await storageAPI.storage.local.remove('driveBackupFolderId');
    }

    const q = encodeURIComponent(`name='${BACKUP_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`,
        { headers: { Authorization: `Bearer ${token}` } }
    );
    if (res.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (!res.ok) throw new Error(`Drive folder search failed: ${res.status}`);
    const data = await res.json();
    if (data.files && data.files.length > 0) {
        console.log('[Sync] getOrCreateToolkitFolder: found existing folder →', data.files[0].id);
        await storageAPI.storage.local.set({ driveBackupFolderId: data.files[0].id });
        return data.files[0].id;
    }

    console.log('[Sync] getOrCreateToolkitFolder: folder not found — creating "' + BACKUP_FOLDER_NAME + '"');
    const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: BACKUP_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' })
    });
    if (createRes.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (!createRes.ok) throw new Error(`Drive folder create failed: ${createRes.status}`);
    const folder = await createRes.json();
    await storageAPI.storage.local.set({ driveBackupFolderId: folder.id });
    console.log('[Sync] getOrCreateToolkitFolder: created new folder →', folder.id);
    return folder.id;
}

async function listDriveBackups(token) {
    const folderId = await getOrCreateToolkitFolder(token);
    const q = encodeURIComponent(`'${folderId}' in parents and name contains '${BACKUP_FILE_PREFIX}' and trashed=false`);
    const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,createdTime)&orderBy=name+desc&pageSize=100`,
        { headers: { Authorization: `Bearer ${token}` } }
    );
    if (res.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (!res.ok) throw new Error(`Drive backup list failed: ${res.status}`);
    const listed = await res.json();
    return { backups: listed.files || [], folderId };
}

function makeBackupFileName() {
    const ts = new Date().toISOString().replace(/:/g, '-').replace(/\..+$/, '');
    return `${BACKUP_FILE_PREFIX}${ts}.json`;
}

async function deleteDriveBackup(token, fileId) {
    const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }
    );
    if (res.status === 401) { await clearCachedToken(); throw new Error(AUTH_EXPIRED); }
    if (res.status !== 204 && !res.ok) throw new Error(`Drive backup delete failed: ${res.status}`);
}

// ---- Sync progress reporting ----

function sendSyncProgress(tabId, step, stepNum, totalSteps, detail = '') {
    const message = { type: 'SAI_SYNC_PROGRESS', step, stepNum, totalSteps, detail };
    console.log(`[Sync] Progress [${stepNum}/${totalSteps}]: ${step}${detail ? ' — ' + detail : ''}`);
    if (tabId != null) SAIExt.sendTab(tabId, message).catch(() => {});
    else SAIExt.broadcastToSpicyTabs(message);
}

// Settings + Style sections of the Drive file, shared by the MV3 _doSync and the MV2
// foreground sync (SAI_DRIVE_MERGE_PREFS). A synced section merges remote under local (local
// changes win), writes back only keys this version still uses, and goes into the new file; an
// unsynced section is preserved from the remote file as-is. Returns { settings?, style? }.
async function mergePrefSections(remoteSettings, remoteStyle, syncSettings, syncStyle) {
    const out = {};
    const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    if (syncSettings) {
        // Both sides are checked BEFORE merging: an invalid local value (saved by an older version)
        // must not shadow a valid synced one, and an invalid remote value must not be written.
        const localCheck = SAISettings.sanitize(await storageAPI.storage.local.get(SETTINGS_SYNC_KEYS), SETTINGS_SYNC_KEYS);
        if (localCheck.rejected.length) console.warn('[Sync] ignored invalid local settings:', localCheck.rejected);
        const localSettings = localCheck.values;
        const rawRemote = isObj(remoteSettings) ? remoteSettings : {};
        // Remote values are checked like an imported backup; a bad one is dropped (the local or
        // default value stays) instead of being written into storage.
        const remote = SAISettings.sanitize(rawRemote, SETTINGS_SYNC_KEYS);
        if (remote.rejected.length) console.warn('[Sync] ignored invalid remote settings:', remote.rejected);
        // Only keys this version still uses are written back — a remote file from an older
        // version can carry settings for removed features (Classic Layout, WYSIWYG, ...).
        const toApply = SAISettings.sanitize({ ...remote.values, ...localSettings }, SETTINGS_SYNC_KEYS).values;
        // The file keeps keys this version doesn't know (an older or newer version may use
        // them); known keys get the merged, checked value.
        const merged = { ...rawRemote, ...toApply };
        console.log('[Sync] settings merge — local keys:', Object.keys(localSettings).length,
            '| remote keys:', Object.keys(rawRemote).length, '| merged keys:', Object.keys(merged).length);
        out.settings = merged;
        if (Object.keys(toApply).length > 0) await storageAPI.storage.local.set(toApply);
    } else if (isObj(remoteSettings)) {
        out.settings = remoteSettings;
    }
    if (syncStyle) {
        // Each side checked first (see settings above): a malformed local style must not win as
        // an "empty" style over a good synced one. Only current style keys are written, which
        // also drops retired Custom Style data an older version left in the Drive file.
        const localStyle = SAISettings.sanitize(await storageAPI.storage.local.get(STYLE_SYNC_KEYS), STYLE_SYNC_KEYS).values;
        const base = SAISettings.sanitize(isObj(remoteStyle) ? remoteStyle : {}, STYLE_SYNC_KEYS).values;
        const toApply = { ...base, ...localStyle };
        console.log('[Sync] style merge — local keys:', Object.keys(localStyle).length,
            '| remote keys:', Object.keys(base).length, '| merged keys:', Object.keys(toApply).length);
        out.style = toApply;
        if (Object.keys(toApply).length > 0) await storageAPI.storage.local.set(toApply);
    } else if (isObj(remoteStyle)) {
        out.style = remoteStyle;
    }
    return out;
}

// ---- Main sync orchestrator ----

async function _doSync(interactive, syncOptions, tabId) {
    const { syncStats = true, syncSettings = false, syncStyle = false } = syncOptions || {};
    console.log('[Sync] _doSync start — syncStats:', syncStats, 'syncSettings:', syncSettings, 'syncStyle:', syncStyle, 'tabId:', tabId);

    sendSyncProgress(tabId, 'Authenticating with Google…', 1, 5);
    const token = await getAccessToken(interactive);
    if (!token) {
        console.log('[Sync] _doSync: no token — auth silent fail');
        return { success: false, error: 'auth_silent_fail' };
    }
    console.log('[Sync] _doSync: token obtained');

    sendSyncProgress(tabId, 'Locating Drive folder…', 2, 5);
    const folderId = await getOrCreateToolkitFolder(token);
    console.log('[Sync] _doSync: toolkit folder resolved →', folderId);

    sendSyncProgress(tabId, 'Finding sync file…', 3, 5);
    const fileId = await findDriveFile(token, folderId);
    console.log('[Sync] _doSync: sync file resolved →', fileId || '(none — first sync)');

    // Read remote file once
    let remote = null;
    if (fileId) {
        sendSyncProgress(tabId, 'Downloading from Drive…', 3, 5);
        const { data, bytes, durationMs } = await readDriveFile(token, fileId, tabId);
        remote = data;
        const sizeMB   = (bytes / 1048576).toFixed(2);
        const speedMBs = durationMs > 0 ? (bytes / 1048576 / (durationMs / 1000)).toFixed(2) : '—';
        sendSyncProgress(tabId, 'Downloading from Drive…', 3, 5, `~${sizeMB} MB @ ~${speedMBs} MB/s`);
    } else {
        console.log('[Sync] _doSync: no existing remote file — this is the first upload (create)');
    }
    const isV2 = remote && remote._format === 'v2';
    if (remote) {
        const remoteStatsBotCount = remote.stats ? Object.keys(remote.stats).length : (isV2 ? 0 : Object.keys(remote).filter(k => k !== '_format').length);
        console.log('[Sync] _doSync: remote file format:', remote._format || 'v1 (legacy)',
            '| stats bots:', remoteStatsBotCount,
            '| has settings:', !!(remote.settings),
            '| has style:', !!(remote.style));
    }

    // Build new file — always v2 format
    const newFile = { _format: 'v2' };

    sendSyncProgress(tabId, 'Merging data…', 4, 5);

    // ---- Stats ----
    if (syncStats) {
        // Old-format file: entire file was the raw stats object
        const remoteStats = isV2 ? (remote ? remote.stats || {} : {}) : (remote || {});
        const remoteBots = Object.keys(remoteStats).length;
        // Merge remote into the local IndexedDB store (per-message, collapsing the conversation
        // level; mergeMessageEntry semantics never clobber a richer entry) and assemble the upload
        // snapshot — with ONE invisible retry on a fresh connection. On Orion the page can be
        // OS-suspended mid-merge AFTER the connection probe already passed, leaving a transaction
        // that never fires; statsOp then times out. Rather than failing the whole sync and making
        // the user re-tap, drop the stale handle and retry once. Safe because idbBulkMergeNested is
        // idempotent (writes only changed records — near-zero the second time); the AUTH_EXPIRED
        // retry path in runDriveSync is unchanged.
        // Held awake by a content-script heartbeat for the whole merge window (see
        // runWithMergeHeartbeat) — this is what makes auto-sync/restore work, not just the manual path.
        const merged = await runWithMergeHeartbeat(tabId, async () => {
            let m = null;
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    if (fileId) {
                        const tMerge = Date.now();
                        const written = await statsOp((db, ctx) => idbBulkMergeNested(db, remoteStats, ctx));
                        console.log('[Sync] _doSync: merged remote stats into IDB in', Date.now() - tMerge,
                            'ms — remote bots:', remoteBots, '| records upserted:', written);
                    }
                    // Assemble the (pruned) nested wire format from the DB for upload. The store is the
                    // source of truth; we no longer keep an 11 MB JSON blob in storage.local.
                    const tExport = Date.now();
                    m = await statsOp(db => idbExportNested(db));
                    console.log('[Sync] _doSync: assembled stats from IDB in', Date.now() - tExport, 'ms');
                    break;
                } catch (e) {
                    if (attempt >= 2) throw e;
                    console.warn('[Sync] _doSync: stats merge failed — retrying once on a fresh connection:', e && e.message);
                    closeStatsDB();
                    await statsDelay(500);
                }
            }
            return m;
        });
        const mergedBots = Object.keys(merged).length;
        const mergedMsgs = Object.values(merged).reduce((b, chats) =>
            b + Object.values(chats).reduce((c, msgs) => c + Object.keys(msgs).length, 0), 0);
        console.log('[Sync] _doSync: stats snapshot —', mergedBots, 'bots |', mergedMsgs, 'messages total');
        newFile.stats = merged;
    } else {
        // Preserve whatever stats already exist in Drive
        if (isV2 && remote && remote.stats) { newFile.stats = remote.stats; console.log('[Sync] _doSync: stats not synced — preserving remote stats'); }
        else if (!isV2 && remote)           { newFile.stats = remote; console.log('[Sync] _doSync: stats not synced — migrating v1 remote to v2 format'); }
        else                                { console.log('[Sync] _doSync: stats not synced and no remote stats to preserve'); }
    }

    // ---- Settings + Style ----
    Object.assign(newFile, await mergePrefSections(
        isV2 && remote ? remote.settings : null,
        isV2 && remote ? remote.style : null,
        syncSettings, syncStyle));

    console.log('[Sync] _doSync: sections:', Object.keys(newFile).filter(k => k !== '_format').join(', ') || 'none');
    sendSyncProgress(tabId, 'Uploading to Drive…', 5, 5);
    const newFileId = await writeDriveFile(token, fileId, newFile, folderId, tabId);
    await storageAPI.storage.local.set({ driveLastSync: Date.now() });
    console.log('[Sync] _doSync: complete — fileId:', newFileId);

    return { success: true, fileId: newFileId, syncedSettings: syncSettings || syncStyle };
}

function driveConfigError() {
    if (!DRIVE_CLIENT_ID || DRIVE_CLIENT_ID.startsWith('YOUR_')) {
        return 'Google Drive sync is not configured. Please contact support.';
    }
    if (!TOKEN_BROKER_URL || TOKEN_BROKER_URL.includes('YOUR-SUBDOMAIN')) {
        return 'Google Drive sync is not configured (token broker URL not set). Please contact support.';
    }
    // No identity check here: a stored refresh token works without it, and interactive sign-in
    // falls back to the tab flow when launchWebAuthFlow is missing (getAccessToken).
    return null;
}

// Pick the SpicyChat tab to work through: the preferred one if given, else an ACTIVE one (its
// content script is running; a backgrounded tab on iOS is frozen), else any. null if none open.
async function findSpicyChatTab(preferredTabId) {
    if (preferredTabId != null) return preferredTabId;
    try {
        const tabs = await SAIExt.spicyTabs();
        const list = tabs || [];
        const live = list.find(t => t.active) || list[0];
        return live ? live.id : null;
    } catch (_) {
        return null;
    }
}

const NO_SPICYCHAT_TAB_MSG = 'Open spicychat.ai in a tab first — on this browser, Drive sync runs through the SpicyChat page.';

// MV2: hand the whole sync to a SpicyChat tab's foreground runner and relay its result.
async function forwardSyncToTab(tabId, interactive, syncOptions, auto) {
    const target = await findSpicyChatTab(tabId);
    if (target == null) return { success: false, error: NO_SPICYCHAT_TAB_MSG, noTab: true };
    try {
        const res = await storageAPI.tabs.sendMessage(target, {
            type: 'SAI_DRIVE_RUN_SYNC', interactive: !!interactive, auto: !!auto, ...(syncOptions || {})
        });
        return res || { success: false, tabUnreachable: true, error: 'The SpicyChat tab did not answer — reload it and try again.' };
    } catch (err) {
        return { success: false, tabUnreachable: true, error: 'Could not reach the SpicyChat tab (' + err.message + ') — reload it and try again.' };
    }
}

async function runDriveSync(interactive, syncOptions, tabId) {
    const cfgErr = driveConfigError();
    if (cfgErr) return { success: false, error: cfgErr };
    if (IS_MV2) return forwardSyncToTab(tabId, interactive, syncOptions, false);
    if (syncInProgress) {
        console.warn('[Sync] runDriveSync: already in progress, skipping', interactive ? '(manual)' : '(auto)');
        return { success: false, alreadyRunning: true, error: 'Sync already in progress — please wait…' };
    }

    syncInProgress = true;
    console.log('[Sync] runDriveSync: lock acquired', interactive ? '(manual)' : '(auto)');
    try {
        try {
            return await _doSync(interactive, syncOptions, tabId);
        } catch (err) {
            if (err.message === AUTH_EXPIRED) {
                // Drive rejected the cached token (the 401 path already cleared it). Retry with the
                // SAME interactivity: a silent auto-sync must refresh silently, never pop a consent
                // screen the user didn't ask for.
                console.warn('[Sync] Token expired/revoked, retrying', interactive ? 'with sign-in' : 'silently');
                return await _doSync(interactive, syncOptions, tabId);
            }
            throw err;
        }
    } catch (err) {
        const msg = friendlyError(err);
        console.error('[Sync] runDriveSync: failed —', err.message, '→ user message:', msg);
        return { success: false, error: msg };
    } finally {
        syncInProgress = false;
        console.log('[Sync] runDriveSync: lock released');
    }
}

// ---- MV2 foreground-sync steps (called by content.js runForegroundDriveSync) ----
// Cross-tab / cross-restart lock: a lease in storage.local, because the background page (and its
// in-memory state) can be killed between steps on Orion. A lease left by a tab that was closed
// mid-sync simply expires. Acquisition is serialized in-page so two tabs can't both win.
const SYNC_LEASE_KEY = 'driveSyncLease';
const SYNC_LEASE_MS  = 15 * 60 * 1000;
let _leaseChain = Promise.resolve();
function withLeaseLock(fn) {
    const run = _leaseChain.catch(() => {}).then(fn);
    _leaseChain = run.catch(() => {});
    return run;
}
function acquireSyncLease(leaseId) {
    return withLeaseLock(async () => {
        if (_selfReloadCommitted) return false;   // the page is reloading (stats self-heal)
        const cur = (await storageAPI.storage.local.get(SYNC_LEASE_KEY))[SYNC_LEASE_KEY];
        if (cur && cur.id !== leaseId && cur.until > Date.now()) return false;
        await storageAPI.storage.local.set({ [SYNC_LEASE_KEY]: { id: leaseId, until: Date.now() + SYNC_LEASE_MS } });
        return true;
    });
}
function releaseSyncLease(leaseId) {
    return withLeaseLock(async () => {
        const cur = (await storageAPI.storage.local.get(SYNC_LEASE_KEY))[SYNC_LEASE_KEY];
        if (cur && cur.id === leaseId) await storageAPI.storage.local.remove(SYNC_LEASE_KEY);
    });
}
// Extend a lease we still own. One that expired is still ours while nobody replaced it;
// a removed lease (Disconnect, Clear All Data) or another tab's lease means we lost it.
function renewSyncLease(leaseId) {
    return withLeaseLock(async () => {
        const cur = (await storageAPI.storage.local.get(SYNC_LEASE_KEY))[SYNC_LEASE_KEY];
        if (!cur || cur.id !== leaseId) return false;
        await storageAPI.storage.local.set({ [SYNC_LEASE_KEY]: { id: leaseId, until: Date.now() + SYNC_LEASE_MS } });
        return true;
    });
}
async function holdsSyncLease(leaseId) {
    const cur = (await storageAPI.storage.local.get(SYNC_LEASE_KEY))[SYNC_LEASE_KEY];
    return !!(cur && cur.id === leaseId && cur.until > Date.now());
}

// True when silent auth failed because the sign-in is really gone (no refresh token left), as
// opposed to a transient broker/network failure (getAccessToken(false) keeps the refresh token).
async function signInIsGone() {
    const { driveRefreshToken } = await storageAPI.storage.local.get('driveRefreshToken');
    return !driveRefreshToken;
}

// Step 1: lock, token, folder, file. Retries once interactively on a 401 when allowed.
async function foregroundSyncBegin(message) {
    const cfgErr = driveConfigError();
    if (cfgErr) return { success: false, error: cfgErr };
    const { leaseId, interactive, auto } = message;
    if (typeof leaseId !== 'string' || !leaseId) return { success: false, error: 'bad lease id' };
    if (!(await acquireSyncLease(leaseId))) {
        return { success: false, alreadyRunning: true, error: 'Sync already in progress — please wait…' };
    }
    try {
        const resolveTarget = async (allowInteractive) => {
            const token = await getAccessToken(allowInteractive);
            if (!token) return null;
            const folderId = await getOrCreateToolkitFolder(token);
            const fileId = await findDriveFile(token, folderId);
            return { token, folderId, fileId };
        };
        let target;
        try {
            target = await resolveTarget(!!interactive);
        } catch (err) {
            if (err.message !== AUTH_EXPIRED || !interactive) throw err;
            target = await resolveTarget(true);
        }
        if (!target) {
            await releaseSyncLease(leaseId);
            const authRequired = await signInIsGone();
            if (auto) await recordAutoSyncStatus(false, authRequired ? 'Google sign-in expired — sign in again.' : 'Could not reach Google — will retry.');
            if (auto && authRequired) notifyAuthRequired();
            return { success: false, error: 'auth_silent_fail', authRequired };
        }
        return { success: true, ...target };
    } catch (err) {
        await releaseSyncLease(leaseId);
        const msg = friendlyError(err);
        if (auto) await recordAutoSyncStatus(false, msg);
        return { success: false, error: msg };
    }
}

// A fresh token after Drive rejected the current one (401) mid-sync.
async function foregroundSyncToken(message) {
    if (!(await holdsSyncLease(message.leaseId))) return { success: false, error: 'Sync lock lost — please sync again.' };
    try {
        await clearCachedToken();
        const token = await getAccessToken(!!message.interactive);
        return token ? { success: true, token } : { success: false, error: friendlyError(new Error(AUTH_EXPIRED)) };
    } catch (err) {
        return { success: false, error: friendlyError(err) };
    }
}

// Last step: record the outcome and release the lock. Safe to repeat.
async function foregroundSyncFinish(message) {
    const { leaseId, success, fileId, auto } = message;
    const userMsg = success ? null : friendlyError(new Error(message.error || 'Sync failed'));
    if (success) {
        // Only the lease holder records the result: a lost lease means Disconnect, Clear All
        // Data or a newer sync replaced this one, and its file id / timestamp must not win.
        const recorded = await withLeaseLock(async () => {
            const got = await storageAPI.storage.local.get([SYNC_LEASE_KEY, 'driveSyncFinishedLease']);
            const cur = got[SYNC_LEASE_KEY];
            if (got.driveSyncFinishedLease === leaseId) return 'repeat';   // reply to an earlier Finish was lost
            if (!cur || cur.id !== leaseId) return false;
            const updates = { driveLastSync: Date.now(), driveSyncFinishedLease: leaseId };
            if (typeof fileId === 'string' && fileId) updates.driveFileId = fileId;
            await storageAPI.storage.local.set(updates);
            return true;
        }).catch(err => { console.warn('[Drive Sync] could not record the finished sync:', err); return null; });
        if (recorded === false) return { success: false, error: 'This sync was replaced by another one before it finished.' };
        if (recorded === null) return { success: false, error: 'Uploaded to Drive, but the sync could not be recorded — please sync again.' };
        if (recorded === 'repeat') {
            // The earlier Finish committed but may have died before releasing: release now if
            // the lease is still ours (releaseSyncLease leaves a newer sync's lease alone).
            await releaseSyncLease(leaseId).catch(() => {});
            return { success: true, message: null };
        }
    }
    if (auto) await recordAutoSyncStatus(!!success, userMsg);
    await releaseSyncLease(leaseId);
    if (success) notifySpicyChatTabs();
    return { success: true, message: userMsg };
}

// ---- Notify SpicyChat tabs that stats have been updated ----

// Through SAIExt: tabs.query used to get a callback here, which is the chrome.* calling style;
// `browser.*` (Firefox/Orion) is promise-based, so this now uses one style on every browser.
function notifySpicyChatTabs() {
    SAIExt.broadcastToSpicyTabs({ type: 'SAI_DRIVE_SYNC_COMPLETE' });
}

function notifyAuthRequired() {
    SAIExt.broadcastToSpicyTabs({ type: 'SAI_DRIVE_AUTH_REQUIRED' });
}

// ---- Notify already-open SpicyChat tabs that the extension just updated ----
// Best-effort: an already-injected content script's messaging context can be
// invalidated by the browser on update (same class of issue storage-wrapper.js's
// isContextValid() guards against). This push just gets the correct, fresh
// changelog notes in front of the user immediately when it lands; the
// load-time checkForUpdateNotification() path in content.js remains the
// reliable fallback for whenever it doesn't (no tab open, or delivery fails).
function notifyTabsOfExtensionUpdate(version) {
    SAIExt.broadcastToSpicyTabs({ type: 'SAI_EXTENSION_UPDATED', version });
}

// ---- Auto-sync ----
// Browsers clear alarms when the extension updates (Firefox also on browser restart), and the
// alarm used to be created ONLY when the toggle changed — so after any update auto-sync silently
// stopped. ensureAutoSyncAlarm() re-creates it from the saved prefs on every background start.
// On Orion the background is suspended most of the time and alarms can't be relied on to fire at
// all, so content.js also runs a catch-up check whenever a SpicyChat tab is in front
// (maybeRunAutoSyncCatchUp). Every attempt's outcome is recorded in driveAutoSyncStatus so the UI
// can show when auto-sync last ran and why it failed.

const AUTO_SYNC_STATUS_KEY = 'driveAutoSyncStatus';

function autoSyncIntervalMinutes(v) {
    return SAISettings.effective('driveAutoSyncInterval', v);
}

// strict: throw when the alarm can't be scheduled (the settings toggle reports it). At
// startup it is best-effort — the next background start or toggle tries again.
async function ensureAutoSyncAlarm(strict = false) {
    try {
        const s = await storageAPI.storage.local.get(SAISettings.defaults(['driveAutoSync', 'driveAutoSyncInterval']));
        if (!s.driveAutoSync) { await storageAPI.alarms.clear(AUTO_SYNC_ALARM_NAME); return; }
        const period = autoSyncIntervalMinutes(s.driveAutoSyncInterval);
        let existing = null;
        try { existing = await storageAPI.alarms.get(AUTO_SYNC_ALARM_NAME); } catch (_) {}
        if (!existing || existing.periodInMinutes !== period) {
            // create() returns a promise on MV3/Firefox and undefined on older MV2 engines.
            await storageAPI.alarms.create(AUTO_SYNC_ALARM_NAME, { delayInMinutes: period, periodInMinutes: period });
            const made = await storageAPI.alarms.get(AUTO_SYNC_ALARM_NAME);
            if (!made) throw new Error('the browser did not schedule the auto-sync alarm');
            console.log('[Drive Auto-Sync] alarm (re)created — every', period, 'min');
        }
    } catch (err) {
        console.warn('[Drive Auto-Sync] could not set up the alarm:', err && err.message);
        if (strict) throw err;
    }
}

// skipped: nothing was attempted (no SpicyChat tab to run it in). A skip is shown, but it
// doesn't count as an attempt, so a tab opened right after still catches up at once.
async function recordAutoSyncStatus(ok, message, skipped = false) {
    try {
        const status = { at: Date.now(), ok: !!ok, message: message || null };
        if (skipped) status.skipped = true;
        await storageAPI.storage.local.set({ [AUTO_SYNC_STATUS_KEY]: status });
    } catch (_) {}
}
function lastAutoSyncAttempt(s) {
    const st = s[AUTO_SYNC_STATUS_KEY];
    return Math.max(s.driveLastSync || 0, (st && !st.skipped && st.at) || 0);
}

// trigger: 'alarm' (periodic) or 'catch-up' (a tab came to the front and the last attempt is
// older than the interval — the background re-checks that, so a burst of tabs can't stack syncs).
async function runAutoSync(trigger, preferredTabId) {
    const s = await storageAPI.storage.local.get(['driveFileId', 'driveAutoSync', 'driveAutoSyncInterval', 'driveLastSync', AUTO_SYNC_STATUS_KEY]);
    if (!s.driveAutoSync || !s.driveFileId) return { skipped: 'off' };
    if (trigger === 'catch-up') {
        const last = lastAutoSyncAttempt(s);
        if (Date.now() - last < autoSyncIntervalMinutes(s.driveAutoSyncInterval) * 60000) return { skipped: 'not due' };
    }
    console.log('[Drive Auto-Sync] running — trigger:', trigger);
    const options = { syncStats: true, syncSettings: false, syncStyle: false };
    if (IS_MV2) {
        const tabId = await findSpicyChatTab(preferredTabId);
        if (tabId == null) { await recordAutoSyncStatus(false, 'Skipped — no SpicyChat tab was open.', true); return { skipped: 'no tab' }; }
        // The tab's runner records the outcome itself (foregroundSyncBegin/Finish) — only a
        // tab that never answered is recorded here.
        const res = await forwardSyncToTab(tabId, false, options, true);
        if (res && !res.success && (res.noTab || res.tabUnreachable)) {
            await recordAutoSyncStatus(false, res.error, true);
        }
        return res;
    }
    const tabId = await findSpicyChatTab(preferredTabId);
    const result = await runDriveSync(false, options, tabId);
    if (result && result.success) {
        await recordAutoSyncStatus(true, null);
        notifySpicyChatTabs();
    } else if (result && result.alreadyRunning) {
        // a manual sync is running — not an auto-sync failure
    } else if (result && result.error === 'auth_silent_fail') {
        const gone = await signInIsGone();
        await recordAutoSyncStatus(false, gone ? 'Google sign-in expired — sign in again.' : 'Could not reach Google — will retry.');
        if (gone) notifyAuthRequired();
    } else {
        await recordAutoSyncStatus(false, (result && result.error) || 'Sync failed');
    }
    return result;
}

storageAPI.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== AUTO_SYNC_ALARM_NAME) return;
    runAutoSync('alarm', null).catch(err => console.warn('[Drive Auto-Sync] Failed:', err && err.message));
});

// Every background start (MV2 page load, MV3 service-worker spin-up, browser start, update).
ensureAutoSyncAlarm();
// Staging keys from the pre-1.3.6 MV2 sync, which parked the whole Drive file in storage.local
// while bouncing it through a tab. An interrupted sync could leave several MB behind for good.
storageAPI.storage.local.remove(['driveSyncTempDownload', 'driveSyncTempUpload']).catch(() => {});
if (storageAPI.runtime.onStartup) storageAPI.runtime.onStartup.addListener(() => { ensureAutoSyncAlarm(); });

// =============================================================================
// INSTALLATION / UPDATE EVENTS
// =============================================================================

storageAPI.runtime.onInstalled.addListener(async (details) => {
    if (details.reason === 'install') {
        // Settings are NOT seeded: an absent key reads as its settings-schema.js default, and
        // staying absent lets the first Drive sync on this device adopt the synced value
        // (seeded defaults used to count as local changes and win over the synced settings).
        await storageAPI.storage.local.set({ 'lastSeenVersion': null });
        console.log('[Core] Extension installed');
    } else if (details.reason === 'update') {
        const currentVersion = storageAPI.runtime.getManifest().version;
        console.log('[Core] Extension updated to version:', currentVersion);
        await storageAPI.storage.local.set({
            'showUpdateNotification': true,
            'updatedToVersion':       currentVersion
        });
        console.log('[Core] Update notification flag set successfully');
        notifyTabsOfExtensionUpdate(currentVersion);
    }
    ensureAutoSyncAlarm();   // updates clear alarms
});

// =============================================================================
// KEEPALIVE PORT (Safari / Orion iOS)
// =============================================================================
// On WebKit-based iOS browsers (Safari, Orion), the OS suspends MV2 background
// pages after ~30 s of inactivity even when `persistent` is unset (which defaults
// to true for MV2). An open runtime.connect() port prevents suspension. The
// content script opens this port before triggering sync and closes it on
// completion, keeping the background alive for the full sync duration.

storageAPI.runtime.onConnect.addListener((port) => {
    // 'sai-wake': a fresh port the content script opens when a ping went unanswered,
    // to nudge a background page the browser stopped delivering messages to.
    if (port.name === 'sai-wake') { console.log('[Core] wake port opened by content script'); return; }
    if (port.name !== 'sai-sync-keepalive') return;
    console.log('[Sync] keepalive port opened — background will stay alive until port closes');
    _keepalivePorts++;   // a sync is running: the dead-database self-reload waits for it
    port.onDisconnect.addListener(() => {
        _keepalivePorts = Math.max(0, _keepalivePorts - 1);
        console.log('[Sync] keepalive port closed — background lifecycle no longer pinned');
    });
});

// =============================================================================
// MESSAGE LISTENER
// =============================================================================

storageAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'ping') {
        sendResponse({ pong: true });
        return false;   // answered synchronously — returning true would hold the channel open
    }

    // Heartbeat from the (foreground, always-alive) content script during a Drive sync. On Orion/iOS
    // an OPEN keepalive port does NOT stop the OS from suspending the background page during a
    // message-silent window — notably the IndexedDB merge — which freezes its event loop AND its
    // watchdog timers (a 5-min stall with the 60s 'op' timeout never firing, only resuming after a
    // page refresh). Delivering this message wakes the page; receiving one every ~1s keeps it
    // scheduled so the merge actually runs to completion. The handler only needs to exist + respond.
    if (message.type === 'SAI_KEEPALIVE_PING') {
        sendResponse({ alive: true });
        return false;   // synchronous reply (see 'ping' above)
    }

    if (message.type === 'SAI_DRIVE_SYNC') {
        const syncOptions = {
            syncStats:    message.syncStats    !== false,
            syncSettings: !!message.syncSettings,
            syncStyle:    !!message.syncStyle
        };
        const originTabId = sender.tab ? sender.tab.id : null;
        console.log('[Sync] SAI_DRIVE_SYNC received — originTabId:', originTabId, 'options:', syncOptions);
        runDriveSync(true, syncOptions, originTabId)
            .then(result => {
                console.log('[Sync] SAI_DRIVE_SYNC complete — result:', result);
                sendResponse(result);
                if (result.success) notifySpicyChatTabs();
            })
            .catch(err => {
                console.error('[Sync] SAI_DRIVE_SYNC error:', err);
                sendResponse({ success: false, error: err.message });
            });
        return true;
    }

    if (message.type === 'SAI_DRIVE_SET_AUTO_SYNC') {
        (async () => {
            try {
                // The UI saves driveAutoSync/driveAutoSyncInterval before sending this; the message
                // values are applied too in case that write hasn't landed yet.
                if (typeof message.enabled === 'boolean') {
                    const upd = { driveAutoSync: message.enabled };
                    if (message.intervalMinutes) upd.driveAutoSyncInterval = autoSyncIntervalMinutes(message.intervalMinutes);
                    await storageAPI.storage.local.set(upd);
                }
                await storageAPI.alarms.clear(AUTO_SYNC_ALARM_NAME);
                await ensureAutoSyncAlarm(true);
                sendResponse({ success: true });
            } catch (err) {
                sendResponse({ success: false, error: err.message });
            }
        })();
        return true;
    }

    // A SpicyChat tab came to the front with auto-sync overdue (MV3; MV2 tabs run it themselves).
    if (message.type === 'SAI_DRIVE_AUTO_SYNC_DUE') {
        const tabId = sender && sender.tab ? sender.tab.id : null;
        runAutoSync('catch-up', tabId)
            .then(res => sendResponse(res || { skipped: 'none' }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    // ---- MV2 foreground-sync steps ----
    if (message.type === 'SAI_DRIVE_SYNC_BEGIN') {
        foregroundSyncBegin(message).then(sendResponse).catch(err => sendResponse({ success: false, error: friendlyError(err) }));
        return true;
    }
    if (message.type === 'SAI_DRIVE_SYNC_TOKEN') {
        foregroundSyncToken(message).then(sendResponse).catch(err => sendResponse({ success: false, error: friendlyError(err) }));
        return true;
    }
    if (message.type === 'SAI_DRIVE_MERGE_PREFS') {
        mergePrefSections(message.remoteSettings, message.remoteStyle, !!message.syncSettings, !!message.syncStyle)
            .then(sections => sendResponse({ success: true, sections }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }
    if (message.type === 'SAI_DRIVE_SYNC_RENEW') {
        renewSyncLease(message.leaseId)
            .then(ok => sendResponse({ success: !!ok }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_DRIVE_SYNC_FINISH') {
        foregroundSyncFinish(message).then(sendResponse).catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_DRIVE_LIST_BACKUPS') {
        (async () => {
            try {
                let token = await getAccessToken(false);
                if (!token) token = await getAccessToken(true);
                try {
                    sendResponse({ success: true, ...(await listDriveBackups(token)) });
                } catch (err) {
                    if (err.message !== AUTH_EXPIRED) throw err;
                    token = await getAccessToken(true);
                    sendResponse({ success: true, ...(await listDriveBackups(token)) });
                }
            } catch (err) {
                sendResponse({ success: false, error: err.message });
            }
        })();
        return true;
    }

    if (message.type === 'SAI_DRIVE_AUTH_STATUS') {
        checkDriveAuthStatus().then(sendResponse);
        return true;
    }

    // Wipe local tokens, revoke at Google, then run a fresh interactive sign-in
    // (account chooser forced). This is the in-app replacement for "clear cookies".
    if (message.type === 'SAI_DRIVE_RECONNECT') {
        (async () => {
            // Counted as a sign-in from before the revoke, so the stats self-reload can't land
            // between revoking the old grant and finishing the new sign-in.
            if (_selfReloadCommitted) { sendResponse({ success: false, error: 'The extension is restarting — try again in a moment.' }); return; }
            _interactiveAuthActive++;
            try {
                await revokeDriveTokens();
                await storageAPI.storage.local.remove(['driveAccessToken', 'driveRefreshToken', 'driveTokenExpiry', 'driveBackupFolderId']);
                const token = await getAccessToken(true);
                if (!token) throw new Error('Google sign-in did not complete.');
                const status = await checkDriveAuthStatus();
                sendResponse({ success: status.state === 'ok', email: status.email || null,
                               error: status.state === 'ok' ? undefined : 'Signed in, but Drive still rejected the token.' });
            } catch (err) {
                sendResponse({ success: false, error: friendlyError(err) });
            } finally {
                _interactiveAuthActive--;
            }
        })();
        return true;
    }

    if (message.type === 'SAI_DRIVE_REVOKE') {
        revokeDriveTokens().then(() => sendResponse({ success: true }));
        return true;
    }

    // Create Backup on WebKit/iOS: the background page must not push a ~20 MB
    // body itself (XHR/fetch with a large body freezes its event loop - same
    // reason writeDriveFile delegates). Hand the content script a token + folder
    // and let it upload directly.
    if (message.type === 'SAI_DRIVE_BACKUP_TARGET') {
        (async () => {
            try {
                if (message.tokenRejected) await clearCachedToken();
                let token = await getAccessToken(true);
                if (!token) throw new Error('Google sign-in did not complete.');
                // Restore only needs a token (it downloads a known fileId).
                if (message.tokenOnly) { sendResponse({ success: true, token }); return; }
                let folderId;
                try {
                    folderId = await getOrCreateToolkitFolder(token);
                } catch (err) {
                    if (err.message !== AUTH_EXPIRED) throw err;
                    token = await getAccessToken(true);
                    folderId = await getOrCreateToolkitFolder(token);
                }
                sendResponse({ success: true, token, folderId, fileName: makeBackupFileName() });
            } catch (err) {
                sendResponse({ success: false, error: friendlyError(err) });
            }
        })();
        return true;
    }

    if (message.type === 'SAI_DRIVE_DELETE_BACKUP') {
        (async () => {
            try {
                let token = await getAccessToken(false);
                if (!token) token = await getAccessToken(true);
                try {
                    await deleteDriveBackup(token, message.fileId);
                    sendResponse({ success: true });
                } catch (err) {
                    if (err.message !== AUTH_EXPIRED) throw err;
                    token = await getAccessToken(true);
                    await deleteDriveBackup(token, message.fileId);
                    sendResponse({ success: true });
                }
            } catch (err) {
                sendResponse({ success: false, error: err.message });
            }
        })();
        return true;
    }

    // ---- Stats store (IndexedDB, extension origin) ----
    // Content scripts cannot see the extension-origin IndexedDB, so all stats
    // reads/writes are funnelled here. Every handler awaits migration first.

    if (message.type === 'SAI_STATS_HEALTH') {
        checkStatsDbHealth()
            .then(r => sendResponse({ success: true, bootId: BG_BOOT_ID, bootedAt: BG_BOOTED_AT, ...r }))
            .catch(err => sendResponse({ success: false, bootId: BG_BOOT_ID, error: err.message }));
        return true;
    }

    // Debug Mode button: reload this page now (skips the rate limit, not the sync/sign-in guards),
    // to test whether Orion honours a background-page reload at all.
    if (message.type === 'SAI_DEBUG_BG_SELF_RELOAD') {
        storageAPI.storage.local.get('debugMode').then(async s => {
            if (s.debugMode !== true) return sendResponse({ success: false, error: 'Debug Mode is off' });
            const r = await requestSelfReload('Debug Mode button', true);
            sendResponse({ success: true, bootId: BG_BOOT_ID, bootedAt: BG_BOOTED_AT, ...r });
        }).catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_STATS_GET_CHARACTER') {
        statsOp(db => idbGetCharacter(db, message.characterId))
            .then(stats => sendResponse({ success: true, stats }))
            .catch(err => sendResponse({ success: false, error: err.message, stats: {} }));
        return true;
    }

    if (message.type === 'SAI_STATS_PUT') {
        statsOp(db => idbMergePut(db, message.record))
            .then(() => sendResponse({ success: true }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_STATS_DELETE') {
        statsOp(db => idbDelete(db, message.messageId))
            .then(() => sendResponse({ success: true }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_STATS_IMPORT_MERGE') {
        // Restore-from-backup / file-import run the SAME background-only merge as Drive sync, so they
        // need the same suspend guard. Drive it from the originating tab.
        const _importTab = sender && sender.tab ? sender.tab.id : null;
        runWithMergeHeartbeat(_importTab, () => statsOp((db, ctx) => idbBulkMergeNested(db, message.stats || {}, ctx)))
            .then(written => sendResponse({ success: true, written }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    // Foreground-sync batches (MV2): small, idempotent, one transaction each.
    if (message.type === 'SAI_STATS_MERGE_BATCH') {
        const records = Array.isArray(message.records) ? message.records : [];
        statsOp(db => idbMergeBatch(db, records))
            .then(written => sendResponse({ success: true, written }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_STATS_EXPORT_PAGE') {
        const limit = Math.min(Math.max(parseInt(message.limit, 10) || 1000, 1), 5000);
        const after = typeof message.after === 'string' ? message.after : null;
        statsOp(db => idbExportPage(db, after, limit))
            .then(page => sendResponse({ success: true, ...page }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_STATS_EXPORT_ALL') {
        statsOp(db => idbExportNested(db))
            .then(stats => sendResponse({ success: true, stats }))
            .catch(err => sendResponse({ success: false, error: err.message, stats: {} }));
        return true;
    }

    if (message.type === 'SAI_STATS_PRUNE') {
        // Null-only records can only come from the legacy pre-IDB blob (every current write path
        // skips them), so a full-store scan on every page load is wasted work queued ahead of live
        // stats. Run it once per install unless explicitly forced.
        (async () => {
            if (!message.force) {
                const f = await storageAPI.storage.local.get('statsNullPruneDone');
                if (f.statsNullPruneDone) return 0;
            }
            const removed = await statsOp(db => idbPrune(db));
            await storageAPI.storage.local.set({ statsNullPruneDone: true });
            return removed;
        })()
            .then(removed => sendResponse({ success: true, removed }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (message.type === 'SAI_STATS_CLEAR') {
        statsOp(db => idbClear(db))
            .then(() => sendResponse({ success: true }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    return false;
});
