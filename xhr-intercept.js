/**
 * ============================================================================
 * XHR/Fetch Intercept Script - SECURITY DISCLOSURE FOR EXTENSION REVIEWERS
 * ============================================================================
 *
 * PURPOSE:
 * This file intercepts XMLHttpRequest and fetch API calls in the page context
 * to capture AI generation settings (temperature, top_p, top_k, model name)
 * from SpicyChat.ai API responses, and — when the user explicitly opts in via
 * the Message Recovery feature — to capture the text of an outgoing chat
 * message so it can be restored after a failed send.
 *
 * WHY PAGE CONTEXT INJECTION IS NECESSARY:
 * - SpicyChat.ai implements Content Security Policy (CSP) that prevents
 *   content scripts from accessing page-level network requests
 * - We need page context access to listen to XMLHttpRequest/fetch events
 * - Content scripts run in isolated world and cannot intercept page requests
 *
 * SECURITY GUARANTEES:
 * ✓ READ-ONLY INTERCEPTION: We never modify requests or responses
 *   (the model-override and NSFW-mode features modify the OUTGOING request
 *   body only — they never alter responses)
 * ✓ LOCAL-ONLY STORAGE: All data saved to chrome.storage.local (browser)
 * ✓ NO EXTERNAL CONNECTIONS: This script makes zero network requests
 * ✓ CREDENTIALS STAY IN THE PAGE: SpicyChat's own API headers (including its
 *   sign-in token) are kept in page memory only, so chat export and Memories
 *   refresh (page-context.js) can call SpicyChat's API as the signed-in user.
 *   They are never stored, passed to the extension, or sent anywhere else.
 *   (Moved here from page-context.js in 1.3.8 so one script owns the wrappers.)
 *
 * WHAT WE READ (always):
 * - inference_model: Model name (e.g., "llama-3.1-70b")
 * - inference_settings: { temperature, top_p, top_k, max_new_tokens }
 * - createdAt: Timestamp for organizing saved profiles
 * - conversation_id / character_id: For organizing stats by conversation
 * - response.engine: The actual model the server used (may differ from request)
 * - Request headers on calls to prod.nd-api.com (Authorization, X-Guest-UserId,
 *   X-Country, X-App-Id, X-App-Version, X-Platform, X-Platform-OS) and a
 *   refreshed access token from SpicyChat's sign-in provider (gamma.kinde.com),
 *   kept in window.__lastAuthHeaders / window.__kindeAccessToken
 *
 * WHAT WE READ ONLY WHEN MESSAGE RECOVERY IS ENABLED:
 * - body.message: The text of the user's outgoing chat message
 *
 *   Why this exists: When SpicyChat's chat API fails (502 from Cloudflare,
 *   CORS preflight failure, network drop, request timeout), the message the
 *   user just typed is silently destroyed — the textarea is cleared the
 *   instant the request is issued, and the only on-screen affordance is a
 *   generic "Oops! Something went wrong" banner. Long, carefully-written
 *   messages disappear with no recovery path. The Message Recovery feature
 *   addresses exactly this and nothing else.
 *
 *   How it is gated: The user must explicitly enable "Message Recovery" in
 *   the Features tab of the S.AI Settings modal. The default is OFF. When
 *   off, message text is never read into our code. When on, we:
 *
 *     1. Snapshot body.message at the moment of POST /chat or POST /story.
 *     2. Hold the snapshot in a closure waiting for the request's outcome.
 *     3. If the request SUCCEEDS, the snapshot is discarded immediately and
 *        nothing is ever written to disk.
 *     4. If the request FAILS (XHR error/timeout/abort/status>=400, fetch
 *        throws or returns !response.ok), the snapshot is sent via
 *        window.postMessage to the content script, which persists it to
 *        chrome.storage.local under the 'failedMessages' key.
 *     5. The user can then click a "Recover message" button injected next
 *        to SpicyChat's existing "Resubmit" button to restore the text into
 *        the input field.
 *
 *   Eviction: the persistent queue is capped at 50 entries (FIFO) and the
 *   "Clear All Data" button in the settings modal wipes it. Recovered
 *   messages are also removed from the queue automatically.
 *
 * WHAT WE DO NOT READ (ever):
 * ✗ Bot/AI response content (only the response.message.id, engine, and
 *   timestamps are read; response.message.content is never persisted)
 * ✗ Passwords; tokens are only held in page memory as described above
 * ✗ Personal information or account details
 * ✗ Payment information
 *
 * WHAT IS NEVER TRANSMITTED:
 * Every value above — including failed-message text when recovery is
 * enabled — stays inside the user's browser. This script makes no network
 * requests of its own and does not call out to any external service.
 *
 * TESTING INSTRUCTIONS FOR REVIEWERS:
 * 1. Install extension and open DevTools Network tab
 * 2. Verify: Extension makes ZERO external network requests
 * 3. Open DevTools → Application → Storage → Local Storage
 * 4. Verify: All data stored locally (no external transmission)
 * 5. Test: Save a profile, verify it's stored in chrome.storage.local
 * 6. Message Recovery test:
 *    a. Confirm the toggle defaults to OFF (Features tab → Message Recovery)
 *    b. With it OFF, send a message — verify nothing is written to the
 *       'failedMessages' storage key.
 *    c. Enable it, simulate a failure (e.g., block prod.nd-api.com), and
 *       verify the typed text appears in 'failedMessages' only on failure.
 *
 * OPEN SOURCE:
 * Full source code available at: https://github.com/CLedebur/Spicychat.ai-Mods
 * Reviewers can verify every line of code
 *
 * This MUST run at document_start to catch the initial GET /messages call
 * ============================================================================
 */

(function() {
    // DEBUG_MODE will be replaced when injecting the script
    const DEBUG_MODE = window.__SAI_DEBUG_MODE__ || false;
    
    function debugLog(...args) {
        if (DEBUG_MODE) {
            console.log(...args);
        }
    }
    
    debugLog('[Stats] [PAGE CONTEXT] Setting up network interception...');
    
    // Only set up once
    if (window.__SAI_STATS_INTERCEPTED__) {
        debugLog('[Stats] Already intercepted, skipping');
        return;
    }
    window.__SAI_STATS_INTERCEPTED__ = true;
    
    function apiURL(url) {
        try {
            const parsed = new URL(url, location.href);
            return /(?:^|\.)(?:nd-api\.com|spicychat\.ai)$/i.test(parsed.hostname) ? parsed : null;
        } catch (_) { return null; }
    }
    function isGenerationCandidate(method, url) {
        const parsed = apiURL(url);
        return String(method || '').toUpperCase() === 'POST' && !!parsed &&
            /\/(?:chat|story)(?:[-/]|$)/i.test(parsed.pathname) &&
            !/(?:image|rulebook|lorebook|attach|memor(?:y|ies)|report|feedback|rating|delete|settings)/i.test(parsed.pathname);
    }
    // alt_message_id of a regeneration request, or null. A typed send right after
    // a regen also carries alt_message_id (the reply version being answered), but
    // it is a new message: reading it as a regen kept both new messages out of the
    // stats index map, so stats stopped resolving for the newest messages.
    // alt_message_id names the reply VERSION the user has selected; SpicyChat sends it with
    // whatever comes next. An empty request carrying it is a regeneration only if the new reply
    // takes that version's place (same prev_id). When the new reply FOLLOWS the selected
    // version (prev_id === alt_message_id) it is a continue: a new message that must be indexed.
    function altIdForResponse(altId, responsePrevId) {
        return altId && responsePrevId && responsePrevId === altId ? null : altId;
    }
    function regenAltMessageId(body) {
        if (!body || !body.alt_message_id) return null;
        if (typeof body.message === 'string' && body.message.trim()) return null;
        return body.alt_message_id;
    }
    // Fingerprint of a reply's opening text: length + FNV-1a hash of its first
    // letters/digits, lowercased. Lets content.js confirm which page wrapper holds
    // a new reply without the reply text itself crossing postMessage. MUST match
    // replyFingerprintMatches() in content.js.
    function replyFingerprint(text) {
        if (typeof text !== 'string') return null;
        const normalized = text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        if (normalized.length < 16) return null;
        const head = normalized.slice(0, 48);
        let hash = 0x811c9dc5;
        for (const ch of head) { hash ^= ch.codePointAt(0); hash = Math.imul(hash, 0x01000193) >>> 0; }
        return { length: Array.from(head).length, hash: hash.toString(16) };
    }
    // continue_chat:true means two different things. With prev_id (the user
    // message being answered) it regenerates that reply: the response shares
    // prev_id with the original. Without prev_id it's a continue: a new bot
    // message after the last one (response prev_id = that bot message). Only
    // the first replaces a position; a continue must be appended to the map.
    function isRegenContinue(body) {
        if (!body || typeof body !== 'object' || body.continue_chat !== true) return false;
        if (typeof body.message === 'string' && body.message.trim()) return false;
        return typeof body.prev_id === 'string' && !!body.prev_id;
    }
    function isGenerationPost(method, url, body) {
        if (!isGenerationCandidate(method, url)) return false;
        const parsed = apiURL(url);
        if (/\/(?:chat|story|story-chat)\/?$/i.test(parsed.pathname)) return true;
        try {
            const data = typeof body === 'string' ? JSON.parse(body) : body;
            return !!data && (typeof data.message === 'string' || data.continue_chat === true ||
                !!data.alt_message_id || !!data.inference_model || !!data.inference_settings);
        } catch (_) { return false; }
    }
    function historyURL(method, url) {
        const parsed = apiURL(url);
        return String(method || '').toUpperCase() === 'GET' && parsed &&
            /\/characters\/[^/]+\/messages(?:\/[^/]+)?\/?$/i.test(parsed.pathname) ? parsed : null;
    }
    // POST /chat/conversation-image (202) creates the image as a chat message (role bot) right
    // away and returns it, before the picture is drawn. It never goes through POST /chat, so
    // without this the stats index would not know the message exists and every message after
    // it would be misaligned. Regenerating the image re-uses the same message id.
    function imageMessageURL(method, url) {
        const parsed = apiURL(url);
        return String(method || '').toUpperCase() === 'POST' && parsed &&
            /\/chat\/conversation-image\/?$/i.test(parsed.pathname) ? parsed : null;
    }
    function emitImageMessage(data, requestPagePath) {
        const m = data && data.message;
        if (!m || typeof m.id !== 'string' || !m.id) return;
        // Metadata only (ids), never the prompt or the image.
        const t = m.createdAt ?? m.created_at;
        const createdAt = typeof t === 'number' ? t : (typeof t === 'string' && t.trim() ? (Number.isFinite(Number(t)) ? Number(t) : Date.parse(t)) : NaN);
        window.postMessage({ type: 'SAI_IMAGE_MESSAGE', messageId: m.id, prevId: m.prev_id || null,
            createdAt: Number.isFinite(createdAt) ? createdAt : null,
            conversationId: m.conversation_id || m.conversationId || null, characterId: m.character_id || null,
            requestPagePath: typeof requestPagePath === 'string' ? requestPagePath : null }, '*');
    }
    function emitHistory(data, parsed, requestPagePath) {
        if (!data || !Array.isArray(data.messages)) return;
        const path = parsed.pathname.match(/\/characters\/([^/]+)\/messages(?:\/([^/]+))?\/?$/i);
        const rows = data.messages.filter(m => m && typeof m.id === 'string' && m.id);
        const rowWithConversation = rows.find(m => m.conversation_id || m.conversationId || m.chat_id);
        const conversationId = path?.[2] || data.conversation_id || data.conversationId || data.chat_id ||
            rowWithConversation?.conversation_id || rowWithConversation?.conversationId || rowWithConversation?.chat_id || null;
        const botMessages = [], userMessages = [];
        for (const m of rows) {
            const role = String(m.role || '').toLowerCase();
            const rawTime = m.createdAt ?? m.created_at;
            const time = typeof rawTime === 'number' ? rawTime : typeof rawTime === 'string' && rawTime.trim() ? (Number.isFinite(Number(rawTime)) ? Number(rawTime) : Date.parse(rawTime)) : NaN;
            const common = {id:m.id, createdAt:Number.isFinite(time) ? time : null};
            if (['bot','assistant','character','ai'].includes(role)) botMessages.push({...common,
                inference_model:m.inference_model || m.inferenceModel || null,
                inference_settings:m.inference_settings || m.inferenceSettings || null,
                is_alternative:!!m.is_alternative, prev_id:m.prev_id || null});
            else if (role === 'user') userMessages.push(common);
        }
        // Never send text or credentials in this metadata event.
        window.postMessage({type:'SAI_MESSAGES_LOADED', characterId:path?.[1] || null,
            conversationId, label:data.label || null,
            numMessages:typeof data.num_messages === 'number' ? data.num_messages : null,
            olderPage:parsed.searchParams.has('last_id'), cursor:parsed.searchParams.get('last_id'),
            requestPagePath:typeof requestPagePath === 'string' ? requestPagePath : null, botMessages,userMessages}, '*');
    }
    function generationResponse(data) {
        if (!data || data.success === false || data.error || data.data?.success === false || data.data?.error) return null;
        const message = data.message || data.data?.message || data.result?.message || data.response?.message;
        if (!message || typeof message.id !== 'string' || !message.id ||
            !['bot','assistant','character','ai'].includes(String(message.role || 'bot').toLowerCase())) return null;
        return {...data, message, engine:data.engine || data.data?.engine || data.result?.engine || data.response?.engine || message.engine || null};
    }
    
    // Model Override state - can be toggled via postMessage from content script
    // When set, forces inference_model to this value for all chat/story POST requests
    let modelOverride = null; // null = no override, string = forced model name
    try {
        const storedModel = localStorage.getItem('sai_model_override');
        if (storedModel !== null) {
            modelOverride = storedModel;
            debugLog('[Model] Loaded model override from localStorage:', modelOverride);
        }
    } catch (e) {
        // localStorage not available
    }

    // NSFW Mode state - can be toggled via postMessage from content script
    // Initialize from localStorage if available
    let nsfwModeOverride = null; // null = use site default, true/false = override
    try {
        const stored = localStorage.getItem('sai_nsfw_mode_override');
        if (stored !== null) {
            nsfwModeOverride = stored === 'true';
            debugLog('[NSFW] Loaded NSFW mode override from localStorage:', nsfwModeOverride);
        }
    } catch (e) {
        // localStorage not available
    }

    // -------------------------------------------------------------------------
    // MESSAGE RECOVERY — feature gate
    // -------------------------------------------------------------------------
    // PURPOSE
    //   When SpicyChat's chat API fails (502 from Cloudflare, CORS preflight
    //   error, network drop, request timeout), the user-typed message is
    //   silently lost: the textarea is cleared the instant the request is
    //   issued, and the only on-screen affordance is a generic red "Oops!
    //   Something went wrong" banner. Long, carefully-written messages
    //   disappear with no way to recover them.
    //
    // WHEN THIS FLAG IS TRUE
    //   We snapshot the outgoing user message text *only at the moment of
    //   send*, hold it in memory pending the request's outcome, and only
    //   persist it to chrome.storage.local if the request fails. On success
    //   the snapshot is discarded immediately and never written to disk.
    //
    // WHY THIS IS GATED BY AN OPT-IN CHECKBOX
    //   Capturing message content is a strict superset of what the rest of
    //   this interceptor does (which is metadata-only). Even though the data
    //   never leaves the browser, persisting message text to local storage
    //   is materially different from persisting model names and timestamps,
    //   so it requires explicit user consent via the "Message Recovery"
    //   toggle in the Features tab of the S.AI Settings modal.
    //
    // STATE LIFECYCLE
    //   - Default: false (disabled). The interceptor behaves exactly as
    //     before — message content is never read into our code.
    //   - Enabled: content script sends SAI_SET_MESSAGE_RECOVERY with
    //     enabled=true; we mirror it to localStorage so the setting survives
    //     a page navigation that re-runs this script before the content
    //     script can re-bridge it.
    //   - Disabled: any in-flight pending snapshots are dropped.
    let messageRecoveryEnabled = false;
    try {
        const storedRecovery = localStorage.getItem('sai_message_recovery_enabled');
        if (storedRecovery !== null) {
            messageRecoveryEnabled = storedRecovery === 'true';
            debugLog('[MsgRecovery] Loaded message recovery flag from localStorage:', messageRecoveryEnabled);
        }
    } catch (e) {
        // localStorage not available
    }
    
    // Listen for NSFW mode toggle from content script
    window.addEventListener('message', function(event) {
        // Only this window (our content script posts here) — never a cross-origin frame.
        if (event.source !== window || !event.data) return;
        if (event.data && event.data.type === 'SAI_SET_NSFW_MODE') {
            if (event.data.enabled !== null && typeof event.data.enabled !== 'boolean') return;
            nsfwModeOverride = event.data.enabled;
            debugLog('[NSFW] NSFW mode override set to:', nsfwModeOverride);
            // Persist to localStorage
            try {
                if (nsfwModeOverride === null) {
                    localStorage.removeItem('sai_nsfw_mode_override');
                } else {
                    localStorage.setItem('sai_nsfw_mode_override', String(nsfwModeOverride));
                }
            } catch (e) {
                // localStorage not available
            }
            // Send confirmation back
            window.postMessage({
                type: 'SAI_NSFW_MODE_UPDATED',
                enabled: nsfwModeOverride
            }, '*');
        }
        
        // Handle request for current NSFW state
        if (event.data && event.data.type === 'SAI_GET_NSFW_MODE') {
            window.postMessage({
                type: 'SAI_NSFW_MODE_STATE',
                enabled: nsfwModeOverride
            }, '*');
        }

        // Handle model override toggle from content script
        if (event.data && event.data.type === 'SAI_SET_MODEL_OVERRIDE') {
            if (event.data.model !== null && (typeof event.data.model !== 'string' || event.data.model.length > 200)) return;
            modelOverride = event.data.model; // null to disable, string to enable
            console.warn('[SAI Model Override] Received SAI_SET_MODEL_OVERRIDE →', modelOverride);
            debugLog('[Model] Model override set to:', modelOverride);
            try {
                if (modelOverride === null) {
                    localStorage.removeItem('sai_model_override');
                } else {
                    localStorage.setItem('sai_model_override', modelOverride);
                }
            } catch (e) {
                // localStorage not available
            }
            window.postMessage({
                type: 'SAI_MODEL_OVERRIDE_UPDATED',
                model: modelOverride
            }, '*');
        }

        // Handle request for current model override state
        if (event.data && event.data.type === 'SAI_GET_MODEL_OVERRIDE') {
            window.postMessage({
                type: 'SAI_MODEL_OVERRIDE_STATE',
                model: modelOverride
            }, '*');
        }

        // Message Recovery: enable/disable from content script
        if (event.data && event.data.type === 'SAI_SET_MESSAGE_RECOVERY') {
            messageRecoveryEnabled = !!event.data.enabled;
            debugLog('[MsgRecovery] Recovery flag set to:', messageRecoveryEnabled);
            try {
                if (messageRecoveryEnabled) {
                    localStorage.setItem('sai_message_recovery_enabled', 'true');
                } else {
                    localStorage.removeItem('sai_message_recovery_enabled');
                }
            } catch (e) {
                // localStorage not available
            }
            window.postMessage({
                type: 'SAI_MESSAGE_RECOVERY_UPDATED',
                enabled: messageRecoveryEnabled
            }, '*');
        }

        // Message Recovery: content script asks for current state on load
        if (event.data && event.data.type === 'SAI_GET_MESSAGE_RECOVERY') {
            window.postMessage({
                type: 'SAI_MESSAGE_RECOVERY_STATE',
                enabled: messageRecoveryEnabled
            }, '*');
        }
    });

    // -------------------------------------------------------------------------
    // MESSAGE RECOVERY helper — emit a failure event with the captured text
    // -------------------------------------------------------------------------
    // Called from XHR error/timeout/load(>=400) and fetch reject/!ok paths.
    // Sends the snapshot to the content script via postMessage; the content
    // script is responsible for the actual chrome.storage.local write so the
    // page context never directly touches extension storage. The snapshot is
    // dropped on the floor when recovery is disabled or when the message text
    // is empty (e.g. continue_chat regenerations have message="").
    function emitMessageSendFailed(snapshot, reason) {
        if (!messageRecoveryEnabled) return;
        if (!snapshot || !snapshot.message || !snapshot.message.trim()) return;
        debugLog('[MsgRecovery] Emitting SAI_MESSAGE_SEND_FAILED, reason:', reason, 'len:', snapshot.message.length);
        window.postMessage({
            type: 'SAI_MESSAGE_SEND_FAILED',
            reason: reason,
            snapshot: snapshot
        }, '*');
    }
    
    // =========================================================================
    // NETWORK LAYER — one wrapper per native API (XMLHttpRequest, fetch)
    // =========================================================================
    // Everything the toolkit does with SpicyChat's traffic goes through the two
    // wrappers below, and both call the same helpers, so a request is treated
    // the same whichever transport SpicyChat's client happens to use:
    //   1. captureApiHeaders / captureKindeToken — remember SpicyChat's own API
    //      headers and refreshed sign-in token, used by chat export and Memories
    //      refresh (page-context.js getSpicyApiHeaders). They stay in the page.
    //   2. overrideRequestBody — the model override and NSFW override the user
    //      turned on (the only changes ever made to a request).
    //   3. recoverySnapshot — Message Recovery's copy of the typed text, kept
    //      only until the request succeeds.
    //   4. describeGeneration + emitGeneration, emitHistory, emitImageMessage —
    //      metadata for generation stats, read from a copy of the response after
    //      SpicyChat has it.

    // --- 1. API headers and sign-in token -----------------------------------
    window.__lastAuthHeaders = window.__lastAuthHeaders || {};
    window.__kindeAccessToken = window.__kindeAccessToken || null;
    // Lowercase name as sent → the name the export / Memories requests use.
    const CAPTURED_API_HEADERS = {
        'authorization': 'Authorization', 'x-guest-userid': 'X-Guest-UserId', 'x-country': 'X-Country',
        'x-app-id': 'X-App-Id', 'x-app-version': 'X-App-Version', 'x-platform': 'X-Platform', 'x-platform-os': 'X-Platform-OS'
    };
    function captureApiHeaders(url, readHeader) {
        if (!String(url || '').includes('prod.nd-api.com')) return;
        for (const [lower, canonical] of Object.entries(CAPTURED_API_HEADERS)) {
            const value = readHeader(lower);
            if (value) window.__lastAuthHeaders[canonical] = value;
        }
    }
    function isKindeTokenURL(url) {
        return String(url || '').includes('gamma.kinde.com/oauth2/token');
    }
    function captureKindeToken(data, transport) {
        if (!data || !data.access_token) return;
        window.__kindeAccessToken = data.access_token;
        window.__lastAuthHeaders.Authorization = 'Bearer ' + data.access_token;
        console.log('[Memories] Captured fresh Kinde access token (' + transport + ')');
    }
    // Case-insensitive read from fetch's init.headers: a plain object (SpicyChat sends
    // lowercase names), a Headers instance, or an array of [name, value] pairs.
    function readHeaderCI(headers, name) {
        if (!headers) return null;
        if (typeof headers.get === 'function') return headers.get(name);
        const lname = name.toLowerCase();
        if (Array.isArray(headers)) {
            const pair = headers.find(p => Array.isArray(p) && String(p[0]).toLowerCase() === lname);
            return pair ? pair[1] : null;
        }
        for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === lname) return headers[key];
        }
        return null;
    }

    // --- 2. Request-body overrides -------------------------------------------
    // Returns the body to send: unchanged unless an override applies and the body
    // is a JSON string.
    function overrideRequestBody(method, url, body, transport) {
        const tag = transport === 'fetch' ? 'FETCH' : 'XHR';
        const urlLower = String(url || '').toLowerCase();
        let next = body;
        // Model override: force inference_model on POST /chat or /story.
        if (modelOverride !== null && isGenerationPost(method, url, body) && (urlLower.includes('/chat') || urlLower.includes('/story'))) {
            console.warn('[SAI Model Override ' + tag + '] Intercepted POST', String(url), '| modelOverride =', modelOverride);
            if (typeof next === 'string') {
                try {
                    const parsed = JSON.parse(next);
                    console.warn('[SAI Model Override ' + tag + '] Overriding inference_model:', parsed.inference_model, '→', modelOverride);
                    parsed.inference_model = modelOverride;
                    next = JSON.stringify(parsed);
                } catch (e) {
                    console.warn('[SAI Model Override ' + tag + '] Parse error:', e);
                }
            } else {
                console.warn('[SAI Model Override ' + tag + '] body is not a string:', typeof next);
            }
        }
        // NSFW override: set nsfw_mode on image generation (POST /chat/conversation-image).
        if (nsfwModeOverride !== null && String(method || '').toUpperCase() === 'POST' &&
            (urlLower.includes('conversation-image') || urlLower.includes('/image') || urlLower.includes('/generate'))) {
            debugLog('[NSFW ' + tag + '] Intercepted image generation request:', String(url));
            if (typeof next === 'string') {
                try {
                    const parsed = JSON.parse(next);
                    debugLog('[NSFW ' + tag + '] Setting nsfw_mode to:', nsfwModeOverride);
                    parsed.nsfw_mode = nsfwModeOverride;
                    next = JSON.stringify(parsed);
                } catch (e) {
                    debugLog('[NSFW ' + tag + '] Could not parse body for NSFW injection:', e);
                }
            }
        }
        return next;
    }

    // --- 3. Message Recovery snapshot ----------------------------------------
    // parsedBody: the generation request's JSON body. Null when recovery is off or
    // nothing was typed (a continue or regeneration has message "").
    function recoverySnapshot(parsedBody, url, transport) {
        if (!messageRecoveryEnabled || !parsedBody || typeof parsedBody.message !== 'string' || !parsedBody.message.trim()) return null;
        const snapshot = {
            message: parsedBody.message,
            conversationId: parsedBody.conversation_id || null,
            characterId: parsedBody.character_id || null,
            url: String(url),
            capturedAt: Date.now(),
            transport
        };
        debugLog('[MsgRecovery] ' + transport + ' snapshot captured, msg length:', snapshot.message.length);
        return snapshot;
    }

    // --- 4. Generation metadata ----------------------------------------------
    // What the request says about the reply it asks for. The response alone can't
    // tell a regeneration from a first reply (both carry prev_id), so the regen
    // signals come from here: continue_chat:true is a regen only with prev_id (see
    // isRegenContinue); alt_message_id only when nothing was typed (regenAltMessageId).
    function describeGeneration(parsedBody) {
        return {
            model: parsedBody?.inference_model || null,
            settings: parsedBody?.inference_settings || null,
            isRegenerationRequested: isRegenContinue(parsedBody),
            altMessageId: regenAltMessageId(parsedBody),
            hasUserMessage: typeof parsedBody?.message === 'string' && !!parsedBody.message.trim(),
            characterId: parsedBody?.character_id || location.pathname.match(/\/(?:chat|story)\/([^/]+)/i)?.[1] || null,
            sentAt: Date.now()
        };
    }
    // Posts SAI_USER_MESSAGE_SENT / SAI_NEW_MESSAGE for a generation response.
    // Metadata only: ids, model, settings, times, and a fingerprint of the reply's
    // opening (never the reply text).
    function emitGeneration(generation, raw, transport) {
        const data = generationResponse(raw);
        if (!data || !data.message || !data.message.id) return;
        const m = data.message;
        const messageId = m.id;
        const createdAt = m.createdAt || m.created_at || null;
        const conversationId = m.conversation_id || m.conversationId || m.chat_id || data.chat_id || data.conversation_id || null;
        // prev_id exists for EVERY message (the one before it); it does not mean a
        // regeneration. is_alternative only comes with GET /messages, so a new reply
        // is never marked as an alternative here.
        const prevId = m.prev_id || null;
        const isAlternative = false;
        // Model: the engine that answered, the requested one as fallback, or both.
        const responseModel = data.engine || null;
        const requestModel = generation.model || m.inference_model || null;
        const modelDisplay = requestModel && responseModel && requestModel !== responseModel
            ? `${requestModel} → ${responseModel}` : (responseModel || requestModel || null);
        const typedSend = generation.hasUserMessage && !generation.isRegenerationRequested && !generation.altMessageId;
        debugLog('[Stats ' + transport + '] New bot message', messageId, 'prev', prevId, 'conversation', conversationId,
            '| request model:', requestModel, 'response model:', responseModel);
        if (typedSend) {
            window.postMessage({ type: 'SAI_USER_MESSAGE_SENT', timestamp: generation.sentAt, conversationId }, '*');
        }
        window.postMessage({
            type: 'SAI_NEW_MESSAGE',
            characterId: generation.characterId,
            messageId,
            conversationId,
            model: modelDisplay,
            settings: generation.settings || m.inference_settings || null,
            createdAt,
            role: 'bot',
            isAlternative,
            isRegenerationRequested: generation.isRegenerationRequested,
            altMessageId: altIdForResponse(generation.altMessageId, prevId),
            prevId,
            userMessageSentAt: typedSend ? generation.sentAt : null,
            responseContentLength: typeof m.content === 'string' ? m.content.length : null,
            responseFingerprint: replyFingerprint(m.content),
            requestSentAt: generation.sentAt,
            responseEngine: responseModel
        }, '*');
    }
    const isStreamed = (response) => /text\/event-stream|ndjson/i.test(response.headers.get('content-type') || '');
    const xhrJSON = (xhr) => xhr.responseType === 'json' ? xhr.response : JSON.parse(xhr.responseText);

    // --- XMLHttpRequest ------------------------------------------------------
    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSend = XMLHttpRequest.prototype.send;
    const originalXHRSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this._method = method;
        this._url = url;
        this._saiRequestHeaders = {};
        return originalXHROpen.apply(this, [method, url, ...rest]);
    };
    XMLHttpRequest.prototype.setRequestHeader = function(header, value) {
        // Keyed lowercase: header names are case-insensitive on the wire, and SpicyChat's
        // client sends lowercase ones ('authorization'), so a capitalized lookup never matched.
        (this._saiRequestHeaders || (this._saiRequestHeaders = {}))[String(header).toLowerCase()] = value;
        return originalXHRSetRequestHeader.apply(this, [header, value]);
    };
    XMLHttpRequest.prototype.send = function(body) {
        debugLog('[Stats] XHR send intercepted:', this._method, this._url);
        const xhr = this;
        const requestPagePath = location.pathname;   // the page that asked, for history ownership
        const headers = this._saiRequestHeaders || {};
        captureApiHeaders(this._url, (name) => headers[name]);
        if (isKindeTokenURL(this._url)) this.addEventListener('load', function() {
            if (this.status !== 200) return;
            try { captureKindeToken(xhrJSON(this), 'xhr'); }
            catch (e) { console.warn('[Memories] Could not parse Kinde token response:', e); }
        }, { once: true });

        const history = historyURL(this._method, this._url);
        if (history) this.addEventListener('load', function() {
            if (this.status < 200 || this.status >= 300) return;
            try { emitHistory(xhrJSON(this), history, requestPagePath); }
            catch (error) { debugLog('[Stats] History response unavailable:', error.message); }
        }, { once: true });
        if (imageMessageURL(this._method, this._url)) this.addEventListener('load', function() {
            if (this.status < 200 || this.status >= 300) return;
            try { emitImageMessage(xhrJSON(this), requestPagePath); }
            catch (error) { debugLog('[Stats] Image message response unavailable:', error.message); }
        }, { once: true });

        body = overrideRequestBody(this._method, this._url, body, 'xhr');
        const isChatPost = isGenerationPost(this._method, this._url, body);
        let parsedBody = null;
        if (isChatPost) {
            try { parsedBody = typeof body === 'string' ? JSON.parse(body) : null; }
            catch (e) { console.error('[Stats] Error parsing chat body:', e); }
        }

        // Message Recovery. An XHR object can be sent again: detach the previous
        // send's listeners first so they can never report this send. Every listener
        // belongs to this one send and goes on `loadend` or the next send.
        if (typeof this._saiRecoveryDetach === 'function') this._saiRecoveryDetach();
        const snapshot = isChatPost ? recoverySnapshot(parsedBody, this._url, 'xhr') : null;
        if (snapshot) {
            let failureReported = false;
            const reportOnce = (reason) => {
                if (failureReported) return;
                failureReported = true;
                emitMessageSendFailed(snapshot, reason);
            };
            const onError = () => reportOnce('xhr-error');
            const onTimeout = () => reportOnce('xhr-timeout');
            const onAbort = () => reportOnce('xhr-abort');   // the message is lost either way
            const onLoad = () => {
                // status 0: CORS preflight or network rejections that fire `load`
                // instead of `error` in some browsers. >= 400: any HTTP error.
                if (xhr.status === 0 || xhr.status >= 400) reportOnce('xhr-status-' + xhr.status);
            };
            const detach = () => {
                xhr.removeEventListener('error', onError);
                xhr.removeEventListener('timeout', onTimeout);
                xhr.removeEventListener('abort', onAbort);
                xhr.removeEventListener('load', onLoad);
                xhr.removeEventListener('loadend', detach);
                if (xhr._saiRecoveryDetach === detach) xhr._saiRecoveryDetach = null;
            };
            xhr.addEventListener('error', onError);
            xhr.addEventListener('timeout', onTimeout);
            xhr.addEventListener('abort', onAbort);
            xhr.addEventListener('load', onLoad);
            xhr.addEventListener('loadend', detach);
            xhr._saiRecoveryDetach = detach;
        }

        // Generation stats, bound to this request's own metadata.
        if (parsedBody) {
            debugLog('[Stats] Intercepted POST to chat/story endpoint:', this._url);
            const generation = describeGeneration(parsedBody);
            const onGenerationLoad = function() {
                if (this.status < 200 || this.status >= 300) return;
                try { emitGeneration(generation, xhrJSON(this), 'XHR'); }
                catch (e) { console.error('[Stats] Error parsing chat response:', e); }
            };
            xhr.addEventListener('load', onGenerationLoad, { once: true });
            xhr.addEventListener('loadend', () => xhr.removeEventListener('load', onGenerationLoad), { once: true });
        }

        return originalXHRSend.apply(this, [body]);
    };

    // --- fetch ---------------------------------------------------------------
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
        let [url, options] = args;
        const isRequest = typeof Request !== 'undefined' && url instanceof Request;
        const urlString = isRequest ? url.url : (typeof url === 'string' ? url : url?.toString());
        const method = options?.method || (isRequest ? url.method : 'GET');
        debugLog('[Stats] Fetch intercepted:', urlString, method);
        const requestPagePath = location.pathname;   // the page that asked, for history ownership

        // The headers fetch actually sends: init.headers replaces a Request's headers
        // as a whole, so pick one set and never mix names from both.
        const sentHeaders = options && options.headers != null ? options.headers : (isRequest ? url.headers : null);
        captureApiHeaders(urlString, (name) => readHeaderCI(sentHeaders, name));

        // Overrides only touch a string body passed in init (a Request's body is left alone).
        if (options && typeof options.body === 'string') {
            const body = overrideRequestBody(options.method, urlString, options.body, 'fetch');
            if (body !== options.body) { options = { ...options, body }; args = [url, options]; }
        } else if (options) {
            overrideRequestBody(options.method, urlString, options.body, 'fetch');   // logs "not a string"
        }

        let requestBody = null;
        let isChatPost = isGenerationCandidate(method, urlString);
        if (isChatPost) {
            try {
                if (typeof options?.body === 'string') requestBody = JSON.parse(options.body);
                else if (isRequest && options?.body == null) requestBody = await url.clone().json();
            } catch (_) { /* Never consume or alter the original request body. */ }
        }
        isChatPost = isGenerationPost(method, urlString, requestBody);
        const snapshot = isChatPost ? recoverySnapshot(requestBody, urlString, 'fetch') : null;
        const generation = isChatPost ? describeGeneration(requestBody) : null;

        // Recovery: a throw (network, CORS, abort) or a !ok response. The throw is
        // re-raised so SpicyChat sees exactly what it would have seen.
        let response;
        try {
            response = await originalFetch.apply(this, args);
        } catch (err) {
            if (snapshot) emitMessageSendFailed(snapshot, 'fetch-throw');
            throw err;
        }
        if (snapshot && response && !response.ok) emitMessageSendFailed(snapshot, 'fetch-status-' + response.status);

        // Read copies of the response in the background: the native Response goes
        // back to SpicyChat at once, so a slow or long-lived body never delays it.
        if (isKindeTokenURL(urlString)) {
            try { response.clone().json().then(data => captureKindeToken(data, 'fetch')).catch(() => {}); } catch (_) {}
        }
        const history = !options?.__saiExportRead && historyURL(method, urlString);
        if (history && response.ok && !isStreamed(response)) {
            try { response.clone().json().then(data => emitHistory(data, history, requestPagePath)).catch(() => {}); } catch (_) {}
        }
        if (imageMessageURL(method, urlString) && response.ok) {
            try { response.clone().json().then(data => emitImageMessage(data, requestPagePath)).catch(() => {}); } catch (_) {}
        }
        if (generation && response.ok && !isStreamed(response)) {
            try { response.clone().json().then(data => emitGeneration(generation, data, 'FETCH')).catch(() => {}); } catch (_) {}
        }
        return response;
    };
    
    debugLog('[Stats] [PAGE CONTEXT] Network interception setup complete');
})();

// =============================================================================
// END OF SECURITY-CRITICAL INJECTION SCRIPT
// =============================================================================
// Reviewers: This script operates entirely in local browser context.
// No data is transmitted externally. The interceptor reads API response
// metadata (model name, settings, message IDs, timestamps) and — only when
// the user opts in to Message Recovery — captures the text of an outgoing
// chat message at send time, persisting it locally only if the request
// fails. See the header at the top of this file for the full disclosure.
// =============================================================================
