/**
 * S.AI Toolkit — settings schema (shared by the content script, background, and popup)
 *
 * The one place that says, for every user setting in storage.local:
 *   - its type and the value used when the key is ABSENT (the read default)
 *   - how a value from outside (dialog, import, Drive) is checked and cleaned
 *   - whether it travels in backups / Export All (portable) and which Drive section syncs it
 *   - older names it was saved under (aliases, accepted on import only)
 *
 * Absent vs default: nothing here writes defaults into storage. A key the user never set
 * stays absent, so the first Drive sync on a new device adopts the synced value instead of
 * keeping a locally written default (Drive merges remote under the keys stored locally).
 *
 * Loaded as a classic script before the code that uses it (content_scripts list, MV2
 * background "scripts", importScripts in the MV3 service worker, a <script> tag in the
 * popup). It defines exactly one global, SAISettings — content scripts loaded together
 * share one global scope, so a top-level const here would collide with theirs.
 */
(function (root) {
    'use strict';

    // ---- Value cleaners (shared with the style code in content.js) ----------------------

    // Style values end up inside CSS (live page) and inside the <style> element of an
    // exported chat HTML file, and they can come from an imported/restored backup or Drive.
    // Only accept what a CSS color or our own background image can look like, so a value
    // can't break out of the declaration or the <style> element.
    const SAFE_CSS_COLOR_RE = /^[#a-zA-Z0-9(),.%\s\/+-]{1,80}$/;
    function safeCssColor(v) {
        return typeof v === 'string' && SAFE_CSS_COLOR_RE.test(v.trim()) ? v.trim() : '';
    }
    function safeImageUrl(v) {
        if (typeof v !== 'string') return '';
        if (/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(v)) return v;
        if (/^https:\/\/[^\s'"()<>\\]+$/i.test(v)) return v;
        return '';
    }

    const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

    const EMPTY_STYLE_OVERRIDES = Object.freeze({
        enabled: false,
        botMessageBg: Object.freeze({ light: '', dark: '' }),
        userMessageBg: Object.freeze({ light: '', dark: '' }),
        buttonHover: Object.freeze({ light: '', dark: '' }),
        backgroundImage: ''
    });

    function styleOverridesHaveColors(o) {
        return ['botMessageBg', 'userMessageBg', 'buttonHover'].some(k => o[k].light || o[k].dark);
    }

    // Never rejects: anything unusable becomes empty. Accepts the stored JSON string or an object.
    function normalizeStyleOverrides(raw) {
        if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch (e) { raw = null; }
        }
        const base = isPlainObject(raw) ? raw : {};
        const pair = (v) => ({
            light: v ? safeCssColor(v.light) : '',
            dark:  v ? safeCssColor(v.dark)  : ''
        });
        const out = {
            enabled: false,
            botMessageBg:  pair(base.botMessageBg),
            userMessageBg: pair(base.userMessageBg),
            buttonHover:   pair(base.buttonHover),
            backgroundImage: safeImageUrl(base.backgroundImage)
        };
        // Records saved before the checkbox existed applied whatever was set.
        out.enabled = typeof base.enabled === 'boolean' ? base.enabled : styleOverridesHaveColors(out);
        return out;
    }

    // ---- The schema ---------------------------------------------------------------------
    //
    // type:     'boolean' | 'number' | 'color' | 'string' | 'profiles' | 'style'
    // default:  value used when the key is absent
    // min/max:  number range; out-of-range or non-numeric values fall back to `default`
    //           (older versions allowed a lower sidebar width — those read as the default)
    // integer:  round numbers
    // maxLength: strings
    // portable: carried by backups / Export All and accepted by Import / Restore
    // sync:     Drive section that syncs it: 'settings' | 'style' | null (device-only)
    // aliases:  older key names, read on import only
    const DEFS = {
        enableSidebarLayout:        { type: 'boolean', default: false, portable: true, sync: 'settings' },
        sidebarMinWidth:            { type: 'number',  default: 1000, min: 1000, max: 2000, integer: true, portable: true, sync: 'settings' },
        enableCompactGeneration:    { type: 'boolean', default: false, portable: true, sync: 'settings' },
        enableHideForYou:           { type: 'boolean', default: true,  portable: true, sync: 'settings' },
        enablePageJump:             { type: 'boolean', default: true,  portable: true, sync: 'settings' },
        showGenerationStats:        { type: 'boolean', default: false, portable: true, sync: 'settings' },
        showModelDetails:           { type: 'boolean', default: true,  portable: true, sync: 'settings' },
        compactStats:               { type: 'boolean', default: false, portable: true, sync: 'settings' },
        showTimestamp:              { type: 'boolean', default: false, portable: true, sync: 'settings' },
        timestampDateFirst:         { type: 'boolean', default: true,  portable: true, sync: 'settings' },
        timestamp24Hour:            { type: 'boolean', default: false, portable: true, sync: 'settings' },
        showMessageIds:             { type: 'boolean', default: false, portable: true, sync: 'settings' },
        showChatNameInTitle:        { type: 'boolean', default: false, portable: true, sync: 'settings' },
        nsfwToggleEnabled:          { type: 'boolean', default: false, portable: true, sync: 'settings' },
        messageRecoveryEnabled:     { type: 'boolean', default: false, portable: true, sync: 'settings' },
        enableGenerationProfiles:   { type: 'boolean', default: false, portable: true, sync: 'settings' },
        enableRoundedProfileImages: { type: 'boolean', default: false, portable: true, sync: 'settings' },
        enableSwapCheckboxPosition: { type: 'boolean', default: false, portable: true, sync: 'settings', aliases: ['swapCheckboxPosition'] },
        enableSquareMessageEdges:   { type: 'boolean', default: false, portable: true, sync: 'settings', aliases: ['squareMessageEdges'] },
        highlightModelChanges:      { type: 'boolean', default: false, portable: true, sync: 'settings' },
        autoRegenOnMismatch:        { type: 'boolean', default: false, portable: true, sync: 'settings' },
        autoRegenOnShort:           { type: 'boolean', default: false, portable: true, sync: 'settings' },
        autoRegenMaxAttempts:       { type: 'number',  default: 1, min: 1, max: 3, integer: true, portable: true, sync: 'settings' },
        memoryDotEnabled:           { type: 'boolean', default: true,  portable: true, sync: 'settings' },
        // '' is allowed and means "use the built-in color".
        memoryDotColor:             { type: 'color',   default: '#ff3b3b', portable: true, sync: 'settings' },
        hideCreatorName:            { type: 'boolean', default: false, portable: true, sync: 'settings' },
        generationProfiles:         { type: 'profiles', default: '{}', portable: true, sync: 'settings' },
        // Kept verbatim: it must match a profile's name (a key in generationProfiles) exactly.
        lastSelectedProfile:        { type: 'string',  default: '', portable: true, sync: 'settings' },
        styleOverrides:             { type: 'style',   default: JSON.stringify(EMPTY_STYLE_OVERRIDES), portable: true, sync: 'style' },

        // Device-only settings (not in backups, not synced).
        debugMode:                  { type: 'boolean', default: false, portable: false, sync: null },
        driveSyncStats:             { type: 'boolean', default: true,  portable: false, sync: null },
        driveSyncSettings:          { type: 'boolean', default: false, portable: false, sync: null },
        driveSyncStyle:             { type: 'boolean', default: true,  portable: false, sync: null },
        driveAutoSync:              { type: 'boolean', default: false, portable: false, sync: null },
        driveAutoSyncInterval:      { type: 'number',  default: 10, min: 1, max: 1440, integer: true, portable: false, sync: null }
    };
    for (const k of Object.keys(DEFS)) Object.freeze(DEFS[k]);
    Object.freeze(DEFS);

    // ---- Checking a value ---------------------------------------------------------------

    // { ok: true, value } with the cleaned value to store, or { ok: false, error }.
    // Rejects values of the wrong KIND (a string where a boolean belongs); cleans values of
    // the right kind that are out of range (a number outside min/max becomes the default).
    function check(key, value) {
        const def = DEFS[key];
        if (!def) return { ok: false, error: 'unknown setting' };
        switch (def.type) {
            case 'boolean':
                return typeof value === 'boolean' ? { ok: true, value } : { ok: false, error: 'expected true or false' };
            case 'number': {
                const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
                if (typeof n !== 'number' || !Number.isFinite(n)) return { ok: false, error: 'expected a number' };
                return { ok: true, value: normalizeNumber(def, n) };
            }
            case 'color':
                if (typeof value !== 'string') return { ok: false, error: 'expected a CSS color' };
                if (value.trim() === '') return { ok: true, value: '' };
                return safeCssColor(value) ? { ok: true, value: safeCssColor(value) } : { ok: false, error: 'expected a CSS color' };
            case 'string':
                if (typeof value !== 'string') return { ok: false, error: 'expected text' };
                return { ok: true, value: def.maxLength ? value.slice(0, def.maxLength) : value };
            case 'profiles': {
                let p = value;
                if (typeof p === 'string') {
                    try { p = JSON.parse(p); } catch (_) { return { ok: false, error: 'not valid JSON' }; }
                }
                if (!isPlainObject(p)) return { ok: false, error: 'expected an object of profiles' };
                for (const name of Object.keys(p)) {
                    if (!isPlainObject(p[name])) return { ok: false, error: `profile "${name}" is not an object` };
                }
                return { ok: true, value: JSON.stringify(p) };
            }
            case 'style': {
                // Must at least be a style object (or its JSON). Its fields are then cleaned, never
                // rejected; but garbage must not pass as an empty style, which would look like a
                // deliberate reset and overwrite a good copy during Drive sync.
                let o = value;
                if (typeof o === 'string') {
                    try { o = JSON.parse(o); } catch (_) { return { ok: false, error: 'not valid JSON' }; }
                }
                if (!isPlainObject(o)) return { ok: false, error: 'expected a style object' };
                // Fields that are present must have the right shape (omitted fields and empty
                // values are fine — that's a reset). A color pair given as a bare string would
                // otherwise normalize to empty colors and erase a good synced style.
                const strOrEmpty = (v) => v === undefined || v === null || typeof v === 'string';
                for (const k of ['botMessageBg', 'userMessageBg', 'buttonHover']) {
                    const pair = o[k];
                    if (pair === undefined || pair === null) continue;
                    if (!isPlainObject(pair) || !strOrEmpty(pair.light) || !strOrEmpty(pair.dark)) {
                        return { ok: false, error: k + ' must be { light, dark }' };
                    }
                }
                if (!strOrEmpty(o.backgroundImage)) return { ok: false, error: 'backgroundImage must be text' };
                if (o.enabled !== undefined && typeof o.enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false' };
                return { ok: true, value: JSON.stringify(normalizeStyleOverrides(o)) };
            }
            default:
                return { ok: false, error: 'unknown type' };
        }
    }

    function normalizeNumber(def, n) {
        if (typeof n !== 'number' || !Number.isFinite(n)) return def.default;
        if (def.integer) n = Math.round(n);
        if ((def.min !== undefined && n < def.min) || (def.max !== undefined && n > def.max)) return def.default;
        return n;
    }

    // The value to USE for a stored value (or undefined = absent): the cleaned value if it
    // checks out, else the default. For reads, where a bad stored value must not break a feature.
    function effective(key, stored) {
        const def = DEFS[key];
        if (!def) return stored;
        if (stored === undefined || stored === null) return def.default;
        const r = check(key, stored);
        return r.ok ? r.value : def.default;
    }

    // ---- Lists and bulk helpers ---------------------------------------------------------

    const keys = (pred) => Object.keys(DEFS).filter(k => pred(DEFS[k]));

    function defaults(keyList) {
        const out = {};
        for (const k of (keyList || Object.keys(DEFS))) if (DEFS[k]) out[k] = DEFS[k].default;
        return out;
    }

    // Keep only `keyList`'s keys from obj, each checked and cleaned; invalid ones are dropped
    // and reported. For values from outside that must not block the rest (Drive sync).
    function sanitize(obj, keyList) {
        const values = {};
        const rejected = [];
        if (!isPlainObject(obj)) return { values, rejected };
        for (const k of keyList) {
            if (obj[k] === undefined) continue;
            const r = check(k, obj[k]);
            if (r.ok) values[k] = r.value;
            else rejected.push(k + ': ' + r.error);
        }
        return { values, rejected };
    }

    // Read a portable key from an import payload, falling back to its older names.
    function readWithAliases(obj, key) {
        if (obj[key] !== undefined) return obj[key];
        for (const a of (DEFS[key] && DEFS[key].aliases) || []) if (obj[a] !== undefined) return obj[a];
        return undefined;
    }

    root.SAISettings = Object.freeze({
        DEFS,
        EMPTY_STYLE_OVERRIDES,
        SAFE_CSS_COLOR_RE,
        PORTABLE_KEYS: Object.freeze(keys(d => d.portable)),
        SYNC_KEYS: Object.freeze({
            settings: Object.freeze(keys(d => d.sync === 'settings')),
            style: Object.freeze(keys(d => d.sync === 'style'))
        }),
        check,
        effective,
        defaults,
        defaultOf: (key) => (DEFS[key] ? DEFS[key].default : undefined),
        sanitize,
        readWithAliases,
        safeCssColor,
        safeImageUrl,
        normalizeStyleOverrides,
        styleOverridesHaveColors,
        isPlainObject
    });
})(typeof globalThis !== 'undefined' ? globalThis : self);
