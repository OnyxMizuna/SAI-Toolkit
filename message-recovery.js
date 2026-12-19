// message-recovery.js — Message recovery (Recover button on SpicyChat's error banner)
//
// Moved out of content.js (refactor step 3). Loaded before content.js by the manifest; it only
// defines functions. Anything shared with content.js goes through globalThis.SAI: content.js
// registers what this file uses, and this file registers what content.js calls.
(function () {
    'use strict';
    const SAI = globalThis.SAI || (globalThis.SAI = {});

    
    // =========================================================================
    // MESSAGE RECOVERY
    // =========================================================================
    //
    // PROBLEM
    //   When SpicyChat's chat backend is degraded — Cloudflare 502, CORS
    //   preflight failures, request timeouts, or transient network drops —
    //   the user's typed message is lost without warning. The UX is:
    //
    //     1. User types a long, carefully-considered message.
    //     2. User presses Send. The textarea is cleared instantly.
    //     3. Several seconds later a generic red "Oops! Something went
    //        wrong. Please try again." banner appears with a Resubmit button.
    //     4. The site keeps the message in memory only as long as that
    //        banner is on screen for the most-recent failure. Reload the
    //        page, navigate away, dismiss the banner, or trigger a different
    //        error on top of this one, and the original text is gone.
    //
    //   For users who write multi-paragraph messages this is severely
    //   frustrating: the work disappears between the moment they hit Send
    //   and the moment they realize the request failed.
    //
    // WHAT THIS FEATURE DOES
    //   When the user opts in via the "Message Recovery" checkbox in the
    //   Features tab of the S.AI Settings modal:
    //
    //     - The page-context interceptor (xhr-intercept.js) snapshots the
    //       outgoing message text at the moment of POST /chat. The
    //       textarea has already been cleared by SpicyChat at this point,
    //       so we read the message from the request body that we already
    //       have visibility into for model-override and stats purposes.
    //     - If the request fails (XHR error/timeout/abort/status>=400, or
    //       fetch throws/returns !ok) we hand the snapshot to the content
    //       script, which persists it to chrome.storage.local under the
    //       'failedMessages' key. Successful sends never persist anything.
    //     - When the "Oops!" banner appears, we inject a "Recover message"
    //       button next to SpicyChat's "Resubmit" button. Clicking it
    //       refills the chat textarea with the most-recent failed message
    //       and removes that entry from the queue.
    //
    // WHY OPT-IN
    //   Capturing message *content* is materially different from the rest
    //   of the extension's network observation, which is metadata-only
    //   (model name, settings, message IDs, timestamps). Even though no
    //   data leaves the browser, persisting message text to local storage
    //   warrants explicit informed consent. The default is OFF, the
    //   privacy disclosure has been updated, and the toggle lives in the
    //   Features tab next to other content-touching settings.
    //
    // STORAGE / EVICTION
    //   - Key: 'failedMessages'  (chrome.storage.local)
    //   - Cap: 50 entries, FIFO. Old entries are evicted when the cap is
    //     hit so a long outage can't blow up storage.
    //   - On recovery, the entry is removed from the queue.
    //   - Disabling the feature does not auto-clear the queue (so the
    //     user can recover anything that was already captured) but no
    //     new entries are added until it is re-enabled.
    //   - "Clear All Data" wipes everything including this queue.

    let messageRecoveryActive = false;

    async function initMessageRecovery() {
        const enabled = await storage.get('messageRecoveryEnabled', false);
        messageRecoveryActive = enabled;
        debugLog('[MsgRecovery] Init, enabled:', enabled);
        // Tell the page-context interceptor whether to capture message text.
        // Sent regardless of the value so we explicitly disable on every
        // page load (rather than relying on the page-context script's
        // localStorage fallback, which could drift if the user disabled
        // the feature in another tab).
        window.postMessage({
            type: 'SAI_SET_MESSAGE_RECOVERY',
            enabled: !!enabled
        }, '*');
    }

    // Find the "Oops! Something went wrong" error banner.
    // The banner DOM (per the captured chat-page reference) contains a
    // <p class="text-red-12"> with the literal "Oops!" text and is sibling
    // to a Resubmit button. We match on the text rather than fragile
    // utility-class chains so the selector survives Tailwind class shuffles.
    function findOopsBanner() {
        const candidates = document.querySelectorAll('p.text-red-12, p[class*="text-red"]');
        for (const p of candidates) {
            const txt = (p.textContent || '').trim();
            if (txt.startsWith('Oops!') || txt.includes('Something went wrong')) {
                // Walk up to the row that contains the Resubmit button so we
                // can place our button as its sibling.
                let row = p.closest('div');
                for (let i = 0; i < 6 && row; i++) {
                    if (row.querySelector('button')) return row;
                    row = row.parentElement;
                }
                return p.parentElement;
            }
        }
        return null;
    }

    // Index of the newest saved failure that belongs to THIS chat, or -1. Matches the
    // conversation id when both sides have one; otherwise (a brand-new chat whose
    // first send failed, or a /chat/{character} URL) falls back to the character.
    // Without this, Recover put another chat's text in this chat's composer.
    function findRecoverableIndex(list) {
        const conv = SAI.getCurrentConversationId();
        const character = SAI.getCurrentCharacterId();
        for (let i = list.length - 1; i >= 0; i--) {
            const e = list[i];
            if (!e || typeof e.message !== 'string') continue;
            if (conv && e.conversationId) { if (e.conversationId === conv) return i; continue; }
            if (character && e.characterId === character) return i;
        }
        return -1;
    }

    // Inject the "Recover message" button next to Resubmit. Idempotent —
    // safe to call repeatedly from the periodic mutation observer.
    async function injectRecoverButtonIfNeeded() {
        if (!messageRecoveryActive) return;
        const banner = findOopsBanner();
        if (!banner) return;
        if (banner.querySelector('.sai-recover-btn')) return;

        const failedMessages = await storage.get('failedMessages', []);
        if (!Array.isArray(failedMessages) || findRecoverableIndex(failedMessages) < 0) return;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sai-recover-btn';
        // Match SpicyChat's existing red Resubmit button styling so it
        // looks like a first-class part of the banner.
        btn.style.cssText = [
            'display:inline-flex',
            'align-items:center',
            'justify-content:center',
            'gap:6px',
            'padding:0 8px',
            'height:28px',
            'margin-left:6px',
            'border:1px solid rgba(255,255,255,0.25)',
            'border-radius:6px',
            'background:transparent',
            'color:#fff',
            'font:500 13px/1 -apple-system,system-ui,Segoe UI,Roboto,sans-serif',
            'cursor:pointer',
            'white-space:nowrap'
        ].join(';');
        btn.textContent = 'Recover message';
        btn.title = 'Restore the message you tried to send before the error';
        btn.addEventListener('click', onRecoverButtonClick);

        // Try to place next to the Resubmit button; otherwise append.
        const resubmit = Array.from(banner.querySelectorAll('button')).find(b =>
            (b.textContent || '').trim().toLowerCase().includes('resubmit')
        );
        if (resubmit && resubmit.parentElement) {
            resubmit.parentElement.appendChild(btn);
        } else {
            banner.appendChild(btn);
        }
        debugLog('[MsgRecovery] Recover button injected');
    }

    async function onRecoverButtonClick(ev) {
        ev.preventDefault();
        ev.stopPropagation();

        const list = await storage.get('failedMessages', []);
        const idx = Array.isArray(list) ? findRecoverableIndex(list) : -1;
        if (idx < 0) {
            SAI.showNotification('No saved message to recover for this chat');
            return;
        }
        const entry = list[idx];

        // Find the chat input textarea. The reference chat-page has a single
        // <textarea placeholder="Message...">. We use that as the primary
        // selector and fall back to the only visible textarea on the page.
        const textarea = SAIDom.findComposer();

        if (!textarea) {
            // No input found — fall back to clipboard so the message isn't
            // lost a second time.
            try {
                await navigator.clipboard.writeText(entry.message);
                SAI.showNotification('Message copied to clipboard (no input field found)');
            } catch (e) {
                SAI.showNotification('Could not recover automatically — see extension storage');
                return;
            }
        } else {
            // React-controlled inputs need the native setter so React's
            // synthetic event system picks up the change. setting .value
            // directly is silently overwritten on next render.
            const proto = Object.getPrototypeOf(textarea);
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) {
                setter.call(textarea, entry.message);
            } else {
                textarea.value = entry.message;
            }
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            textarea.dispatchEvent(new Event('change', { bubbles: true }));
            textarea.focus();
            SAI.showNotification('Message recovered');
        }

        // Drop the recovered entry (by id — re-read so a failure saved meanwhile is kept).
        const latest = await storage.get('failedMessages', []);
        if (Array.isArray(latest)) {
            await storage.set('failedMessages', latest.filter(e => !(e && e.id === entry.id)));
        }

        // Remove our button — the banner will go away on its own when
        // the user types or the site clears it, but the button has done
        // its job for this entry.
        const btn = document.querySelector('.sai-recover-btn');
        if (btn) btn.remove();
    }

    Object.defineProperties(SAI, {
        findOopsBanner: { get: () => findOopsBanner, configurable: true },
        initMessageRecovery: { get: () => initMessageRecovery, configurable: true },
        injectRecoverButtonIfNeeded: { get: () => injectRecoverButtonIfNeeded, configurable: true },
    });
})();
