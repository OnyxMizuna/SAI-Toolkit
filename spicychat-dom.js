// spicychat-dom.js — how the toolkit recognises SpicyChat's own page (refactor step 4)
//
// SpicyChat changes its markup without notice. Everything that depends on that
// markup and is shared by more than one feature lives here, so a redesign is
// fixed in one place and every feature keeps agreeing on what it sees:
//
//   - native panels (Generation Settings, Memories): nativePanels, panelKind,
//     findNativePanel, isNativePanel
//   - chat messages: MESSAGE_WRAPPER, messageWrappers, messageWrapperOf,
//     findVersionCounter
//   - the message box: findComposer
//   - route changes: onRouteChange (one shared poll for every feature)
//
// Loaded by the manifest before the feature scripts and content.js; it only
// defines functions, exposed as globalThis.SAIDom. No dependencies.
(function (root) {
    'use strict';

    // ---- Native panels ------------------------------------------------------
    // SpicyChat's centred panels (Generation Settings, Memories, Select a Model …)
    // are fixed divs positioned at left/top 50%. Older builds set that inline.
    const NATIVE_PANEL = [
        'div.fixed.left-1\\/2.top-1\\/2',
        'div.fixed[class*="left-1/2"][class*="top-1/2"]',
        'div.fixed[style*="left: 50%"]',
        'div.fixed[style*="left:50%"]'
    ].join(', ');
    // Anything that can own a heading: a heading belongs to the nearest of these.
    const PANEL_OWNER = 'div.fixed, [role="dialog"], [aria-modal="true"], dialog';
    const PANEL_HEADING = 'p.text-heading-6, h1, h2, h3, h4, [role="heading"], p[class*="heading"]';
    // Panel title (lowercase, single spaces) → kind. Unknown or translated titles
    // give null, and features then leave the panel as SpicyChat drew it.
    const PANEL_KINDS = { 'generation settings': 'generation', 'memories': 'memories' };

    const normalize = (text) => String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();

    // The panel's own title: its first heading that isn't inside a nested panel.
    // SpicyChat's title style (p.text-heading-6) wins over other heading tags.
    function panelTitle(panel, ownerSelector = PANEL_OWNER) {
        if (!panel || !panel.querySelectorAll) return null;
        const own = Array.from(panel.querySelectorAll(PANEL_HEADING)).filter(node => {
            const owner = node.parentElement && node.parentElement.closest(ownerSelector);
            return owner === panel || !owner || !panel.contains(owner);
        });
        const heading = own.find(node => node.matches('p.text-heading-6')) || own[0];
        return heading ? normalize(heading.textContent) : null;
    }

    // 'generation' | 'memories' | null, from the panel's own title.
    function panelKind(panel, ownerSelector) {
        return PANEL_KINDS[panelTitle(panel, ownerSelector)] || null;
    }

    // A panel without a recognisable title that still has the Generation Settings
    // controls: the model label plus four sliders (Max Tokens, Temperature, Top P,
    // Top K). Kept from the older detection for builds that drop the title.
    function looksLikeGenerationSettings(panel) {
        const text = panel.textContent || '';
        if (!text.includes('Inference Model') && !(text.includes('Temperature') && text.includes('Top P') && text.includes('Top K'))) return false;
        return panel.querySelectorAll('input[type="range"]').length >= 4;
    }

    function nativePanels(scope = document) {
        return Array.from(scope.querySelectorAll(NATIVE_PANEL));
    }

    // Is this node a panel of that kind? Used on nodes a MutationObserver reports.
    function isNativePanel(node, kind) {
        if (!node || node.nodeType !== 1 || !node.matches('div.fixed')) return false;
        if (panelKind(node) === kind) return true;
        return kind === 'generation' && node.matches(NATIVE_PANEL) && looksLikeGenerationSettings(node);
    }

    // The open panel of that kind, or null. Searches centred panels first, then any
    // fixed div (the Memories panel has not always been centred).
    function findNativePanel(kind, scope = document) {
        const centred = nativePanels(scope);
        return centred.find(panel => panelKind(panel) === kind) ||
            (kind === 'generation' ? centred.find(looksLikeGenerationSettings) : null) ||
            Array.from(scope.querySelectorAll('div.fixed')).find(panel => !centred.includes(panel) && panelKind(panel) === kind) ||
            null;
    }

    // ---- Chat messages ------------------------------------------------------
    // One row of the chat (a user message, a reply or a generated image).
    const MESSAGE_WRAPPER = 'div.w-full.flex.mb-lg';

    function messageWrappers(scope = document) {
        return Array.from(scope.querySelectorAll(MESSAGE_WRAPPER));
    }
    function messageWrapperOf(node) {
        return node && node.closest ? node.closest(MESSAGE_WRAPPER) : null;
    }
    // The "2/3" counter of a reply with several versions. A generated image's
    // own pager (span[data-testid="MediaSetPagerControls-Position"]) is not one.
    function findVersionCounter(wrapper) {
        if (!wrapper) return null;
        return Array.from(wrapper.querySelectorAll('p.text-label-md')).find(
            node => /^\d+\/\d+$/.test(node.textContent.trim())) || null;
    }

    // ---- Message box --------------------------------------------------------
    function findComposer() {
        const exact = document.querySelector('textarea[placeholder="Message..."]');
        if (exact) return exact;
        const all = Array.from(document.querySelectorAll('textarea'));
        return all.find(t => t.offsetParent !== null) || all[0] || null;
    }

    // ---- Route changes ------------------------------------------------------
    // SpicyChat's router replaces history.pushState after content scripts run, so
    // wrapping it never sees in-app navigation (confirmed live), and the Navigation
    // API is missing in Firefox. One shared 300 ms poll of location.href instead of
    // one per feature. fn({ href, pathname, previousHref, previousPathname }).
    const ROUTE_POLL_MS = 300;
    const routeListeners = new Set();
    let routeTimer = null;
    let lastHref = null, lastPathname = null;

    function pollRoute() {
        const href = root.location.href;
        if (href === lastHref) return;
        const change = { href, pathname: root.location.pathname, previousHref: lastHref, previousPathname: lastPathname };
        lastHref = href;
        lastPathname = change.pathname;
        for (const fn of Array.from(routeListeners)) {
            try { fn(change); } catch (e) { console.error('[SAIDom] route listener failed:', e); }
        }
    }
    // Returns a function that removes the listener.
    function onRouteChange(fn) {
        if (typeof fn !== 'function') throw new TypeError('onRouteChange needs a function');
        if (!routeTimer) {
            lastHref = root.location.href;
            lastPathname = root.location.pathname;
            routeTimer = setInterval(pollRoute, ROUTE_POLL_MS);
        }
        routeListeners.add(fn);
        return () => {
            routeListeners.delete(fn);
            if (!routeListeners.size && routeTimer) { clearInterval(routeTimer); routeTimer = null; }
        };
    }

    root.SAIDom = Object.freeze({
        NATIVE_PANEL, MESSAGE_WRAPPER,
        nativePanels, panelTitle, panelKind, isNativePanel, findNativePanel, looksLikeGenerationSettings,
        messageWrappers, messageWrapperOf, findVersionCounter,
        findComposer,
        onRouteChange
    });
})(globalThis);
