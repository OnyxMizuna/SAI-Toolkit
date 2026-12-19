# S.AI Toolkit - Browser Extension

Enhanced features for SpicyChat including generation profiles, sidebar layout, theme customization, and more.


## Features

- **Generation Settings Profiles**: Save and load different generation settings configurations
- **Sidebar Layout**: Pin recognized Generation Settings and Memories panels to the side of the screen; other native dialogs remain native
- **Appearance Overrides**: Optional Light/Dark message backgrounds, button hover colors, custom chat backgrounds and layout details. Native SpicyChat Chat Appearance handles retired Classic Style and formatting options.
- **Hide "For You" Characters**: Automatically hide "For You" tagged characters on the main page
- **Page Jump**: Click pagination "..." to jump directly to any page number
- **Generation Stats**: Display model info and timestamps on bot messages
- **Toolkit Settings**: Access all features through a unified settings modal
- **Chat Export**: Export your current conversation as JSON or HTML (with images embedded). Paginated history export shows progress and supports cancellation; failed or stalled pagination is reported rather than silently saving partial history.
- **NSFW Mode Toggle**: Toggle NSFW image mode directly from the chat UI; state is stored locally and never transmitted
- **Message Recovery** *(opt-in, off by default)*: When SpicyChat's chat backend fails (502, CORS, network drop, timeout) the message you typed is normally lost — the input clears the moment you press Send and only an "Oops!" banner remains. With this enabled, the extension captures the outgoing text at send time, persists it locally **only if the send fails**, and shows a "Recover message" button next to SpicyChat's "Resubmit" button so you can restore your message into the input field. Captured text never leaves your browser. Toggle in the Features tab of the S.AI Settings modal.
- **Import/Export Statistics**: Backup or restore your generation statistics and settings with one click


### Performance

The extension is optimized for minimal performance impact:
- **Smart Caching**: 5-second cache with 70% reduction in storage I/O
- **Finalized Stats Tracking**: 95% reduction in storage reads for existing messages
- **Debounced Observers**: Mutation observers with 150ms debounce prevent redundant processing
- **Early Exit Patterns**: Skip irrelevant DOM mutations immediately
- **Single-Pass Algorithms**: Combined relevance and action checks in one loop

## Installation

### Firefox desktop (140+)
1. Download the extension folder
2. Open Firefox and navigate to `about:debugging`
3. Click "This Firefox" → "Load Temporary Add-on"
4. Select the `manifest.json` file from the extension folder
5. The extension will be active on spicychat.ai

### Firefox for Android (142+)
The same Firefox MV2 package is intended for desktop and Android. Install the signed add-on through Firefox Add-ons when listed for Android. For temporary testing, follow [Mozilla’s Android extension development guide](https://extensionworkshop.com/documentation/develop/developing-extensions-for-firefox-for-android/). Narrow screens retain native dialogs rather than pinning desktop side panels. Android device testing is required before listing the release as compatible.

### Chrome/Edge
1. Download the extension folder
2. In a separate working copy, copy `manifest.chrome.json` over `manifest.json` (MV3). Then open Chrome/Edge and navigate to `chrome://extensions/` or `edge://extensions/`.
3. Enable "Developer mode" (toggle in top right)
4. Click "Load unpacked"
5. Select the extension folder
6. The extension will be active on spicychat.ai

## Development

extension/

### File Structure
```
extension/
├── manifest.json           # Firefox MV2 manifest
├── manifest.chrome.json    # Chrome/Edge MV3 manifest (the dev workflow may swap these;
│                           #   build-spicychat.sh picks each by manifest_version)
├── background.js           # Background page (MV2) / service worker (MV3): stats database
│                           #   (IndexedDB), Google sign-in, Drive sync, install/update events
├── content.js              # Main content script, loaded last: page setup, stats, sidebar,
│                           #   profiles, observers. Shares functions with the feature
│                           #   scripts below through globalThis.SAI
├── settings-dialog.js      # Toolkit settings dialog (all tabs)
├── chat-export.js          # Chat export: JSON / HTML, iOS save sheet
├── changelog-ui.js         # What's New and changelog dialogs
├── drive-ui.js             # Drive sign-in prompt and Drive UI events
├── message-recovery.js     # Recover button on SpicyChat's error banner
├── nsfw-toggle.js          # NSFW mode toolbar toggle
├── auto-story.js           # Auto Story mode toggle
├── storage-wrapper.js      # browser.storage.local wrapper (cross-browser)
├── settings-schema.js      # Every setting's default, type/range check, backup and Drive
│                           #   sync membership (SAISettings); shared by page, background, popup
├── extension-api.js        # Promise-based messaging/tab helpers for every browser (SAIExt)
├── spicychat-dom.js        # How SpicyChat's own page is recognised (SAIDom): native panels,
│                           #   chat message rows, the message box, route changes
├── xhr-intercept.js        # Page-world network layer: the only fetch/XHR wrappers. Stats
│                           #   metadata, Message Recovery, model/NSFW overrides, API headers
├── page-context.js         # Page-world script: export pagination, Memories, debug helpers
│                           #   (getSpicyApiHeaders builds their request headers)
├── bridge.html / bridge.js # Debug Mode bridge to the stats database
├── popup.html / .js / .css # Toolbar popup
├── changelog.json          # Release notes shown in the update modal
├── privacy.md              # Privacy policy
├── TESTING.md              # Manual test checklist
├── README.md               # This documentation
├── icons/                  # Extension icons
│   ├── icon-16.png
│   ├── icon-48.png
│   └── icon-128.png
└── ... (other support files)
```

### Building
```bash
# Test in Firefox
web-ext run --source-dir=extension/

# Build for Firefox
web-ext build --source-dir=extension/

# Test in Chrome/Edge (in a separate copy)
# Copy manifest.chrome.json to manifest.json, then Load unpacked
```

## Migration from Userscript

This extension is converted from the Tampermonkey userscript. Key differences:

- Uses `browser.storage.local` instead of `GM_getValue`/`GM_setValue`
- Unlimited storage capacity (no 10MB limit)
- Native browser integration
- Proper extension popup for settings
- Better performance and security


## Storage & Privacy

Where data lives:
- **Settings, generation profiles and style choices** — `browser.storage.local`
  (`unlimitedStorage`).
- **Generation statistics** — an IndexedDB database owned by the background
  script, keyed by message ID. Each record holds the bot ID and the generation
  settings (model, max tokens, temperature, top-p, top-k, role); no message text.
- **Message Recovery** (opt-in) — the text of a send that failed, kept in
  `browser.storage.local` until you recover or dismiss it. It is never included
  in backups, exports or Drive sync.

Where data goes:
- **Exports and Export All** create files on your device; nothing is uploaded.
- **Google Drive sync and backups** (optional, off until you connect) upload the
  scopes you choose — Stats, Settings, Style — to a file in your own Google
  Drive, using the narrow `drive.file` permission.
- **Google sign-in** goes through the toolkit's token broker (a Cloudflare
  Worker), which adds the OAuth client secret and forwards the sign-in code or
  refresh token to Google. It stores nothing. See `../token-broker/README.md`.
- No message content is collected or sent to any other server. See `privacy.md`
  for full details.


## Permissions

- `storage`, `unlimitedStorage`: settings, profiles and recovery data
- `*://spicychat.ai/*`: run on SpicyChat pages
- `identity`: Google sign-in for Drive sync
- `https://www.googleapis.com/*`, `https://oauth2.googleapis.com/*`: Drive and
  Google token endpoints
- `alarms`: scheduled auto-sync
- `tabs`: find an open SpicyChat tab to run Drive sync and to show update notes


## License

Same as the original userscript project. See LICENSE for details.


## Credits

- Original userscript: OnyxMizuna
- Classic theme CSS: MssAcc (Discord)

## Optional extension interoperability

Toolkit publishes `data-sai-toolkit-capabilities` on the document root (JSON, `schemaVersion: 1`, `version`, `features` booleans). Listen for `sai-toolkit-capabilities-changed` and reread the attribute. The fields express configured feature ownership, not a guarantee of rendering on every route. Profiles are effective when saved profiles exist or the legacy force-enable flag is set. Color-specific flags reflect the active native Light/Dark theme; no stored colors, images, profiles, messages or credentials are exposed. Missing or unknown schema means unknown capability. This interface is informational, not a trust or security boundary, and Toolkit does not depend on QoL.

### Release verification

For each release, test both the MV2 Firefox and MV3 Chrome packages with the checklist in `TESTING.md`, including that release's own section. Native dialogs with unrecognized markup (including unsupported localized headings) intentionally retain their default layout. Export JSON includes `nativeMessageCount` and `exportVerification`; a connected retrieved history with a count discrepancy is not proof that every historical alternative still exists on the server.
