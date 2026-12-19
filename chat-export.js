// chat-export.js — Chat export (JSON / HTML, iOS save sheet)
//
// Moved out of content.js (refactor step 3). Loaded before content.js by the manifest; it only
// defines functions. Anything shared with content.js goes through globalThis.SAI: content.js
// registers what this file uses, and this file registers what content.js calls.
(function () {
    'use strict';
    const SAI = globalThis.SAI || (globalThis.SAI = {});


    // Show export dropdown menu
    function showExportMenu(anchorButton) {
        // Remove any existing menu
        const existingMenu = document.getElementById('sai-export-menu');
        if (existingMenu) {
            existingMenu.remove();
            return; // Toggle off if already open
        }
        
        // Create dropdown menu
        const menu = document.createElement('div');
        menu.id = 'sai-export-menu';
        menu.style.cssText = `
            position: fixed;
            z-index: 10000005;
            background: white;
            border: 1px solid #e5e7eb;
            border-radius: 8px;
            box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06);
            min-width: 160px;
            padding: 4px;
        `;
        
        // Check for dark mode
        const isDarkMode = document.documentElement.classList.contains('dark') || 
                          window.matchMedia('(prefers-color-scheme: dark)').matches;
        if (isDarkMode) {
            menu.style.background = '#353535';
            menu.style.borderColor = '#374151';
            menu.style.color = 'white';
        }
        
        // Create menu items
        const menuItems = [
            { label: 'Export as JSON', icon: '{}', action: () => exportChatAsJSON() },
            { label: 'Export as HTML', icon: '📄', action: () => exportChatAsHTML() }
        ];
        
        menuItems.forEach(item => {
            const menuItem = document.createElement('button');
            menuItem.style.cssText = `
                display: flex;
                align-items: center;
                gap: 8px;
                width: 100%;
                padding: 8px 12px;
                border: none;
                background: transparent;
                cursor: pointer;
                text-align: left;
                font-size: 14px;
                border-radius: 6px;
                color: ${isDarkMode ? 'white' : '#374151'};
            `;
            
            // Build menu item content using DOM methods (safer than innerHTML)
            const iconSpan = document.createElement('span');
            iconSpan.style.cssText = 'font-family: monospace; font-weight: bold;';
            iconSpan.textContent = item.icon;
            
            const labelSpan = document.createElement('span');
            labelSpan.textContent = item.label;
            
            menuItem.appendChild(iconSpan);
            menuItem.appendChild(labelSpan);
            
            menuItem.addEventListener('mouseenter', () => {
                menuItem.style.background = isDarkMode ? '#353535' : '#f3f4f6';
            });
            menuItem.addEventListener('mouseleave', () => {
                menuItem.style.background = 'transparent';
            });
            menuItem.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                menu.remove();
                item.action();
            });
            
            menu.appendChild(menuItem);
        });
        
        // Position the menu below the button
        const rect = anchorButton.getBoundingClientRect();
        menu.style.top = (rect.bottom + 4) + 'px';
        menu.style.right = (window.innerWidth - rect.right) + 'px';
        
        document.body.appendChild(menu);
        
        // Close menu when clicking outside
        const closeMenu = (e) => {
            if (!menu.contains(e.target) && e.target !== anchorButton) {
                menu.remove();
                document.removeEventListener('click', closeMenu);
            }
        };
        setTimeout(() => document.addEventListener('click', closeMenu), 0);
    }
    
    // Fetch all messages from the API (without limit)
    async function fetchAllChatMessages() {
        // URL format: /chat/{characterId}/{conversationId} or /{language}/chat/{characterId}/{conversationId}
        const pathParts = window.location.pathname.split('/').filter(p => p);
        // pathParts should be: ['chat', characterId, conversationId] or ['en', 'chat', ...] or ['Chat', ...]

        debugLog('[Export] Path parts:', pathParts);

        // Handle both /chat/ and /{language}/chat/ formats
        let chatIndexOffset = 0;
        if (pathParts[0].match(/^[a-z]{2}$/i)) {
            // Language prefix detected (e.g., 'en')
            chatIndexOffset = 1;
        }

        // Accept both Chat Mode (/chat/...) and Story Mode (/story/...) — the
        // underlying messages endpoint (characters/{id}/messages/{convId}) is the
        // same for both, so the export path only needs the two ids from the URL.
        const routeSegment = pathParts[chatIndexOffset] ? pathParts[chatIndexOffset].toLowerCase() : '';
        if (pathParts.length < (chatIndexOffset + 2) || (routeSegment !== 'chat' && routeSegment !== 'story')) {
            throw new Error('Not on a chat or story page. URL should be /chat/ or /story/{characterId}/{conversationId} (optionally with a /{language} prefix)');
        }
        
        const characterId = pathParts[chatIndexOffset + 1];
        const conversationId = pathParts.length > (chatIndexOffset + 2) ? pathParts[chatIndexOffset + 2] : null;
        
        if (!characterId) {
            throw new Error('Could not determine character ID from URL');
        }
        
        debugLog('[Export] Character ID:', characterId);
        debugLog('[Export] Conversation ID:', conversationId);
        
        return new Promise((resolve, reject) => {
            if (document.getElementById('sai-toolkit-export-progress')) {
                reject(new Error('A chat export is already running'));
                return;
            }
            const requestId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
            const start = Date.now();
            const panel = document.createElement('div');
            panel.id = 'sai-toolkit-export-progress';
            panel.setAttribute('role', 'status');
            panel.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:2147483646;max-width:min(360px,90vw);padding:12px;border-radius:8px;background:#202124;color:#fff;font:13px system-ui;box-shadow:0 2px 12px #0006;';
            const status = document.createElement('div');
            status.textContent = 'Exporting chat…';
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.textContent = 'Cancel export';
            cancel.style.cssText = 'margin-top:8px;padding:4px 10px;border:1px solid #aaa;border-radius:4px;color:#fff;background:#333;cursor:pointer;';
            panel.append(status, cancel);
            document.body.appendChild(panel);
            let timer;
            let settled = false;
            const cleanup = () => {
                clearTimeout(timer);
                window.removeEventListener('message', handler);
                window.removeEventListener('pagehide', onPageHide);
                panel.remove();
            };
            const finish = (error, result) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) reject(error); else resolve(result);
            };
            const abort = (message) => {
                window.postMessage({ type: 'SAI_EXPORT_CHAT_CANCEL', requestId }, '*');
                finish(new Error(message));
            };
            const onPageHide = () => abort('Export interrupted by navigation');
            const arm = () => {
                clearTimeout(timer);
                // Inactivity timeout, not a total export duration limit.
                timer = setTimeout(() => abort('Export stopped responding for 180 seconds. Please retry.'), 180000);
            };
            const handler = (event) => {
                if (event.source !== window || event.data?.requestId !== requestId) return;
                if (event.data.type === 'SAI_EXPORT_CHAT_PROGRESS') {
                    const { count, expected, page, phase } = event.data;
                    const elapsed = Math.max(1, (Date.now() - start) / 1000);
                    const rate = count > 0 ? Math.round(count / elapsed) : 0;
                    const eta = rate > 0 && Number.isFinite(expected) && expected > count ? `~${Math.ceil((expected - count) / rate)}s remaining` : '';
                    const progress = Number.isFinite(count) ? `${count.toLocaleString()}${Number.isFinite(expected) && expected > 0 ? ` / ~${expected.toLocaleString()}` : ''} messages` : '';
                    status.textContent = [phase || 'Fetching chat', progress, page ? `Page ${page}` : '', `${Math.floor(elapsed)}s elapsed`, rate ? `${rate.toLocaleString()} msg/s` : '', eta].filter(Boolean).join(' · ');
                    arm();
                    return;
                }
                if (event.data.type !== 'SAI_EXPORT_CHAT_RESPONSE') return;
                if (event.data.success) finish(null, { messages: event.data.messages, character: event.data.character });
                else finish(new Error(event.data.error || 'Failed to fetch chat data'));
            };
            cancel.addEventListener('click', () => abort('Export cancelled'));
            window.addEventListener('pagehide', onPageHide, { once: true });
            window.addEventListener('message', handler);
            arm();
            window.postMessage({ type: 'SAI_EXPORT_CHAT_REQUEST', requestId, characterId, conversationId }, '*');
        });
    }
    
    // Export chat as JSON
    async function exportChatAsJSON() {
        try {
            debugLog('[Export] Starting JSON export...');
            
            const { messages, character } = await fetchAllChatMessages();
            
            debugLog('[Export] Data received - messages:', messages?.messages?.length || 0, 'character:', character?.name || 'unknown');
            
            const exportData = {
                exportedAt: new Date().toISOString(),
                exportedBy: 'S.AI Toolkit',
                character: character ? {
                    id: character.id,
                    name: character.name,
                    title: character.title,
                    avatar_url: character.avatar_url
                } : null,
                conversationId: messages.conversation_id,
                userPersona: messages.userPersona,
                messageCount: messages.messages?.length || 0,
                nativeMessageCount: messages.num_messages ?? null,
                exportVerification: messages.exportVerification || null,
                messages: messages.messages || []
            };
            
            // Build filename with chat label if available
            const chatLabel = window.__saiChatLabel;
            const characterName = character?.name || 'export';
            const safeCharName = characterName.replace(/[^a-zA-Z0-9-_ ]/g, '').trim();
            const dateStr = new Date().toISOString().slice(0, 10);
            const filename = chatLabel 
                ? `chat-${safeCharName}-${chatLabel.replace(/[^a-zA-Z0-9-_ ]/g, '').trim()}-${dateStr}.json`
                : `chat-${safeCharName}-${dateStr}.json`;
            downloadFile(JSON.stringify(exportData, null, 2), filename, 'application/json');
            if (messages.exportVerification?.warning) alert(`Chat export saved: ${exportData.messageCount} retrieved messages (native count: ${messages.exportVerification.nativeCount}). Completeness could not be independently verified.`);
            
            debugLog('[Export] JSON export complete:', filename, 'with', exportData.messageCount, 'messages');
        
        } catch (error) {
            if (error.message === 'Export cancelled') {
                debugLog('[Export] JSON export cancelled by user');
                alert('Export cancelled.');
                return;
            }
            console.error('[Export] JSON export failed:', error);
            alert('Failed to export chat: ' + error.message);
        }
    }
    
    // Resolves the colors the exported HTML should use: SpicyChat's native
    // palette for the live page's light/dark mode (DEFAULT_CUSTOM_STYLE holds
    // values measured off the native site), with the Style tab's Bot/User
    // Message BG overrides layered on top — so the export looks like the chat
    // did at export time. (Text colors/fonts now come from SpicyChat's own
    // chat styles, which the export can't read, so it uses native defaults.)
    function resolveExportStyle({ styleOverrides, isDarkMode }) {
        const theme = isDarkMode ? 'dark' : 'light';
        const base = SAI.DEFAULT_CUSTOM_STYLE[theme];
        return {
            isDark: isDarkMode,
            aiMessageBg: (styleOverrides.enabled && styleOverrides.botMessageBg[theme]) || base.aiMessageBg,
            userMessageBg: (styleOverrides.enabled && styleOverrides.userMessageBg[theme]) || base.userMessageBg,
            bot: { ...base.bot },
            user: { ...base.user },
            highlightBgColor: base.highlightBgColor,
            highlightTextColor: base.highlightTextColor,
            bodyFontWeight: SAI.DEFAULT_CUSTOM_STYLE.bodyFontWeight,
            bodyFontStyle: SAI.DEFAULT_CUSTOM_STYLE.bodyFontStyle,
            bodyTextDecoration: SAI.DEFAULT_CUSTOM_STYLE.bodyTextDecoration,
            spanQuoteFontWeight: SAI.DEFAULT_CUSTOM_STYLE.spanQuoteFontWeight,
            spanQuoteFontStyle: SAI.DEFAULT_CUSTOM_STYLE.spanQuoteFontStyle,
            spanQuoteTextDecoration: SAI.DEFAULT_CUSTOM_STYLE.spanQuoteTextDecoration,
            narrationFontWeight: SAI.DEFAULT_CUSTOM_STYLE.narrationFontWeight,
            narrationFontStyle: SAI.DEFAULT_CUSTOM_STYLE.narrationFontStyle,
            narrationTextDecoration: SAI.DEFAULT_CUSTOM_STYLE.narrationTextDecoration,
            highlightFontWeight: SAI.DEFAULT_CUSTOM_STYLE.highlightFontWeight,
            highlightFontStyle: SAI.DEFAULT_CUSTOM_STYLE.highlightFontStyle,
            highlightTextDecoration: SAI.DEFAULT_CUSTOM_STYLE.highlightTextDecoration,
            fontSize: SAI.DEFAULT_CUSTOM_STYLE.fontSize,
            fontFamily: SAI.DEFAULT_CUSTOM_STYLE.fontFamily
        };
    }

    // Export chat as formatted HTML with embedded images (data URLs)
    async function exportChatAsHTML() {
        try {
            debugLog('[Export] Starting HTML export...');

            // Native palette for the live light/dark mode + the Style tab's
            // bubble BG overrides (see resolveExportStyle).
            const styleOverrides = SAI.normalizeStyleOverrides(await storage.get(SAI.STYLE_OVERRIDES_KEY, null));
            const isDarkMode = document.documentElement.classList.contains('dark') ||
                                window.matchMedia('(prefers-color-scheme: dark)').matches;
            const exportStyle = resolveExportStyle({ styleOverrides, isDarkMode });

            const { messages, character } = await fetchAllChatMessages();
            
            const botName = character?.name || 'Bot';
            const safeBotName = botName.replace(/[^a-zA-Z0-9-_ ]/g, '').trim();
            
            // Build full avatar URL - avatars are served from cdn.nd-api.com
            const buildAvatarUrl = (avatarPath) => {
                if (!avatarPath) return null;
                if (avatarPath.startsWith('http')) return avatarPath;
                // Avatar paths like "avatars/xxx.png" need cdn.nd-api.com prefix
                return `https://cdn.nd-api.com/${avatarPath}`;
            };
            
            const botAvatarUrl = buildAvatarUrl(character?.avatar_url);
            
            const userPersona = messages.userPersona || {};
            const userName = userPersona.name || 'User';
            const userAvatarUrl = buildAvatarUrl(userPersona.avatar_url);
            
            debugLog('[Export] Bot avatar URL:', botAvatarUrl);
            debugLog('[Export] User avatar URL:', userAvatarUrl);
            debugLog('[Export] Fetching avatar images...');
            
            // Build sub-character map for group chats
            // Maps character_id -> { name, avatar_url }
            const subCharacterMap = {};
            if (character?.sub_characters && Array.isArray(character.sub_characters)) {
                debugLog('[Export] Group chat detected with', character.sub_characters.length, 'sub-characters');
                for (const subChar of character.sub_characters) {
                    if (subChar.id) {
                        subCharacterMap[subChar.id] = {
                            name: subChar.name || 'Bot',
                            avatarUrl: buildAvatarUrl(subChar.avatar_url)
                        };
                        debugLog('[Export] Sub-character:', subChar.id, '->', subChar.name);
                    }
                }
            }
            const isGroupChat = Object.keys(subCharacterMap).length > 0;
            
            // Fetch and convert images to data URLs
            let botImageDataUrl = botAvatarUrl; // Fallback to original URL
            let userImageDataUrl = userAvatarUrl; // Fallback to original URL
            
            if (botAvatarUrl) {
                try {
                    const imageData = await fetchImageAsBase64(botAvatarUrl);
                    if (imageData) {
                        botImageDataUrl = `data:${imageData.mimeType};base64,${imageData.base64}`;
                        debugLog('[Export] Bot avatar embedded successfully');
                    }
                } catch (e) {
                    debugLog('[Export] Failed to fetch bot avatar, using URL fallback:', e.message);
                }
            }
            
            if (userAvatarUrl) {
                try {
                    const imageData = await fetchImageAsBase64(userAvatarUrl);
                    if (imageData) {
                        userImageDataUrl = `data:${imageData.mimeType};base64,${imageData.base64}`;
                        debugLog('[Export] User avatar embedded successfully');
                    }
                } catch (e) {
                    debugLog('[Export] Failed to fetch user avatar, using URL fallback:', e.message);
                }
            }
            
            // For group chats, fetch and embed avatars for each sub-character
            const subCharacterImageMap = {}; // character_id -> data URL or original URL
            if (isGroupChat) {
                for (const [charId, charInfo] of Object.entries(subCharacterMap)) {
                    subCharacterImageMap[charId] = charInfo.avatarUrl; // Default to URL
                    if (charInfo.avatarUrl) {
                        try {
                            const imageData = await fetchImageAsBase64(charInfo.avatarUrl);
                            if (imageData) {
                                subCharacterImageMap[charId] = `data:${imageData.mimeType};base64,${imageData.base64}`;
                                debugLog('[Export] Sub-character avatar embedded:', charInfo.name);
                            }
                        } catch (e) {
                            debugLog('[Export] Failed to fetch sub-character avatar for', charInfo.name, ':', e.message);
                        }
                    }
                }
            }
            
            // Build the HTML with embedded data URLs
            const html = generateChatHTML({
                botName,
                botImageUrl: botImageDataUrl,
                userName,
                userImageUrl: userImageDataUrl,
                characterTitle: character?.title || '',
                conversationId: messages.conversation_id,
                messages: messages.messages || [],
                exportVerification: messages.exportVerification || null,
                exportedAt: new Date().toISOString(),
                // Group chat support
                isGroupChat,
                subCharacterMap,
                subCharacterImageMap,
                // Resolved Classic Style / Custom Style / native colors and fonts
                style: exportStyle
            });
            
            // Build filename with chat label if available
            const chatLabel = window.__saiChatLabel;
            const dateStr = new Date().toISOString().slice(0, 10);
            const filename = chatLabel 
                ? `chat-${safeBotName}-${chatLabel.replace(/[^a-zA-Z0-9-_ ]/g, '').trim()}-${dateStr}.html`
                : `chat-${safeBotName}-${dateStr}.html`;
            downloadFile(html, filename, 'text/html');
            if (messages.exportVerification?.warning) alert(`Chat export saved: ${messages.messages.length} retrieved messages (native count: ${messages.exportVerification.nativeCount}). Completeness could not be independently verified.`);
            
            debugLog('[Export] HTML export complete:', filename);
                } catch (error) {
            if (error.message === 'Export cancelled') {
                debugLog('[Export] HTML export cancelled by user');
                alert('Export cancelled.');
                return;
            }
            console.error('[Export] HTML export failed:', error);
            alert('Failed to export chat: ' + error.message);
        }
    }

    // Fetch an image and convert to base64 using Image + Canvas (handles CORS better)
    async function fetchImageAsBase64(url) {
        debugLog('[Export] Fetching image:', url);
        
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = 'anonymous'; // Request CORS access
            
            const timeout = setTimeout(() => {
                debugLog('[Export] Image fetch timeout for:', url);
                reject(new Error('Image fetch timeout'));
            }, 10000);
            
            img.onload = () => {
                clearTimeout(timeout);
                try {
                    // Create canvas and draw image
                    const canvas = document.createElement('canvas');
                    canvas.width = img.naturalWidth || img.width;
                    canvas.height = img.naturalHeight || img.height;
                    
                    if (canvas.width === 0 || canvas.height === 0) {
                        throw new Error('Image has zero dimensions');
                    }
                    
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0);
                    
                    // Get as data URL and extract base64
                    const dataUrl = canvas.toDataURL('image/png');
                    const base64 = dataUrl.split(',')[1];
                    
                    if (!base64 || base64.length < 100) {
                        throw new Error('Invalid base64 data');
                    }
                    
                    debugLog('[Export] Image fetched successfully, base64 length:', base64.length);
                    resolve({ base64, mimeType: 'image/png', url });
                } catch (e) {
                    debugLog('[Export] Canvas error:', e.message);
                    reject(e);
                }
            };
            
            img.onerror = (e) => {
                clearTimeout(timeout);
                debugLog('[Export] Image load error for:', url, e);
                reject(new Error('Image failed to load'));
            };
            
            // Load the image
            img.src = url;
        });
    }
    
    // Generate standalone HTML for chat export (uses direct URLs or data URLs)
    function generateChatHTML(data) {
        const {
            botName, botImageUrl, userName, userImageUrl, characterTitle,
            conversationId, messages, exportedAt, exportVerification,
            // Group chat support
            isGroupChat = false, subCharacterMap = {}, subCharacterImageMap = {},
            // Resolved Classic Style / Custom Style / native colors and fonts
            style
        } = data;
        
        // =====================================================================
        // IMAGE DEDUPLICATION
        // =====================================================================
        // Collect all unique images and assign them IDs for CSS classes
        // This dramatically reduces HTML size for long chats with many messages
        const imageRegistry = new Map(); // imageUrl -> { id: string, cssClass: string }
        let imageIdCounter = 0;
        
        const registerImage = (imageUrl) => {
            if (!imageUrl) return null;
            if (imageRegistry.has(imageUrl)) {
                return imageRegistry.get(imageUrl);
            }
            const id = `avatar-img-${imageIdCounter++}`;
            const entry = { id, cssClass: id, imageUrl };
            imageRegistry.set(imageUrl, entry);
            return entry;
        };
        
        // Register all avatar images
        const botImageEntry = registerImage(botImageUrl);
        const userImageEntry = registerImage(userImageUrl);
        
        // Register group chat sub-character images
        const subCharImageEntries = {};
        if (isGroupChat) {
            for (const [charId, imgUrl] of Object.entries(subCharacterImageMap)) {
                subCharImageEntries[charId] = registerImage(imgUrl);
            }
        }
        
        // Generate CSS for all registered images
        let imageCSSRules = '';
        for (const [imageUrl, entry] of imageRegistry) {
            // Avatar URLs come from SpicyChat's API (or are our own data: URLs). Escape
            // everything that could end the CSS string or the <style> element.
            const cssUrl = String(imageUrl).replace(/[\\"'<>\s()]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
            imageCSSRules += `
        .${entry.cssClass} {
            background-image: url("${cssUrl}");
            background-size: cover;
            background-position: center;
        }`;
        }
        
        // Message time in ms. Same rule as timestampOf() in page-context.js, which the
        // paginated export uses to order pages: createdAt or created_at, as a number,
        // a numeric string, or a date string. NaN when absent or unparseable.
        const messageTimeMs = (message) => {
            const value = message?.createdAt ?? message?.created_at;
            if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
            if (typeof value === 'string' && value.trim()) {
                const numeric = Number(value);
                return Number.isFinite(numeric) ? numeric : Date.parse(value);
            }
            return NaN;
        };

        // Format timestamp (blank rather than "Invalid Date" when unknown)
        const formatTime = (ms) => {
            if (!Number.isFinite(ms)) return '';
            return new Date(ms).toLocaleString();
        };
        
        // Escape HTML
        const escapeHTML = (text) => {
            if (!text) return '';
            return text
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#039;');
        };
        
        // Format message content
        const formatContent = (text) => {
            if (!text) return '';
            let formatted = escapeHTML(text);
            // Process quoted dialogue BEFORE backticks/asterisks — the quote span just
            // wraps in place, so it doesn't interfere with the delimiters below
            formatted = formatted.replace(/&quot;([\s\S]*?)&quot;/g, '<span class="quote">&quot;$1&quot;</span>');
            // Process backticks for highlighted code/text BEFORE asterisks to avoid conflicts
            formatted = formatted.replace(/`([^`]+)`/g, `<span class="highlight-text" style="background-color: ${style.highlightBgColor}; color: ${style.highlightTextColor}; padding: 0 4px; border-radius: 4px; display: inline-block; max-width: max-content; font-weight: ${style.highlightFontWeight}; font-style: ${style.highlightFontStyle}; text-decoration: ${style.highlightTextDecoration};">$1</span>`);
            // Process double asterisks for bold BEFORE single asterisks to avoid conflicts
            formatted = formatted.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
            formatted = formatted.replace(/\*([^*]+)\*/g, '<em class="action">$1</em>');
            formatted = formatted.replace(/\n/g, '<br>');
            return formatted;
        };
        
        // Sort messages by createdAt
        const sortedMessages = [...messages].sort((a, b) => (messageTimeMs(a) || 0) - (messageTimeMs(b) || 0));
        
        // Generate message HTML
        let messagesHTML = '';
        let isFirstBotMessage = true; // Track if this is the opening/greeting message
        for (const msg of sortedMessages) {
            const isBot = msg.role === 'bot';
            const roleClass = isBot ? 'bot' : 'user';
            const altIndicator = msg.is_alternative ? '<span class="alt-badge">ALT</span>' : '';
            
            // Determine sender name and avatar image entry
            let senderName, imageEntry;
            if (isBot) {
                if (isGroupChat && isFirstBotMessage) {
                    // First bot message in group chat: use group name and avatar
                    senderName = botName;
                    imageEntry = botImageEntry;
                    isFirstBotMessage = false;
                } else if (isGroupChat && msg.character_id && subCharacterMap[msg.character_id]) {
                    // Subsequent bot messages in group chat: use individual character info
                    senderName = subCharacterMap[msg.character_id].name;
                    imageEntry = subCharImageEntries[msg.character_id];
                } else {
                    // Standard single-character chat
                    senderName = botName;
                    imageEntry = botImageEntry;
                }
            } else {
                // User message
                senderName = userName;
                imageEntry = userImageEntry;
            }
            
            // Use CSS class for avatar instead of inline data URL
            const avatarHTML = imageEntry
                ? `<div class="avatar ${imageEntry.cssClass}" role="img" aria-label="${escapeHTML(senderName)}"></div>`
                : `<div class="avatar-placeholder">${escapeHTML(senderName.charAt(0).toUpperCase())}</div>`;
            
            messagesHTML += `
            <div class="message ${roleClass}">
                <div class="avatar-container">
                    ${avatarHTML}
                </div>
                <div class="message-content">
                    <div class="message-header">
                        <span class="sender-name">${escapeHTML(senderName)}</span>
                        ${altIndicator}
                        <span class="timestamp">${formatTime(messageTimeMs(msg))}</span>
                    </div>
                    <div class="message-text">${formatContent(msg.content)}</div>
                </div>
            </div>`;
        }
        
        // Calculate size savings for debug info
        const uniqueImages = imageRegistry.size;
        const totalImageRefs = sortedMessages.length; // Each message has an avatar
        
        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Chat with ${escapeHTML(botName)}</title>
    <style>
        /* 
         * S.AI Toolkit Chat Export Stylesheet
         * Feel free to customize these styles!
         * 
         * Image Optimization: ${uniqueImages} unique avatar(s) defined once in CSS,
         * referenced ${totalImageRefs} times throughout ${sortedMessages.length} messages.
         */
        
        :root {
            --bg-color: ${style.isDark ? '#0f0f0f' : '#f5f5f5'};
            --text-color: ${style.isDark ? '#e5e5e5' : '#18181b'};
            --header-bg: ${style.isDark ? '#1a1a1a' : '#ffffff'};
            --message-bg: ${style.isDark ? '#1a1a1a' : '#ffffff'};
            --user-message-bg: ${SAI.safeCssColor(style.userMessageBg) || 'transparent'};
            --bot-message-bg: ${SAI.safeCssColor(style.aiMessageBg) || 'transparent'};
            --border-color: ${style.isDark ? '#333' : '#e2e2e2'};
            --timestamp-color: ${style.isDark ? '#6b7280' : '#71717a'};
            --accent-color: ${style.highlightBgColor};
        }
        
        * { box-sizing: border-box; margin: 0; padding: 0; }
        
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            background-color: var(--bg-color);
            color: var(--text-color);
            line-height: 1.6;
        }
        
        .container { max-width: 900px; margin: 0 auto; padding: 20px; }
        
        .header {
            background: var(--header-bg);
            border: 1px solid var(--border-color);
            border-radius: 12px;
            padding: 20px;
            margin-bottom: 20px;
            text-align: center;
        }
        
        .header h1 { font-size: 1.5rem; margin-bottom: 8px; }
        .header .subtitle { color: var(--timestamp-color); font-size: 0.9rem; }
        .export-info {
            font-size: 0.75rem;
            color: var(--timestamp-color);
            margin-top: 12px;
            padding-top: 12px;
            border-top: 1px solid var(--border-color);
        }
        
        .messages-container { display: flex; flex-direction: column; gap: 16px; }
        
        .message {
            display: flex;
            gap: 12px;
            padding: 16px;
            border-radius: 12px;
            background: var(--message-bg);
            border: 1px solid var(--border-color);
        }
        
        .message.user { background: var(--user-message-bg); }
        .message.bot { background: var(--bot-message-bg); }
        
        .avatar-container { flex-shrink: 0; }
        .avatar { width: 40px; height: 40px; border-radius: 50%; }
        .avatar-placeholder {
            width: 40px; height: 40px; border-radius: 50%;
            background: var(--accent-color); color: white;
            display: flex; align-items: center; justify-content: center;
            font-weight: bold; font-size: 1.2rem;
        }
        
        /* Deduplicated avatar images - each base64 image defined only once */
        ${imageCSSRules}
        
        .message-content { flex: 1; min-width: 0; }
        .message-header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
        .sender-name { font-weight: 600; }
        .timestamp { font-size: 0.75rem; color: var(--timestamp-color); }
        .alt-badge {
            font-size: 0.65rem; padding: 2px 6px;
            background: var(--accent-color); color: white;
            border-radius: 4px; text-transform: uppercase; font-weight: 600;
        }
        .message-text {
            word-wrap: break-word;
            font-size: ${style.fontSize};
            ${style.fontFamily ? `font-family: ${style.fontFamily};` : ''}
            font-weight: ${style.bodyFontWeight};
            font-style: ${style.bodyFontStyle};
            text-decoration: ${style.bodyTextDecoration};
        }
        .message.bot .message-text { color: ${style.bot.bodyColor}; }
        .message.user .message-text { color: ${style.user.bodyColor}; }
        .message-text .action {
            font-weight: ${style.narrationFontWeight};
            font-style: ${style.narrationFontStyle};
            text-decoration: ${style.narrationTextDecoration};
        }
        .message.bot .message-text .action { color: ${style.bot.narrationColor}; }
        .message.user .message-text .action { color: ${style.user.narrationColor}; }
        .message-text .quote {
            font-weight: ${style.spanQuoteFontWeight};
            font-style: ${style.spanQuoteFontStyle};
            text-decoration: ${style.spanQuoteTextDecoration};
        }
        .message.bot .message-text .quote { color: ${style.bot.spanQuoteColor}; }
        .message.user .message-text .quote { color: ${style.user.spanQuoteColor}; }

        @media (max-width: 600px) {
            .container { padding: 10px; }
            .message { padding: 12px; }
            .avatar, .avatar-placeholder { width: 32px; height: 32px; font-size: 1rem; }
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>Chat with ${escapeHTML(botName)}</h1>
            ${characterTitle ? `<p class="subtitle">${escapeHTML(characterTitle)}</p>` : ''}
            <div class="export-info">
                Exported on ${formatTime(Date.parse(exportedAt))} by S.AI Toolkit<br>
                ${sortedMessages.length} messages
                ${exportVerification?.countMismatch ? `<br>Native count: ${Number(exportVerification.nativeCount)} (differs from retrieved messages; ${exportVerification.predecessorLinksVerified ? 'predecessor links verified' : 'native count not verified'})` : ''}
            </div>
        </div>
        <div class="messages-container">
            ${messagesHTML}
        </div>
    </div>
</body>
</html>`;
    }
    
    // Helper function to detect iOS
    function isIOS() {
        const ua = navigator.userAgent;
        const isIOSDevice = /iPad|iPhone|iPod/.test(ua) || 
               (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        console.log('[S.AI Export] iOS detection - isIOS:', isIOSDevice);
        return isIOSDevice;
    }
    
    // Helper function to download a file
    function downloadFile(content, filename, mimeType) {
        console.log('[S.AI Export] downloadFile called:', filename, mimeType, 'content length:', content.length);
        
        const blob = new Blob([content], { type: mimeType });
        
        // iOS needs special handling - blob URLs don't work for downloads
        if (isIOS()) {
            console.log('[S.AI Export] iOS detected, showing save modal');
            showIOSSaveModal(content, filename, mimeType);
            return;
        }
        
        // Standard desktop approach
        console.log('[S.AI Export] Using standard download approach');
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }
    
    // iOS-specific save modal - shows content for manual copying
    function showIOSSaveModal(content, filename, mimeType) {
        console.log('[S.AI Export] Creating iOS save modal');
        
        // Remove any existing modal
        const existingModal = document.getElementById('ios-save-modal');
        if (existingModal) existingModal.remove();
        
        // Create modal container
        const modal = document.createElement('div');
        modal.id = 'ios-save-modal';
        modal.style.cssText = `
            position: fixed;
            inset: 0;
            background: rgba(0, 0, 0, 0.85);
            z-index: 10000020;
            display: flex;
            flex-direction: column;
            padding: 20px;
            padding-top: env(safe-area-inset-top, 20px);
            padding-bottom: env(safe-area-inset-bottom, 20px);
        `;
        
        // Create content wrapper
        const wrapper = document.createElement('div');
        wrapper.style.cssText = `
            background: #1a1a2e;
            border-radius: 16px;
            display: flex;
            flex-direction: column;
            flex: 1;
            overflow: hidden;
            max-height: 100%;
        `;
        
        // Header
        const header = document.createElement('div');
        header.style.cssText = `
            padding: 16px 20px;
            border-bottom: 1px solid #333;
            display: flex;
            justify-content: space-between;
            align-items: center;
        `;
        
        const title = document.createElement('h2');
        title.textContent = `Save: ${filename}`;
        title.style.cssText = `
            margin: 0;
            font-size: 18px;
            color: white;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
        `;
        
        const closeBtn = document.createElement('button');
        closeBtn.textContent = '✕';
        closeBtn.style.cssText = `
            background: #ef4444;
            color: white;
            border: none;
            width: 32px;
            height: 32px;
            border-radius: 16px;
            font-size: 18px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
        `;
        closeBtn.onclick = () => modal.remove();
        
        header.appendChild(title);
        header.appendChild(closeBtn);
        
        // Instructions
        const instructions = document.createElement('div');
        instructions.style.cssText = `
            padding: 12px 20px;
            background: #2a2a3e;
            color: #a0a0a0;
            font-size: 14px;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
            line-height: 1.4;
        `;
        
        // Build instructions content safely
        const strong1 = document.createElement('strong');
        strong1.style.color = '#4ade80';
        strong1.textContent = 'To save this file:';
        instructions.appendChild(strong1);
        instructions.appendChild(document.createElement('br'));
        instructions.appendChild(document.createTextNode('1. Tap "Copy to Clipboard" below'));
        instructions.appendChild(document.createElement('br'));
        instructions.appendChild(document.createTextNode('2. Open the '));
        const strong2 = document.createElement('strong');
        strong2.textContent = 'Files';
        instructions.appendChild(strong2);
        instructions.appendChild(document.createTextNode(' app or a text editor'));
        instructions.appendChild(document.createElement('br'));
        instructions.appendChild(document.createTextNode('3. Create a new file named '));
        const strong3 = document.createElement('strong');
        strong3.textContent = filename;
        instructions.appendChild(strong3);
        instructions.appendChild(document.createElement('br'));
        instructions.appendChild(document.createTextNode('4. Paste the content and save'));
        
        // Button row
        const buttonRow = document.createElement('div');
        buttonRow.style.cssText = `
            padding: 12px 20px;
            display: flex;
            gap: 10px;
            flex-wrap: wrap;
        `;
        
        const copyBtn = document.createElement('button');
        copyBtn.textContent = '📋 Copy to Clipboard';
        copyBtn.style.cssText = `
            flex: 1;
            min-width: 140px;
            padding: 14px 20px;
            background: #4f46e5;
            color: white;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
        `;
        copyBtn.onclick = async () => {
            try {
                await navigator.clipboard.writeText(content);
                copyBtn.textContent = '✓ Copied!';
                copyBtn.style.background = '#22c55e';
                SAI.showNotification('Content copied to clipboard!');
                setTimeout(() => {
                    copyBtn.textContent = '📋 Copy to Clipboard';
                    copyBtn.style.background = '#4f46e5';
                }, 2000);
            } catch (e) {
                console.log('[S.AI Export] Clipboard API failed:', e);
                // Fallback: select the textarea content
                textarea.select();
                textarea.setSelectionRange(0, 99999);
                document.execCommand('copy');
                copyBtn.textContent = '✓ Copied!';
                copyBtn.style.background = '#22c55e';
                SAI.showNotification('Content copied! (fallback method)');
                setTimeout(() => {
                    copyBtn.textContent = '📋 Copy to Clipboard';
                    copyBtn.style.background = '#4f46e5';
                }, 2000);
            }
        };
        
        const selectAllBtn = document.createElement('button');
        selectAllBtn.textContent = '🔤 Select All';
        selectAllBtn.style.cssText = `
            flex: 1;
            min-width: 100px;
            padding: 14px 20px;
            background: #374151;
            color: white;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            cursor: pointer;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
        `;
        selectAllBtn.onclick = () => {
            textarea.select();
            textarea.setSelectionRange(0, 99999);
            SAI.showNotification('Content selected - now copy it');
        };
        
        buttonRow.appendChild(copyBtn);
        buttonRow.appendChild(selectAllBtn);
        
        // Textarea with content
        const textareaContainer = document.createElement('div');
        textareaContainer.style.cssText = `
            flex: 1;
            padding: 0 20px 20px 20px;
            overflow: hidden;
            display: flex;
            flex-direction: column;
            min-height: 0;
        `;
        
        const textarea = document.createElement('textarea');
        textarea.value = content;
        textarea.readOnly = true;
        textarea.style.cssText = `
            flex: 1;
            width: 100%;
            background: #0d0d1a;
            color: #e0e0e0;
            border: 1px solid #333;
            border-radius: 8px;
            padding: 12px;
            font-size: 12px;
            font-family: 'SF Mono', Monaco, 'Courier New', monospace;
            resize: none;
            line-height: 1.4;
        `;
        
        textareaContainer.appendChild(textarea);
        
        // Assemble modal
        wrapper.appendChild(header);
        wrapper.appendChild(instructions);
        wrapper.appendChild(buttonRow);
        wrapper.appendChild(textareaContainer);
        modal.appendChild(wrapper);
        
        document.body.appendChild(modal);
        console.log('[S.AI Export] iOS save modal displayed');
    }
    
    // Helper function to show iOS download instructions modal (legacy, keeping for reference)
    function showIOSDownloadInstructions(content, filename, mimeType) {
        const modal = document.createElement('div');
        modal.id = 'ios-download-modal';
        modal.style.cssText = `
            position: fixed;
            inset: 0;
            background: rgba(0, 0, 0, 0.8);
            z-index: 10000010;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
        `;
        
        const content_div = document.createElement('div');
        content_div.style.cssText = `
            background: #1a1a2e;
            border-radius: 12px;
            padding: 24px;
            max-width: 400px;
            width: 100%;
            color: white;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
        `;
        
        const title = document.createElement('h3');
        title.textContent = 'Save File on iOS';
        title.style.cssText = 'margin: 0 0 16px 0; font-size: 18px;';
        
        const instructions = document.createElement('p');
        instructions.textContent = 'Tap the button below to open your file, then use the Share button (↑) in your browser to save it to Files or another app.';
        instructions.style.cssText = 'margin: 0 0 20px 0; font-size: 14px; line-height: 1.5; opacity: 0.9;';
        
        const openButton = document.createElement('button');
        openButton.textContent = 'Open File';
        openButton.style.cssText = `
            width: 100%;
            padding: 14px;
            background: #4f46e5;
            color: white;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            margin-bottom: 12px;
        `;
        openButton.onclick = () => {
            const base64 = btoa(unescape(encodeURIComponent(content)));
            const dataUrl = `data:${mimeType};base64,${base64}`;
            window.open(dataUrl, '_blank');
        };
        
        const closeButton = document.createElement('button');
        closeButton.textContent = 'Close';
        closeButton.style.cssText = `
            width: 100%;
            padding: 14px;
            background: transparent;
            color: white;
            border: 1px solid rgba(255,255,255,0.3);
            border-radius: 8px;
            font-size: 16px;
            cursor: pointer;
        `;
        closeButton.onclick = () => modal.remove();
        
        content_div.appendChild(title);
        content_div.appendChild(instructions);
        content_div.appendChild(openButton);
        content_div.appendChild(closeButton);
        modal.appendChild(content_div);
        
        // Close on background click
        modal.onclick = (e) => {
            if (e.target === modal) modal.remove();
        };
        
        document.body.appendChild(modal);
    }

    Object.defineProperties(SAI, {
        showExportMenu: { get: () => showExportMenu, configurable: true },
    });
})();
