// settings-dialog.js — Toolkit settings dialog
//
// Moved out of content.js (refactor step 3). Loaded before content.js by the manifest; it only
// defines functions. Anything shared with content.js goes through globalThis.SAI: content.js
// registers what this file uses, and this file registers what content.js calls.
(function () {
    'use strict';
    const SAI = globalThis.SAI || (globalThis.SAI = {});

    
    // Function to show toolkit settings modal
    async function showToolkitSettingsModal() {
    debugLog('[Core] ===== OPENING SETTINGS MODAL =====');
    debugLog('[Core] Current Sidebar Layout enabled?', await storage.get(SAI.SIDEBAR_LAYOUT_KEY, false));
    // Create or get a dedicated container with SHADOW DOM for complete isolation
        let toolkitRoot = document.getElementById('toolkit-modal-root');
        if (!toolkitRoot) {
            debugLog('[Core] Creating new toolkit-modal-root with Shadow DOM');
            toolkitRoot = document.createElement('div');
            toolkitRoot.id = 'toolkit-modal-root';
            toolkitRoot.className = 'toolkit-modal-container';
            toolkitRoot.style.cssText = 'position: fixed; inset: 0; pointer-events: none; z-index: 10000003;';
            document.body.appendChild(toolkitRoot);
            
            // Attach shadow DOM for complete isolation from React
            const shadow = toolkitRoot.attachShadow({ mode: 'open' });
            debugLog('[Core] Shadow DOM attached');
            
            // Add styles to shadow DOM
            const style = document.createElement('style');
            style.textContent = `
                * { box-sizing: border-box; }
                .backdrop {
                    position: fixed;
                    inset: 0;
                    background: rgba(0, 0, 0, 0.3);
                    backdrop-filter: blur(4px);
                    z-index: 10000003;
                    pointer-events: auto;
                }
                .modal {
                    position: fixed;
                    left: 50%;
                    top: 50%;
                    transform: translate(-50%, -50%);
                    background: white;
                    border-radius: 12px;
                    width: 420px;
                    max-width: 95vw;
                    max-height: 85vh;   /* fallback for browsers without dvh */
                    max-height: 85dvh;  /* dynamic viewport: excludes iOS toolbars */
                    z-index: 10000004;
                    pointer-events: auto;
                    display: flex;
                    flex-direction: column;
                    padding: 1rem;
                    gap: 0.75rem;
                }
                @media (max-width: 480px) {
                    .modal {
                        /* Pin to the VISIBLE viewport instead of centering a large-viewport
                           box. On iOS, vh = the large viewport (ignores the address/tab bars),
                           so a centered max-height:100vh modal overflowed the visible area top
                           AND bottom — clipping the tabs and the Save/Close row. Anchoring
                           top-left at 100dvh fills exactly the visible viewport, and the flex
                           column (pinned header/tabs + scrolling body + pinned button row)
                           keeps everything reachable. */
                        top: 0;
                        left: 0;
                        transform: none;
                        width: 100%;
                        max-width: 100vw;
                        height: 100vh;       /* fallback */
                        height: 100dvh;
                        max-height: 100vh;   /* fallback */
                        max-height: 100dvh;
                        border-radius: 0;
                        padding: 0.75rem;
                    }
                }
                @media (prefers-color-scheme: dark) {
                    .modal { background: #1a1a1a; color: white; }
                }
                .modal-header {
                    text-align: center;
                    font-size: 1.1rem;
                    font-weight: bold;
                    padding-bottom: 0.5rem;
                    flex-shrink: 0;
                }
                
                /* Tab Navigation */
                .tab-nav {
                    display: flex;
                    gap: 0.25rem;
                    border-bottom: 1px solid #e5e7eb;
                    padding-bottom: 0.5rem !important;
                    margin-bottom: 0.5rem;
                    overflow-x: auto;
                    -webkit-overflow-scrolling: touch;
                    scrollbar-width: none;
                    flex-shrink: 0;
                }
                .tab-nav::-webkit-scrollbar {
                    display: none;
                }
                @media (prefers-color-scheme: dark) {
                    .tab-nav { border-color: #404040; }
                }
                .tab-btn {
                    flex: 1;
                    min-width: 70px;
                    min-height: 52px;
                    padding: 0.5rem 0.5rem;
                    border: none;
                    background: transparent;
                    color: #6b7280;
                    font-size: 12px !important;
                    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
                    font-weight: 500 !important;
                    font-style: normal !important;
                    text-decoration: none !important;
                    line-height: 1.2 !important;
                    cursor: pointer;
                    border-radius: 6px;
                    transition: all 0.2s;
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    justify-content: center;
                    gap: 0.25rem;
                    white-space: nowrap;
                }
                .tab-btn:hover {
                    background: #f3f4f6;
                    color: #374151;
                }
                .tab-btn.active {
                    background: #3b82f6;
                    color: white;
                }
                @media (prefers-color-scheme: dark) {
                    .tab-btn { color: #9ca3af; }
                    .tab-btn:hover { background: #2a2a2a; color: #d1d5db; }
                    .tab-btn.active { background: #3b82f6; color: white; }
                }
                .tab-icon {
                    width: 18px;
                    height: 18px;
                    min-width: 18px;
                    min-height: 18px;
                    flex-shrink: 0;
                }
                @media (max-width: 380px) {
                    .tab-btn span { display: none; }
                    .tab-btn { min-width: 44px; padding: 0.5rem; }
                    .tab-icon { width: 20px; height: 20px; min-width: 20px; min-height: 20px; }
                }
                
                /* Tab Content */
                .tab-content {
                    display: none;
                    flex-direction: column;
                    gap: 0.5rem;
                }
                .tab-content.active {
                    display: flex;
                }

                .modal-body {
                    overflow-y: auto;
                    display: flex;
                    flex-direction: column;
                    gap: 0.5rem;
                    flex: 1;
                    min-height: 0;
                    margin-right: -1rem;
                    padding-right: 1rem;
                }
                @media (max-width: 480px) {
                    .modal-body {
                        margin-right: -0.75rem;
                        padding-right: 0.75rem;
                    }
                }
                .setting-row {
                    background: #f3f4f6;
                    padding: 0.6rem 0.75rem;
                    border-radius: 0.75rem;
                    display: flex;
                    align-items: center;
                    gap: 0.5rem;
                }
                @media (prefers-color-scheme: dark) {
                    .setting-row { background: #2a2a2a; }
                }
                .setting-row:hover {
                    background: #e5e7eb;
                }
                @media (prefers-color-scheme: dark) {
                    .setting-row:hover { background: #333; }
                }
                .setting-checkbox {
                    width: 18px;
                    height: 18px;
                    cursor: pointer;
                    flex-shrink: 0;
                }
                .setting-text {
                    flex: 1;
                    cursor: pointer;
                }
                .setting-title {
                    font-size: 13px;
                    font-weight: 500;
                    margin-bottom: 2px;
                }
                .setting-desc {
                    font-size: 11px;
                    color: #6b7280;
                    line-height: 1.3;
                }
                .sub-setting-row {
                    background: #e5e7eb;
                    padding: 0.5rem 0.6rem;
                    padding-left: 0.5rem;
                    border-radius: 0.5rem;
                    margin-top: -0.25rem;
                    display: flex;
                    align-items: center;
                    gap: 0.5rem;
                    margin-left: 1.5rem;
                }
                @media (prefers-color-scheme: dark) {
                    .sub-setting-row { background: #1f1f1f; }
                }
                .sub-setting-row:hover {
                    background: #d1d5db;
                }
                @media (prefers-color-scheme: dark) {
                    .sub-setting-row:hover { background: #252525; }
                }
                .sub-setting-text {
                    flex: 1;
                    cursor: pointer;
                }
                .sub-setting-title {
                    font-size: 12px;
                    font-weight: 400;
                }
                .hidden {
                    display: none !important;
                }
                .number-input {
                    width: 70px;
                    padding: 4px 6px;
                    border-radius: 4px;
                    border: 1px solid #d1d5db;
                    background: #f9fafb;
                    color: #374151;
                    font-size: 12px;
                }
                @media (prefers-color-scheme: dark) {
                    .number-input {
                        border-color: #4b5563;
                        background: #374151;
                        color: white;
                    }
                }
                .section-title {
                    font-size: 12px;
                    font-weight: 600;
                    margin-bottom: 0.25rem;
                    margin-top: 0.5rem;
                    color: #374151;
                }
                @media (prefers-color-scheme: dark) {
                    .section-title { color: #d1d5db; }
                }
                .section-desc {
                    font-size: 11px;
                    color: #6b7280;
                    margin-bottom: 0.5rem;
                }
                /* Style tab: its sections are standalone groups, so their headings
                   are larger than the small labels used on the other tabs. */
                #tab-style .section-title {
                    font-size: 15px;
                    font-weight: 700;
                    margin-top: 1.1rem;
                    margin-bottom: 0.5rem;
                    color: #111827;
                }
                #tab-style .custom-style-section:first-child .section-title { margin-top: 0.25rem; }
                @media (prefers-color-scheme: dark) {
                    #tab-style .section-title { color: #f3f4f6; }
                }
                .drive-sync-status {
                    font-size: 11px;
                    color: #9ca3af;
                    margin-bottom: 0.25rem;
                    min-height: 1.2em;
                }
                .sync-scope-row {
                    display: flex;
                    align-items: center;
                    gap: 0.75rem;
                    flex-wrap: wrap;
                    margin-bottom: 0.35rem;
                }
                .sync-scope-label {
                    font-size: 11px;
                    color: #6b7280;
                }
                .sync-scope-item {
                    display: flex;
                    align-items: center;
                    gap: 0.3rem;
                    font-size: 12px;
                    color: #374151;
                    cursor: pointer;
                }
                @media (prefers-color-scheme: dark) {
                    .sync-scope-item { color: #d1d5db; }
                }
                .auto-sync-select {
                    font-size: 11px;
                    padding: 0.1rem 0.3rem;
                    border-radius: 4px;
                    border: 1px solid #d1d5db;
                    background: transparent;
                    color: #374151;
                    cursor: pointer;
                }
                @media (prefers-color-scheme: dark) {
                    .auto-sync-select { border-color: #4b5563; color: #d1d5db; background: #1f2937; }
                }
                .drive-backup-header {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    margin-bottom: 0.25rem;
                }
                .drive-backup-title {
                    font-size: 12px;
                    font-weight: 600;
                    color: #374151;
                }
                .drive-backup-list {
                    display: flex;
                    flex-direction: column;
                    gap: 0.25rem;
                    max-height: 168px;
                    overflow-y: auto;
                    margin-top: 0.2rem;
                }
                .drive-backup-item {
                    display: flex;
                    align-items: center;
                    padding: 0.3rem 0.5rem;
                    background: #f3f4f6;
                    border-radius: 6px;
                    gap: 0.5rem;
                }
                .drive-backup-item-date {
                    font-size: 11px;
                    color: #374151;
                    flex: 1;
                }
                .drive-backup-item-btns {
                    display: flex;
                    gap: 0.25rem;
                    flex-shrink: 0;
                }
                .drive-backup-empty, .drive-backup-loading {
                    font-size: 11px;
                    color: #9ca3af;
                    padding: 0.5rem;
                    text-align: center;
                }
                @media (prefers-color-scheme: dark) {
                    .drive-backup-title { color: #d1d5db; }
                    .drive-backup-item { background: #374151; }
                    .drive-backup-item-date { color: #d1d5db; }
                }
                .data-buttons {
                    display: flex;
                    gap: 0.5rem;
                    flex-wrap: wrap;
                }
                .version-text {
                    margin-top: 0.75rem;
                    text-align: center;
                    font-size: 11px;
                    color: #9ca3af;
                    font-weight: 400;
                }
                @media (prefers-color-scheme: dark) {
                    .version-text { color: #6b7280; }
                }
                .memorial {
                    margin-top: 1.5rem;
                    text-align: center;
                    font-size: 12px;
                    color: #9ca3af;
                }
                .memorial img {
                    display: block;
                    width: 160px;
                    max-width: 100%;
                    margin: 0 auto 0.5rem;
                    border-radius: 8px;
                }
                .memorial-name {
                    font-size: 14px;
                    font-weight: 600;
                }
                .memorial-note {
                    margin-top: 0.25rem;
                    font-style: italic;
                }
                .debug-filter-label {
                    display: flex;
                    align-items: center;
                    gap: 0.35rem;
                    font-size: 11px;
                    color: #9ca3af;
                    cursor: pointer;
                    padding: 0.25rem 0.4rem;
                    border-radius: 4px;
                    transition: background 0.15s;
                }
                .debug-filter-label:hover {
                    background: rgba(255,255,255,0.05);
                }
                .debug-filter-label input[type="checkbox"] {
                    width: 14px;
                    height: 14px;
                    accent-color: #4ade80;
                    cursor: pointer;
                }
                .btn-data {
                    flex: 1;
                    min-width: 120px;
                    padding: 0.4rem 0.6rem;
                    border-radius: 6px;
                    border: 1px solid #d1d5db;
                    background: #f9fafb;
                    color: #374151;
                    cursor: pointer;
                    font-size: 11px;
                    font-weight: 500;
                    transition: all 0.2s;
                }
                .btn-data:hover {
                    background: #f3f4f6;
                    border-color: #9ca3af;
                }
                @media (prefers-color-scheme: dark) {
                    .btn-data {
                        background: #1f2937;
                        border-color: #374151;
                        color: #d1d5db;
                    }
                    .btn-data:hover {
                        background: #374151;
                        border-color: #4b5563;
                    }
                }
                .button-row {
                    display: flex;
                    gap: 0.5rem;
                    padding-top: 0.5rem;
                    border-top: 1px solid #e5e7eb;
                    flex-shrink: 0;
                }
                @media (prefers-color-scheme: dark) {
                    .button-row { border-color: #404040; }
                }
                button {
                    flex: 1;
                    padding: 0.5rem 1rem;
                    border-radius: 8px;
                    border: none;
                    cursor: pointer;
                    font-size: 13px !important;
                    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
                    font-weight: 500 !important;
                    font-style: normal !important;
                    text-decoration: none !important;
                    transition: all 0.2s;
                }
                .btn-cancel {
                    background: #e5e7eb;
                    color: black;
                }
                .btn-cancel:hover {
                    background: #d1d5db;
                }
                @media (prefers-color-scheme: dark) {
                    .btn-cancel { background: #404040; color: white; }
                    .btn-cancel:hover { background: #4a4a4a; }
                }
                .btn-save {
                    background: #3b82f6;
                    color: white;
                }
                .btn-save:hover {
                    background: #2563eb;
                }
                
                /* Style tab: Light/Dark value pairs (label | light | dark) */
                .style-pair-header,
                .style-pair-row {
                    display: grid;
                    grid-template-columns: 110px 1fr 1fr;
                    gap: 0.5rem;
                    align-items: center;
                }
                .style-pair-row { margin-bottom: 0.4rem; }
                .style-pair-header { margin-bottom: 0.35rem; }
                .style-pair-header span {
                    font-size: 13px;
                    font-weight: 600;
                    color: #374151;
                }
                @media (prefers-color-scheme: dark) {
                    .style-pair-header span { color: #e5e7eb; }
                }
                /* Square icon button (bin) that sits in front of the file picker */
                .icon-btn-danger {
                    /* The modal's generic \`button { flex: 1 }\` rule would stretch
                       this across the row - pin it to a fixed square instead. */
                    flex: 0 0 36px;
                    width: 36px;
                    height: 36px;
                    box-sizing: border-box;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    padding: 0;
                    background: transparent;
                    border: 1px solid #dc2626;
                    color: #dc2626;
                    border-radius: 6px;
                    cursor: pointer;
                    touch-action: manipulation;
                    transition: background-color 0.2s, color 0.2s;
                }
                .icon-btn-danger:hover {
                    background: #dc2626;
                    color: #fff;
                }
                .icon-btn-danger svg { width: 18px; height: 18px; pointer-events: none; }
                .style-pair-cell {
                    display: flex;
                    align-items: center;
                    gap: 0.35rem;
                    min-width: 0;
                }
                @media (max-width: 420px) {
                    .style-pair-header,
                    .style-pair-row { grid-template-columns: 80px 1fr 1fr; }
                }
                .style-input-row {
                    display: flex;
                    align-items: center;
                    gap: 0.75rem;
                }
                .style-label {
                    min-width: 100px;
                    flex-shrink: 0;
                    color: #374151;
                    font-size: 12px;
                    font-weight: 500;
                }
                @media (prefers-color-scheme: dark) {
                    .style-label { color: #d1d5db; }
                }
                @media (max-width: 380px) {
                    .style-label { min-width: 80px; font-size: 11px; }
                }
                .style-input {
                    flex: 1;
                    min-width: 0;
                    padding: 0.5rem;
                    background: #2a2a2a;
                    border: 1px solid #555;
                    color: #fff;
                    border-radius: 6px;
                    font-size: 12px;
                    font-family: 'Courier New', monospace;
                }
                .color-preview {
                    width: 24px;
                    height: 24px;
                    border-radius: 4px;
                    border: 1px solid #555;
                    flex-shrink: 0;
                    background: transparent;
                    background-image: linear-gradient(45deg, #666 25%, transparent 25%), linear-gradient(-45deg, #666 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #666 75%), linear-gradient(-45deg, transparent 75%, #666 75%);
                    background-size: 8px 8px;
                    background-position: 0 0, 0 4px, 4px -4px, -4px 0px;
                }
                .color-preview-inner {
                    width: 100%;
                    height: 100%;
                    border-radius: 3px;
                }
            `;
            shadow.appendChild(style);
        }
        
        const shadow = toolkitRoot.shadowRoot;
        debugLog('[Core] Got shadow root, clearing existing content');
        
        // Clear existing content
        const existingBackdrop = shadow.querySelector('.backdrop');
        if (existingBackdrop) existingBackdrop.remove();
        const existingModal = shadow.querySelector('.modal');
        if (existingModal) existingModal.remove();
        
        
        // State tracking
        // PERFORMANCE: Batch all modal settings into a single storage read
        const modalSettings = await SAI.readSettings([
            SAI.SIDEBAR_LAYOUT_KEY, SAI.SIDEBAR_MIN_WIDTH_KEY, SAI.COMPACT_GENERATION_KEY, SAI.STYLE_OVERRIDES_KEY,
            SAI.HIDE_FOR_YOU_KEY, SAI.PAGE_JUMP_KEY, 'showGenerationStats', 'showModelDetails', 'compactStats',
            'showTimestamp', 'highlightModelChanges', 'autoRegenOnMismatch', 'autoRegenOnShort',
            'autoRegenMaxAttempts', 'timestampDateFirst', 'timestamp24Hour', SAI.SHOW_MESSAGE_IDS_KEY,
            'showChatNameInTitle', 'nsfwToggleEnabled', 'messageRecoveryEnabled', SAI.ENABLE_GENERATION_PROFILES_KEY,
            SAI.ROUNDED_PROFILE_IMAGES_KEY, SAI.SWAP_CHECKBOX_POSITION_KEY, SAI.SQUARE_MESSAGE_EDGES_KEY,
            SAI.MEMORY_DOT_ENABLED_KEY, SAI.MEMORY_DOT_COLOR_KEY, SAI.HIDE_CREATOR_KEY
        ]);
        
        let sidebarEnabled = modalSettings[SAI.SIDEBAR_LAYOUT_KEY];
        let sidebarMinWidthValue = SAI.normalizeSidebarMinWidth(modalSettings[SAI.SIDEBAR_MIN_WIDTH_KEY]);
        let compactGenerationEnabled = modalSettings[SAI.COMPACT_GENERATION_KEY];
        // Style tab's individual color/background overrides (see STYLE_OVERRIDES_KEY)
        const styleOverrides = SAI.normalizeStyleOverrides(modalSettings[SAI.STYLE_OVERRIDES_KEY]);
        let hideForYouEnabled = modalSettings[SAI.HIDE_FOR_YOU_KEY];
        let pageJumpEnabled = modalSettings[SAI.PAGE_JUMP_KEY];
        let showStatsEnabled = modalSettings['showGenerationStats'];
        let showModelDetailsEnabled = modalSettings['showModelDetails']; // true = show "model → engine", false = show only "model"
        let compactStatsEnabled = modalSettings['compactStats']; // true = hide stat labels (e.g. "300 | 0.94 | 0.9 | 65")
        let showTimestampEnabled = modalSettings['showTimestamp'];
        let highlightModelChangesEnabled = modalSettings['highlightModelChanges'];
        let autoRegenOnMismatchEnabled = modalSettings['autoRegenOnMismatch'];
        let autoRegenOnShortEnabled = modalSettings['autoRegenOnShort'];
        let autoRegenMaxAttempts = modalSettings['autoRegenMaxAttempts'];
        let timestampDateFirst = modalSettings['timestampDateFirst']; // true = date@time, false = time@date
        let timestamp24Hour = modalSettings['timestamp24Hour'];
        let showMessageIdsEnabled = modalSettings[SAI.SHOW_MESSAGE_IDS_KEY]; // false = 12-hour (default), true = 24-hour
        let showChatNameInTitleEnabled = modalSettings['showChatNameInTitle'];
        let nsfwToggleEnabled = modalSettings['nsfwToggleEnabled'];
        let messageRecoveryEnabled = modalSettings['messageRecoveryEnabled'];
        let enableGenerationProfilesEnabled = modalSettings[SAI.ENABLE_GENERATION_PROFILES_KEY];
        let roundedProfileImagesEnabled = modalSettings[SAI.ROUNDED_PROFILE_IMAGES_KEY];
        let swapCheckboxPositionEnabled = modalSettings[SAI.SWAP_CHECKBOX_POSITION_KEY];
        let squareMessageEdgesEnabled = modalSettings[SAI.SQUARE_MESSAGE_EDGES_KEY];
        let memoryDotEnabled = modalSettings[SAI.MEMORY_DOT_ENABLED_KEY];
        let memoryDotColor = modalSettings[SAI.MEMORY_DOT_COLOR_KEY];
        let hideCreatorEnabled = modalSettings[SAI.HIDE_CREATOR_KEY];

        debugLog('[Core] Modal state - Sidebar:', sidebarEnabled, 'SidebarMinWidth:', sidebarMinWidthValue, 'CompactGeneration:', compactGenerationEnabled, 'StyleOverrides:', styleOverrides, 'HideForYou:', hideForYouEnabled, 'PageJump:', pageJumpEnabled, 'ShowStats:', showStatsEnabled, 'ShowModelDetails:', showModelDetailsEnabled, 'ShowTimestamp:', showTimestampEnabled, 'TimestampFormat:', timestampDateFirst ? 'date@time' : 'time@date', 'ShowChatNameInTitle:', showChatNameInTitleEnabled, 'MemoryDot:', memoryDotEnabled, 'MemoryDotColor:', memoryDotColor);
        
        // Create backdrop
        debugLog('[Core] Creating backdrop and modal elements');
        const backdrop = document.createElement('div');
        backdrop.className = 'backdrop';
        
        // Create modal with safe HTML (no dynamic content in innerHTML)
        const modal = document.createElement('div');
        modal.className = 'modal';
        // Using static HTML template - checkboxes will be set programmatically below.
        // Built via DOMParser to avoid the .innerHTML setter (Mozilla addons-linter).
        const SETTINGS_MODAL_TEMPLATE = `
            <div class="modal-header">S.AI Toolkit Settings</div>
            
            <!-- Tab Navigation -->
            <div class="tab-nav">
                <button class="tab-btn active" data-tab="layout">
                    <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                        <line x1="9" y1="3" x2="9" y2="21"></line>
                    </svg>
                    <span>Layout</span>
                </button>
                <button class="tab-btn" data-tab="style">
                    <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="13.5" cy="6.5" r="0.5" fill="currentColor"></circle>
                        <circle cx="17.5" cy="10.5" r="0.5" fill="currentColor"></circle>
                        <circle cx="8.5" cy="7.5" r="0.5" fill="currentColor"></circle>
                        <circle cx="6.5" cy="12.5" r="0.5" fill="currentColor"></circle>
                        <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.555C21.965 6.012 17.461 2 12 2z"></path>
                    </svg>
                    <span>Style</span>
                </button>
                <button class="tab-btn" data-tab="features">
                    <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
                    </svg>
                    <span>Features</span>
                </button>
                <button class="tab-btn" data-tab="data">
                    <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                        <polyline points="17 8 12 3 7 8"></polyline>
                        <line x1="12" y1="3" x2="12" y2="15"></line>
                    </svg>
                    <span>Data</span>
                </button>
            </div>
            
            <div class="modal-body">
                <!-- Layout Tab -->
                <div class="tab-content active" id="tab-layout">
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="sidebar-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Sidebar Layout</div>
                            <div class="setting-desc">Pin Generation Settings and Memories modals to sidebar</div>
                        </div>
                    </label>
                    <label class="sub-setting-row hidden" id="compact-generation-row">
                        <input type="checkbox" class="setting-checkbox" id="compact-generation-checkbox" autocomplete="off">
                        <div class="sub-setting-text">
                            <div class="sub-setting-title">Compact Generation Settings</div>
                            <div class="setting-desc">Hide descriptive text for each setting</div>
                        </div>
                    </label>
                    <div class="sub-setting-row hidden" id="sidebar-min-width-row">
                        <div class="sub-setting-text" style="display: flex; align-items: center; gap: 8px;">
                            <div class="sub-setting-title">Minimum page width</div>
                            <input type="number" id="sidebar-min-width-input" class="number-input" min="1000" max="2000" step="50" autocomplete="off">
                            <span style="font-size: 11px; color: #6b7280;">px</span>
                        </div>
                    </div>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="rounded-profile-images-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Rounded Profile Images</div>
                            <div class="setting-desc">Make profile images circular</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="swap-checkbox-position-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Selection Checkboxes on Right Side</div>
                            <div class="setting-desc">Move selection checkboxes to opposite side</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="square-message-edges-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Square Message Box Edges</div>
                            <div class="setting-desc">Remove rounded corners from message boxes</div>
                        </div>
                    </label>
                </div>
                
                <!-- Style Tab -->
                <div class="tab-content" id="tab-style">
                    <!-- Message Colors: each has its own Light + Dark value. Empty = SpicyChat's own color. -->
                    <div class="custom-style-section">
                        <div class="section-title">Message Colors</div>
                        <label class="setting-row" style="margin-bottom: 12px;">
                            <input type="checkbox" class="setting-checkbox" id="style-colors-enabled" autocomplete="off">
                            <div class="setting-text">
                                <div class="setting-title">Custom Message Colors</div>
                                <div class="setting-desc">Use your own message bubble and button hover colors</div>
                            </div>
                        </label>
                        <div id="style-colors-fields" class="hidden">
                        <div class="style-pair-header"><span></span><span>☀ Light</span><span>🌙 Dark</span></div>
                        <div class="style-pair-row">
                            <label class="style-label">Bot Message BG:</label>
                            <div class="style-pair-cell">
                                <input type="text" id="style-bot-bg-light" class="style-input" placeholder="default">
                                <div class="color-preview"><div class="color-preview-inner" id="style-bot-bg-light-preview"></div></div>
                            </div>
                            <div class="style-pair-cell">
                                <input type="text" id="style-bot-bg-dark" class="style-input" placeholder="default">
                                <div class="color-preview"><div class="color-preview-inner" id="style-bot-bg-dark-preview"></div></div>
                            </div>
                        </div>
                        <div class="style-pair-row">
                            <label class="style-label">User Message BG:</label>
                            <div class="style-pair-cell">
                                <input type="text" id="style-user-bg-light" class="style-input" placeholder="default">
                                <div class="color-preview"><div class="color-preview-inner" id="style-user-bg-light-preview"></div></div>
                            </div>
                            <div class="style-pair-cell">
                                <input type="text" id="style-user-bg-dark" class="style-input" placeholder="default">
                                <div class="color-preview"><div class="color-preview-inner" id="style-user-bg-dark-preview"></div></div>
                            </div>
                        </div>
                        <div class="style-pair-row">
                            <label class="style-label">Button Hover:</label>
                            <div class="style-pair-cell">
                                <input type="text" id="style-hover-light" class="style-input" placeholder="default">
                                <div class="color-preview"><div class="color-preview-inner" id="style-hover-light-preview"></div></div>
                            </div>
                            <div class="style-pair-cell">
                                <input type="text" id="style-hover-dark" class="style-input" placeholder="default">
                                <div class="color-preview"><div class="color-preview-inner" id="style-hover-dark-preview"></div></div>
                            </div>
                        </div>
                        <div class="setting-desc" style="margin-top: 6px; font-size: 11px; color: #6b7280;">Any CSS color (e.g. #1e2b3e, rgba(0, 100, 255, 0.1)). Leave a field empty to use SpicyChat's own color for it. Text colors and fonts now live in SpicyChat's native chat Customize panel.</div>
                        </div>
                    </div>

                    <!-- Background Image Section -->
                    <div class="custom-style-section">
                        <div class="section-title">Background Image</div>
                        <div class="style-input-row" style="margin-bottom: 0;">
                            <input type="file" id="background-image-input" class="style-input" accept="image/*">
                            <button id="clear-background-image-btn" class="icon-btn-danger" type="button" title="Remove background image" aria-label="Remove background image">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
                            </button>
                        </div>
                        <div class="setting-desc" style="margin-top: 6px; font-size: 11px; color: #6b7280;"><span id="background-image-status"></span> Upload an image for the chat background (converted to data URL).</div>
                    </div>
                    
                    <!-- Memory Limit Indicator Section -->
                    <div class="custom-style-section">
                        <div class="section-title">Memory Limit Indicator</div>
                        <label class="setting-row" style="margin-bottom: 12px;">
                            <input type="checkbox" class="setting-checkbox" id="memory-dot-enabled-checkbox" autocomplete="off">
                            <div class="setting-text">
                                <div class="setting-title">Show Memory Dot</div>
                                <div class="setting-desc">Display red dot when chat reaches memory limit</div>
                            </div>
                        </label>
                        <div class="style-input-row">
                            <label class="style-label">Dot Color:</label>
                            <input type="text" id="memory-dot-color" class="style-input" placeholder="#ff3b3b">
                            <div class="color-preview"><div class="color-preview-inner" id="preview-memory-dot-color"></div></div>
                        </div>
                        <div class="setting-desc" style="margin-top: 6px; font-size: 11px; color: #6b7280;">Customize the memory limit indicator color (default: red)</div>
                    </div>

                    <!-- Legacy Custom Style: only shown while old data exists -->
                    <div class="custom-style-section hidden" id="legacy-custom-style-section">
                        <div class="section-title">Your old Custom Style</div>
                        <div class="setting-desc" style="font-size: 11px; color: #6b7280; margin-bottom: 8px;">Custom Style has been retired in favor of SpicyChat's own chat styles. Export yours as a SpicyChat style link to keep it, then clear the old data.</div>
                        <div class="data-buttons">
                            <button class="btn-data" id="export-custom-style-url-btn">Export Custom Style URL to SpicyChat</button>
                            <button class="btn-data" id="clear-custom-style-data-btn" style="color: #dc2626; border-color: #dc2626;">Clear Custom Style data</button>
                        </div>
                        <div id="custom-style-url-result" class="setting-desc" style="margin-top: 6px; font-size: 11px;"></div>
                    </div>
                </div>
                
                <!-- Features Tab -->
                <div class="tab-content" id="tab-features">
                    <div class="section-title">Main Page</div>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="hideforyou-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Hide "For You" Characters</div>
                            <div class="setting-desc">Hide tiles with purple "For You" badge on page 1</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="pagejump-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Page Jump Modal</div>
                            <div class="setting-desc">Click "..." to jump to any page</div>
                        </div>
                    </label>
                    
                    <div class="section-title">Chat</div>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="showstats-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Show Generation Stats</div>
                            <div class="setting-desc">Display model and settings below bot messages</div>
                        </div>
                    </label>
                    <label class="sub-setting-row hidden" id="generation-model-details-row">
                        <input type="checkbox" class="setting-checkbox" id="generation-model-details-checkbox" autocomplete="off">
                        <div class="sub-setting-text">
                            <div class="sub-setting-title">Show full model details</div>
                            <div class="setting-desc">Show "Model → Engine" format</div>
                        </div>
                    </label>
                    <label class="sub-setting-row hidden" id="compact-stats-row">
                        <input type="checkbox" class="setting-checkbox" id="compact-stats-checkbox" autocomplete="off">
                        <div class="sub-setting-text">
                            <div class="sub-setting-title">Compact Stats</div>
                            <div class="setting-desc">Hide labels: "300 | 0.94 | 0.9 | 65"</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="showtimestamp-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Show Timestamps</div>
                            <div class="setting-desc">Display message timestamps</div>
                        </div>
                    </label>
                    <label class="sub-setting-row hidden" id="timestamp-format-row">
                        <input type="checkbox" class="setting-checkbox" id="timestamp-format-checkbox" autocomplete="off">
                        <div class="sub-setting-text">
                            <div class="sub-setting-title">Show date first</div>
                            <div class="setting-desc">Format: "date @ time"</div>
                        </div>
                    </label>
                    <label class="sub-setting-row hidden" id="timestamp-hour-format-row">
                        <input type="checkbox" class="setting-checkbox" id="timestamp-hour-format-checkbox" autocomplete="off">
                        <div class="sub-setting-text">
                            <div class="sub-setting-title">Use 24-hour time</div>
                            <div class="setting-desc">Default: 12-hour format</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="show-message-ids-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Show Message IDs</div>
                            <div class="setting-desc">Display message IDs</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="highlight-model-changes-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Highlight Model Changes</div>
                            <div class="setting-desc">Show yellow border when model changes between messages</div>
                        </div>
                    </label>
                    <label class="sub-setting-row hidden" id="auto-regen-mismatch-row">
                        <input type="checkbox" class="setting-checkbox" id="auto-regen-mismatch-checkbox" autocomplete="off">
                        <div class="sub-setting-text">
                            <div class="sub-setting-title">Auto-Regenerate on Mismatch</div>
                            <div class="setting-desc">Automatically regenerate if model engine changes</div>
                        </div>
                    </label>
                    <label class="sub-setting-row hidden" id="auto-regen-short-row">
                        <input type="checkbox" class="setting-checkbox" id="auto-regen-short-checkbox" autocomplete="off">
                        <div class="sub-setting-text">
                            <div class="sub-setting-title">Auto-Regenerate on Short Response</div>
                            <div class="setting-desc">Automatically regenerate if response is under 50 characters</div>
                        </div>
                    </label>
                    <div class="sub-setting-row hidden" id="auto-regen-max-row">
                        <div class="sub-setting-text" style="display: flex; align-items: center; gap: 8px;">
                            <div class="sub-setting-title" style="white-space: nowrap;">Max Auto-Regenerations</div>
                            <select id="auto-regen-max-select" style="background: #333; color: #fff; border: 1px solid #555; border-radius: 4px; padding: 2px 6px; font-size: 12px;">
                                <option value="1">1</option>
                                <option value="2">2</option>
                                <option value="3">3</option>
                            </select>
                        </div>
                    </div>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="showchatnametitle-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Chat Name in Title</div>
                            <div class="setting-desc">Show "Character (Label)" in browser tab</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="nsfwtoggle-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">NSFW Image Toggle</div>
                            <div class="setting-desc">Show NSFW toggle button in chat toolbar</div>
                        </div>
                    </label>
                    <label class="setting-row">
                        <input type="checkbox" class="setting-checkbox" id="message-recovery-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Message Recovery</div>
                            <div class="setting-desc">Save messages locally when SpicyChat fails to send them, and offer one-click recovery</div>
                        </div>
                    </label>
                    <!-- Hidden from the UI: SpicyChat no longer shows a per-message creator
                         name in group chats, which is what this was originally built to hide,
                         so the setting no longer does anything useful (its selector still
                         matches the unrelated creator-profile link, hiding that everywhere
                         instead). Kept fully wired up — storage key, CSS injection, import/
                         export — so it's a one-line revert if SpicyChat brings that UI back. -->
                    <label class="setting-row hidden" id="hide-creator-row">
                        <input type="checkbox" class="setting-checkbox" id="hide-creator-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Hide Creator Name</div>
                            <div class="setting-desc">Hide the @username creator link under bot messages</div>
                        </div>
                    </label>
                    <label class="setting-row hidden" id="generation-profiles-row">
                        <input type="checkbox" class="setting-checkbox" id="generation-profiles-checkbox" autocomplete="off">
                        <div class="setting-text">
                            <div class="setting-title">Generation Profiles (Legacy)</div>
                            <div class="setting-desc">Re-enable generation profile selector</div>
                        </div>
                    </label>
                </div>
                
                <!-- Data Tab -->
                <div class="tab-content" id="tab-data">
                    <div id="generation-profiles-section">
                        <div class="section-title">Generation Profiles</div>
                        <div class="section-desc">Export or delete generation profiles</div>
                        <div class="data-buttons">
                            <button class="btn-data" id="export-profiles-btn">Export</button>
                            <button class="btn-data" id="import-profiles-btn" style="display: none;">Import</button>
                            <button class="btn-data" id="delete-profiles-btn" style="background: #dc2626; border-color: #dc2626; color: white;">Delete</button>
                        </div>
                    </div>
                    
                    <div class="section-title">Drive Sync</div>
                    <div class="section-desc">Sync your data across devices via Google Drive. This will automatically save your generation stats across all your devices, enabling you to start a chat on one, and resume on another while carrying over the generation statistics.</div>
                    <div class="sync-scope-row">
                        <span class="sync-scope-label">Sync:</span>
                        <label class="sync-scope-item">
                            <input type="checkbox" class="setting-checkbox" id="sync-stats-toggle" autocomplete="off">
                            <span>Stats</span>
                        </label>
                        <label class="sync-scope-item">
                            <input type="checkbox" class="setting-checkbox" id="sync-settings-toggle" autocomplete="off">
                            <span>Settings</span>
                        </label>
                        <label class="sync-scope-item">
                            <input type="checkbox" class="setting-checkbox" id="sync-style-toggle" autocomplete="off">
                            <span>Style</span>
                        </label>
                    </div>
                    <div class="sync-scope-row">
                        <label class="sync-scope-item">
                            <input type="checkbox" class="setting-checkbox" id="auto-sync-toggle" autocomplete="off">
                            <span>Auto-sync</span>
                        </label>
                        <select id="auto-sync-interval" class="auto-sync-select" style="display:none;">
                            <option value="5">every 5 min</option>
                            <option value="10">every 10 min</option>
                            <option value="15">every 15 min</option>
                        </select>
                    </div>
                    <div id="drive-sync-status" class="drive-sync-status">Checking…</div>
                    <div id="drive-auto-sync-status" class="drive-sync-status" style="display: none;"></div>
                    <div class="data-buttons" style="margin-top: 0.5rem;">
                        <button class="btn-data" id="drive-sync-btn">Sync Now</button>
                        <button class="btn-data" id="drive-reconnect-btn" style="display: none; color: #d97706; border-color: #d97706;">Reconnect Google</button>
                        <button class="btn-data" id="drive-disconnect-btn" style="display: none; color: #dc2626; border-color: #dc2626;">Disconnect</button>
                    </div>
                    <div id="sync-progress-section" style="display: none; margin-top: 0.6rem;">
                        <div id="sync-progress-text" style="font-size: 0.72rem; color: #9ca3af; margin-bottom: 0.35rem; font-style: italic;"></div>
                        <div style="height: 3px; background: rgba(255,255,255,0.1); border-radius: 2px; overflow: hidden;">
                            <div id="sync-progress-bar" style="height: 100%; background: #6366f1; border-radius: 2px; width: 0%; transition: width 0.4s ease;"></div>
                        </div>
                    </div>
                    <div id="drive-backup-section" style="display: none; margin-top: 0.75rem;">
                        <div class="drive-backup-header">
                            <span class="drive-backup-title">Backups</span>
                            <div style="display: flex; gap: 0.4rem;">
                                <button class="btn-data" id="drive-create-backup-btn">Create Backup</button>
                                <button class="btn-data" id="drive-open-folder-btn">Open in Drive ↗</button>
                            </div>
                        </div>
                        <div id="drive-backup-status" class="drive-sync-status"></div>
                        <div id="drive-backup-list" class="drive-backup-list">
                            <div class="drive-backup-loading">Loading backups…</div>
                        </div>
                    </div>

                    <div class="section-title">All Data</div>
                    <div class="section-desc">Export/import everything (settings, profiles, stats)</div>
                    <div class="data-buttons">
                        <button class="btn-data" id="export-all-btn">Export All</button>
                        <button class="btn-data" id="import-all-btn">Import All</button>
                    </div>
                    <div class="data-buttons" style="margin-top: 0.5rem;">
                        <button class="btn-data" id="clear-all-btn" style="background: #dc2626; border-color: #dc2626; color: white;">Clear All Data</button>
                    </div>

                    <div class="section-title">What's New</div>
                    <div class="section-desc">See what changed in recent releases</div>
                    <div class="data-buttons">
                        <button class="btn-data" id="view-whats-new-btn">View Changelog</button>
                    </div>

                    <div class="version-text" id="version-text">v1.2</div>
                    
                    <!-- Debug Log Filters (only visible in debug mode) -->
                    <div id="debug-filters-section" class="hidden" style="margin-top: 1.5rem; padding-top: 1rem; border-top: 1px solid rgba(255,255,255,0.1);">
                        <div class="section-title" style="color: #4ade80;">🐛 Debug Log Filters</div>
                        <div class="section-desc">Toggle which log categories appear in console</div>
                        <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.5rem; margin-top: 0.75rem;">
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-core" checked> Core
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-stats" checked> Stats
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-memories" checked> Memories
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-export" checked> Export
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-nsfw" checked> NSFW
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-chattitle" checked> ChatTitle
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-profile" checked> Profile
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-model" checked> Model
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-cache" checked> Cache
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-migration" checked> Migration
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-custom" checked> Custom
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-compact" checked> Compact
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-sync" checked> Sync
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-autoregen" checked> AutoRegen
                            </label>
                            <label class="debug-filter-label">
                                <input type="checkbox" id="debug-filter-msgrecovery" checked> MsgRecovery
                            </label>
                        </div>
                        <div class="data-buttons" style="margin-top: 0.75rem;">
                            <button class="btn-data" id="debug-filter-all-btn">Enable All</button>
                            <button class="btn-data" id="debug-filter-none-btn">Disable All</button>
                        </div>
                        <div id="bg-experiment-section" style="margin-top: 0.75rem; padding-top: 0.75rem; border-top: 1px solid rgba(74,222,128,0.3);">
                            <div style="font-size: 0.75rem; font-weight: 600; color: #4ade80; margin-bottom: 0.4rem;">Background page (experimental)</div>
                            <label class="debug-filter-label" style="display: block; margin-bottom: 0.5rem;">
                                <input type="checkbox" id="bridge-enabled-checkbox"> Use extension-page fallback (bridge) when the background doesn't answer
                            </label>
                            <div class="data-buttons">
                                <button class="btn-data" id="bg-check-btn">Check background</button>
                                <button class="btn-data" id="bg-revive-btn">Try revive</button>
                                <button class="btn-data" id="bg-selfreload-btn">Restart background page</button>
                                <button class="btn-data" id="bg-reload-btn" style="color: #dc2626; border-color: #dc2626;">Restart extension</button>
                            </div>
                            <pre id="bg-experiment-output" style="margin-top: 0.5rem; padding: 0.5rem; max-height: 220px; overflow: auto; background: rgba(0,0,0,0.3); border-radius: 4px; color: #d1d5db; font-size: 10px; white-space: pre-wrap; word-break: break-word; user-select: text; -webkit-user-select: text;">Results appear here.</pre>
                        </div>
                        <div id="model-override-section" style="display: none; margin-top: 0.75rem; padding-top: 0.75rem; border-top: 1px solid rgba(255,140,0,0.3);">
                            <div style="font-size: 0.75rem; font-weight: 600; color: #ff8c00; margin-bottom: 0.4rem;">Model Override <span style="color: #9ca3af; font-weight: 400; font-size: 0.7rem;">(quad-click "Model" to toggle)</span></div>
                            <input type="text" id="model-override-input" placeholder="e.g. glm5-beta" autocomplete="off" style="width: 100%; box-sizing: border-box; padding: 0.4rem 0.5rem; background: rgba(255,140,0,0.08); border: 1px solid rgba(255,140,0,0.5); border-radius: 4px; color: #ff8c00; font-size: 0.75rem; outline: none; font-family: monospace;">
                        </div>
                    </div>

                    <div class="memorial hidden" id="memorial-section">
                        <img id="memorial-img" alt="Mari">
                        <div class="memorial-name">Mari</div>
                        <div class="memorial-dates">10 October 2013 - 1 October 2026</div>
                        <div class="memorial-note">I miss my baby girl 🌈</div>
                    </div>
                </div>
            </div>
            
            <div class="button-row">
                <button class="btn-cancel" id="cancel-btn">Close</button>
                <button class="btn-save" id="save-btn">Save & Refresh</button>
            </div>
        `;
        modal.replaceChildren(SAI.parseHTMLToFragment(SETTINGS_MODAL_TEMPLATE));

        // Append to shadow DOM
        shadow.appendChild(backdrop);
        shadow.appendChild(modal);
        
        SAI.scheduleSidebarLayoutBodyClassUpdate();
        debugLog('[Core] Modal and backdrop appended to shadow DOM');
        
        // Get checkbox elements within shadow DOM
        const sidebarCheckbox = shadow.querySelector('#sidebar-checkbox');
        const compactGenerationCheckbox = shadow.querySelector('#compact-generation-checkbox');
        const roundedProfileImagesCheckbox = shadow.querySelector('#rounded-profile-images-checkbox');
        const swapCheckboxPositionCheckbox = shadow.querySelector('#swap-checkbox-position-checkbox');
        const squareMessageEdgesCheckbox = shadow.querySelector('#square-message-edges-checkbox');
        const hideForYouCheckbox = shadow.querySelector('#hideforyou-checkbox');
        const pageJumpCheckbox = shadow.querySelector('#pagejump-checkbox');
        const showStatsCheckbox = shadow.querySelector('#showstats-checkbox');
        const modelDetailsCheckbox = shadow.querySelector('#generation-model-details-checkbox');
        const compactStatsCheckbox = shadow.querySelector('#compact-stats-checkbox');
        const showTimestampCheckbox = shadow.querySelector('#showtimestamp-checkbox');
        const timestampFormatCheckbox = shadow.querySelector('#timestamp-format-checkbox');
        const timestampHourFormatCheckbox = shadow.querySelector('#timestamp-hour-format-checkbox');
        const showMessageIdsCheckbox = shadow.querySelector('#show-message-ids-checkbox');
        const highlightModelChangesCheckbox = shadow.querySelector('#highlight-model-changes-checkbox');
        const autoRegenMismatchCheckbox = shadow.querySelector('#auto-regen-mismatch-checkbox');
        const autoRegenShortCheckbox = shadow.querySelector('#auto-regen-short-checkbox');
        const autoRegenMaxSelect = shadow.querySelector('#auto-regen-max-select');
        const autoRegenMismatchRow = shadow.querySelector('#auto-regen-mismatch-row');
        const autoRegenShortRow = shadow.querySelector('#auto-regen-short-row');
        const autoRegenMaxRow = shadow.querySelector('#auto-regen-max-row');
        const showChatNameInTitleCheckbox = shadow.querySelector('#showchatnametitle-checkbox');
        const nsfwToggleCheckbox = shadow.querySelector('#nsfwtoggle-checkbox');
        const messageRecoveryCheckbox = shadow.querySelector('#message-recovery-checkbox');
        const hideCreatorCheckbox = shadow.querySelector('#hide-creator-checkbox');
        const enableGenerationProfilesCheckbox = shadow.querySelector('#generation-profiles-checkbox');
        const generationProfilesRow = shadow.querySelector('#generation-profiles-row');
        const modelDetailsRow = shadow.querySelector('#generation-model-details-row');
        const compactStatsRow = shadow.querySelector('#compact-stats-row');
        const timestampFormatRow = shadow.querySelector('#timestamp-format-row');
        const timestampHourFormatRow = shadow.querySelector('#timestamp-hour-format-row');
        const compactGenerationRow = shadow.querySelector('#compact-generation-row');
        const sidebarMinWidthRow = shadow.querySelector('#sidebar-min-width-row');
        const sidebarMinWidthInput = shadow.querySelector('#sidebar-min-width-input');
        const backgroundImageInput = shadow.querySelector('#background-image-input');
        const clearBackgroundImageBtn = shadow.querySelector('#clear-background-image-btn');
        const memoryDotEnabledCheckbox = shadow.querySelector('#memory-dot-enabled-checkbox');
        const memoryDotColorInput = shadow.querySelector('#memory-dot-color');
        const previewMemoryDotColor = shadow.querySelector('#preview-memory-dot-color');
        const versionText = shadow.querySelector('#version-text');
        const viewWhatsNewBtn = shadow.querySelector('#view-whats-new-btn');
        const debugFiltersSection = shadow.querySelector('#debug-filters-section');

        // Keep the displayed version in sync with the actual installed version
        // instead of a hardcoded string that goes stale after every release.
        if (versionText) {
            const _api = typeof browser !== 'undefined' ? browser : chrome;
            versionText.textContent = 'v' + _api.runtime.getManifest().version;
        }

        const memorialSection = shadow.querySelector('#memorial-section');
        const memorialImg = shadow.querySelector('#memorial-img');
        if (memorialImg) {
            const _api = typeof browser !== 'undefined' ? browser : chrome;
            memorialImg.src = _api.runtime.getURL('images/mari.jpg');
        }

        if (viewWhatsNewBtn) {
            viewWhatsNewBtn.addEventListener('click', () => SAI.showChangelogHistoryModal());
        }
        
        // Debug filter checkboxes
        const debugFilterCheckboxes = {
            Core: shadow.querySelector('#debug-filter-core'),
            Stats: shadow.querySelector('#debug-filter-stats'),
            Memories: shadow.querySelector('#debug-filter-memories'),
            Export: shadow.querySelector('#debug-filter-export'),
            NSFW: shadow.querySelector('#debug-filter-nsfw'),
            ChatTitle: shadow.querySelector('#debug-filter-chattitle'),
            Profile: shadow.querySelector('#debug-filter-profile'),
            Model: shadow.querySelector('#debug-filter-model'),
            Cache: shadow.querySelector('#debug-filter-cache'),
            Migration: shadow.querySelector('#debug-filter-migration'),
            Custom: shadow.querySelector('#debug-filter-custom'),
            Compact: shadow.querySelector('#debug-filter-compact'),
            Sync: shadow.querySelector('#debug-filter-sync'),
            AutoRegen: shadow.querySelector('#debug-filter-autoregen'),
            MsgRecovery: shadow.querySelector('#debug-filter-msgrecovery')
        };
        
        // Refresh in-memory filters from storage (source of truth) before initializing the
        // checkboxes — so reopening the modal reflects what was actually persisted, not a
        // possibly-stale in-memory object.
        try {
            const storedFilters = await storage.get('debugLogFilters', null);
            if (storedFilters && typeof storedFilters === 'object') {
                SAI.debugLogFilters = { ...SAI.debugLogFilters, ...storedFilters };
            }
        } catch (_) { /* keep in-memory */ }

        // Initialize debug filter checkboxes from current state.
        // NOTE: persistence binds BOTH 'change' AND 'click'. On WebKit/Orion the synthesized
        // `change` from a <label>-nested checkbox inside a shadow root is unreliable (same
        // event-synthesis fragility as the WYSIWYG iOS issue), and — unlike every other
        // setting — debug filters have no Save-time fallback (Save & Refresh never reads
        // them). `click` fires reliably on tap/keyboard after the native toggle; the de-dupe
        // guard makes binding both harmless.
        for (const [category, checkbox] of Object.entries(debugFilterCheckboxes)) {
            if (checkbox) {
                checkbox.checked = SAI.debugLogFilters[category] !== false;
                const applyDebugFilter = async () => {
                    if (SAI.debugLogFilters[category] === checkbox.checked) return; // de-dupe (both events / no real change)
                    SAI.debugLogFilters[category] = checkbox.checked;               // flips the live debugLog() check immediately
                    await storage.set('debugLogFilters', SAI.debugLogFilters);
                    console.log(`[Core] Debug filter "${category}" ${checkbox.checked ? 'enabled' : 'disabled'}`);
                };
                checkbox.addEventListener('change', applyDebugFilter);
                // WebKit/Orion fallback: defer one tick so checkbox.checked has settled to its
                // post-toggle value before we read it.
                checkbox.addEventListener('click', () => { setTimeout(applyDebugFilter, 0); });
            }
        }
        
        // Secret model override: Quad-click (4 times within 2s) on the "Model" debug filter label
        // Forces inference_model to user-specified value for all chat/story POST requests
        // Section with textbox is only visible while override is active (orange text)
        const modelCheckbox = debugFilterCheckboxes.Model;
        const modelLabel = modelCheckbox ? modelCheckbox.closest('label') : null;
        const modelOverrideSection = shadow.querySelector('#model-override-section');
        const modelOverrideInput = shadow.querySelector('#model-override-input');
        if (modelCheckbox && modelLabel && modelOverrideSection && modelOverrideInput) {
            // Load initial state from storage and sync to interceptor
            Promise.all([
                storage.get('modelOverrideEnabled', false),
                storage.get('modelOverrideName', '')
            ]).then(([enabled, modelName]) => {
                if (modelName) modelOverrideInput.value = modelName;
                if (enabled) {
                    modelLabel.style.color = '#ff8c00';
                    modelOverrideSection.style.display = '';
                    window.postMessage({ type: 'SAI_SET_MODEL_OVERRIDE', model: modelName || null }, '*');
                }
            });

            // Live-update interceptor as user types the model name
            modelOverrideInput.addEventListener('input', async (e) => {
                const name = e.target.value.trim();
                await storage.set('modelOverrideName', e.target.value);
                const isEnabled = await storage.get('modelOverrideEnabled', false);
                if (isEnabled) {
                    window.postMessage({ type: 'SAI_SET_MODEL_OVERRIDE', model: name || null }, '*');
                }
            });

            // Quad-click on Model label to toggle override
            let overrideTapCount = 0;
            let overrideTapTimer = null;
            modelLabel.addEventListener('click', async (e) => {
                if (!e.isTrusted) return;
                overrideTapCount++;
                clearTimeout(overrideTapTimer);
                overrideTapTimer = setTimeout(() => { overrideTapCount = 0; }, 2000);

                if (overrideTapCount === 4) {
                    overrideTapCount = 0;
                    clearTimeout(overrideTapTimer);

                    const currentlyEnabled = await storage.get('modelOverrideEnabled', false);
                    const newState = !currentlyEnabled;
                    const modelName = modelOverrideInput.value.trim() ||
                                      await storage.get('modelOverrideName', '');

                    await storage.set('modelOverrideEnabled', newState);
                    if (modelName) await storage.set('modelOverrideName', modelName);

                    if (newState) {
                        modelLabel.style.color = '#ff8c00';
                        modelOverrideSection.style.display = '';
                        if (modelName) modelOverrideInput.value = modelName;
                        window.postMessage({ type: 'SAI_SET_MODEL_OVERRIDE', model: modelName || null }, '*');
                        // Suppress mismatch auto-regen for the first response (model change is expected)
                        window.__suppressMismatchNext = true;
                        debugLog('[Model] Model override ENABLED:', modelName);
                    } else {
                        modelLabel.style.color = '';
                        modelOverrideSection.style.display = 'none';
                        window.postMessage({ type: 'SAI_SET_MODEL_OVERRIDE', model: null }, '*');
                        window.__suppressMismatchNext = false;
                        debugLog('[Model] Model override DISABLED');
                    }
                }
            });
        }
        
        // ---- Background page experiment (Debug Mode only) ----
        const bridgeEnabledCheckbox = shadow.querySelector('#bridge-enabled-checkbox');
        const bgCheckBtn = shadow.querySelector('#bg-check-btn');
        const bgReviveBtn = shadow.querySelector('#bg-revive-btn');
        const bgReloadBtn = shadow.querySelector('#bg-reload-btn');
        const bgSelfReloadBtn = shadow.querySelector('#bg-selfreload-btn');
        const bgExperimentOutput = shadow.querySelector('#bg-experiment-output');
        const showBgResult = (title, obj) => {
            bgExperimentOutput.textContent = new Date().toLocaleTimeString() + ' — ' + title + '\n' + JSON.stringify(obj, null, 1);
            debugLog('[Core] Background experiment:', title, obj);
        };
        const runBgAction = async (btn, title, fn) => {
            btn.disabled = true;
            bgExperimentOutput.textContent = title + '…';
            try { showBgResult(title, await fn()); }
            catch (err) { showBgResult(title + ' failed', { error: err && err.message }); }
            btn.disabled = false;
        };
        try {
            const s = await SAI.runtimeAPI.storage.local.get(SAI.BRIDGE_ENABLED_KEY);
            bridgeEnabledCheckbox.checked = s[SAI.BRIDGE_ENABLED_KEY] === true;
        } catch (_) {}
        // Saved immediately (like the debug filters): it changes behaviour without a reload.
        bridgeEnabledCheckbox.onchange = async (e) => {
            await SAI.runtimeAPI.storage.local.set({ [SAI.BRIDGE_ENABLED_KEY]: e.target.checked });
            showBgResult('Bridge fallback ' + (e.target.checked ? 'ON' : 'OFF'), { experimentalBridge: e.target.checked });
        };
        bgCheckBtn.onclick = (e) => {
            e.stopPropagation();
            runBgAction(bgCheckBtn, 'Check background', async () => {
                const out = { browser: isOrionOnIOS() ? 'Orion on iOS' : 'other', extensionUrl: SAI.runtimeAPI.runtime.getURL('') };
                out.backgroundAnswersPing = await probeBackground();
                out.statsDatabase = out.backgroundAnswersPing ? (await checkStatsDb()) || 'no answer' : 'skipped (no ping answer)';
                out.lastDatabaseRecovery = SAI._lastStatsDbHealth;
                out.heldStatsWaiting = Object.keys((await readHeldStats()) || {}).length;
                out.lastAutomaticCheck = SAI._lastBackgroundHealth;
                out.bridge = (await bridgeEnabled()) ? await bridgeCall('diagnose') : 'off (tick the box above to test it)';
                return out;
            });
        };
        bgReviveBtn.onclick = (e) => {
            e.stopPropagation();
            runBgAction(bgReviveBtn, 'Try revive', async () => {
                const before = await probeBackground();
                const alive = await reviveBackground(true);
                const out = { before, after: alive, details: SAI._lastBackgroundHealth };
                if (alive) out.heldStatsDelivered = await flushHeldStats();
                return out;
            });
        };
        // Tests whether Orion honours a background-page reload: the boot id must change.
        bgSelfReloadBtn.onclick = (e) => {
            e.stopPropagation();
            runBgAction(bgSelfReloadBtn, 'Restart background page', async () => {
                const before = await checkStatsDb();
                const res = await sendStatsMessage('SAI_DEBUG_BG_SELF_RELOAD', null, 0, 8000).catch(err => ({ error: err.message }));
                const out = { before: before && { bootId: before.bootId, db: before.db }, request: res };
                if (!res || !res.reloading) return out;
                for (const wait of SAI.STATS_RELOAD_WAIT_MS) {
                    await SAI._sleep(wait);
                    const after = await checkStatsDb();
                    if (after && after.bootId !== res.bootId) {
                        out.after = { bootId: after.bootId, db: after.db };
                        out.result = 'background page restarted';
                        if (SAI._heldStatsMayExist) out.heldStatsDelivered = await flushHeldStats();
                        return out;
                    }
                }
                out.result = 'background page did NOT restart (same boot id) — Orion may ignore the reload';
                return out;
            });
        };
        bgReloadBtn.onclick = (e) => {
            e.stopPropagation();
            if (!confirm('Restart the extension through the bridge page?\n\nThis page will lose its connection to the extension and need a refresh.')) return;
            runBgAction(bgReloadBtn, 'Restart extension', async () => {
                if (!(await bridgeEnabled())) return { error: 'Tick "Use extension-page fallback" first — restart goes through the bridge page.' };
                return await bridgeCall('reload');
            });
        };

        // Debug filter "Enable All" button
        const debugFilterAllBtn = shadow.querySelector('#debug-filter-all-btn');
        if (debugFilterAllBtn) {
            debugFilterAllBtn.addEventListener('click', async () => {
                for (const [category, checkbox] of Object.entries(debugFilterCheckboxes)) {
                    if (checkbox) {
                        checkbox.checked = true;
                        SAI.debugLogFilters[category] = true;
                    }
                }
                await storage.set('debugLogFilters', SAI.debugLogFilters);
                console.log('[Core] All debug filters enabled');
            });
        }
        
        // Debug filter "Disable All" button
        const debugFilterNoneBtn = shadow.querySelector('#debug-filter-none-btn');
        if (debugFilterNoneBtn) {
            debugFilterNoneBtn.addEventListener('click', async () => {
                for (const [category, checkbox] of Object.entries(debugFilterCheckboxes)) {
                    if (checkbox) {
                        checkbox.checked = false;
                        SAI.debugLogFilters[category] = false;
                    }
                }
                await storage.set('debugLogFilters', SAI.debugLogFilters);
                console.log('[Core] All debug filters disabled');
            });
        }
        
        // Show/hide debug filters section based on DEBUG_MODE
        function updateDebugFiltersVisibility() {
            if (debugFiltersSection) {
                if (SAI.DEBUG_MODE) {
                    debugFiltersSection.classList.remove('hidden');
                } else {
                    debugFiltersSection.classList.add('hidden');
                }
            }
            // Mari's tribute is only shown while Debug Mode is on
            if (memorialSection) {
                memorialSection.classList.toggle('hidden', !SAI.DEBUG_MODE);
            }
        }
        updateDebugFiltersVisibility();
        
        // Easter egg: Shift+click or 4 quick taps on version text toggles DEBUG_MODE
        if (versionText) {
            // Set initial color based on current DEBUG_MODE state
            if (SAI.DEBUG_MODE) {
                versionText.style.color = '#4ade80'; // light green when debug is on
            }
            
            versionText.style.cursor = 'pointer';
            // iOS: rapid taps on plain text get treated as double-tap-to-zoom /
            // text-selection gestures, and Safari then coalesces them into fewer
            // `click` events - so 4 taps often only registered as 2-3.
            // manipulation disables the double-tap gesture; the rest stops the
            // selection callout from eating taps.
            versionText.style.touchAction = 'manipulation';
            versionText.style.userSelect = 'none';
            versionText.style.webkitUserSelect = 'none';
            versionText.style.webkitTouchCallout = 'none';
            versionText.style.padding = '0.5rem 0'; // bigger target than 11px text

            const toggleDebugMode = async () => {
                SAI.DEBUG_MODE = !SAI.DEBUG_MODE;
                await storage.set('debugMode', SAI.DEBUG_MODE);
                window.__SAI_DEBUG_MODE__ = SAI.DEBUG_MODE;
                if (SAI.DEBUG_MODE) {
                    versionText.style.color = '#4ade80'; // light green
                    console.log('[Core] 🐛 Debug mode ENABLED (saved)');
                    generationProfilesRow.classList.remove('hidden');
                } else {
                    versionText.style.color = ''; // reset to default
                    console.log('[Core] Debug mode disabled (saved)');
                    generationProfilesRow.classList.add('hidden');
                }
                await updateGenerationProfilesVisibility();
                updateDebugFiltersVisibility();
            };

            // Multi-tap detection
            let tapCount = 0;
            let tapTimer = null;

            // Count on pointerup, not click: pointerup fires once per physical
            // tap on iOS even when Safari suppresses the synthesized click.
            versionText.addEventListener('pointerup', async (e) => {
                if (e.shiftKey || (e.pointerType === 'mouse' && e.button !== 0)) return;
                tapCount++;
                clearTimeout(tapTimer);
                tapTimer = setTimeout(() => { tapCount = 0; }, 2000);
                if (tapCount === 4) {
                    tapCount = 0;
                    clearTimeout(tapTimer);
                    await toggleDebugMode();
                }
            });

            // Shift+click immediately toggles debug mode (desktop shortcut)
            versionText.addEventListener('click', async (e) => {
                if (!e.shiftKey) return;
                tapCount = 0;
                clearTimeout(tapTimer);
                await toggleDebugMode();
            });
        }
        
        // Set checkbox states programmatically (safer than innerHTML with dynamic values)
        sidebarCheckbox.checked = sidebarEnabled;
        compactGenerationCheckbox.checked = compactGenerationEnabled;
        roundedProfileImagesCheckbox.checked = roundedProfileImagesEnabled;
        swapCheckboxPositionCheckbox.checked = swapCheckboxPositionEnabled;
        squareMessageEdgesCheckbox.checked = squareMessageEdgesEnabled;
        memoryDotEnabledCheckbox.checked = memoryDotEnabled;
        memoryDotColorInput.value = memoryDotColor || '#ff3b3b';
        hideForYouCheckbox.checked = hideForYouEnabled;
        pageJumpCheckbox.checked = pageJumpEnabled;
        showStatsCheckbox.checked = showStatsEnabled;
        modelDetailsCheckbox.checked = showModelDetailsEnabled;
        compactStatsCheckbox.checked = compactStatsEnabled;
        showTimestampCheckbox.checked = showTimestampEnabled;
        highlightModelChangesCheckbox.checked = highlightModelChangesEnabled;
        autoRegenMismatchCheckbox.checked = autoRegenOnMismatchEnabled;
        autoRegenShortCheckbox.checked = autoRegenOnShortEnabled;
        autoRegenMaxSelect.value = String(autoRegenMaxAttempts || 1);
        // Show/hide sub-options based on highlight model changes state
        const updateAutoRegenVisibility = () => {
            const showSubs = highlightModelChangesCheckbox.checked;
            autoRegenMismatchRow.classList.toggle('hidden', !showSubs);
            autoRegenShortRow.classList.toggle('hidden', !showSubs);
            // Show max attempts only if either auto-regen option is checked
            const showMax = showSubs && (autoRegenMismatchCheckbox.checked || autoRegenShortCheckbox.checked);
            autoRegenMaxRow.classList.toggle('hidden', !showMax);
        };
        updateAutoRegenVisibility();
        timestampFormatCheckbox.checked = timestampDateFirst;
        timestampHourFormatCheckbox.checked = timestamp24Hour;
        showMessageIdsCheckbox.checked = showMessageIdsEnabled;
        showChatNameInTitleCheckbox.checked = showChatNameInTitleEnabled;
        nsfwToggleCheckbox.checked = nsfwToggleEnabled;
        messageRecoveryCheckbox.checked = messageRecoveryEnabled;
        hideCreatorCheckbox.checked = hideCreatorEnabled;
        enableGenerationProfilesCheckbox.checked = enableGenerationProfilesEnabled;
        
        // Update generation profiles checkbox when it changes
        if (enableGenerationProfilesCheckbox) {
            enableGenerationProfilesCheckbox.addEventListener('change', async () => {
                await updateGenerationProfilesVisibility();
            });
        }
        
        // Show/hide generation profiles setting based on debug mode
        if (SAI.DEBUG_MODE) {
            generationProfilesRow.classList.remove('hidden');
        } else {
            generationProfilesRow.classList.add('hidden');
        }
        
        // Show/hide model details row based on showStats setting
        if (showStatsEnabled) {
            modelDetailsRow.classList.remove('hidden');
            compactStatsRow.classList.remove('hidden');
        } else {
            modelDetailsRow.classList.add('hidden');
            compactStatsRow.classList.add('hidden');
        }
        
        // Show/hide timestamp format rows based on showTimestamp setting
        if (showTimestampEnabled) {
            timestampFormatRow.classList.remove('hidden');
            timestampHourFormatRow.classList.remove('hidden');
        } else {
            timestampFormatRow.classList.add('hidden');
            timestampHourFormatRow.classList.add('hidden');
        }
        
        // Show/hide compact generation row based on sidebar setting
        if (sidebarEnabled) {
            compactGenerationRow.classList.remove('hidden');
            sidebarMinWidthRow.classList.remove('hidden');
        } else {
            compactGenerationRow.classList.add('hidden');
            sidebarMinWidthRow.classList.add('hidden');
        }
        
        // Set sidebar minimum width input value
        sidebarMinWidthInput.value = sidebarMinWidthValue;
        
        debugLog('[Core] Checkbox states set programmatically');
        
        // CRITICAL: Install event barrier at shadow root to prevent events from escaping to React
        // Use BUBBLE phase (false) so events reach our handlers first, THEN get stopped from escaping
        debugLog('[Core] Installing comprehensive event barrier at shadow root (bubble phase)');
        const eventTypes = ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 
                           'touchstart', 'touchend', 'keydown', 'keyup', 'input', 'change'];
        // Once per shadow root: the root is reused across opens, and re-adding the barrier
        // on every open stacked up duplicate listeners.
        if (!shadow.__saiEventBarrier) eventTypes.forEach(eventType => {
            shadow.addEventListener(eventType, (e) => {
                debugLog('[Core] Event barrier stopping propagation:', eventType, 'target:', e.target.id || e.target.className);
                e.stopPropagation();  // Prevent event from escaping shadow DOM
            }, false); // Bubble phase - runs AFTER our handlers, stops events from leaving shadow DOM
        });
        shadow.__saiEventBarrier = true;
        debugLog('[Core] Event barrier installed (bubble phase) for:', eventTypes.join(', '));
        
        // Tab switching logic
        const tabBtns = shadow.querySelectorAll('.tab-btn');
        const tabContents = shadow.querySelectorAll('.tab-content');
        tabBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                const targetTab = btn.dataset.tab;
                debugLog('[Core] Tab switched to:', targetTab);
                
                // Update active states
                tabBtns.forEach(b => b.classList.remove('active'));
                tabContents.forEach(c => c.classList.remove('active'));
                
                btn.classList.add('active');
                const targetContent = shadow.querySelector(`#tab-${targetTab}`);
                if (targetContent) {
                    targetContent.classList.add('active');
                }
            });
        });
        debugLog('[Core] Tab switching initialized');
        
        // Get button and other elements within shadow DOM
        const cancelBtn = shadow.querySelector('#cancel-btn');
        const saveBtn = shadow.querySelector('#save-btn');
        const exportProfilesBtn = shadow.querySelector('#export-profiles-btn');
        const importProfilesBtn = shadow.querySelector('#import-profiles-btn');
        const deleteProfilesBtn = shadow.querySelector('#delete-profiles-btn');
        const generationProfilesSection = shadow.querySelector('#generation-profiles-section');
        const exportAllBtn = shadow.querySelector('#export-all-btn');
        const importAllBtn = shadow.querySelector('#import-all-btn');
        const clearAllBtn = shadow.querySelector('#clear-all-btn');
        const driveSyncBtn = shadow.querySelector('#drive-sync-btn');
        const driveDisconnectBtn = shadow.querySelector('#drive-disconnect-btn');
        const driveReconnectBtn = shadow.querySelector('#drive-reconnect-btn');
        const driveSyncStatus = shadow.querySelector('#drive-sync-status');
        const syncStatsToggle = shadow.querySelector('#sync-stats-toggle');
        const syncSettingsToggle = shadow.querySelector('#sync-settings-toggle');
        const syncStyleToggle = shadow.querySelector('#sync-style-toggle');
        const driveBackupSection = shadow.querySelector('#drive-backup-section');
        const driveCreateBackupBtn = shadow.querySelector('#drive-create-backup-btn');
        const driveOpenFolderBtn = shadow.querySelector('#drive-open-folder-btn');
        const driveBackupStatus = shadow.querySelector('#drive-backup-status');
        const driveBackupList = shadow.querySelector('#drive-backup-list');
        const autoSyncToggle = shadow.querySelector('#auto-sync-toggle');
        const autoSyncIntervalSelect = shadow.querySelector('#auto-sync-interval');

        // Check if this is first run (onboarding) - disable cancel if so
        const hasSeenOnboarding = await storage.get('hasSeenOnboarding', false);
        if (!hasSeenOnboarding) {
            debugLog('[Core] First run - disabling Cancel button');
            cancelBtn.disabled = true;
            cancelBtn.style.opacity = '0.5';
            cancelBtn.style.cursor = 'not-allowed';
            cancelBtn.title = 'Please save your settings or refresh the page manually';
        }
        
        debugLog('[Core] Button query results:');
        debugLog('[Core]   cancelBtn:', cancelBtn);
        debugLog('[Core]   saveBtn:', saveBtn);
        debugLog('[Core]   exportAllBtn:', exportAllBtn);
        debugLog('[Core]   importAllBtn:', importAllBtn);
        
        if (!exportAllBtn) {
            console.error('[Core] ERROR: exportAllBtn not found in shadow DOM!');
        }
        if (!importAllBtn) {
            console.error('[Core] ERROR: importAllBtn not found in shadow DOM!');
        }
        
        // Helper function to update generation profiles visibility
        async function updateGenerationProfilesVisibility() {
            const profiles = await SAI.loadProfiles();
            const hasProfiles = Object.keys(profiles).length > 0;
            const forceEnabled = enableGenerationProfilesCheckbox.checked;
            
            // Show section if: has profiles OR (debug mode AND legacy setting enabled)
            const showSection = hasProfiles || (SAI.DEBUG_MODE && forceEnabled);
            
            if (generationProfilesSection) {
                if (showSection) {
                    generationProfilesSection.style.display = '';
                } else {
                    generationProfilesSection.style.display = 'none';
                }
            }
            
            // Show Import button only if debug mode AND legacy setting enabled
            if (importProfilesBtn) {
                if (SAI.DEBUG_MODE && forceEnabled) {
                    importProfilesBtn.style.display = '';
                } else {
                    importProfilesBtn.style.display = 'none';
                }
            }
        }
        
        // Initial visibility update
        await updateGenerationProfilesVisibility();
        
        // Checkbox change handlers track state
        sidebarCheckbox.onchange = (e) => {
            debugLog('[Core] SIDEBAR CHECKBOX CHANGED');
            sidebarEnabled = e.target.checked;
            debugLog('[Core] Sidebar:', sidebarEnabled);
            
            // Toggle compact generation and min width sub-settings visibility
            if (sidebarEnabled) {
                compactGenerationRow.classList.remove('hidden');
                sidebarMinWidthRow.classList.remove('hidden');
            } else {
                compactGenerationRow.classList.add('hidden');
                sidebarMinWidthRow.classList.add('hidden');
                // Also disable compact generation when sidebar is disabled
                compactGenerationEnabled = false;
                compactGenerationCheckbox.checked = false;
            }
        };
        
        // Sidebar minimum width input handler
        sidebarMinWidthInput.oninput = (e) => {
            debugLog('[Core] SIDEBAR MIN WIDTH INPUT CHANGED');
            const value = parseInt(e.target.value, 10);
            // If empty or invalid, will be set to default on save
            if (SAI.normalizeSidebarMinWidth(value) === value) {
                sidebarMinWidthValue = value;
            }
            debugLog('[Core] Sidebar Min Width:', sidebarMinWidthValue);
        };
        
        compactGenerationCheckbox.onchange = (e) => {
            debugLog('[Core] COMPACT GENERATION CHECKBOX CHANGED');
            compactGenerationEnabled = e.target.checked;
            debugLog('[Core] Compact Generation:', compactGenerationEnabled);
        };
        
        roundedProfileImagesCheckbox.onchange = (e) => {
            debugLog('[Core] ROUNDED PROFILE IMAGES CHECKBOX CHANGED');
            roundedProfileImagesEnabled = e.target.checked;
            debugLog('[Core] Rounded Profile Images:', roundedProfileImagesEnabled);
        };
        
        swapCheckboxPositionCheckbox.onchange = (e) => {
            debugLog('[Core] SWAP CHECKBOX POSITION CHECKBOX CHANGED');
            swapCheckboxPositionEnabled = e.target.checked;
            debugLog('[Core] Swap Checkbox Position:', swapCheckboxPositionEnabled);
        };
        
        squareMessageEdgesCheckbox.onchange = (e) => {
            debugLog('[Core] SQUARE MESSAGE EDGES CHECKBOX CHANGED');
            squareMessageEdgesEnabled = e.target.checked;
            debugLog('[Core] Square Message Edges:', squareMessageEdgesEnabled);
        };

        // ---- Style tab: individual color overrides (Light + Dark each) ----
        // Empty = SpicyChat's own color. Values are read back on Save & Refresh.
        const styleBotBgLightInput  = shadow.querySelector('#style-bot-bg-light');
        const styleBotBgDarkInput   = shadow.querySelector('#style-bot-bg-dark');
        const styleUserBgLightInput = shadow.querySelector('#style-user-bg-light');
        const styleUserBgDarkInput  = shadow.querySelector('#style-user-bg-dark');
        const styleHoverLightInput  = shadow.querySelector('#style-hover-light');
        const styleHoverDarkInput   = shadow.querySelector('#style-hover-dark');
        const bindStyleColorInput = (input, value) => {
            if (!input) return;
            input.value = value || '';
            const swatch = shadow.querySelector(`#${input.id}-preview`);
            const paint = () => { if (swatch) swatch.style.background = input.value.trim() || 'transparent'; };
            paint();
            input.oninput = paint;
        };
        bindStyleColorInput(styleBotBgLightInput,  styleOverrides.botMessageBg.light);
        bindStyleColorInput(styleBotBgDarkInput,   styleOverrides.botMessageBg.dark);
        bindStyleColorInput(styleUserBgLightInput, styleOverrides.userMessageBg.light);
        bindStyleColorInput(styleUserBgDarkInput,  styleOverrides.userMessageBg.dark);
        bindStyleColorInput(styleHoverLightInput,  styleOverrides.buttonHover.light);
        bindStyleColorInput(styleHoverDarkInput,   styleOverrides.buttonHover.dark);

        // "Custom Message Colors" checkbox: shows the fields and, when switched
        // on, fills any that are still empty with the default colors. Switching
        // it off keeps the values but stops applying them (after Save & Refresh).
        const styleColorsEnabledCheckbox = shadow.querySelector('#style-colors-enabled');
        const styleColorsFields = shadow.querySelector('#style-colors-fields');
        const fillEmptyStyleColors = () => {
            [[styleBotBgLightInput,  SAI.STYLE_COLOR_DEFAULTS.botMessageBg.light],
             [styleBotBgDarkInput,   SAI.STYLE_COLOR_DEFAULTS.botMessageBg.dark],
             [styleUserBgLightInput, SAI.STYLE_COLOR_DEFAULTS.userMessageBg.light],
             [styleUserBgDarkInput,  SAI.STYLE_COLOR_DEFAULTS.userMessageBg.dark],
             [styleHoverLightInput,  SAI.STYLE_COLOR_DEFAULTS.buttonHover.light],
             [styleHoverDarkInput,   SAI.STYLE_COLOR_DEFAULTS.buttonHover.dark]].forEach(([input, def]) => {
                if (input && !input.value.trim()) { input.value = def; if (input.oninput) input.oninput(); }
            });
        };
        styleColorsEnabledCheckbox.checked = styleOverrides.enabled;
        styleColorsFields.classList.toggle('hidden', !styleOverrides.enabled);
        styleColorsEnabledCheckbox.onchange = (e) => {
            styleColorsFields.classList.toggle('hidden', !e.target.checked);
            if (e.target.checked) fillEmptyStyleColors();
        };

        // Memory dot color input handler
        if (previewMemoryDotColor) previewMemoryDotColor.style.background = memoryDotColor || '#ff3b3b';
        memoryDotColorInput.oninput = (e) => {
            memoryDotColor = e.target.value;
            if (previewMemoryDotColor) previewMemoryDotColor.style.background = e.target.value || '#ff3b3b';
        };

        // ---- Background image ----
        const backgroundImageStatus = shadow.querySelector('#background-image-status');
        const updateBackgroundImageStatus = () => {
            if (backgroundImageStatus) {
                backgroundImageStatus.textContent = styleOverrides.backgroundImage ? 'An image is set.' : 'No image set.';
            }
        };
        updateBackgroundImageStatus();

        backgroundImageInput.onchange = async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            if (!file.type.startsWith('image/')) {
                alert('Please select an image file');
                backgroundImageInput.value = '';
                return;
            }
            // Convert to data URL for storage
            const reader = new FileReader();
            reader.onload = (event) => {
                styleOverrides.backgroundImage = event.target.result;
                updateBackgroundImageStatus();
                debugLog('[Core] Background image loaded:', styleOverrides.backgroundImage.substring(0, 50) + '...');
            };
            reader.onerror = () => {
                alert('Error reading image file');
                backgroundImageInput.value = '';
            };
            reader.readAsDataURL(file);
        };

        clearBackgroundImageBtn.onclick = (e) => {
            e.stopPropagation();
            styleOverrides.backgroundImage = '';
            backgroundImageInput.value = '';
            updateBackgroundImageStatus();
            debugLog('[Core] Background image cleared');
        };

        // ---- Legacy Custom Style: export to SpicyChat / clear ----
        // Shown only while old Custom Style data still exists in storage.
        // Once cleared, the section stays hidden for good.
        const legacyCustomStyleSection = shadow.querySelector('#legacy-custom-style-section');
        const exportCustomStyleUrlBtn  = shadow.querySelector('#export-custom-style-url-btn');
        const clearCustomStyleDataBtn  = shadow.querySelector('#clear-custom-style-data-btn');
        const customStyleUrlResult     = shadow.querySelector('#custom-style-url-result');

        const legacyCustomStyle = await storage.getMultiple({ [SAI.CUSTOM_STYLE_KEY]: null, [SAI.CUSTOM_STYLE_VALUES_KEY]: null });
        if (legacyCustomStyleSection && SAI.hasLegacyCustomStyleData(legacyCustomStyle[SAI.CUSTOM_STYLE_KEY], legacyCustomStyle[SAI.CUSTOM_STYLE_VALUES_KEY])) {
            legacyCustomStyleSection.classList.remove('hidden');
        }

        if (exportCustomStyleUrlBtn) {
            exportCustomStyleUrlBtn.onclick = async (e) => {
                e.stopPropagation();
                customStyleUrlResult.replaceChildren();
                const result = SAI.buildSpicyChatStyleShareUrl(legacyCustomStyle[SAI.CUSTOM_STYLE_VALUES_KEY]);
                if (!result) {
                    customStyleUrlResult.textContent = 'Your Custom Style matches SpicyChat\'s defaults — there is nothing to export.';
                    return;
                }
                debugLog('[Core] Custom Style share URL generated:', result);

                const field = document.createElement('input');
                field.type = 'text';
                field.readOnly = true;
                field.className = 'style-input';
                field.style.cssText = 'width: 100%; margin-top: 6px;';
                field.value = result.url;
                field.onclick = () => field.select();

                const open = document.createElement('a');
                open.href = result.url;
                open.target = '_blank';
                open.rel = 'noopener';
                open.textContent = 'Open in SpicyChat ↗';
                open.style.cssText = 'display: inline-block; margin-top: 6px; color: #3b82f6; font-weight: 600;';

                const note = document.createElement('div');
                note.className = 'setting-desc';
                note.style.cssText = 'margin-top: 6px; font-size: 11px;';
                let copied = false;
                try { await navigator.clipboard.writeText(result.url); copied = true; } catch (_) {}
                note.textContent = (copied ? 'Link copied. ' : '') +
                    'Open it, then tap Save in SpicyChat\'s style preview to add it to your saved styles.' +
                    (result.notCarried.length ? ` Not supported by SpicyChat styles, so not included: ${result.notCarried.join(', ')}.` : '');

                customStyleUrlResult.append(field, open, note);
            };
        }

        if (clearCustomStyleDataBtn) {
            clearCustomStyleDataBtn.onclick = async (e) => {
                e.stopPropagation();
                if (!confirm('Delete your old Custom Style data?\n\nThis can\'t be undone. Export it to SpicyChat first if you want to keep it.\n\n(Your Message BG, Button Hover, Background Image and Memory Indicator settings are not affected.)')) return;
                await storage.remove([SAI.CUSTOM_STYLE_KEY, SAI.CUSTOM_STYLE_VALUES_KEY]);
                legacyCustomStyleSection.classList.add('hidden');
                SAI.showNotification('Custom Style data cleared');
            };
        }

        hideForYouCheckbox.onchange = (e) => {
            debugLog('[Core] HIDE FOR YOU CHECKBOX CHANGED');
            hideForYouEnabled = e.target.checked;
            debugLog('[Core] Hide For You:', hideForYouEnabled);
        };
        
        pageJumpCheckbox.onchange = (e) => {
            debugLog('[Core] PAGE JUMP CHECKBOX CHANGED');
            pageJumpEnabled = e.target.checked;
            debugLog('[Core] Page Jump:', pageJumpEnabled);
        };
        
        showStatsCheckbox.onchange = (e) => {
            debugLog('[Core] SHOW STATS CHECKBOX CHANGED');
            showStatsEnabled = e.target.checked;
            debugLog('[Core] Show Stats:', showStatsEnabled);
            
            // Toggle model details sub-checkbox visibility
            if (showStatsEnabled) {
                modelDetailsRow.classList.remove('hidden');
                compactStatsRow.classList.remove('hidden');
            } else {
                modelDetailsRow.classList.add('hidden');
                compactStatsRow.classList.add('hidden');
            }
        };

        modelDetailsCheckbox.onchange = (e) => {
            debugLog('[Core] MODEL DETAILS CHECKBOX CHANGED');
            showModelDetailsEnabled = e.target.checked;
            debugLog('[Core] Show Model Details:', showModelDetailsEnabled);
        };

        compactStatsCheckbox.onchange = (e) => {
            debugLog('[Core] COMPACT STATS CHECKBOX CHANGED');
            compactStatsEnabled = e.target.checked;
            debugLog('[Core] Compact Stats:', compactStatsEnabled);
        };
        
        showTimestampCheckbox.onchange = (e) => {
            debugLog('[Core] SHOW TIMESTAMP CHECKBOX CHANGED');
            showTimestampEnabled = e.target.checked;
            debugLog('[Core] Show Timestamp:', showTimestampEnabled);
            
            // Toggle timestamp format sub-checkbox visibility
            if (showTimestampEnabled) {
                timestampFormatRow.classList.remove('hidden');
                timestampHourFormatRow.classList.remove('hidden');
            } else {
                timestampFormatRow.classList.add('hidden');
                timestampHourFormatRow.classList.add('hidden');
            }
        };
        
        timestampFormatCheckbox.onchange = (e) => {
            debugLog('[Core] TIMESTAMP FORMAT CHECKBOX CHANGED');
            timestampDateFirst = e.target.checked;
            debugLog('[Core] Timestamp Format:', timestampDateFirst ? 'date@time' : 'time@date');
        };
        
        timestampHourFormatCheckbox.onchange = (e) => {
            debugLog('[Core] TIMESTAMP HOUR FORMAT CHECKBOX CHANGED');
            timestamp24Hour = e.target.checked;
            debugLog('[Core] Timestamp Hour Format:', timestamp24Hour ? '24-hour' : '12-hour');
        };

        showMessageIdsCheckbox.onchange = (e) => {
            debugLog('[Core] SHOW MESSAGE IDS CHECKBOX CHANGED');
            showMessageIdsEnabled = e.target.checked;
            debugLog('[Core] Show Message IDs:', showMessageIdsEnabled);
        };

        highlightModelChangesCheckbox.onchange = (e) => {
            debugLog('[Core] HIGHLIGHT MODEL CHANGES CHECKBOX CHANGED');
            highlightModelChangesEnabled = e.target.checked;
            debugLog('[Core] Highlight Model Changes:', highlightModelChangesEnabled);
            updateAutoRegenVisibility();
        };

        autoRegenMismatchCheckbox.onchange = (e) => {
            debugLog('[Core] AUTO REGEN MISMATCH CHECKBOX CHANGED');
            autoRegenOnMismatchEnabled = e.target.checked;
            debugLog('[Core] Auto Regen On Mismatch:', autoRegenOnMismatchEnabled);
            updateAutoRegenVisibility();
        };

        autoRegenShortCheckbox.onchange = (e) => {
            debugLog('[Core] AUTO REGEN SHORT CHECKBOX CHANGED');
            autoRegenOnShortEnabled = e.target.checked;
            debugLog('[Core] Auto Regen On Short:', autoRegenOnShortEnabled);
            updateAutoRegenVisibility();
        };

        autoRegenMaxSelect.onchange = (e) => {
            debugLog('[Core] AUTO REGEN MAX SELECT CHANGED');
            autoRegenMaxAttempts = parseInt(e.target.value, 10);
            debugLog('[Core] Auto Regen Max Attempts:', autoRegenMaxAttempts);
        };

        showChatNameInTitleCheckbox.onchange = (e) => {
            debugLog('[Core] SHOW CHAT NAME IN TITLE CHECKBOX CHANGED');
            showChatNameInTitleEnabled = e.target.checked;
            debugLog('[Core] Show Chat Name In Title:', showChatNameInTitleEnabled);
        };
        
        nsfwToggleCheckbox.onchange = (e) => {
            debugLog('[Core] NSFW TOGGLE CHECKBOX CHANGED');
            nsfwToggleEnabled = e.target.checked;
            debugLog('[Core] NSFW Toggle:', nsfwToggleEnabled);
        };

        messageRecoveryCheckbox.onchange = (e) => {
            debugLog('[Core] MESSAGE RECOVERY CHECKBOX CHANGED');
            messageRecoveryEnabled = e.target.checked;
            debugLog('[Core] Message Recovery:', messageRecoveryEnabled);
        };

        hideCreatorCheckbox.onchange = (e) => {
            debugLog('[Core] HIDE CREATOR CHECKBOX CHANGED');
            hideCreatorEnabled = e.target.checked;
            debugLog('[Core] Hide Creator:', hideCreatorEnabled);
        };

        // Close modal function. The document-level Escape listener (added at the end of
        // setup) is removed on EVERY close path, not only when Escape closed it.
        const modalEscape = { fn: null };
        // Cleanup for listeners a tab adds outside the modal (e.g. storage.onChanged), run on close.
        const modalDisposers = [];
        const closeModal = () => {
            SAI.syncProgressCallback = null;
            for (const dispose of modalDisposers.splice(0)) { try { dispose(); } catch (_) {} }
            if (modalEscape.fn) { document.removeEventListener('keydown', modalEscape.fn); modalEscape.fn = null; }
            debugLog('[Core] ===== CLOSE MODAL CALLED =====');
            debugLog('[Core] Current time:', Date.now());
            debugLog('[Core] Backdrop element:', backdrop);
            debugLog('[Core] Modal element:', modal);
            debugLog('[Core] Shadow root:', shadow);
            debugLog('[Core] Document body children count:', document.body.children.length);
            
            try {
                debugLog('[Core] Setting backdrop opacity to 0');
                backdrop.style.opacity = '0';
                debugLog('[Core] Setting backdrop transition');
                backdrop.style.transition = 'opacity 0.15s';
                debugLog('[Core] Setting modal opacity to 0');
                modal.style.opacity = '0';
                debugLog('[Core] Setting modal transform');
                modal.style.transform = 'translate(-50%, -50%) scale(0.95)';
                debugLog('[Core] Setting modal transition');
                modal.style.transition = 'all 0.15s';
                debugLog('[Core] CSS animations set successfully');
            } catch (error) {
                console.error('[Core] Error setting CSS animations:', error);
            }
            
            // Remove from DOM after animation completes
            debugLog('[Core] Scheduling removal in 200ms');
            setTimeout(() => {
                debugLog('[Core] ===== STARTING DOM REMOVAL =====');
                debugLog('[Core] Time:', Date.now());
                debugLog('[Core] About to remove backdrop');
                try {
                    backdrop.remove();
                    debugLog('[Core] Backdrop removed successfully');
                } catch (error) {
                    console.error('[Core] Error removing backdrop:', error);
                }
                
                debugLog('[Core] About to remove modal');
                try {
                    modal.remove();
                    debugLog('[Core] Modal removed successfully');
                } catch (error) {
                    console.error('[Core] Error removing modal:', error);
                }
                
                SAI.scheduleSidebarLayoutBodyClassUpdate();
                debugLog('[Core] ===== DOM REMOVAL COMPLETE =====');
                debugLog('[Core] Document body children count after removal:', document.body.children.length);
            }, 200);
            
            debugLog('[Core] closeModal function execution complete (removal scheduled)');
        };
        
        // Disable backdrop click to close (user must use Cancel or Save buttons)
        backdrop.onclick = (e) => {
            debugLog('[Core] Backdrop clicked - ignoring (use Cancel or Save buttons)');
            // Do nothing - force user to use buttons
        };
        
        // Cancel button - closes modal and syncs model override to interceptor (no page refresh needed)
        cancelBtn.onclick = async (e) => {
            debugLog('[Core] Cancel button clicked');
            e.stopPropagation();
            // Ensure model override is live in the interceptor without requiring a page reload
            const [overrideEnabled, overrideName] = await Promise.all([
                storage.get('modelOverrideEnabled', false),
                storage.get('modelOverrideName', '')
            ]);
            window.postMessage({
                type: 'SAI_SET_MODEL_OVERRIDE',
                model: overrideEnabled && overrideName ? overrideName : null
            }, '*');
            closeModal();
        };
        
        // Clear All Data button - with confirmation dialog
        clearAllBtn.onclick = async (e) => {
            debugLog('[Core] Clear All Data button clicked');
            e.stopPropagation();
            
            // Create confirmation dialog in shadow DOM
            const confirmBackdrop = document.createElement('div');
            confirmBackdrop.className = 'backdrop';
            confirmBackdrop.style.zIndex = '10000005';
            
            const confirmModal = document.createElement('div');
            confirmModal.className = 'modal';
            confirmModal.style.zIndex = '10000006';
            confirmModal.style.width = '350px';
            confirmModal.replaceChildren(SAI.parseHTMLToFragment(`
                <div class="modal-header">⚠️ Clear All Data?</div>
                <div class="modal-body">
                    <div style="text-align: center; margin-bottom: 1rem;">
                        <p style="margin-bottom: 0.5rem;">This will permanently delete:</p>
                        <ul style="text-align: left; margin: 0; padding-left: 1.5rem;">
                            <li>All settings</li>
                            <li>All generation profiles</li>
                            <li>All message stats</li>
                        </ul>
                        <p style="margin-top: 1rem; color: #ef4444; font-weight: 600;">This action cannot be undone!</p>
                    </div>
                </div>
                <div class="button-row">
                    <button class="btn-cancel" id="confirm-cancel-btn">Cancel</button>
                    <button class="btn-save" id="confirm-clear-btn" style="background: #ef4444;">Clear All Data</button>
                </div>
            `));
            
            shadow.appendChild(confirmBackdrop);
            shadow.appendChild(confirmModal);
            
            const confirmCancelBtn = shadow.querySelector('#confirm-cancel-btn');
            const confirmClearBtn = shadow.querySelector('#confirm-clear-btn');
            
            // Cancel confirmation
            confirmCancelBtn.onclick = (e) => {
                e.stopPropagation();
                confirmBackdrop.remove();
                confirmModal.remove();
            };
            
            // Confirm clear all data
            confirmClearBtn.onclick = async (e) => {
                e.stopPropagation();
                debugLog('[Core] Confirmed - clearing all data');
                
                try {
                    confirmClearBtn.disabled = true;
                    confirmClearBtn.textContent = 'Clearing…';
                    // Stats live in the background IndexedDB store, not storage.local — clear
                    // them first (and the holding list, so nothing parked is replayed back in),
                    // and only report success once BOTH stores confirmed the wipe.
                    await clearHeldStats();
                    const statsRes = await sendStatsMessage('SAI_STATS_CLEAR', null, 1, 30000);
                    if (!statsRes || !statsRes.success) {
                        throw new Error('the stats database did not confirm the wipe' + (statsRes && statsRes.error ? ` (${statsRes.error})` : ''));
                    }
                    await SAI.runtimeAPI.storage.local.clear();   // checked (the wrapper swallows errors)
                    try { await sendStatsMessage('SAI_DRIVE_SET_AUTO_SYNC', { enabled: false }, 1, 5000); } catch (_) {}
                    debugLog('[Core] All data cleared');
                    SAI.showNotification('All data cleared! Refreshing...');
                    setTimeout(() => {
                        window.location.reload();
                    }, 500);
                } catch (error) {
                    console.error('[Core] Error clearing data:', error);
                    confirmClearBtn.disabled = false;
                    confirmClearBtn.textContent = 'Clear All Data';
                    alert('Error clearing data: ' + error.message);
                }
            };
            
            // Close confirmation on backdrop click
            confirmBackdrop.onclick = (e) => {
                if (e.target === confirmBackdrop) {
                    confirmBackdrop.remove();
                    confirmModal.remove();
                }
            };
        };
        
        // Drive Sync UI
        (async () => {
            let driveBackupFolderUrl = null;

            // ---- keepalive: pin the (Orion/MV2) background page for the duration of ANY
            // Drive RPC. Drive operations (sync, backup list/restore, status) can trigger
            // an interactive Google sign-in tab flow lasting many seconds; without a held
            // port the background page is OS-suspended on WebKit, which silently kills its
            // in-flight IndexedDB connection and later hangs the resync ("Merging data…").
            // Ref-counted so concurrent/nested calls (incl. the retry) share one port and
            // it closes only when the last in-flight call finishes.
            let _driveKeepalivePort = null;
            let _driveKeepaliveRefs = 0;
            let _driveHeartbeatTimer = null;
            const acquireDriveKeepalive = () => {
                _driveKeepaliveRefs++;
                if (!_driveKeepalivePort) {
                    try {
                        _driveKeepalivePort = SAI.runtimeAPI.runtime.connect({ name: 'sai-sync-keepalive' });
                        _driveKeepalivePort.onDisconnect.addListener(() => { _driveKeepalivePort = null; });
                    } catch (_) { _driveKeepalivePort = null; }
                }
                // Active heartbeat — the load-bearing keepalive on Orion/iOS. An OPEN port (above) is
                // a Chrome idle-timer mechanism and does NOT stop iOS from OS-suspending the background
                // during a message-silent window (the IndexedDB merge), which freezes its event loop
                // and ALL its watchdog timers — the "Merging data…" stall that only the 60s timer can't
                // break because the timer is frozen too. This content script stays alive in the
                // foreground; a message every ~1s delivers a wake event that keeps the background
                // scheduled so the merge runs to completion. Errors (bg briefly between wakes) are
                // ignored — the next tick retries.
                if (!_driveHeartbeatTimer) {
                    _driveHeartbeatTimer = setInterval(() => {
                        try {
                            SAI.runtimeAPI.runtime.sendMessage({ type: 'SAI_KEEPALIVE_PING' }, () => { void SAI.runtimeAPI.runtime.lastError; });
                        } catch (_) {}
                    }, 500);
                }
            };
            const releaseDriveKeepalive = () => {
                _driveKeepaliveRefs = Math.max(0, _driveKeepaliveRefs - 1);
                if (_driveKeepaliveRefs === 0) {
                    if (_driveKeepalivePort) {
                        try { _driveKeepalivePort.disconnect(); } catch (_) {}
                        _driveKeepalivePort = null;
                    }
                    if (_driveHeartbeatTimer) {
                        clearInterval(_driveHeartbeatTimer);
                        _driveHeartbeatTimer = null;
                    }
                }
            };

            // ---- shared Drive message helper ----
            // Retries once on "Receiving end does not exist" — Chrome MV3 SW may not be ready on first modal open.
            // Holds a keepalive port for each call so an interactive auth tab flow can't be suspended mid-flight.
            //
            // An EMPTY reply (undefined, no lastError) means the background page never answered:
            // every Drive handler responds with an object. Orion on iOS unloads the background
            // page when the app is backgrounded and does not always bring it back for the next
            // message. The keepalive port + 500ms heartbeat held by this call keep nudging it,
            // so wait and resend a few times before giving up with a message that says what
            // is actually wrong (instead of a generic "Sync failed").
            const BACKGROUND_WAKE_DELAYS_MS = [800, 1500, 2500];
            const BACKGROUND_UNRESPONSIVE_MSG = isOrionOnIOS()
                ? 'Orion has shut down the extension\'s background page, so Drive can\'t be reached. ' +
                  'This is a bug in the Orion app. Force-quit Orion (swipe it away in the app switcher), open it again, then retry.'
                : 'The extension\'s background page isn\'t responding, so Drive can\'t be reached. ' +
                  'Turn the S.AI Toolkit extension off and on again in your browser\'s extension settings, then retry.';
            const sendDriveMessage = (type, payload, _retries = 1, _wakeAttempt = 0) => {
                acquireDriveKeepalive();
                return new Promise((resolve, reject) => {
                    SAI.runtimeAPI.runtime.sendMessage({ type, ...payload }, (res) => {
                        const err = SAI.runtimeAPI.runtime.lastError;
                        if (err) {
                            const noReceiver = !!err.message && /Could not establish connection|Receiving end does not exist/i.test(err.message);
                            if (_retries > 0 && noReceiver) {
                                setTimeout(() => sendDriveMessage(type, payload, _retries - 1, _wakeAttempt).then(resolve).catch(reject), 300);
                            } else if (noReceiver && _wakeAttempt < BACKGROUND_WAKE_DELAYS_MS.length) {
                                // Chrome-style builds report a dead background this way (instead of an empty reply)
                                debugLog('[Sync] No receiver for', type, '— background not responding, retry', _wakeAttempt + 1, 'of', BACKGROUND_WAKE_DELAYS_MS.length);
                                setTimeout(() => sendDriveMessage(type, payload, 0, _wakeAttempt + 1).then(resolve).catch(reject),
                                    BACKGROUND_WAKE_DELAYS_MS[_wakeAttempt]);
                            } else if (noReceiver) {
                                const e = new Error(BACKGROUND_UNRESPONSIVE_MSG);
                                e.backgroundUnresponsive = true;
                                reject(e);
                            } else {
                                reject(new Error(err.message));
                            }
                        } else if (res === undefined) {
                            if (_wakeAttempt < BACKGROUND_WAKE_DELAYS_MS.length) {
                                debugLog('[Sync] Empty reply to', type, '— background not responding, retry', _wakeAttempt + 1, 'of', BACKGROUND_WAKE_DELAYS_MS.length);
                                reviveBackground(true);   // probe + fresh port while we wait
                                setTimeout(() => sendDriveMessage(type, payload, _retries, _wakeAttempt + 1).then(resolve).catch(reject),
                                    BACKGROUND_WAKE_DELAYS_MS[_wakeAttempt]);
                            } else {
                                debugLog('[Sync] Background still not responding to', type, '— giving up');
                                const e = new Error(BACKGROUND_UNRESPONSIVE_MSG);
                                e.backgroundUnresponsive = true;
                                reject(e);
                            }
                        } else {
                            resolve(res);
                        }
                    });
                }).finally(() => releaseDriveKeepalive());
            };

            // ---- auto-sync status line + live refresh ----
            // Shows when auto-sync last ran (or why it last failed), from driveAutoSyncStatus,
            // which the background records on every automatic attempt. Both this line and the
            // "Last synced" time follow storage changes, so an auto-sync that finishes while the
            // panel is open shows up without reopening it.
            const driveAutoSyncStatusEl = shadow.querySelector('#drive-auto-sync-status');
            const renderAutoSyncStatus = async () => {
                if (!driveAutoSyncStatusEl) return;
                const p = await storage.getMultiple({ driveAutoSync: false, driveAutoSyncStatus: null, driveFileId: null });
                if (!p.driveAutoSync) { driveAutoSyncStatusEl.style.display = 'none'; return; }
                const st = p.driveAutoSyncStatus;
                let text, color = '#9ca3af';
                if (!p.driveFileId) text = 'Auto-sync starts after your first Sync Now.';
                else if (!st || !st.at) text = 'Auto-sync: waiting for its first run.';
                else if (st.ok) text = `Auto-sync last ran: ${new Date(st.at).toLocaleString()}`;
                else { text = `Auto-sync last tried ${new Date(st.at).toLocaleString()} — ${st.message || 'failed'}`; color = '#d97706'; }
                driveAutoSyncStatusEl.textContent = text;
                driveAutoSyncStatusEl.style.color = color;
                driveAutoSyncStatusEl.style.display = '';
            };
            const onDriveStorageChanged = (changes, area) => {
                if (area !== 'local') return;
                if (!driveSyncStatus.isConnected) { SAI.runtimeAPI.storage.onChanged.removeListener(onDriveStorageChanged); return; }
                if (changes.driveLastSync && changes.driveLastSync.newValue && driveSyncBtn.textContent === 'Sync Now') {
                    driveSyncStatus.textContent = `Last synced: ${new Date(changes.driveLastSync.newValue).toLocaleString()}`;
                    driveSyncStatus.style.color = '#10b981';
                }
                if (changes.driveAutoSyncStatus || changes.driveAutoSync || changes.driveLastSync || changes.driveFileId) renderAutoSyncStatus();
            };
            SAI.runtimeAPI.storage.onChanged.addListener(onDriveStorageChanged);
            // Removed when the dialog closes; before, it stayed registered until the next storage change.
            modalDisposers.push(() => SAI.runtimeAPI.storage.onChanged.removeListener(onDriveStorageChanged));

            // ---- status display ----
            const updateDriveStatus = async () => {
                const { driveLastSync, driveFileId } = await storage.getMultiple(['driveLastSync', 'driveFileId']);
                if (driveLastSync) {
                    driveSyncStatus.textContent = `Last synced: ${new Date(driveLastSync).toLocaleString()}`;
                    driveSyncStatus.style.color = '#10b981';
                    driveDisconnectBtn.style.display = '';
                } else if (driveFileId) {
                    driveSyncStatus.textContent = 'Connected — not yet synced this session.';
                    driveSyncStatus.style.color = '#9ca3af';
                    driveDisconnectBtn.style.display = '';
                } else {
                    driveSyncStatus.textContent = 'Not connected to Google Drive.';
                    driveSyncStatus.style.color = '#9ca3af';
                    driveDisconnectBtn.style.display = 'none';
                }
                const isConnected = !!(driveLastSync || driveFileId);
                renderAutoSyncStatus();
                driveReconnectBtn.style.display = 'none';
                driveBackupSection.style.display = isConnected ? '' : 'none';
                if (!isConnected) return;

                // Verify the Google sign-in in the background (not awaited: this
                // is a network round-trip and must not delay wiring the buttons).
                // Only load backups once auth is known-good — listing with a dead
                // token would otherwise pop an unexpected sign-in sheet.
                const localStatusText = driveSyncStatus.textContent;
                sendDriveMessage('SAI_DRIVE_AUTH_STATUS').then((status) => {
                    debugLog('[Sync] Auth status:', status);
                    if (status && status.state === 'expired') {
                        showDriveAuthExpired();
                    } else {
                        if (status && status.state === 'ok' && status.email &&
                            driveSyncStatus.textContent === localStatusText) {
                            driveSyncStatus.textContent = `${localStatusText} (${status.email})`;
                        }
                        loadDriveBackupList();
                    }
                }).catch((err) => {
                    if (err && err.backgroundUnresponsive) {
                        // Nothing Drive-related can work right now — say so once here
                        // instead of also failing the backup list.
                        driveSyncStatus.textContent = err.message;
                        driveSyncStatus.style.color = '#dc2626';
                        driveBackupSection.style.display = 'none';
                    } else {
                        loadDriveBackupList();
                    }
                });
            };

            // Dead sign-in: say so plainly and offer the one-tap fix.
            const showDriveAuthExpired = () => {
                driveSyncStatus.textContent = 'Google sign-in expired — tap Reconnect Google.';
                driveSyncStatus.style.color = '#dc2626';
                driveReconnectBtn.style.display = '';
                driveBackupSection.style.display = 'none';
            };
            const isAuthErrorMessage = (msg) =>
                /sign-in has expired|sign in again|access was denied|AUTH_EXPIRED|sign-in required/i.test(msg || '');

            // ---- backup list renderer ----
            const loadDriveBackupList = async () => {
                driveBackupList.replaceChildren();
                const loading = document.createElement('div');
                loading.className = 'drive-backup-loading';
                loading.textContent = 'Loading backups…';
                driveBackupList.appendChild(loading);
                try {
                    const res = await sendDriveMessage('SAI_DRIVE_LIST_BACKUPS');
                    driveBackupList.replaceChildren();
                    if (!res || !res.success) {
                        const errEl = document.createElement('div');
                        errEl.className = 'drive-backup-empty';
                        errEl.textContent = (res && res.error) || 'Failed to load backups.';
                        driveBackupList.appendChild(errEl);
                        return;
                    }
                    if (res.folderId) driveBackupFolderUrl = `https://drive.google.com/drive/folders/${res.folderId}`;
                    if (!res.backups || res.backups.length === 0) {
                        const empty = document.createElement('div');
                        empty.className = 'drive-backup-empty';
                        empty.textContent = 'No backups yet.';
                        driveBackupList.appendChild(empty);
                        return;
                    }
                    for (const backup of res.backups) {
                        const item = document.createElement('div');
                        item.className = 'drive-backup-item';
                        const dateEl = document.createElement('div');
                        dateEl.className = 'drive-backup-item-date';
                        dateEl.textContent = new Date(backup.createdTime).toLocaleString();
                        const btns = document.createElement('div');
                        btns.className = 'drive-backup-item-btns';
                        const restoreBtn = document.createElement('button');
                        restoreBtn.className = 'btn-data';
                        restoreBtn.style.cssText = 'padding:0.15rem 0.45rem;font-size:11px;';
                        restoreBtn.textContent = 'Restore';
                        restoreBtn.onclick = async (ev) => {
                            ev.stopPropagation();
                            if (!confirm(`Restore from this backup?\n\n${dateEl.textContent}\n\nSettings will be overwritten and stats merged with current data. The page will reload.`)) return;
                            restoreBtn.disabled = true;
                            restoreBtn.textContent = 'Restoring…';
                            try {
                                // Download HERE, not in the background page: a ~20 MB
                                // fetch there freezes WebKit/iOS's event loop, and the
                                // old path also pushed the whole file back through
                                // sendResponse. Background only supplies a token.
                                const downloadOnce = async (tokenRejected) => {
                                    const target = await sendDriveMessage('SAI_DRIVE_BACKUP_TARGET', { tokenOnly: true, tokenRejected });
                                    if (!target || !target.success) throw new Error((target && target.error) || 'Could not reach Google Drive.');
                                    const t0 = Date.now();
                                    const tick = setInterval(() => {
                                        restoreBtn.textContent = `Downloading… ${Math.round((Date.now() - t0) / 1000)}s`;
                                    }, 1000);
                                    const ctrl = new AbortController();
                                    const timeout = setTimeout(() => ctrl.abort(), 5 * 60 * 1000);
                                    try {
                                        const res = await fetch(
                                            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(backup.id)}?alt=media`,
                                            { headers: { Authorization: `Bearer ${target.token}` }, signal: ctrl.signal }
                                        );
                                        if (res.status === 401) return { authRejected: true };
                                        if (!res.ok) throw new Error(`Drive backup download failed (HTTP ${res.status}).`);
                                        const buffer = await res.arrayBuffer();
                                        restoreBtn.textContent = `Parsing ${(buffer.byteLength / 1048576).toFixed(1)} MB…`;
                                        const data = JSON.parse(new TextDecoder().decode(buffer));
                                        debugLog('[Sync] Backup downloaded:', buffer.byteLength, 'bytes in', Date.now() - t0, 'ms');
                                        return { data };
                                    } catch (err) {
                                        if (err.name === 'AbortError') throw new Error('Backup download timed out after 5 minutes — check your connection and try again.');
                                        throw err;
                                    } finally {
                                        clearInterval(tick);
                                        clearTimeout(timeout);
                                    }
                                };

                                restoreBtn.textContent = 'Downloading…';
                                let outcome = await downloadOnce(false);
                                if (outcome.authRejected) outcome = await downloadOnce(true);
                                if (outcome.authRejected) {
                                    showDriveAuthExpired();
                                    throw new Error('Google rejected the sign-in — tap Reconnect Google.');
                                }
                                restoreBtn.textContent = 'Applying…';
                                await applyImportedData(outcome.data);
                            } catch (err) {
                                alert(err.message || 'Restore failed.');
                                restoreBtn.disabled = false;
                                restoreBtn.textContent = 'Restore';
                            }
                        };
                        const deleteBtn = document.createElement('button');
                        deleteBtn.className = 'btn-data';
                        deleteBtn.style.cssText = 'padding:0.15rem 0.45rem;font-size:11px;color:#dc2626;border-color:#dc2626;';
                        deleteBtn.textContent = 'Delete';
                        deleteBtn.onclick = async (ev) => {
                            ev.stopPropagation();
                            if (!confirm(`Delete this backup?\n\n${dateEl.textContent}\n\nThis cannot be undone.`)) return;
                            deleteBtn.disabled = true;
                            deleteBtn.textContent = 'Deleting…';
                            try {
                                const delRes = await sendDriveMessage('SAI_DRIVE_DELETE_BACKUP', { fileId: backup.id });
                                if (!delRes || !delRes.success) {
                                    alert((delRes && delRes.error) || 'Delete failed.');
                                    deleteBtn.disabled = false;
                                    deleteBtn.textContent = 'Delete';
                                    return;
                                }
                                item.remove();
                                if (!driveBackupList.children.length) {
                                    const empty = document.createElement('div');
                                    empty.className = 'drive-backup-empty';
                                    empty.textContent = 'No backups yet.';
                                    driveBackupList.appendChild(empty);
                                }
                            } catch (err) {
                                alert(err.message || 'Delete failed.');
                                deleteBtn.disabled = false;
                                deleteBtn.textContent = 'Delete';
                            }
                        };
                        btns.appendChild(restoreBtn);
                        btns.appendChild(deleteBtn);
                        item.appendChild(dateEl);
                        item.appendChild(btns);
                        driveBackupList.appendChild(item);
                    }
                } catch (err) {
                    driveBackupList.replaceChildren();
                    const errEl = document.createElement('div');
                    errEl.className = 'drive-backup-empty';
                    errEl.textContent = err.message || 'Failed to load backups.';
                    driveBackupList.appendChild(errEl);
                }
            };

            // ---- apply imported/restored data (mirrors importAllBtn logic) ----
            const applyImportedData = async (imported) => {
                // Un-nest v2 grouped backups (settings/style/stats) so the flat-key reads
                // below resolve. v1/flat payloads pass through unchanged.
                imported = normalizeImportPayload(imported);
                const showProgress = (statusText, pct) => {
                    let overlay = shadow.getElementById('import-progress-overlay');
                    if (!overlay) {
                        overlay = document.createElement('div');
                        overlay.id = 'import-progress-overlay';
                        overlay.style.cssText = 'position:fixed;inset:0;z-index:10000005;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;pointer-events:auto;';
                        const card = document.createElement('div');
                        card.style.cssText = 'background:#1f2937;border-radius:12px;padding:1.5rem 2rem;display:flex;flex-direction:column;gap:0.75rem;min-width:280px;box-shadow:0 20px 60px rgba(0,0,0,0.5);';
                        const titleEl = document.createElement('div');
                        titleEl.textContent = 'Restoring…';
                        titleEl.style.cssText = 'color:#f9fafb;font-size:14px;font-weight:600;';
                        const statusEl = document.createElement('div');
                        statusEl.id = 'import-progress-status';
                        statusEl.style.cssText = 'color:#9ca3af;font-size:12px;min-height:1.2em;';
                        const track = document.createElement('div');
                        track.style.cssText = 'height:4px;background:#374151;border-radius:2px;overflow:hidden;';
                        const fill = document.createElement('div');
                        fill.id = 'import-progress-fill';
                        fill.style.cssText = 'height:100%;background:#3b82f6;border-radius:2px;transition:width 0.2s ease;width:0%;';
                        track.appendChild(fill);
                        card.appendChild(titleEl); card.appendChild(statusEl); card.appendChild(track);
                        overlay.appendChild(card);
                        shadow.appendChild(overlay);
                    }
                    shadow.getElementById('import-progress-status').textContent = statusText;
                    shadow.getElementById('import-progress-fill').style.width = pct + '%';
                };

                const removeProgress = () => {
                    const ov = shadow.getElementById('import-progress-overlay');
                    if (ov) ov.remove();
                };

                try {
                    // Validate everything before anything is written (throws naming the bad field).
                    const { updates, stats: restoredStats } = SAI.buildImportUpdates(imported);
                    showProgress('Restoring settings…', 20);
                    await new Promise(r => setTimeout(r, 0));

                    if (restoredStats !== undefined) {
                        const botCount = Object.keys(restoredStats).length;
                        showProgress(`Merging stats (${botCount} bots)…`, 45);
                        await new Promise(r => setTimeout(r, 0));
                        // Stats live in the background IndexedDB store — merge there (authoritative,
                        // collapses conversation level, never overwrites richer entries). Not written
                        // to storage.local. Fail loudly if the merge failed — never reload as if a
                        // failed stats restore succeeded. Time-boxed: on Orion an unanswered merge
                        // would otherwise leave the overlay up forever.
                        await flushHeldStats();
                        const mergeRes = await sendStatsMessage('SAI_STATS_IMPORT_MERGE', { stats: restoredStats }, 1, 5 * 60000);
                        if (!mergeRes || !mergeRes.success) {
                            throw new Error('Stats merge failed: ' + ((mergeRes && mergeRes.error) || 'unknown error'));
                        }
                    }

                    showProgress('Saving…', 75);
                    await new Promise(r => setTimeout(r, 0));
                    await SAI.runtimeAPI.storage.local.set(updates);   // checked write (the wrapper swallows errors)
                    showProgress('Done! Reloading…', 100);
                    await new Promise(r => setTimeout(r, 0));
                    setTimeout(() => { window.location.reload(); }, 800);
                } catch (err) {
                    removeProgress();
                    alert('Restore failed: ' + (err.message || 'Unknown error'));
                    throw err;
                }
            };

            // ---- pre-connect confirmation prompt ----
            const showPreConnectPrompt = () => new Promise((resolve) => {
                const overlay = document.createElement('div');
                overlay.style.cssText = 'position:fixed;inset:0;z-index:10000005;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;pointer-events:auto;';
                const card = document.createElement('div');
                card.style.cssText = 'background:#1f2937;border-radius:12px;padding:1.5rem 2rem;display:flex;flex-direction:column;gap:0.75rem;min-width:300px;max-width:380px;box-shadow:0 20px 60px rgba(0,0,0,0.5);';
                const titleEl = document.createElement('div');
                titleEl.textContent = 'Connect Google Drive';
                titleEl.style.cssText = 'color:#f9fafb;font-size:14px;font-weight:600;';
                // What & why
                const explainEl = document.createElement('div');
                explainEl.textContent = 'Back up your settings and generation stats to your own Google Drive and sync them across devices.';
                explainEl.style.cssText = 'color:#9ca3af;font-size:12px;line-height:1.5;';
                // Scope reassurance (highlighted) — the single biggest trust concern
                const scopeEl = document.createElement('div');
                scopeEl.textContent = 'S.AI Toolkit can only see the one file it creates (sai-toolkit-sync.json) — never the rest of your Drive.';
                scopeEl.style.cssText = 'color:#bfdbfe;font-size:12px;line-height:1.5;background:rgba(59,130,246,0.08);border:1px solid rgba(59,130,246,0.35);border-radius:6px;padding:0.5rem 0.6rem;';
                // Expectation-setting for Google's own consent screen
                const expectEl = document.createElement('div');
                expectEl.textContent = 'Google will show its own sign-in screen next. While our app review is pending it may show the developer’s web address instead of “S.AI Toolkit” and note the app isn’t verified — that’s normal for new apps.';
                expectEl.style.cssText = 'color:#9ca3af;font-size:11px;line-height:1.5;';
                const descEl = document.createElement('div');
                descEl.textContent = 'First time connecting — would you like to download a local backup of your data before syncing?';
                descEl.style.cssText = 'color:#9ca3af;font-size:12px;line-height:1.5;margin-top:0.25rem;';
                const btns = document.createElement('div');
                btns.style.cssText = 'display:flex;flex-direction:column;gap:0.4rem;margin-top:0.25rem;';
                const downloadBtn = document.createElement('button');
                downloadBtn.textContent = 'Download Local Backup First';
                downloadBtn.style.cssText = 'padding:0.5rem 1rem;border-radius:6px;border:1px solid #3b82f6;background:#1d4ed8;color:#fff;font-size:12px;cursor:pointer;';
                const skipBtn = document.createElement('button');
                skipBtn.textContent = 'Connect Without Backup';
                skipBtn.style.cssText = 'padding:0.5rem 1rem;border-radius:6px;border:1px solid #4b5563;background:transparent;color:#9ca3af;font-size:12px;cursor:pointer;';
                const cancelEl = document.createElement('button');
                cancelEl.textContent = 'Cancel';
                cancelEl.style.cssText = 'padding:0.25rem;border:none;background:transparent;color:#6b7280;font-size:11px;cursor:pointer;text-align:center;';
                downloadBtn.onclick = () => { overlay.remove(); resolve('download'); };
                skipBtn.onclick = () => { overlay.remove(); resolve('connect'); };
                cancelEl.onclick = () => { overlay.remove(); resolve('cancel'); };
                btns.appendChild(downloadBtn);
                btns.appendChild(skipBtn);
                btns.appendChild(cancelEl);
                card.appendChild(titleEl);
                card.appendChild(explainEl);
                card.appendChild(scopeEl);
                card.appendChild(expectEl);
                card.appendChild(descEl);
                card.appendChild(btns);
                overlay.appendChild(card);
                shadow.appendChild(overlay);
            });

            // ---- init: load sync scope and auto-sync preferences ----
            const savedPrefs = await storage.getMultiple({
                driveSyncStats: true,
                driveSyncSettings: false,
                driveSyncStyle: true,
                driveAutoSync: false,
                driveAutoSyncInterval: 10
            });
            syncStatsToggle.checked    = !!savedPrefs.driveSyncStats;
            syncSettingsToggle.checked = !!savedPrefs.driveSyncSettings;
            syncStyleToggle.checked    = !!savedPrefs.driveSyncStyle;
            autoSyncToggle.checked     = !!savedPrefs.driveAutoSync;
            autoSyncIntervalSelect.value = String(savedPrefs.driveAutoSyncInterval || 10);
            autoSyncIntervalSelect.style.display = savedPrefs.driveAutoSync ? '' : 'none';

            const persistSyncPrefs = () => storage.setMultiple({
                driveSyncStats:    syncStatsToggle.checked,
                driveSyncSettings: syncSettingsToggle.checked,
                driveSyncStyle:    syncStyleToggle.checked
            });

            const applyAutoSyncPref = async () => {
                const enabled = autoSyncToggle.checked;
                const intervalMinutes = parseInt(autoSyncIntervalSelect.value, 10);
                autoSyncIntervalSelect.style.display = enabled ? '' : 'none';
                await storage.setMultiple({ driveAutoSync: enabled, driveAutoSyncInterval: intervalMinutes });
                renderAutoSyncStatus();
                try {
                    const r = await sendDriveMessage('SAI_DRIVE_SET_AUTO_SYNC', { enabled, intervalMinutes });
                    if (r && r.success === false) throw new Error(r.error || 'could not schedule auto-sync');
                } catch (err) {
                    // The preference is saved and the next background start re-creates the
                    // schedule, and an open SpicyChat tab catches up when a sync is due — so
                    // just say what happened.
                    driveSyncStatus.textContent = 'Auto-sync saved, but scheduling failed: ' + (err.message || err);
                    driveSyncStatus.style.color = '#d97706';
                }
            };
            autoSyncToggle.onchange         = applyAutoSyncPref;
            autoSyncIntervalSelect.onchange = applyAutoSyncPref;
            syncStatsToggle.onchange    = persistSyncPrefs;
            syncSettingsToggle.onchange = persistSyncPrefs;
            syncStyleToggle.onchange    = persistSyncPrefs;

            await updateDriveStatus();

            // ---- event handlers ----
            const syncProgressSection = shadow.querySelector('#sync-progress-section');
            const syncProgressText    = shadow.querySelector('#sync-progress-text');
            const syncProgressBar     = shadow.querySelector('#sync-progress-bar');

            const showSyncProgress = (msg) => {
                debugLog(`[Sync] Progress update in UI: [${msg.stepNum}/${msg.totalSteps}] ${msg.step}`);
                if (syncProgressSection) syncProgressSection.style.display = '';
                if (syncProgressText) syncProgressText.textContent = msg.step + (msg.detail ? ` — ${msg.detail}` : '');
                if (syncProgressBar) syncProgressBar.style.width = `${Math.round((msg.stepNum / msg.totalSteps) * 100)}%`;
            };

            const hideSyncProgress = (delayMs = 1500) => {
                if (syncProgressBar) syncProgressBar.style.width = '100%';
                setTimeout(() => {
                    if (syncProgressSection) syncProgressSection.style.display = 'none';
                    if (syncProgressBar) { syncProgressBar.style.background = '#6366f1'; syncProgressBar.style.width = '0%'; }
                    if (syncProgressText) { syncProgressText.textContent = ''; syncProgressText.style.color = '#9ca3af'; }
                }, delayMs);
            };

            const showSyncError = (msg) => {
                if (syncProgressSection) syncProgressSection.style.display = '';
                if (syncProgressText) { syncProgressText.textContent = msg; syncProgressText.style.color = '#ef4444'; }
                if (syncProgressBar) { syncProgressBar.style.background = '#ef4444'; syncProgressBar.style.width = '100%'; }
                setTimeout(() => {
                    if (syncProgressSection) syncProgressSection.style.display = 'none';
                    if (syncProgressBar) { syncProgressBar.style.background = '#6366f1'; syncProgressBar.style.width = '0%'; }
                    if (syncProgressText) { syncProgressText.textContent = ''; syncProgressText.style.color = '#9ca3af'; }
                }, 4000);
            };

            driveSyncBtn.onclick = async (e) => {
                e.stopPropagation();
                const { driveFileId, driveLastSync } = await storage.getMultiple(['driveFileId', 'driveLastSync']);
                debugLog('[Sync] Sync Now clicked — driveFileId:', driveFileId, 'driveLastSync:', driveLastSync);
                if (!driveFileId && !driveLastSync) {
                    const choice = await showPreConnectPrompt();
                    if (choice === 'cancel') return;
                    if (choice === 'download') {
                        exportAllBtn.click();
                        await new Promise(r => setTimeout(r, 1000));
                    }
                }
                driveSyncBtn.disabled = true;
                driveSyncBtn.textContent = 'Syncing…';
                driveSyncStatus.textContent = '';
                driveSyncStatus.style.color = '#9ca3af';
                // Show progress bar and wire up progress callback
                if (syncProgressSection) syncProgressSection.style.display = '';
                if (syncProgressText) syncProgressText.textContent = 'Starting…';
                if (syncProgressBar) syncProgressBar.style.width = '0%';
                SAI.syncProgressCallback = showSyncProgress;
                const syncStats    = syncStatsToggle.checked;
                const syncSettings = syncSettingsToggle.checked;
                const syncStyle    = syncStyleToggle.checked;
                debugLog('[Sync] Sending SAI_DRIVE_SYNC — syncStats:', syncStats, 'syncSettings:', syncSettings, 'syncStyle:', syncStyle);
                // Note: sendDriveMessage now holds the background-keepalive port for the
                // duration of every Drive RPC (including the auth tab flow), so no separate
                // sync-scoped keepalive is needed here.
                let _alreadyRunning = false;
                try {
                    let result;
                    if (SAI.USE_FOREGROUND_SYNC) {
                        // MV2 (Firefox, Orion): this tab runs the sync step by step — see
                        // runForegroundDriveSync. It flushes parked stats itself.
                        result = await runForegroundDriveSync({
                            interactive: true, syncStats, syncSettings, syncStyle,
                            onProgress: (m) => { if (SAI.syncProgressCallback) SAI.syncProgressCallback(m); }
                        });
                    } else {
                        await flushHeldStats();   // sync reads the background store; deliver parked stats first
                        result = await sendDriveMessage('SAI_DRIVE_SYNC', {
                            syncStats, syncSettings, syncStyle
                        });
                    }
                    debugLog('[Sync] SAI_DRIVE_SYNC result:', result);
                    if (result && result.success) {
                        if (result.syncedSettings) {
                            hideSyncProgress(0);
                            driveSyncBtn.textContent = 'Synced! Reloading…';
                            window.location.reload();
                            return;
                        }
                        hideSyncProgress();
                        await updateDriveStatus();
                    } else if (result && result.alreadyRunning) {
                        // Sync is already running from a previous click — don't show a red error.
                        // Keep the progress callback live so the running sync's updates show.
                        _alreadyRunning = true;
                        SAI.syncProgressCallback = showSyncProgress;
                        if (syncProgressSection) syncProgressSection.style.display = '';
                        if (syncProgressText) { syncProgressText.textContent = 'Sync in progress — please wait…'; syncProgressText.style.color = '#9ca3af'; }
                        driveSyncStatus.textContent = 'Sync already in progress…';
                        driveSyncStatus.style.color = '#9ca3af';
                        debugLog('[Sync] Already running — reattached progress callback');
                    } else {
                        const errMsg = (result && result.error) || 'Sync failed — please try again.';
                        showSyncError(errMsg);
                        driveSyncStatus.textContent = errMsg;
                        driveSyncStatus.style.color = '#dc2626';
                        if (isAuthErrorMessage(errMsg) || errMsg === 'auth_silent_fail') showDriveAuthExpired();
                        debugLog('[Sync] Sync failed with error:', errMsg);
                    }
                } catch (err) {
                    const errMsg = err.message || 'Sync failed — please try again.';
                    showSyncError(errMsg);
                    driveSyncStatus.textContent = errMsg;
                    driveSyncStatus.style.color = '#dc2626';
                    debugLog('[Sync] Sync threw exception:', err.message);
                } finally {
                    if (!_alreadyRunning) SAI.syncProgressCallback = null;
                }
                driveSyncBtn.disabled = false;
                driveSyncBtn.textContent = 'Sync Now';
            };

            driveCreateBackupBtn.onclick = async (e) => {
                e.stopPropagation();
                driveCreateBackupBtn.disabled = true;
                driveCreateBackupBtn.textContent = 'Creating…';
                driveBackupStatus.textContent = '';
                const setBackupStatus = (text) => {
                    driveBackupStatus.textContent = text;
                    driveBackupStatus.style.color = '#9ca3af';
                };
                try {
                    setBackupStatus('Reading settings…');
                    // Allowlist only (collectPortableSettings): exactly the settings a restore
                    // applies. Never device state, tokens, or Message Recovery's captured text.
                    const exportData = await SAI.collectPortableSettings(null);
                    // Stats live in the background IndexedDB store. If the DB read fails, ABORT
                    // the backup — never ship a silently empty-stats file.
                    setBackupStatus('Reading stats database…');
                    await flushHeldStats();   // include stats parked while the background was down
                    const statsRes = await sendStatsMessage('SAI_STATS_EXPORT_ALL', null, 1, 2 * 60000);
                    if (!statsRes || !statsRes.success) {
                        throw new Error('Could not read stats from the database — backup aborted to avoid an incomplete file.');
                    }
                    exportData.messageGenerationStats = statsRes.stats || {};

                    // Upload from HERE, not the background page. A ~20 MB body sent
                    // from the WebKit/iOS background page freezes its event loop
                    // (the same reason sync's writeDriveFile delegates to us) - that
                    // was the silent "Creating…" hang. The background only hands
                    // us a token + folder; the 20 MB never crosses runtime messaging.
                    setBackupStatus('Preparing upload…');
                    const body = JSON.stringify(exportData);
                    const sizeMB = (body.length / 1048576).toFixed(1);

                    const uploadOnce = async (tokenRejected) => {
                        const target = await sendDriveMessage('SAI_DRIVE_BACKUP_TARGET', { tokenRejected });
                        if (!target || !target.success) throw new Error((target && target.error) || 'Could not reach Google Drive.');
                        const boundary = 'sai_toolkit_backup_boundary';
                        const metadata = JSON.stringify({ name: target.fileName, mimeType: 'application/json', parents: [target.folderId] });
                        const multipart = [
                            `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '', metadata,
                            `--${boundary}`, 'Content-Type: application/json', '', body,
                            `--${boundary}--`
                        ].join('\r\n');

                        // Visible progress: fetch() has no upload progress events,
                        // so show elapsed time so it never looks frozen.
                        const t0 = Date.now();
                        const tick = setInterval(() => {
                            setBackupStatus(`Uploading ${sizeMB} MB… ${Math.round((Date.now() - t0) / 1000)}s`);
                        }, 1000);
                        setBackupStatus(`Uploading ${sizeMB} MB…`);
                        const ctrl = new AbortController();
                        const timeout = setTimeout(() => ctrl.abort(), 5 * 60 * 1000);
                        try {
                            const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
                                method: 'POST',
                                headers: { Authorization: `Bearer ${target.token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
                                body: multipart,
                                signal: ctrl.signal,
                            });
                            if (res.status === 401) return { authRejected: true };
                            if (!res.ok) throw new Error(`Drive backup upload failed (HTTP ${res.status}).`);
                            const created = await res.json().catch(() => ({}));
                            debugLog('[Sync] Backup created:', created.name, '→', created.id, 'in', Date.now() - t0, 'ms');
                            return { created };
                        } catch (err) {
                            if (err.name === 'AbortError') throw new Error('Backup upload timed out after 5 minutes — check your connection and try again.');
                            throw err;
                        } finally {
                            clearInterval(tick);
                            clearTimeout(timeout);
                        }
                    };

                    let outcome = await uploadOnce(false);
                    if (outcome.authRejected) {
                        // Token died between issue and use - have the background
                        // drop it and mint/prompt for a fresh one, then retry once.
                        setBackupStatus('Refreshing Google sign-in…');
                        outcome = await uploadOnce(true);
                    }
                    if (outcome.authRejected) {
                        showDriveAuthExpired();
                        throw new Error('Google rejected the sign-in — tap Reconnect Google.');
                    }

                    driveBackupStatus.textContent = 'Backup created.';
                    driveBackupStatus.style.color = '#10b981';
                    await loadDriveBackupList();
                } catch (err) {
                    driveBackupStatus.textContent = err.message || 'Backup failed.';
                    driveBackupStatus.style.color = '#dc2626';
                }
                driveCreateBackupBtn.disabled = false;
                driveCreateBackupBtn.textContent = 'Create Backup';
            };

            driveOpenFolderBtn.onclick = (e) => {
                e.stopPropagation();
                if (driveBackupFolderUrl) {
                    window.open(driveBackupFolderUrl, '_blank');
                } else {
                    driveBackupStatus.textContent = 'Folder URL not available — try reloading the backup list.';
                    driveBackupStatus.style.color = '#dc2626';
                }
            };

            driveReconnectBtn.onclick = async (e) => {
                e.stopPropagation();
                driveReconnectBtn.disabled = true;
                driveReconnectBtn.textContent = 'Opening Google…';
                driveSyncStatus.textContent = 'Waiting for Google sign-in…';
                driveSyncStatus.style.color = '#9ca3af';
                try {
                    const res = await sendDriveMessage('SAI_DRIVE_RECONNECT');
                    if (res && res.success) {
                        await updateDriveStatus();
                        driveSyncStatus.textContent = `Reconnected${res.email ? ` as ${res.email}` : ''}. Tap Sync Now to catch up.`;
                        driveSyncStatus.style.color = '#10b981';
                    } else {
                        driveSyncStatus.textContent = (res && res.error) || 'Reconnect failed — please try again.';
                        driveSyncStatus.style.color = '#dc2626';
                        driveReconnectBtn.style.display = '';
                    }
                } catch (err) {
                    driveSyncStatus.textContent = err.message || 'Reconnect failed — please try again.';
                    driveSyncStatus.style.color = '#dc2626';
                    driveReconnectBtn.style.display = '';
                }
                driveReconnectBtn.disabled = false;
                driveReconnectBtn.textContent = 'Reconnect Google';
            };

            driveDisconnectBtn.onclick = async (e) => {
                e.stopPropagation();
                // Revoke at Google first (needs the tokens we're about to delete).
                try { await sendDriveMessage('SAI_DRIVE_REVOKE'); } catch (_) {}
                await storage.remove(['driveAccessToken', 'driveRefreshToken', 'driveTokenExpiry', 'driveFileId', 'driveLastSync', 'driveBackupFolderId', 'driveAutoSyncStatus', 'driveSyncLease', 'drivePendingAuth', 'driveSyncFinishedLease']);
                driveBackupFolderUrl = null;
                // Disable auto-sync and clear the alarm
                autoSyncToggle.checked = false;
                autoSyncIntervalSelect.style.display = 'none';
                await storage.setMultiple({ driveAutoSync: false });
                await sendDriveMessage('SAI_DRIVE_SET_AUTO_SYNC', { enabled: false });
                await updateDriveStatus();
            };
        })();

        // Save & Refresh button
        saveBtn.onclick = async (e) => {
            debugLog('[Core] Save & Refresh button clicked');
            e.stopPropagation();
            
            // Handle sidebar min width - revert to default if empty/invalid
            const finalMinWidth = SAI.normalizeSidebarMinWidth(sidebarMinWidthInput.value);
            
            // Read current checkbox states
            sidebarEnabled = sidebarCheckbox.checked;
            compactGenerationEnabled = compactGenerationCheckbox.checked;
            hideForYouEnabled = hideForYouCheckbox.checked;
            pageJumpEnabled = pageJumpCheckbox.checked;
            showStatsEnabled = showStatsCheckbox.checked;
            showModelDetailsEnabled = modelDetailsCheckbox.checked;
            compactStatsEnabled = compactStatsCheckbox.checked;
            showTimestampEnabled = showTimestampCheckbox.checked;
            timestampDateFirst = timestampFormatCheckbox.checked;
            timestamp24Hour = timestampHourFormatCheckbox.checked;
            showMessageIdsEnabled = showMessageIdsCheckbox.checked;
            highlightModelChangesEnabled = highlightModelChangesCheckbox.checked;
            autoRegenOnMismatchEnabled = autoRegenMismatchCheckbox.checked;
            autoRegenOnShortEnabled = autoRegenShortCheckbox.checked;
            autoRegenMaxAttempts = parseInt(autoRegenMaxSelect.value, 10);
            showChatNameInTitleEnabled = showChatNameInTitleCheckbox.checked;
            nsfwToggleEnabled = nsfwToggleCheckbox.checked;
            messageRecoveryEnabled = messageRecoveryCheckbox.checked;
            hideCreatorEnabled = hideCreatorCheckbox.checked;
            roundedProfileImagesEnabled = roundedProfileImagesCheckbox.checked;
            swapCheckboxPositionEnabled = swapCheckboxPositionCheckbox.checked;
            squareMessageEdgesEnabled = squareMessageEdgesCheckbox.checked;
            enableGenerationProfilesEnabled = enableGenerationProfilesCheckbox.checked;
            // Style-tab colors: empty input = use SpicyChat's own color.
            // (backgroundImage is updated in place by its file picker / Clear button.)
            styleOverrides.botMessageBg = { light: styleBotBgLightInput.value.trim(), dark: styleBotBgDarkInput.value.trim() };
            styleOverrides.userMessageBg = { light: styleUserBgLightInput.value.trim(), dark: styleUserBgDarkInput.value.trim() };
            styleOverrides.buttonHover = { light: styleHoverLightInput.value.trim(), dark: styleHoverDarkInput.value.trim() };
            styleOverrides.enabled = styleColorsEnabledCheckbox.checked;
            memoryDotEnabled = memoryDotEnabledCheckbox.checked;
            memoryDotColor = memoryDotColorInput.value.trim() || '#ff3b3b';
            
            debugLog('[Core] Saving - Sidebar:', sidebarEnabled, 'SidebarMinWidth:', finalMinWidth, 'CompactGeneration:', compactGenerationEnabled, 'StyleOverrides:', styleOverrides, 'HideForYou:', hideForYouEnabled, 'PageJump:', pageJumpEnabled, 'ShowStats:', showStatsEnabled, 'ShowModelDetails:', showModelDetailsEnabled, 'ShowTimestamp:', showTimestampEnabled, 'TimestampFormat:', timestampDateFirst ? 'date@time' : 'time@date', 'ShowChatNameInTitle:', showChatNameInTitleEnabled, 'MemoryDot:', memoryDotEnabled, 'MemoryDotColor:', memoryDotColor);
            // Debug log filters — Save-time fallback. The per-checkbox change/click handlers are
            // unreliable on WebKit/Orion (shadow-DOM checkboxes), so reconcile straight from the
            // DOM here, exactly like every other setting above. Without this, the in-memory
            // filters and storage stay at defaults while the UI shows the user's selection — so
            // disabled categories keep logging. The storage.onChanged listener (top of file)
            // mirrors this back into the live debugLog() filter immediately.
            for (const [category, checkbox] of Object.entries(debugFilterCheckboxes)) {
                if (checkbox) SAI.debugLogFilters[category] = checkbox.checked;
            }
            // One awaited write for every setting: either all of them are saved or none,
            // and a failed write is reported instead of announcing success and reloading.
            try {
                const toSave = {
                    [SAI.SIDEBAR_LAYOUT_KEY]: sidebarEnabled,
                    [SAI.SIDEBAR_MIN_WIDTH_KEY]: finalMinWidth,
                    [SAI.COMPACT_GENERATION_KEY]: compactGenerationEnabled,
                    [SAI.STYLE_OVERRIDES_KEY]: JSON.stringify(styleOverrides),
                    [SAI.HIDE_FOR_YOU_KEY]: hideForYouEnabled,
                    [SAI.PAGE_JUMP_KEY]: pageJumpEnabled,
                    'showGenerationStats': showStatsEnabled,
                    'showModelDetails': showModelDetailsEnabled,
                    'compactStats': compactStatsEnabled,
                    'showTimestamp': showTimestampEnabled,
                    'timestampDateFirst': timestampDateFirst,
                    'timestamp24Hour': timestamp24Hour,
                    [SAI.SHOW_MESSAGE_IDS_KEY]: showMessageIdsEnabled,
                    'highlightModelChanges': highlightModelChangesEnabled,
                    'autoRegenOnMismatch': autoRegenOnMismatchEnabled,
                    'autoRegenOnShort': autoRegenOnShortEnabled,
                    'autoRegenMaxAttempts': autoRegenMaxAttempts,
                    'showChatNameInTitle': showChatNameInTitleEnabled,
                    'nsfwToggleEnabled': nsfwToggleEnabled,
                    'messageRecoveryEnabled': messageRecoveryEnabled,
                    [SAI.HIDE_CREATOR_KEY]: hideCreatorEnabled,
                    [SAI.ROUNDED_PROFILE_IMAGES_KEY]: roundedProfileImagesEnabled,
                    [SAI.SWAP_CHECKBOX_POSITION_KEY]: swapCheckboxPositionEnabled,
                    [SAI.SQUARE_MESSAGE_EDGES_KEY]: squareMessageEdgesEnabled,
                    [SAI.ENABLE_GENERATION_PROFILES_KEY]: enableGenerationProfilesEnabled,
                    [SAI.MEMORY_DOT_ENABLED_KEY]: memoryDotEnabled,
                    [SAI.MEMORY_DOT_COLOR_KEY]: memoryDotColor,
                    'debugLogFilters': SAI.debugLogFilters,
                    'hasSeenOnboarding': true,
                };
                // Same checks as an imported backup (settings-schema.js). The memory dot color
                // goes straight into CSS, so a value that isn't a color is refused, not saved.
                const schemaKeys = Object.keys(toSave).filter(k => SAISettings.DEFS[k]);
                const checked = SAISettings.sanitize(toSave, schemaKeys);
                // The schema only filters characters; ask the browser whether it is a real color.
                const dot = checked.values[SAI.MEMORY_DOT_COLOR_KEY];
                if (dot && typeof CSS !== 'undefined' && CSS.supports && !CSS.supports('color', dot)) {
                    checked.rejected.push(SAI.MEMORY_DOT_COLOR_KEY + ': "' + dot + '" is not a color the browser understands');
                }
                if (checked.rejected.length) throw new Error('a value is not valid — ' + checked.rejected.join('; '));
                await storage.setMultipleChecked({ ...toSave, ...checked.values });
            } catch (error) {
                console.error('[Core] Saving settings failed:', error);
                SAI.showNotification('Settings were not saved: ' + (error?.message || 'storage error') + '. Your changes are still in this dialog.', true);
                return;
            }
            debugLog('[Core] Settings saved to storage');
            SAI.showNotification('Settings saved! Refreshing...');
            setTimeout(() => {
                debugLog('[Core] Reloading page...');
                window.location.reload();
            }, 500);
        };
        
        // Export Profiles button
        if (exportProfilesBtn) {
            exportProfilesBtn.onclick = async (e) => {
                e.stopPropagation();
                try {
                    const profiles = await SAI.loadProfiles();
                    const dataStr = JSON.stringify(profiles, null, 2);
                    const dataBlob = new Blob([dataStr], { type: 'application/json' });
                    const url = URL.createObjectURL(dataBlob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = 'spicychat-profiles.json';
                    link.click();
                    URL.revokeObjectURL(url);
                    SAI.showNotification('Profiles exported');
                } catch (error) {
                    console.error('[Core] Error exporting profiles:', error);
                    alert('Error exporting profiles: ' + error.message);
                }
            };
        }
        
        // Import Profiles button (only visible in debug mode with legacy setting)
        if (importProfilesBtn) {
            importProfilesBtn.onclick = async (e) => {
                e.stopPropagation();
                const input = document.createElement('input');
                input.type = 'file';
                input.accept = '.json';
                input.addEventListener('change', async function(e) {
                    const file = e.target.files[0];
                    if (file) {
                        const reader = new FileReader();
                        reader.onload = async function(event) {
                            try {
                                const imported = JSON.parse(event.target.result);
                                const profiles = await SAI.loadProfiles();
                                Object.assign(profiles, imported);
                                await SAI.saveProfiles(profiles);
                                SAI.showNotification('Profiles imported successfully');
                                await updateGenerationProfilesVisibility();
                            } catch (err) {
                                alert('Error importing profiles: ' + err.message);
                            }
                        };
                        reader.readAsText(file);
                    }
                });
                input.click();
            };
        }
        
        // Delete Profiles button
        if (deleteProfilesBtn) {
            deleteProfilesBtn.onclick = async (e) => {
                e.stopPropagation();
                const profiles = await SAI.loadProfiles();
                const profileCount = Object.keys(profiles).length;
                
                if (profileCount === 0) {
                    SAI.showNotification('No profiles to delete');
                    return;
                }
                
                const confirmed = confirm(`Are you sure you want to delete all ${profileCount} generation profile(s)? This cannot be undone.`);
                
                if (confirmed) {
                    try {
                        await SAI.saveProfiles({});
                        SAI.showNotification('All profiles deleted');
                        await updateGenerationProfilesVisibility();
                    } catch (error) {
                        console.error('[Core] Error deleting profiles:', error);
                        alert('Error deleting profiles: ' + error.message);
                    }
                }
            };
        }
        
        // Export All Data button
        debugLog('[Core] Attaching exportAllBtn onclick handler...');
        debugLog('[Core] exportAllBtn element:', exportAllBtn);
        debugLog('[Core] exportAllBtn exists?:', !!exportAllBtn);
        
        if (exportAllBtn) {
            exportAllBtn.onclick = async (e) => {
                debugLog('[Core] ===== EXPORT ALL DATA CLICKED =====');
                debugLog('[Core] Event:', e);
                e.stopPropagation();
                
                try {
                    debugLog('[Core] Starting data fetch...');
                    debugLog('[Core] Storage object type:', typeof storage);
                    debugLog('[Core] Storage object:', storage);
                    
                    // Get all data from extension storage
                    // PERFORMANCE: Batch all export settings into a single storage read
                    // Shared allowlist (collectPortableSettings), with defaults so the file is a
                    // complete snapshot. Canonical key names throughout — older files' aliases
                    // (swapCheckboxPosition / squareMessageEdges) are still accepted on import.
                    const allData = await SAI.collectPortableSettings(SAISettings.defaults(SAISettings.PORTABLE_KEYS));
                    // Stats live in the background IndexedDB store. If the DB read fails, ABORT
                    // the export — never write a silently empty-stats file.
                    await flushHeldStats();   // include stats parked while the background was down
                    const statsRes = await sendStatsMessage('SAI_STATS_EXPORT_ALL', null, 1, 2 * 60000);
                    if (!statsRes || !statsRes.success) {
                        throw new Error('Could not read stats from the database — export aborted to avoid an incomplete file.');
                    }
                    allData.messageGenerationStats = statsRes.stats || {};
                
                debugLog('[Core] Export object built:', Object.keys(allData));
                debugLog('[Core] Export object full:', allData);
                debugLog('[Core] Checking each property:');
                for (const [key, value] of Object.entries(allData)) {
                    debugLog(`[Core]   ${key}:`, typeof value, value?.constructor?.name, value);
                }
                
                debugLog('[Core] Stringifying to JSON...');
                const dataStr = JSON.stringify(allData, null, 2);
                debugLog('[Core] JSON string length:', dataStr.length);
                debugLog('[Core] JSON string sample:', dataStr.substring(0, 200));
                
                debugLog('[Core] Creating blob...');
                const dataBlob = new Blob([dataStr], { type: 'application/json' });
                debugLog('[Core] Blob created, size:', dataBlob.size);
                
                const url = URL.createObjectURL(dataBlob);
                debugLog('[Core] Object URL created:', url);
                
                const link = document.createElement('a');
                link.href = url;
                link.download = `sai-toolkit-extension-${Date.now()}.json`;
                debugLog('[Core] Download link created, filename:', link.download);
                
                link.click();
                debugLog('[Core] Link clicked');
                
                URL.revokeObjectURL(url);
                debugLog('[Core] Object URL revoked');
                
                SAI.showNotification('All data exported successfully!\nFile includes: settings, profiles, and message stats');
                debugLog('[Core] ===== EXPORT COMPLETED SUCCESSFULLY =====');
            } catch (error) {
                console.error('[Core] ===== EXPORT ERROR =====');
                console.error('[Core] Error exporting data:', error);
                console.error('[Core] Error stack:', error.stack);
                alert('Error exporting data: ' + error.message);
            }
        };
        } else {
            console.error('[Core] Cannot attach exportAllBtn handler - button not found!');
        }
        
        // Import All Data button
        debugLog('[Core] Attaching importAllBtn onclick handler...');
        debugLog('[Core] importAllBtn element:', importAllBtn);
        debugLog('[Core] importAllBtn exists?:', !!importAllBtn);
        
        if (importAllBtn) {
            importAllBtn.onclick = async (e) => {
                debugLog('[Core] Import All Data button clicked');
                e.stopPropagation();

                // ---- progress overlay helpers ----
                const showImportProgress = (statusText, pct) => {
                    let overlay = shadow.getElementById('import-progress-overlay');
                    if (!overlay) {
                        overlay = document.createElement('div');
                        overlay.id = 'import-progress-overlay';
                        overlay.style.cssText = 'position:fixed;inset:0;z-index:10000005;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;pointer-events:auto;';
                        const card = document.createElement('div');
                        card.style.cssText = 'background:#1f2937;border-radius:12px;padding:1.5rem 2rem;display:flex;flex-direction:column;gap:0.75rem;min-width:280px;box-shadow:0 20px 60px rgba(0,0,0,0.5);';
                        const title = document.createElement('div');
                        title.textContent = 'Importing…';
                        title.style.cssText = 'color:#f9fafb;font-size:14px;font-weight:600;';
                        const statusEl = document.createElement('div');
                        statusEl.id = 'import-progress-status';
                        statusEl.style.cssText = 'color:#9ca3af;font-size:12px;min-height:1.2em;';
                        const track = document.createElement('div');
                        track.style.cssText = 'height:4px;background:#374151;border-radius:2px;overflow:hidden;';
                        const fill = document.createElement('div');
                        fill.id = 'import-progress-fill';
                        fill.style.cssText = 'height:100%;background:#3b82f6;border-radius:2px;transition:width 0.2s ease;width:0%;';
                        track.appendChild(fill);
                        card.appendChild(title);
                        card.appendChild(statusEl);
                        card.appendChild(track);
                        overlay.appendChild(card);
                        shadow.appendChild(overlay);
                    }
                    shadow.getElementById('import-progress-status').textContent = statusText;
                    shadow.getElementById('import-progress-fill').style.width = pct + '%';
                };
                const removeImportProgress = () => {
                    const overlay = shadow.getElementById('import-progress-overlay');
                    if (overlay) overlay.remove();
                };
                // ---- end progress helpers ----

                const input = document.createElement('input');
                input.type = 'file';
                input.accept = '.json';
                input.addEventListener('change', async function(event) {
                    const file = event.target.files[0];
                    if (!file) {
                        debugLog('[Core] No file selected');
                        return;
                    }
                
                debugLog('[Core] File selected:', file.name);
                const reader = new FileReader();
                reader.onload = async function(e) {
                    try {
                        // Un-nest v2 grouped files (settings/style/stats) into the flat
                        // layout the apply logic below expects; flat files pass through.
                        let parsed;
                        try { parsed = JSON.parse(e.target.result); }
                        catch (_) { throw new Error('This file is not valid JSON.'); }
                        // Un-nest v2 grouped files (settings/style/stats) into the flat layout,
                        // then validate EVERYTHING before writing anything (buildImportUpdates).
                        const imported = normalizeImportPayload(parsed);
                        const { updates, stats: importedStats } = SAI.buildImportUpdates(imported);
                        debugLog('[Core] Importing keys:', Object.keys(updates));

                        showImportProgress('Parsing import file…', 10);
                        await new Promise(r => setTimeout(r, 0));

                        // Merge stats rather than overwrite — the background store keeps any
                        // entry that is not in (or is richer than) the backup. Not written to
                        // storage.local. (Page reloads after import, so the cache refreshes.)
                        if (importedStats !== undefined) {
                            const botCount = Object.keys(importedStats).length;
                            showImportProgress(`Merging stats (${botCount} bots)…`, 35);
                            await new Promise(r => setTimeout(r, 0));
                            await flushHeldStats();
                            const mergeRes = await sendStatsMessage('SAI_STATS_IMPORT_MERGE', { stats: importedStats }, 1, 5 * 60000);
                            if (!mergeRes || !mergeRes.success) {
                                throw new Error('Stats merge failed: ' + ((mergeRes && mergeRes.error) || 'unknown error'));
                            }
                            debugLog('[Core] Stats merge requested:', botCount, 'bots');
                        }

                        showImportProgress('Saving to storage…', 70);
                        await new Promise(r => setTimeout(r, 0));

                        // Checked write (the storage wrapper swallows errors): a failed write
                        // must not be reported as "Done".
                        await SAI.runtimeAPI.storage.local.set(updates);
                        debugLog('[Core] All data imported successfully');

                        showImportProgress('Done! Reloading…', 100);
                        await new Promise(r => setTimeout(r, 0));

                        setTimeout(() => {
                            removeImportProgress();
                            debugLog('[Core] Reloading page…');
                            window.location.reload();
                        }, 800);
                    } catch (error) {
                        removeImportProgress();
                        console.error('[Core] Error importing data:', error);
                        alert('Error importing data: ' + error.message);
                    }
                };
                reader.readAsText(file);
            });
            input.click();
        };
        } else {
            console.error('[Core] Cannot attach importAllBtn handler - button not found!');
        }
        
        // Escape key to close
        const escapeHandler = (e) => {
            if (e.key === 'Escape') {
                debugLog('[Core] Escape key pressed');
                closeModal();
            }
        };
        modalEscape.fn = escapeHandler;
        document.addEventListener('keydown', escapeHandler);
        
        debugLog('[Core] ===== MODAL SETUP COMPLETE =====');
    }

    Object.defineProperties(SAI, {
        showToolkitSettingsModal: { get: () => showToolkitSettingsModal, configurable: true },
    });
})();
