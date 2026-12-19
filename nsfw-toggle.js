// nsfw-toggle.js — NSFW mode toolbar toggle
//
// Moved out of content.js (refactor step 3). Loaded before content.js by the manifest; it only
// defines functions. Anything shared with content.js goes through globalThis.SAI: content.js
// registers what this file uses, and this file registers what content.js calls.
(function () {
    'use strict';
    const SAI = globalThis.SAI || (globalThis.SAI = {});

    
    // Track NSFW mode state globally
    let nsfwModeEnabled = false;
    
    // Function to inject NSFW mode toggle button in toolbar
    async function injectNSFWToggleButton() {
        // Skip during resize/transition to prevent React 185 error
        if (typeof SAI.isResizing !== 'undefined' && SAI.isResizing) {
            return;
        }
        if (typeof SAI.sidebarWidthTransitionPending !== 'undefined' && SAI.sidebarWidthTransitionPending) {
            return;
        }
        
        // Only show on chat pages (supports both /chat/ and /{language}/chat/)
        if (!SAI.isOnChatPage()) {
            return;
        }
        
        // Check if feature is enabled in settings (default: false)
        const nsfwToggleEnabled = await storage.get('nsfwToggleEnabled', false);
        if (!nsfwToggleEnabled) {
            debugLog('[NSFW] NSFW toggle feature disabled in settings');
            return;
        }
        
        // Check if already injected
        const existingButton = document.getElementById('sai-nsfw-btn');
        if (existingButton) return;
        
        // Find the export button or toolkit button as reference
        const exportBtn = document.getElementById('sai-export-btn');
        const toolkitBtn = document.getElementById('sai-toolkit-mobile-btn');
        const likeButton = document.querySelector('button[aria-label="ThumbsUp-button"]');
        const sparklesButton = document.querySelector('button[aria-label="Sparkles-button"]');
        const chatDropdown = document.querySelector('button[aria-label="chat-dropdown"]');
        
        const referenceButton = exportBtn || toolkitBtn || likeButton || sparklesButton || chatDropdown;
        if (!referenceButton) {
            debugLog('[NSFW] Reference button not found');
            return;
        }
        
        // Get the parent container
        const buttonContainer = referenceButton.closest('.flex.justify-end.items-center.gap-sm');
        if (!buttonContainer) {
            debugLog('[NSFW] Button container not found');
            return;
        }
        
        // Create the NSFW toggle button matching the other button styles
        const nsfwBtn = document.createElement('button');
        nsfwBtn.id = 'sai-nsfw-btn';
        nsfwBtn.className = 'inline-flex items-center justify-center transition-all duration-200 rounded-full bg-transparent border-1 border-solid border-gray-5 text-black dark:border-gray-8 dark:text-white w-9 h-9 cursor-pointer';
        nsfwBtn.setAttribute('aria-label', 'Toggle-NSFW-image-mode');
        nsfwBtn.setAttribute('type', 'button');
        nsfwBtn.title = 'Toggle NSFW Image Mode';
        
        // Create the icon (flame/fire icon - good for NSFW indicator)
        // We'll update the icon style based on state
        updateNSFWButtonIcon(nsfwBtn);
        
        // Add click handler to toggle NSFW mode
        nsfwBtn.addEventListener('click', function(e) {
            e.preventDefault();
            e.stopPropagation();
            toggleNSFWMode();
        });
        
        // Insert before the export button (to the left of it)
        if (exportBtn) {
            buttonContainer.insertBefore(nsfwBtn, exportBtn);
        } else if (toolkitBtn) {
            buttonContainer.insertBefore(nsfwBtn, toolkitBtn);
        } else {
            buttonContainer.insertBefore(nsfwBtn, buttonContainer.firstChild);
        }
        
        // Check initial NSFW state from the page context
        checkCurrentNSFWState();
        
        // Initialize modal watcher to sync with Image Settings modal
        initModalWatcher();
        
        debugLog('[NSFW] NSFW toggle button injected successfully');
    }
    
    // Update the NSFW button icon based on current state
    function updateNSFWButtonIcon(btn) {
        if (!btn) btn = document.getElementById('sai-nsfw-btn');
        if (!btn) return;
        
        // Use a flame icon - colored/highlighted when enabled, monochrome when disabled
        const fillColor = nsfwModeEnabled ? '#f97316' : 'none'; // Orange when enabled
        const strokeColor = nsfwModeEnabled ? '#f97316' : 'currentColor'; // Orange when enabled, gray when disabled
        const opacity = nsfwModeEnabled ? '1' : '0.5';
        
        // Clear existing content
        btn.textContent = '';
        
        // Create SVG element using createElementNS for proper SVG namespace
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', fillColor);
        svg.setAttribute('stroke', strokeColor);
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('class', 'inline-flex items-center justify-center w-5 h-5');
        svg.style.opacity = opacity;
        
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z');
        svg.appendChild(path);
        btn.appendChild(svg);
        
        btn.title = nsfwModeEnabled ? 'NSFW Image Mode: ON (click to disable)' : 'NSFW Image Mode: OFF (click to enable)';
    }
    
    // Check current NSFW state from the page context (via postMessage)
    function checkCurrentNSFWState() {
        // Request current state from page context (xhr-intercept.js)
        window.postMessage({ type: 'SAI_GET_NSFW_MODE' }, '*');
        
        // Also try to read from localStorage directly as fallback
        try {
            const stored = localStorage.getItem('sai_nsfw_mode_override');
            if (stored !== null) {
                nsfwModeEnabled = stored === 'true';
                debugLog('[NSFW] Loaded NSFW state from localStorage:', nsfwModeEnabled);
                updateNSFWButtonIcon();
            }
        } catch (e) {
            // localStorage not available
        }
    }
    
    // Toggle NSFW mode via postMessage to page context
    function toggleNSFWMode() {
        debugLog('[NSFW] Toggle NSFW mode clicked, current state:', nsfwModeEnabled);
        
        // Toggle the state
        nsfwModeEnabled = !nsfwModeEnabled;
        
        // Send to page context (xhr-intercept.js) to persist and use for API interception
        window.postMessage({
            type: 'SAI_SET_NSFW_MODE',
            enabled: nsfwModeEnabled
        }, '*');
        
        // Update button immediately
        updateNSFWButtonIcon();
        
        // Sync with modal toggle if visible
        syncModalNSFWToggle();
        
        // Show notification
        showNSFWNotification();
        
        debugLog('[NSFW] NSFW mode toggled to:', nsfwModeEnabled);
    }
    
    // Find the NSFW Mode switch in the Conversation Image Settings modal
    function findModalNSFWSwitch() {
        // The modal is a fixed div with classes: fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2
        // It contains a <p> with text "Conversation Image Settings"
        // The NSFW toggle is inside a <label class="inline-flex items-center cursor-pointer">
        
        // Find all fixed positioned modals
        const modals = SAIDom.nativePanels();   // SpicyChat's centred panels (spicychat-dom.js)
        debugLog('[NSFW] Found fixed modals:', modals.length);
        
        for (const modal of modals) {
            // Check if this modal contains "Conversation Image Settings" text
            const allParagraphs = modal.querySelectorAll('p');
            let isImageSettingsModal = false;
            
            for (const p of allParagraphs) {
                if (p.textContent.includes('Conversation Image Settings')) {
                    isImageSettingsModal = true;
                    debugLog('[NSFW] Found Conversation Image Settings modal');
                    break;
                }
            }
            
            if (!isImageSettingsModal) continue;
            
            // Find all labels that could be toggles
            const labels = modal.querySelectorAll('label');
            debugLog('[NSFW] Found labels in modal:', labels.length);
            
            for (const label of labels) {
                // Check if this label contains "NSFW Mode" text
                const labelText = label.textContent.trim();
                debugLog('[NSFW] Label text:', labelText);
                
                if (labelText.includes('NSFW Mode')) {
                    // Found it! Get the checkbox input
                    const checkbox = label.querySelector('input[type="checkbox"]');
                    if (checkbox) {
                        debugLog('[NSFW] Found NSFW Mode checkbox');
                        return { checkbox, label };
                    }
                }
            }
        }
        
        debugLog('[NSFW] Could not find NSFW Mode switch');
        return null;
    }
    
    // Sync the modal's NSFW toggle with our state
    function syncModalNSFWToggle() {
        const result = findModalNSFWSwitch();
        if (!result) return;
        
        const { checkbox, label } = result;
        debugLog('[NSFW] Syncing modal toggle, our state:', nsfwModeEnabled, 'modal checked:', checkbox.checked);
        
        if (checkbox.checked !== nsfwModeEnabled) {
            // Click the label to toggle (more reliable than setting checked directly)
            debugLog('[NSFW] States differ, clicking label to sync');
            label.click();
        }
    }
    
    // Watch for changes on the modal's NSFW toggle
    function watchModalNSFWToggle() {
        const result = findModalNSFWSwitch();
        if (!result) return;
        
        const { checkbox, label } = result;
        if (checkbox._saiWatching) {
            debugLog('[NSFW] Already watching this checkbox');
            return;
        }
        
        checkbox._saiWatching = true;
        debugLog('[NSFW] Setting up watcher on modal NSFW checkbox');
        
        // Watch for changes on the checkbox
        const handleChange = () => {
            const modalState = checkbox.checked;
            debugLog('[NSFW] Change detected, modal state:', modalState, 'our state:', nsfwModeEnabled);
            
            if (modalState !== nsfwModeEnabled) {
                debugLog('[NSFW] Updating our state to match modal');
                nsfwModeEnabled = modalState;
                
                // Update page context
                window.postMessage({
                    type: 'SAI_SET_NSFW_MODE',
                    enabled: nsfwModeEnabled
                }, '*');
                
                // Update our button
                updateNSFWButtonIcon();
            }
        };
        
        // Listen for change events on the checkbox
        checkbox.addEventListener('change', handleChange);
        
        // Also listen on the label click (since the checkbox is sr-only)
        label.addEventListener('click', () => {
            debugLog('[NSFW] Label clicked');
            setTimeout(handleChange, 100);
        });
    }
    
    // Watch for the Image Settings modal to open
    function setupModalWatcher() {
        debugLog('[NSFW] Setting up modal watcher');
        
        const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                if (mutation.type !== 'childList' || mutation.addedNodes.length === 0) continue;
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== Node.ELEMENT_NODE) continue;
                    // Perf: gate on the modal selector first to avoid reading textContent
                    // on every DOM addition (which is O(n) on the subtree).
                    if (!node.matches?.('div[class*="fixed"][class*="left-1/2"][class*="top-1/2"]') &&
                        !node.querySelector?.('div[class*="fixed"][class*="left-1/2"][class*="top-1/2"]')) {
                        continue;
                    }
                    if ((node.textContent || '').includes('Conversation Image Settings')) {
                        debugLog('[NSFW] Modal with "Conversation Image Settings" detected!');
                        setTimeout(() => {
                            syncModalNSFWToggle();
                            watchModalNSFWToggle();
                        }, 150);
                        return;
                    }
                }
            }
        });

        observer.observe(document.body, { childList: true, subtree: true });
        debugLog('[NSFW] Modal watcher active');
    }
    
    // Initialize modal watcher when NSFW button is injected
    let modalWatcherInitialized = false;
    function initModalWatcher() {
        if (modalWatcherInitialized) return;
        modalWatcherInitialized = true;
        setupModalWatcher();
    }

    // Show a notification about NSFW mode state
    function showNSFWNotification() {
        // Remove any existing notification
        const existing = document.getElementById('sai-nsfw-notification');
        if (existing) existing.remove();
        
        const notification = document.createElement('div');
        notification.id = 'sai-nsfw-notification';
        notification.style.cssText = `
            position: fixed;
            bottom: 80px;
            left: 50%;
            transform: translateX(-50%);
            background: ${nsfwModeEnabled ? '#f97316' : '#6b7280'};
            color: white;
            padding: 12px 20px;
            border-radius: 8px;
            font-size: 14px;
            font-weight: 500;
            z-index: 10000010;
            box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            animation: sai-slide-up 0.3s ease-out;
        `;
        notification.textContent = nsfwModeEnabled 
            ? '🔥 NSFW Image Mode: ON' 
            : 'NSFW Image Mode: OFF';
        
        document.body.appendChild(notification);
        
        // Auto-remove after 2 seconds
        setTimeout(() => {
            if (notification.parentElement) {
                notification.style.animation = 'sai-slide-down 0.3s ease-in forwards';
                setTimeout(() => notification.remove(), 300);
            }
        }, 2000);
    }

    Object.defineProperties(SAI, {
        injectNSFWToggleButton: { get: () => injectNSFWToggleButton, configurable: true },
        // Set from content.js when xhr-intercept.js reports SpicyChat's NSFW state.
        nsfwModeEnabled: { get: () => nsfwModeEnabled, set: (v) => { nsfwModeEnabled = v; }, configurable: true },
        updateNSFWButtonIcon: { get: () => updateNSFWButtonIcon, configurable: true },
    });
})();
