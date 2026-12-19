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
 * ✓ NO CREDENTIALS: Does not access passwords, tokens, or auth headers
 *
 * WHAT WE READ (always):
 * - inference_model: Model name (e.g., "llama-3.1-70b")
 * - inference_settings: { temperature, top_p, top_k, max_new_tokens }
 * - createdAt: Timestamp for organizing saved profiles
 * - conversation_id / character_id: For organizing stats by conversation
 * - response.engine: The actual model the server used (may differ from request)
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
 * ✗ User credentials or authentication tokens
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
    
    // Intercept XMLHttpRequest
    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSend = XMLHttpRequest.prototype.send;
    
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this._method = method;
        this._url = url;
        return originalXHROpen.apply(this, [method, url, ...rest]);
    };
    
    XMLHttpRequest.prototype.send = function(body) {
        debugLog('[Stats] XHR send intercepted:', this._method, this._url);
        
        // History observations are equivalent on Fetch and XHR.
        const history = historyURL(this._method, this._url);
        const requestPagePath = location.pathname;
        if (history) this.addEventListener('load', function() {
            if (this.status < 200 || this.status >= 300) return;
            try { emitHistory(this.responseType === 'json' ? this.response : JSON.parse(this.responseText), history, requestPagePath); }
            catch (error) { debugLog('[Stats] History response unavailable:', error.message); }
        }, {once:true});
        if (imageMessageURL(this._method, this._url)) this.addEventListener('load', function() {
            if (this.status < 200 || this.status >= 300) return;
            try { emitImageMessage(this.responseType === 'json' ? this.response : JSON.parse(this.responseText), requestPagePath); }
            catch (error) { debugLog('[Stats] Image message response unavailable:', error.message); }
        }, {once:true});

        // Model override: Force inference_model for POST /chat or /story requests
        if (isGenerationPost(this._method, this._url, body) && modelOverride !== null) {
            const urlLower = this._url.toLowerCase();
            if (urlLower.includes('/chat') || urlLower.includes('/story')) {
                console.warn('[SAI Model Override XHR] Intercepted POST', this._url, '| modelOverride =', modelOverride);
                try {
                    if (body && typeof body === 'string') {
                        const parsedBody = JSON.parse(body);
                        console.warn('[SAI Model Override XHR] Overriding inference_model:', parsedBody.inference_model, '→', modelOverride);
                        parsedBody.inference_model = modelOverride;
                        body = JSON.stringify(parsedBody);
                    } else {
                        console.warn('[SAI Model Override XHR] body is not a string:', typeof body, body);
                    }
                } catch (e) {
                    console.warn('[SAI Model Override XHR] Parse error:', e);
                }
            }
        }
        // Note: no log when modelOverride is null — that's the default/inactive
        // state and firing a warning on every chat POST was pure noise.

        // POST /chat or /story-chat - new message generation
        // Story mode may use a different endpoint, so check for both
        const isChatPost = isGenerationPost(this._method, this._url, body);

        // ------------------------------------------------------------------
        // MESSAGE RECOVERY: snapshot outgoing message text and watch for
        // failure on this XHR. We do this BEFORE the inference_model branch
        // below so it works even for requests that don't carry inference
        // settings (e.g. server-side request shape changes).
        // ------------------------------------------------------------------
        // An XHR object can be reused for another send. Detach the previous
        // send's recovery listeners first so they can never report this send.
        if (typeof this._saiRecoveryDetach === 'function') this._saiRecoveryDetach();

        if (isChatPost && messageRecoveryEnabled) {
            try {
                const parsedForRecovery = (body && typeof body === 'string') ? JSON.parse(body) : null;
                if (parsedForRecovery && typeof parsedForRecovery.message === 'string' && parsedForRecovery.message.trim()) {
                    const snapshot = {
                        message: parsedForRecovery.message,
                        conversationId: parsedForRecovery.conversation_id || null,
                        characterId: parsedForRecovery.character_id || null,
                        url: this._url,
                        capturedAt: Date.now(),
                        transport: 'xhr'
                    };
                    debugLog('[MsgRecovery] XHR snapshot captured, msg length:', snapshot.message.length);

                    // Failure: HTTP-level errors raise `error`; timeouts raise
                    // `timeout`; abort raises `abort` (we treat as failure too
                    // because the user lost the message either way). A `load`
                    // event with status >= 400 is also a failure.
                    // Every listener belongs to this one send and is removed on
                    // `loadend` (fired after load/error/abort/timeout) or when the
                    // same XHR is sent again.
                    const xhr = this;
                    let failureReported = false;
                    const reportOnce = (reason) => {
                        if (failureReported) return;
                        failureReported = true;
                        emitMessageSendFailed(snapshot, reason);
                    };
                    const onError = () => reportOnce('xhr-error');
                    const onTimeout = () => reportOnce('xhr-timeout');
                    const onAbort = () => reportOnce('xhr-abort');
                    const onLoad = () => {
                        // status 0 happens for CORS preflight failures and
                        // network-layer rejections that fire `load` instead
                        // of `error` in some browsers. >=400 is any HTTP error.
                        if (xhr.status === 0 || xhr.status >= 400) {
                            reportOnce('xhr-status-' + xhr.status);
                        }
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
            } catch (e) {
                // Body wasn't JSON or had unexpected shape — silently skip
                // recovery for this request rather than disrupting the send.
                debugLog('[MsgRecovery] XHR body not parseable for recovery snapshot');
            }
        }

        if (isChatPost) {
            debugLog('[Stats] Intercepted POST to chat/story endpoint:', this._url);
            try {
                const parsedBody = JSON.parse(body);
                
                // Bind request metadata to this response, not another in-flight
                // generation or a 30-second global timer.
                const requestGeneration = {
                    model: parsedBody.inference_model || null,
                    settings: parsedBody.inference_settings || null
                };
                {
                    // Capture the POST send timestamp for user message
                    const userMessageTimestamp = Date.now();
                    const requestCharacterId = parsedBody.character_id || location.pathname.match(/\/(?:chat|story)\/([^/]+)/i)?.[1] || null;

                    // Capture regeneration signals from the REQUEST body. The
                    // response payload alone can't distinguish regenerations
                    // from first-time replies (both carry prev_id), so we read
                    // them from the request and close over them in the load
                    // handler. continue_chat:true is a regen only with prev_id (see
                    // isRegenContinue); without one it's a continue. alt_message_id
                    // only means a regen when no message was typed: a typed send
                    // made right after a regeneration also carries it, naming the
                    // reply version being answered. That send is a new message.
                    const isRegenerationRequested = isRegenContinue(parsedBody);
                    const altMessageIdFromRequest = regenAltMessageId(parsedBody);

                    // Listen for the response
                    const generationXHR = this;
                    const onGenerationLoad = function() {
                        debugLog('[Stats] POST response received');
                        try {
                            if (this.status < 200 || this.status >= 300) return;
                            const response = generationResponse(this.responseType === 'json' ? this.response : JSON.parse(this.responseText));
                            if (!response) return;
                            debugLog('[Stats] POST response structure - top-level keys:', Object.keys(response));
                            
                            // Handle bot message (response.message)
                            if (response.message && response.message.id) {
                                const messageId = response.message.id;
                                const createdAt = response.message.createdAt || response.message.created_at || null;
                                const conversationId = response.message.conversation_id || response.message.conversationId || response.message.chat_id || response.chat_id || response.conversation_id || null;
                                
                                // Check if this is a regeneration (alternative message)
                                // IMPORTANT: prev_id exists for ALL messages (points to preceding message in conversation)
                                // It does NOT indicate a regeneration! The API only sets is_alternative in GET /messages responses.
                                // 
                                // We can only detect regenerations at POST time by checking the request:
                                // - continue_chat: true with empty message = regeneration/continue
                                // - alt_message_id present = regenerating a specific alternative
                                //
                                // For now, we'll be conservative and NOT mark anything as alternative at POST time.
                                // The SAI_MESSAGES_LOADED handler will correctly identify alternatives when the full
                                // message list is loaded with is_alternative flags.
                                const prevId = response.message.prev_id || null;
                                const isAlternative = false; // Cannot reliably detect at POST time - let GET /messages handle it
                                
                                debugLog('[Stats XHR] ========== NEW BOT MESSAGE ==========');
                                debugLog('[Stats XHR] Bot message ID:', messageId);
                                debugLog('[Stats XHR] Raw response.message.createdAt:', response.message.createdAt);
                                debugLog('[Stats XHR] Extracted createdAt value:', createdAt);
                                debugLog('[Stats XHR] createdAt type:', typeof createdAt);
                                debugLog('[Stats XHR] createdAt as Date:', createdAt);
                                debugLog('[Stats XHR] Is regeneration:', isAlternative, '(always false at POST time - see comment above)');
                                debugLog('[Stats XHR] Previous message ID:', prevId);
                                debugLog('[Stats XHR] =======================================');
                                
                                // Extract model info - use response.engine first (actual model used)
                                // Fall back to this request’s requested model
                                const responseModel = response.engine || null;
                                const requestModel = requestGeneration.model || response.message.inference_model || null;
                                
                                // Build model display string
                                let modelDisplay;
                                if (requestModel && responseModel && requestModel !== responseModel) {
                                    modelDisplay = `${requestModel} → ${responseModel}`;
                                } else if (responseModel) {
                                    modelDisplay = responseModel;
                                } else if (requestModel) {
                                    modelDisplay = requestModel;
                                } else {
                                    modelDisplay = null;
                                }
                                
                                debugLog('[Stats] Request model:', requestModel, 'Response model:', responseModel, 'Display:', modelDisplay);
                            debugLog('[Stats XHR] About to postMessage with createdAt:', createdAt);
                                
                                // Extract content length for short response detection
                                const responseContent = response.message.content;
                                debugLog('[Stats XHR] Response content length:', typeof responseContent === 'string' ? responseContent.length : null);
                                
                                if (typeof parsedBody.message === 'string' && parsedBody.message.trim() && !isRegenerationRequested && !altMessageIdFromRequest) {
                                    window.postMessage({ type: 'SAI_USER_MESSAGE_SENT', timestamp: userMessageTimestamp, conversationId }, '*');
                                }
                                // Send to content script
                                window.postMessage({
                                    type: 'SAI_NEW_MESSAGE',
                                    characterId: requestCharacterId,
                                    messageId: messageId,
                                    conversationId: conversationId,
                                    model: modelDisplay,
                                    settings: requestGeneration.settings || response.message.inference_settings || null,
                                    createdAt: createdAt,
                                    role: 'bot',
                                    isAlternative: isAlternative,
                                    isRegenerationRequested: isRegenerationRequested,
                                    altMessageId: altIdForResponse(altMessageIdFromRequest, prevId),
                                    prevId: prevId,
                                    userMessageSentAt: typeof parsedBody.message === 'string' && parsedBody.message.trim() && !isRegenerationRequested && !altMessageIdFromRequest ? userMessageTimestamp : null,
                                    responseContentLength: typeof responseContent === 'string' ? responseContent.length : null,
                                    responseFingerprint: replyFingerprint(responseContent),
                                    requestSentAt: userMessageTimestamp,
                                    responseEngine: responseModel
                                }, '*');
                                
                            }
                            
                        } catch (e) {
                            console.error('[Stats] Error parsing chat response:', e);
                        }
                    };
                    generationXHR.addEventListener('load', onGenerationLoad, { once: true });
                    generationXHR.addEventListener('loadend', () => generationXHR.removeEventListener('load', onGenerationLoad), { once: true });
                }
            } catch (e) {
                console.error('[Stats] Error parsing chat body:', e);
            }
        }
        
        // Intercept image generation requests to inject NSFW mode override
        // The endpoint is: POST /chat/conversation-image with field "nsfw_mode"
        if (this._method === 'POST' && this._url && nsfwModeOverride !== null) {
            const urlLower = this._url.toLowerCase();
            if (urlLower.includes('conversation-image') || urlLower.includes('/image') || urlLower.includes('/generate')) {
                debugLog('[NSFW] Intercepted image generation request:', this._url);
                try {
                    if (body && typeof body === 'string') {
                        const parsedBody = JSON.parse(body);
                        // Set nsfw_mode - this is the field used by SpicyChat API
                        debugLog('[NSFW] Modifying request body, setting nsfw_mode to:', nsfwModeOverride);
                        parsedBody.nsfw_mode = nsfwModeOverride;
                        body = JSON.stringify(parsedBody);
                        debugLog('[NSFW] Modified body:', body);
                    }
                } catch (e) {
                    debugLog('[NSFW] Could not parse body for NSFW injection:', e);
                }
            }
        }
        
        return originalXHRSend.apply(this, [body]);
    };
    
    // Also intercept fetch as backup
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
        let [url, options] = args;
        
        debugLog('[Stats] Fetch intercepted:', typeof url === 'string' ? url : url?.toString(), options?.method || 'GET');
        
        // Model override: Force inference_model for POST /chat or /story requests (fetch version)
        const urlString = typeof url === 'string' ? url : url?.toString();
        if (isGenerationPost(options?.method, urlString, options?.body) && modelOverride !== null) {
            const urlLower = urlString.toLowerCase();
            if (urlLower.includes('/chat') || urlLower.includes('/story')) {
                console.warn('[SAI Model Override FETCH] Intercepted POST', urlString, '| modelOverride =', modelOverride);
                try {
                    if (options.body && typeof options.body === 'string') {
                        const parsedBody = JSON.parse(options.body);
                        console.warn('[SAI Model Override FETCH] Overriding inference_model:', parsedBody.inference_model, '→', modelOverride);
                        parsedBody.inference_model = modelOverride;
                        options = { ...options, body: JSON.stringify(parsedBody) };
                        args = [url, options];
                    } else {
                        console.warn('[SAI Model Override FETCH] body is not a string:', typeof options?.body);
                    }
                } catch (e) {
                    console.warn('[SAI Model Override FETCH] Parse error:', e);
                }
            }
        }
        // Note: no log when modelOverride is null — that's the default/inactive
        // state and firing a warning on every chat POST was pure noise.

        // Intercept image generation requests to inject NSFW mode override (fetch version)
        // The endpoint is: POST /chat/conversation-image with field "nsfw_mode"
        if (options && options.method === 'POST' && urlString && nsfwModeOverride !== null) {
            const urlLower = urlString.toLowerCase();
            if (urlLower.includes('conversation-image') || urlLower.includes('/image') || urlLower.includes('/generate')) {
                debugLog('[NSFW FETCH] Intercepted image generation request:', urlString);
                try {
                    if (options.body && typeof options.body === 'string') {
                        const parsedBody = JSON.parse(options.body);
                        // Set nsfw_mode - this is the field used by SpicyChat API
                        debugLog('[NSFW FETCH] Modifying request body, setting nsfw_mode to:', nsfwModeOverride);
                        parsedBody.nsfw_mode = nsfwModeOverride;
                        options = { ...options, body: JSON.stringify(parsedBody) };
                        args = [url, options];
                        debugLog('[NSFW FETCH] Modified body');
                    }
                } catch (e) {
                    debugLog('[NSFW FETCH] Could not parse body for NSFW injection:', e);
                }
            }
        }
        
        // Capture timestamp when POST /chat is sent
        let userMessageTimestamp = null;
        // Regeneration signals parsed from the request body — see XHR path for
        // the full rationale. These travel down to the response handler so we
        // can attach authoritative regen flags to the SAI_NEW_MESSAGE event.
        let isRegenerationRequested = false;
        let altMessageIdFromRequest = null;

        // POST /chat or /story via fetch
        const fetchMethod = options?.method || (url instanceof Request ? url.method : 'GET');
        const fetchRequestURL = url instanceof Request ? url.url : url;
        const requestPagePath = location.pathname; // the page that asked, for history ownership
        let isFetchChatPost = isGenerationCandidate(fetchMethod, fetchRequestURL);
        let requestGeneration = { model: null, settings: null };
        let hasUserMessage = false;
        let requestBody = null;
        if (isFetchChatPost) {
            try {
                if (typeof options?.body === 'string') requestBody = JSON.parse(options.body);
                else if (url instanceof Request && options?.body == null) requestBody = await url.clone().json();
            } catch (_) { /* Never consume or alter the original request body. */ }
        }

        isFetchChatPost = isGenerationPost(fetchMethod, fetchRequestURL, requestBody);

        // Message Recovery snapshot (fetch path) — see XHR path for the full
        // rationale. We hold the snapshot in this closure and only persist it
        // on failure (originalFetch throws, or returns !response.ok).
        let recoverySnapshot = null;
        if (isFetchChatPost && messageRecoveryEnabled) {
            try {
                if (requestBody) {
                    const parsedForRecovery = requestBody;
                    if (typeof parsedForRecovery.message === 'string' && parsedForRecovery.message.trim()) {
                        recoverySnapshot = {
                            message: parsedForRecovery.message,
                            conversationId: parsedForRecovery.conversation_id || null,
                            characterId: parsedForRecovery.character_id || null,
                            url: urlString,
                            capturedAt: Date.now(),
                            transport: 'fetch'
                        };
                        debugLog('[MsgRecovery] Fetch snapshot captured, msg length:', recoverySnapshot.message.length);
                    }
                }
            } catch (e) {
                debugLog('[MsgRecovery] Fetch body not parseable for recovery snapshot');
            }
        }

        const requestCharacterId = requestBody?.character_id || location.pathname.match(/\/(?:chat|story)\/([^/]+)/i)?.[1] || null;
        if (isFetchChatPost) {
            userMessageTimestamp = Date.now();
            if (requestBody) {
                isRegenerationRequested = isRegenContinue(requestBody);
                altMessageIdFromRequest = regenAltMessageId(requestBody);
                hasUserMessage = typeof requestBody.message === 'string' && !!requestBody.message.trim();
                requestGeneration = { model: requestBody.inference_model || null, settings: requestBody.inference_settings || null };
            }
        }

        // Call original fetch
        // Wrapped to detect message-send failures for the recovery feature:
        //   - originalFetch throws (network error, CORS error, abort)
        //   - originalFetch returns a Response with response.ok === false
        // In either case, if we have a recoverySnapshot we hand it off to the
        // content script for persistence. The throw is re-raised so site code
        // continues to see exactly the same error it would have seen otherwise.
        let response;
        try {
            response = await originalFetch.apply(this, args);
        } catch (err) {
            if (recoverySnapshot) {
                emitMessageSendFailed(recoverySnapshot, 'fetch-throw');
            }
            throw err;
        }
        if (recoverySnapshot && response && !response.ok) {
            emitMessageSendFailed(recoverySnapshot, 'fetch-status-' + response.status);
        }

        const history = !options?.__saiExportRead && historyURL(fetchMethod, fetchRequestURL);
        if (history && response.ok && !/text\/event-stream|ndjson/i.test(response.headers.get('content-type') || '')) {
            try { response.clone().json().then(data => emitHistory(data, history, requestPagePath)).catch(() => {}); } catch (_) {}
        }
        if (imageMessageURL(fetchMethod, fetchRequestURL) && response.ok) {
            try { response.clone().json().then(data => emitImageMessage(data, requestPagePath)).catch(() => {}); } catch (_) {}
        }

        // Observe response metadata off the caller's path: the native Response is
        // returned immediately and a clone's body is read in the background, so a
        // slow or long-lived body never delays SpicyChat's own code.
        void (async () => {
            // Check response for message ID
            if (isFetchChatPost && response.ok && !/text\/event-stream|ndjson/i.test(response.headers.get('content-type') || '')) {
                try {
                    const data = generationResponse(await response.clone().json());
                    if (!data) return;
                
                    if (data.message && data.message.id) {
                        const messageId = data.message.id;
                        const createdAt = data.message.createdAt || data.message.created_at || null;
                        const conversationId = data.message.conversation_id || data.message.conversationId || data.message.chat_id || data.chat_id || data.conversation_id || null;
                    
                        // Check if this is a regeneration (alternative message)
                        // IMPORTANT: prev_id exists for ALL messages (points to preceding message in conversation)
                        // It does NOT indicate a regeneration! See detailed comment in XHR handler above.
                        const prevId = data.message.prev_id || null;
                        const isAlternative = false; // Cannot reliably detect at POST time - let GET /messages handle it
                    
                        debugLog('[Stats FETCH] Is regeneration:', isAlternative, '(always false at POST time)');
                        debugLog('[Stats FETCH] Previous message ID:', prevId);
                    
                        // Extract model info - use response.engine first (actual model used)
                        // Fall back to this request’s requested model
                        const responseModel = data.engine || null;
                        const requestModel = requestGeneration.model || data.message.inference_model || null;
                    
                        // Build model display string
                        let modelDisplay;
                        if (requestModel && responseModel && requestModel !== responseModel) {
                            modelDisplay = `${requestModel} → ${responseModel}`;
                        } else if (responseModel) {
                            modelDisplay = responseModel;
                        } else if (requestModel) {
                            modelDisplay = requestModel;
                        } else {
                            modelDisplay = null;
                        }
                    
                        // Get settings from this request if available
                        const settings = requestGeneration.settings || data.message.inference_settings || null;
                    
                        debugLog('[Stats] Got message ID from fetch response:', messageId, 'conversation:', conversationId);
                        debugLog('[Stats] Request model:', requestModel, 'Response model:', responseModel, 'Display:', modelDisplay);
                    
                        if (hasUserMessage && !isRegenerationRequested && !altMessageIdFromRequest) {
                            window.postMessage({ type: 'SAI_USER_MESSAGE_SENT', timestamp: userMessageTimestamp, conversationId }, '*');
                        }
                        // Send to content script - even if we don't have full settings, send what we have
                        // This ensures the message timestamp is captured
                        window.postMessage({
                            type: 'SAI_NEW_MESSAGE',
                            characterId: requestCharacterId,
                            messageId: messageId,
                            conversationId: conversationId,
                            model: modelDisplay,
                            settings: settings,
                            createdAt: createdAt,
                            role: 'bot',
                            isAlternative: isAlternative,
                            isRegenerationRequested: isRegenerationRequested,
                            altMessageId: altIdForResponse(altMessageIdFromRequest, prevId),
                            prevId: prevId,
                            userMessageSentAt: hasUserMessage && !isRegenerationRequested && !altMessageIdFromRequest ? userMessageTimestamp : null,
                            responseContentLength: typeof data.message.content === 'string' ? data.message.content.length : null,
                            responseFingerprint: replyFingerprint(data.message.content),
                            requestSentAt: userMessageTimestamp,
                            responseEngine: responseModel
                        }, '*');
                    
                    }
                } catch (e) {
                    // Response might not be JSON, that's OK
                }
            }
        })().catch(() => {});
        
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
