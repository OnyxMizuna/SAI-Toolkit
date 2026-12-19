// auto-story.js — Auto Story mode
//
// Moved out of content.js (refactor step 3). Loaded before content.js by the manifest; it only
// defines functions. Anything shared with content.js goes through globalThis.SAI: content.js
// registers what this file uses, and this file registers what content.js calls.
(function () {
    'use strict';
    const SAI = globalThis.SAI || (globalThis.SAI = {});


    // =========================================================================
    // AUTO STORY MODE
    // =========================================================================
    //
    // WHAT THIS DOES
    //   Story Mode (spicychat.ai/story/{characterId}/{conversationId}) lets the
    //   user seed a scene and then either direct it or click "Continue Story"
    //   to have the model keep writing unattended. This feature adds a toggle
    //   button, injected to the left of the Generation Settings (Sparkles)
    //   button, that repeatedly clicks "Continue Story" for you: turn it on
    //   and the model keeps extending the story on its own until you turn it
    //   back off.
    //
    // HOW IT WORKS
    //   SpicyChat removes the "Continue Story" button from the DOM the moment
    //   a generation starts and re-renders it once the new passage lands, so
    //   we don't need to track a separate "is it generating" flag — a simple
    //   poll for the button's presence already reflects the page's own state.
    //   Every tick: if the toggle is on, we're still on the same story, no
    //   error banner is showing, and the button is present, we click it and
    //   arm a short cooldown before the next click is allowed.
    //
    // SAFETY
    //   - Stops (and turns the toggle off) if SpicyChat's own "Oops!
    //     Something went wrong" banner appears (see findOopsBanner() above),
    //     rather than hammering a failing request.
    //   - Stops if the URL navigates away from this story, or to a different
    //     story entirely, so it can't silently keep writing the wrong chat.
    //   - Hard safety cap on consecutive continues so a detection bug can't
    //     turn this into an unattended, unbounded API-usage loop.
    //   - Runtime-only: the toggle always starts OFF on a fresh page load
    //     rather than persisting/auto-resuming, so reloading the page can't
    //     silently leave it running in the background.

    let autoStoryModeActive = false;
    let autoStoryPollTimer = null;
    let autoStoryNextClickAt = 0;
    let autoStoryClickInFlight = false;
    let autoStoryConversationKey = null;
    let autoStoryContinueCount = 0;
    const AUTO_STORY_MAX_CONTINUES = 1000; // safety net, not a target — see SAFETY above

    // Find the enabled "Continue Story" button. Primary match is the tooltip
    // wrapper SpicyChat renders around it (data-tooltip-content="Continue
    // Story"); falls back to matching on the button's own text so this
    // survives tooltip markup changes, same approach as findOopsBanner().
    function findContinueStoryButton() {
        const wrapper = document.querySelector('div[data-tooltip-content="Continue Story"]');
        const wrapped = wrapper ? wrapper.querySelector('button') : null;
        if (wrapped && !wrapped.disabled) return wrapped;

        const buttons = document.querySelectorAll('button');
        for (const b of buttons) {
            if (!b.disabled && (b.textContent || '').trim() === 'Continue Story') return b;
        }
        return null;
    }

    function getStoryConversationKey() {
        const match = window.location.pathname.match(/\/story\/([^/]+)\/([^/?#]+)/i);
        return match ? match[1] + '/' + match[2] : window.location.pathname;
    }

    function stopAutoStoryMode(reason, opts) {
        opts = opts || {};
        if (!autoStoryModeActive) return;
        autoStoryModeActive = false;
        autoStoryContinueCount = 0;
        if (autoStoryPollTimer) {
            clearInterval(autoStoryPollTimer);
            autoStoryPollTimer = null;
        }
        updateAutoStoryButtonIcon();
        debugLog('[AutoStory] Stopped:', reason);
        if (!opts.silent) {
            SAI.showNotification('Auto Story Mode stopped — ' + reason, true);
        }
    }

    function autoStoryTick() {
        if (!autoStoryModeActive) return;

        if (!SAI.isStoryMode()) {
            stopAutoStoryMode('navigated away from Story Mode');
            return;
        }
        if (getStoryConversationKey() !== autoStoryConversationKey) {
            stopAutoStoryMode('switched to a different story');
            return;
        }
        if (SAI.findOopsBanner()) {
            stopAutoStoryMode('SpicyChat reported an error');
            return;
        }
        if (autoStoryContinueCount >= AUTO_STORY_MAX_CONTINUES) {
            stopAutoStoryMode(`reached the safety limit of ${AUTO_STORY_MAX_CONTINUES} continues`);
            return;
        }
        if (autoStoryClickInFlight || Date.now() < autoStoryNextClickAt) return;

        const btn = findContinueStoryButton();
        if (!btn) return; // still generating, or the story hasn't been started yet

        // The Generation Statistics block for the message that JUST arrived is
        // still being written asynchronously (insertStatsWithRetry retries for
        // up to ~3s before giving up) when this button reappears. Clicking
        // again immediately races that retry loop — the DOM changes underneath
        // it as the next message starts streaming in, and the stats insertion
        // silently fails. pendingNewMessageCount is the same counter that
        // pipeline already uses to track "a bot message landed but its stats
        // aren't confirmed yet" (see insertStatsWithRetry/processMessagesForStats
        // above); waiting for it to clear lets stats catch up before we
        // generate more work for them to race against. It self-clears within
        // that ~3s window even if insertion ultimately fails, so this can
        // never hang Auto Story Mode indefinitely.
        if (SAI.pendingNewMessageCount > 0) {
            debugLog('[AutoStory] Waiting for generation stats to catch up before continuing (pending:', SAI.pendingNewMessageCount, ')');
            return;
        }

        autoStoryClickInFlight = true;
        autoStoryContinueCount++;
        debugLog('[AutoStory] Clicking Continue Story (#' + autoStoryContinueCount + ')');
        btn.click();
        // The button vanishing while SpicyChat generates already paces us —
        // this cooldown is just a floor in case it reappears unexpectedly fast.
        autoStoryNextClickAt = Date.now() + 2000 + Math.random() * 1000;
        setTimeout(() => { autoStoryClickInFlight = false; }, 1500);
    }

    function startAutoStoryMode() {
        if (autoStoryModeActive || !SAI.isStoryMode()) return;
        autoStoryModeActive = true;
        autoStoryContinueCount = 0;
        autoStoryNextClickAt = 0;
        autoStoryConversationKey = getStoryConversationKey();
        updateAutoStoryButtonIcon();
        debugLog('[AutoStory] Started for', autoStoryConversationKey);
        autoStoryPollTimer = setInterval(autoStoryTick, 1000);
        autoStoryTick();
    }

    // Update (or create-time initialize) the toggle button's icon/title to
    // reflect autoStoryModeActive. Called with no argument to refresh the
    // live button after state changes.
    function updateAutoStoryButtonIcon(btn) {
        if (!btn) btn = document.getElementById('sai-auto-story-btn');
        if (!btn) return;

        const on = autoStoryModeActive;
        btn.title = on
            ? 'Auto Story Mode: ON — automatically clicking Continue Story (click to stop)'
            : 'Auto Story Mode: OFF — click to auto-continue the story until you turn it off';
        btn.classList.toggle('sai-auto-story-active', on);

        btn.textContent = '';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', on ? '#3b82f6' : 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('class', 'inline-flex items-center justify-center w-5 h-5' + (on ? ' sai-auto-story-spin' : ''));
        svg.style.opacity = on ? '1' : '0.6';
        // Lucide "repeat" icon — reads as "auto-advance/loop" at a glance.
        svg.innerHTML = '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>';
        btn.appendChild(svg);
    }

    let autoStoryStyleInjected = false;
    function ensureAutoStoryStyle() {
        if (autoStoryStyleInjected) return;
        const style = document.createElement('style');
        style.textContent = `
@keyframes sai-auto-story-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.sai-auto-story-spin { animation: sai-auto-story-pulse 1.5s ease-in-out infinite; }
`;
        document.head.appendChild(style);
        autoStoryStyleInjected = true;
    }

    // Walk up from deepDescendant until we find the node that is a direct
    // child of container, then insert newNode before it. Used because the
    // Sparkles/Generation Settings button in Story Mode's header is wrapped
    // in a couple of layout/tooltip divs rather than being a direct child of
    // the row container itself.
    function insertBeforeContainerChild(container, deepDescendant, newNode) {
        let node = deepDescendant;
        while (node && node.parentElement !== container) {
            node = node.parentElement;
        }
        if (node) {
            container.insertBefore(newNode, node);
        } else {
            container.appendChild(newNode);
        }
    }

    function injectAutoStoryToggleButton() {
        if (typeof SAI.isResizing !== 'undefined' && SAI.isResizing) return;
        if (typeof SAI.sidebarWidthTransitionPending !== 'undefined' && SAI.sidebarWidthTransitionPending) return;
        if (!SAI.isStoryMode()) return;
        if (document.getElementById('sai-auto-story-btn')) return;

        const sparklesBtn = document.querySelector('button[aria-label="Sparkles-button"]');
        if (!sparklesBtn) {
            debugLog('[AutoStory] Generation Settings (Sparkles) button not found');
            return;
        }
        const container = sparklesBtn.closest('.flex.justify-end.items-center.gap-sm') || sparklesBtn.parentElement;

        ensureAutoStoryStyle();

        const toggleBtn = document.createElement('button');
        toggleBtn.id = 'sai-auto-story-btn';
        toggleBtn.type = 'button';
        toggleBtn.setAttribute('aria-label', 'Auto-Story-toggle');
        toggleBtn.className = 'inline-flex items-center justify-center transition-all duration-200 rounded-full bg-transparent border-1 border-solid border-gray-5 text-black dark:border-gray-8 dark:text-white w-9 h-9 cursor-pointer';
        updateAutoStoryButtonIcon(toggleBtn);

        toggleBtn.addEventListener('click', function(e) {
            e.preventDefault();
            e.stopPropagation();
            if (autoStoryModeActive) {
                stopAutoStoryMode('turned off', { silent: true });
            } else {
                startAutoStoryMode();
            }
        });

        insertBeforeContainerChild(container, sparklesBtn, toggleBtn);
        debugLog('[AutoStory] Toggle button injected');
    }

    Object.defineProperties(SAI, {
        injectAutoStoryToggleButton: { get: () => injectAutoStoryToggleButton, configurable: true },
        insertBeforeContainerChild: { get: () => insertBeforeContainerChild, configurable: true },
    });
})();
