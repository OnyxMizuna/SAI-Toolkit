// changelog-ui.js — What's New and changelog dialogs
//
// Moved out of content.js (refactor step 3). Loaded before content.js by the manifest; it only
// defines functions. Anything shared with content.js goes through globalThis.SAI: content.js
// registers what this file uses, and this file registers what content.js calls.
(function () {
    'use strict';
    const SAI = globalThis.SAI || (globalThis.SAI = {});


    // =============================================================================
    // ===              CHANGELOG DATA + MODAL SHELL (shared)                   ===
    // =============================================================================
    // Release notes live in changelog.json (one small, easy-to-edit file) instead
    // of being hardcoded here. Add a new version entry there on every release.
    let _changelogCache = null;
    let _lastRenderedUpdateVersion = null;

    async function loadChangelogData() {
        if (_changelogCache) return _changelogCache;
        try {
            const api = typeof browser !== 'undefined' ? browser : chrome;
            const res = await fetch(api.runtime.getURL('changelog.json'));
            const data = await res.json();
            _changelogCache = Array.isArray(data) ? data : [];
        } catch (err) {
            console.error('[Core] Failed to load changelog.json:', err);
            _changelogCache = [];
        }
        return _changelogCache;
    }

    function buildFallbackChangelogEntry(version) {
        return {
            version,
            date: new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
            features: ["Release notes for this version haven't been published yet — check back soon."]
        };
    }

    // Shared shadow-DOM shell (backdrop + modal + styles) used by both the
    // single-version update toast and the multi-version history viewer below.
    function createChangelogModalShell() {
        let root = document.getElementById('update-notification-root');
        if (root) {
            root.remove(); // Remove if already exists
        }

        root = document.createElement('div');
        root.id = 'update-notification-root';
        root.style.cssText = 'position: fixed; inset: 0; pointer-events: none; z-index: 10000005;';
        document.body.appendChild(root);

        const shadow = root.attachShadow({ mode: 'open' });

        // Styles
        const style = document.createElement('style');
        style.textContent = `
            * { box-sizing: border-box; }

            .backdrop {
                position: fixed;
                inset: 0;
                background: rgba(0, 0, 0, 0.4);
                backdrop-filter: blur(4px);
                z-index: 10000005;
                pointer-events: auto;
                animation: fadeIn 0.2s ease-out;
            }

            @keyframes fadeIn {
                from { opacity: 0; }
                to { opacity: 1; }
            }

            @keyframes slideIn {
                from {
                    opacity: 0;
                    transform: translate(-50%, -45%);
                }
                to {
                    opacity: 1;
                    transform: translate(-50%, -50%);
                }
            }

            .modal {
                position: fixed;
                left: 50%;
                top: 50%;
                transform: translate(-50%, -50%);
                background: white;
                border-radius: 16px;
                width: 480px;
                max-width: 95vw;
                max-height: 85vh;
                z-index: 10000006;
                pointer-events: auto;
                display: flex;
                flex-direction: column;
                padding: 0;
                box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04);
                animation: slideIn 0.3s ease-out;
            }

            @media (max-width: 480px) {
                .modal {
                    width: 100%;
                    max-width: 100vw;
                    max-height: 100vh;
                    /* iOS Safari: 100vh includes the area under the toolbar, which
                       pushed the footer's Close button off-screen. dvh tracks the
                       actually-visible viewport; vh above stays as the fallback. */
                    max-height: 100dvh;
                    border-radius: 0;
                }
                .modal-footer {
                    padding-bottom: calc(1rem + env(safe-area-inset-bottom, 0px));
                }
            }

            /* Always-reachable dismiss control. On phones the modal covers the
               whole backdrop, so tap-outside-to-close isn't available there. */
            .modal-x {
                position: absolute;
                top: calc(0.5rem + env(safe-area-inset-top, 0px));
                right: 0.5rem;
                width: 40px;
                height: 40px;
                border: none;
                border-radius: 50%;
                background: transparent;
                color: #6b7280;
                font-size: 1.5rem;
                line-height: 1;
                cursor: pointer;
                touch-action: manipulation;
                z-index: 1;
            }
            .modal-x:hover { background: rgba(0, 0, 0, 0.06); }
            @media (prefers-color-scheme: dark) {
                .modal-x { color: #9ca3af; }
                .modal-x:hover { background: rgba(255, 255, 255, 0.08); }
            }

            @media (prefers-color-scheme: dark) {
                .modal {
                    background: #1a1a1a;
                    color: white;
                }
            }

            .modal-header {
                padding: 1.5rem 1.5rem 1rem 1.5rem;
                border-bottom: 1px solid #e5e7eb;
                text-align: center;
            }

            @media (prefers-color-scheme: dark) {
                .modal-header {
                    border-color: #404040;
                }
            }

            .update-icon {
                width: 48px;
                height: 48px;
                margin: 0 auto 0.75rem auto;
                background: linear-gradient(135deg, #3b82f6 0%, #8b5cf6 100%);
                border-radius: 50%;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 24px;
            }

            .modal-title {
                font-size: 1.25rem;
                font-weight: 700;
                margin-bottom: 0.25rem;
                color: #111827;
            }

            @media (prefers-color-scheme: dark) {
                .modal-title {
                    color: #f9fafb;
                }
            }

            .modal-date {
                font-size: 0.875rem;
                color: #6b7280;
            }

            @media (prefers-color-scheme: dark) {
                .modal-date {
                    color: #9ca3af;
                }
            }

            .modal-body {
                padding: 1.5rem;
                overflow-y: auto;
                flex: 1;
            }

            .changelog-title {
                font-size: 0.875rem;
                font-weight: 600;
                color: #6b7280;
                text-transform: uppercase;
                letter-spacing: 0.05em;
                margin-bottom: 0.75rem;
            }

            @media (prefers-color-scheme: dark) {
                .changelog-title {
                    color: #9ca3af;
                }
            }

            .changelog-list {
                list-style: none;
                padding: 0;
                margin: 0;
                display: flex;
                flex-direction: column;
                gap: 0.5rem;
            }

            .changelog-item {
                padding-left: 1.5rem;
                position: relative;
                font-size: 0.9375rem;
                line-height: 1.6;
                color: #374151;
            }

            @media (prefers-color-scheme: dark) {
                .changelog-item {
                    color: #d1d5db;
                }
            }

            .changelog-item::before {
                content: "✓";
                position: absolute;
                left: 0;
                color: #10b981;
                font-weight: bold;
            }

            .modal-footer {
                padding: 1rem 1.5rem;
                border-top: 1px solid #e5e7eb;
                display: flex;
                justify-content: center;
                flex-wrap: wrap;
                gap: 0.75rem;
            }

            @media (prefers-color-scheme: dark) {
                .modal-footer {
                    border-color: #404040;
                }
            }

            .btn-close {
                background: #3b82f6;
                color: white;
                border: none;
                border-radius: 8px;
                padding: 0.625rem 2rem;
                font-size: 0.9375rem;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.2s;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            }

            .btn-close:hover {
                background: #2563eb;
                transform: translateY(-1px);
                box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
            }

            .btn-close:active {
                transform: translateY(0);
            }

            .btn-secondary {
                background: transparent;
                color: #374151;
                border: 1px solid #d1d5db;
                border-radius: 8px;
                padding: 0.625rem 1.25rem;
                font-size: 0.9375rem;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.2s;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            }

            .btn-secondary:hover {
                background: #f3f4f6;
                border-color: #9ca3af;
            }

            @media (prefers-color-scheme: dark) {
                .btn-secondary {
                    color: #d1d5db;
                    border-color: #4b5563;
                }
                .btn-secondary:hover {
                    background: #374151;
                }
            }

            .history-version-block {
                text-align: left;
                padding-bottom: 1rem;
                margin-bottom: 1rem;
                border-bottom: 1px solid #e5e7eb;
            }

            .history-version-block:last-child {
                border-bottom: none;
                margin-bottom: 0;
                padding-bottom: 0;
            }

            @media (prefers-color-scheme: dark) {
                .history-version-block {
                    border-color: #404040;
                }
            }

            .history-version-title {
                font-size: 1rem;
                font-weight: 700;
                margin-bottom: 0.125rem;
                color: #111827;
            }

            @media (prefers-color-scheme: dark) {
                .history-version-title {
                    color: #f9fafb;
                }
            }
        `;

        const backdrop = document.createElement('div');
        backdrop.className = 'backdrop';

        const modal = document.createElement('div');
        modal.className = 'modal';
        modal.addEventListener('click', (e) => e.stopPropagation());

        const xBtn = document.createElement('button');
        xBtn.className = 'modal-x';
        xBtn.type = 'button';
        xBtn.setAttribute('aria-label', 'Close');
        xBtn.textContent = '×';
        modal.appendChild(xBtn);

        shadow.appendChild(style);
        shadow.appendChild(backdrop);
        shadow.appendChild(modal);

        return { root, backdrop, modal, xBtn };
    }

    function closeChangelogModal(root, backdrop, modal) {
        backdrop.style.animation = 'fadeIn 0.2s ease-out reverse';
        modal.style.animation = 'slideIn 0.2s ease-out reverse';
        setTimeout(() => root.remove(), 200);
    }

    // Single-version "toast" shown right after an update. Marks the version as
    // seen in storage on dismiss, so it won't show again for this version.
    async function showUpdateNotificationModal(version) {
        debugLog('[Core] Showing update notification for version:', version);

        // Guard against the load-time check and the background push message
        // both trying to render the same version's modal within a moment of
        // each other.
        if (_lastRenderedUpdateVersion === version && document.getElementById('update-notification-root')) {
            debugLog('[Core] Update modal already showing for', version, '- skipping duplicate');
            return;
        }
        _lastRenderedUpdateVersion = version;
        // The pending flag is cleared only when the user acknowledges the modal (below) — a
        // reload while the changelog loads or the modal is open must not lose the notes.

        const changelog = await loadChangelogData();
        const entry = changelog.find(e => e.version === version) || buildFallbackChangelogEntry(version);

        const { root, backdrop, modal, xBtn } = createChangelogModalShell();

        // Create modal header
        const modalHeader = document.createElement('div');
        modalHeader.className = 'modal-header';

        // Add "S.AI Toolkit updated!" at the top
        const updateAnnouncement = document.createElement('div');
        updateAnnouncement.style.cssText = 'font-size: 0.875rem; font-weight: 600; color: #3b82f6; margin-bottom: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em;';
        updateAnnouncement.textContent = 'S.AI Toolkit updated!';

        const updateIcon = document.createElement('div');
        updateIcon.className = 'update-icon';
        updateIcon.textContent = '🎉';

        const modalTitle = document.createElement('div');
        modalTitle.className = 'modal-title';
        modalTitle.textContent = `Version ${entry.version}`;

        const modalDate = document.createElement('div');
        modalDate.className = 'modal-date';
        modalDate.textContent = entry.date;

        modalHeader.appendChild(updateAnnouncement);
        modalHeader.appendChild(updateIcon);
        modalHeader.appendChild(modalTitle);
        modalHeader.appendChild(modalDate);

        // Create modal body
        const modalBody = document.createElement('div');
        modalBody.className = 'modal-body';

        const changelogTitle = document.createElement('div');
        changelogTitle.className = 'changelog-title';
        changelogTitle.textContent = "What's New";

        const changelogList = document.createElement('ul');
        changelogList.className = 'changelog-list';

        (entry.features || []).forEach(feature => {
            const li = document.createElement('li');
            li.className = 'changelog-item';
            li.textContent = feature;
            changelogList.appendChild(li);
        });

        modalBody.appendChild(changelogTitle);
        modalBody.appendChild(changelogList);

        // Create modal footer
        const modalFooter = document.createElement('div');
        modalFooter.className = 'modal-footer';

        const viewChangelogBtn = document.createElement('button');
        viewChangelogBtn.className = 'btn-secondary';
        viewChangelogBtn.id = 'view-changelog-btn';
        viewChangelogBtn.textContent = 'View Changelog';

        const closeBtn = document.createElement('button');
        closeBtn.className = 'btn-close';
        closeBtn.id = 'close-btn';
        closeBtn.textContent = 'Got it!';

        modalFooter.appendChild(viewChangelogBtn);
        modalFooter.appendChild(closeBtn);

        modal.appendChild(modalHeader);
        modal.appendChild(modalBody);
        modal.appendChild(modalFooter);

        async function closeModal() {
            // Mark this version as seen
            await storage.set('lastSeenVersion', version);
            try { await storage.remove('showUpdateNotification'); } catch (_) {}
            debugLog('[Core] Update notification dismissed, marked version as seen:', version);
            closeChangelogModal(root, backdrop, modal);
        }

        closeBtn.addEventListener('click', closeModal);
        xBtn.addEventListener('click', closeModal);
        backdrop.addEventListener('click', closeModal);

        // Give the user a way to see previous releases' notes too, not just
        // this one. Counts as acknowledging the update (marks lastSeenVersion)
        // so the toast doesn't come back on the next page load - it just
        // hands off straight into the history viewer instead of animating
        // closed first (createChangelogModalShell tears down this modal's
        // root for us when the history modal builds its own).
        viewChangelogBtn.addEventListener('click', async () => {
            await storage.set('lastSeenVersion', version);
            try { await storage.remove('showUpdateNotification'); } catch (_) {}
            debugLog('[Core] Update notification dismissed via View Changelog, marked version as seen:', version);
            showChangelogHistoryModal();
        });
    }

    // Multi-version "browse anytime" history viewer. Purely a read action -
    // never touches lastSeenVersion, so it can be opened repeatedly without
    // affecting the update-toast logic above.
    async function showChangelogHistoryModal(limit = 5) {
        debugLog('[Core] Showing changelog history modal');

        const changelog = await loadChangelogData();
        const entries = changelog.slice(0, limit);

        const { root, backdrop, modal, xBtn } = createChangelogModalShell();

        const modalHeader = document.createElement('div');
        modalHeader.className = 'modal-header';

        const headerLabel = document.createElement('div');
        headerLabel.style.cssText = 'font-size: 0.875rem; font-weight: 600; color: #3b82f6; margin-bottom: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em;';
        headerLabel.textContent = 'S.AI Toolkit';

        const updateIcon = document.createElement('div');
        updateIcon.className = 'update-icon';
        updateIcon.textContent = '📋';

        const modalTitle = document.createElement('div');
        modalTitle.className = 'modal-title';
        modalTitle.textContent = "What's New";

        modalHeader.appendChild(headerLabel);
        modalHeader.appendChild(updateIcon);
        modalHeader.appendChild(modalTitle);

        const modalBody = document.createElement('div');
        modalBody.className = 'modal-body';

        if (entries.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'changelog-item';
            empty.style.paddingLeft = '0';
            empty.textContent = 'No release notes available yet.';
            modalBody.appendChild(empty);
        } else {
            entries.forEach(entry => {
                const block = document.createElement('div');
                block.className = 'history-version-block';

                const versionTitle = document.createElement('div');
                versionTitle.className = 'history-version-title';
                versionTitle.textContent = `Version ${entry.version}`;

                const versionDate = document.createElement('div');
                versionDate.className = 'modal-date';
                versionDate.style.marginBottom = '0.5rem';
                versionDate.textContent = entry.date;

                const list = document.createElement('ul');
                list.className = 'changelog-list';

                (entry.features || []).forEach(feature => {
                    const li = document.createElement('li');
                    li.className = 'changelog-item';
                    li.textContent = feature;
                    list.appendChild(li);
                });

                block.appendChild(versionTitle);
                block.appendChild(versionDate);
                block.appendChild(list);
                modalBody.appendChild(block);
            });
        }

        const modalFooter = document.createElement('div');
        modalFooter.className = 'modal-footer';

        const closeBtn = document.createElement('button');
        closeBtn.className = 'btn-close';
        closeBtn.textContent = 'Close';

        modalFooter.appendChild(closeBtn);

        modal.appendChild(modalHeader);
        modal.appendChild(modalBody);
        modal.appendChild(modalFooter);

        function closeModal() {
            closeChangelogModal(root, backdrop, modal);
        }

        closeBtn.addEventListener('click', closeModal);
        xBtn.addEventListener('click', closeModal);
        backdrop.addEventListener('click', closeModal);
    }

    // =============================================================================
    // ===                 UPDATE NOTIFICATION CHECK                            ===
    // =============================================================================
    // Check for update notification on page load
    async function checkForUpdateNotification() {
        try {
            // Read directly from storage (bypass cache) to get fresh values set by background script
            const result = await (typeof browser !== 'undefined' ? browser : chrome).storage.local.get({
                'showUpdateNotification': false,
                'updatedToVersion': null,
                'lastSeenVersion': null
            });
            
            const showUpdate = result.showUpdateNotification;
            const newVersion = result.updatedToVersion;
            const lastSeenVersion = result.lastSeenVersion;

            debugLog('[Core] Update check - showUpdate:', showUpdate, 'newVersion:', newVersion, 'lastSeenVersion:', lastSeenVersion);

            if (showUpdate) {
                // Only show if user hasn't seen this version yet
                if (newVersion && newVersion !== lastSeenVersion) {
                    // Small delay to let page load first. The modal clears the pending flag
                    // itself when it renders, so a reload before then keeps it pending.
                    setTimeout(() => showUpdateNotificationModal(newVersion), 1000);
                } else {
                    debugLog('[Core] User has already seen version:', newVersion);
                    await storage.remove('showUpdateNotification');
                }
            } else {
                debugLog('[Core] No update notification pending');
                
                // Retry check after a short delay in case background script is still writing
                // This handles the race condition when extension just updated
                setTimeout(async () => {
                    try {
                        const retryResult = await (typeof browser !== 'undefined' ? browser : chrome).storage.local.get({
                            'showUpdateNotification': false,
                            'updatedToVersion': null,
                            'lastSeenVersion': null
                        });
                        
                        if (retryResult.showUpdateNotification) {
                            debugLog('[Core] Retry: Found update notification on second check');
                            const retryVersion = retryResult.updatedToVersion;
                            const retryLastSeen = retryResult.lastSeenVersion;
                            
                            if (retryVersion && retryVersion !== retryLastSeen) {
                                showUpdateNotificationModal(retryVersion);   // the flag is cleared when the user dismisses it
                            } else {
                                await storage.remove('showUpdateNotification');
                            }
                        }
                    } catch (err) {
                        // Ignore retry errors
                    }
                }, 2000);
            }
        } catch (err) {
            console.error('[Core] Error checking for update notification:', err);
        }
    }

    Object.defineProperties(SAI, {
        checkForUpdateNotification: { get: () => checkForUpdateNotification, configurable: true },
        showChangelogHistoryModal: { get: () => showChangelogHistoryModal, configurable: true },
        showUpdateNotificationModal: { get: () => showUpdateNotificationModal, configurable: true },
    });
})();
