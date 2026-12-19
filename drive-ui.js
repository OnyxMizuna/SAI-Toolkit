// drive-ui.js — Drive sign-in prompt and Drive UI events
//
// Moved out of content.js (refactor step 3). Loaded before content.js by the manifest; it only
// defines functions. Anything shared with content.js goes through globalThis.SAI: content.js
// registers what this file uses, and this file registers what content.js calls.
(function () {
    'use strict';
    const SAI = globalThis.SAI || (globalThis.SAI = {});


    // ---- Drive auth error helpers ----

    function clearDriveAuthError() {
        SAI.driveAuthErrorMessage = null;
        const sb = document.getElementById('sai-toolkit-sidebar-btn');
        const mb = document.getElementById('sai-toolkit-mobile-btn');
        if (sb) sb.style.color = '';
        if (mb) mb.style.color = '';
    }

    function showDriveAuthModal() {
        const existing = document.getElementById('sai-drive-auth-modal');
        if (existing) return;

        const overlay = document.createElement('div');
        overlay.id = 'sai-drive-auth-modal';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:10000010;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;';

        const card = document.createElement('div');
        card.style.cssText = 'background:#1f2937;border-radius:12px;padding:1.5rem 2rem;display:flex;flex-direction:column;gap:0.75rem;min-width:300px;max-width:380px;box-shadow:0 20px 60px rgba(0,0,0,0.5);border:1px solid #dc2626;';

        const titleEl = document.createElement('div');
        titleEl.textContent = 'Google Drive Sign-in Required';
        titleEl.style.cssText = 'color:#f9fafb;font-size:14px;font-weight:600;';

        const descEl = document.createElement('div');
        descEl.textContent = 'Your Drive session has expired. Sign in again to resume auto-sync.';
        descEl.style.cssText = 'color:#9ca3af;font-size:12px;line-height:1.5;';

        const statusEl = document.createElement('div');
        statusEl.style.cssText = 'font-size:11px;min-height:1em;color:#9ca3af;';

        const btns = document.createElement('div');
        btns.style.cssText = 'display:flex;flex-direction:column;gap:0.4rem;margin-top:0.25rem;';

        const signInBtn = document.createElement('button');
        signInBtn.textContent = 'Sign in to Google Drive';
        signInBtn.style.cssText = 'padding:0.5rem 1rem;border-radius:6px;border:1px solid #3b82f6;background:#1d4ed8;color:#fff;font-size:12px;cursor:pointer;';

        const laterBtn = document.createElement('button');
        laterBtn.textContent = 'Later';
        laterBtn.style.cssText = 'padding:0.25rem;border:none;background:transparent;color:#6b7280;font-size:11px;cursor:pointer;text-align:center;';

        signInBtn.onclick = async () => {
            signInBtn.disabled = true;
            signInBtn.textContent = 'Signing in…';
            statusEl.textContent = '';
            try {
                const result = await new Promise((resolve, reject) => {
                    SAI.runtimeAPI.runtime.sendMessage(
                        { type: 'SAI_DRIVE_SYNC', syncStats: true, syncSettings: false, syncStyle: false },
                        (res) => {
                            const err = SAI.runtimeAPI.runtime.lastError;
                            if (err) reject(new Error(err.message));
                            else resolve(res);
                        }
                    );
                });
                if (result && result.success) {
                    clearDriveAuthError();
                    overlay.remove();
                } else {
                    statusEl.textContent = (result && result.error) || 'Sign-in failed.';
                    statusEl.style.color = '#dc2626';
                    signInBtn.disabled = false;
                    signInBtn.textContent = 'Sign in to Google Drive';
                }
            } catch (err) {
                statusEl.textContent = err.message || 'Sign-in failed.';
                statusEl.style.color = '#dc2626';
                signInBtn.disabled = false;
                signInBtn.textContent = 'Sign in to Google Drive';
            }
        };

        laterBtn.onclick = () => overlay.remove();

        btns.appendChild(signInBtn);
        btns.appendChild(laterBtn);
        card.appendChild(titleEl);
        card.appendChild(descEl);
        card.appendChild(statusEl);
        card.appendChild(btns);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
    }


    // Drive UI events (see dispatchDriveUiEvent in content.js). content.js installs this as the
    // handler once initializeMainCode() has registered the stats helpers it calls.
    function handleDriveUiEvent(message) {
        try {
            if (message.type === 'SAI_DRIVE_SYNC_COMPLETE') {
                debugLog('[Sync] SAI_DRIVE_SYNC_COMPLETE received — invalidating cache and re-rendering stats');
                SAI.invalidateStatsCache();
                setTimeout(() => SAI.processMessagesForStats(false), 300);
            } else if (message.type === 'SAI_DRIVE_AUTH_REQUIRED') {
                debugLog('[Sync] SAI_DRIVE_AUTH_REQUIRED received — showing auth modal');
                SAI.driveAuthErrorMessage = 'Drive sync: sign-in required';
                const sb = document.getElementById('sai-toolkit-sidebar-btn');
                const mb = document.getElementById('sai-toolkit-mobile-btn');
                if (sb) sb.style.color = '#dc2626';
                if (mb) mb.style.color = '#dc2626';
                SAI.showDriveAuthModal();
            } else if (message.type === 'SAI_DRIVE_SIGNED_IN') {
                // A Google sign-in finished after the background page was restarted mid-sign-in,
                // so the sync that started it was lost. The tokens are stored; ask for a retry.
                debugLog('[Sync] SAI_DRIVE_SIGNED_IN received');
                SAI.showNotification('Signed in to Google Drive — tap Sync Now to finish syncing.');
            }
        } catch (error) {
            console.warn('[Sync] Drive UI event failed:', message.type, error?.message);
        }
    }

    Object.defineProperties(SAI, {
        handleDriveUiEvent: { get: () => handleDriveUiEvent, configurable: true },
        showDriveAuthModal: { get: () => showDriveAuthModal, configurable: true },
    });
})();
