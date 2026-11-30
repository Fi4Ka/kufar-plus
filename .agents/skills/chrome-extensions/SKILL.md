---
name: chrome-extensions
description: >
  Build and publish Chrome Extensions using Manifest V3 best practices. Use this skill
  whenever the user asks to create, modify, debug, or understand Chrome browser extensions,
  add-ons, or anything involving the Chrome Extensions API.
---

# Chrome Extensions (Manifest V3)

Build production-quality Chrome/Chromium extensions using Manifest V3 best practices.

## Mandatory Rules

1. **Icons:** Only reference icon files that actually exist (`16`, `32`, `48`, `128`), each at its exact pixel dimensions. Never reference missing files.
2. **Action / Side Panel:** `chrome.action.onClicked` only fires when `default_popup` is NOT defined. For side panels, either open via `chrome.sidePanel.open({ windowId: tab.windowId })` or `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`.
3. **CSP & Sandboxing:** Extension CSP blocks `eval()`, `new Function()`, and inline `<script>`. Use `"sandbox"` pages, `Blob` URLs, or `srcdoc` iframes if dynamic HTML/JS evaluation is ever required; in normal extension UIs, use `.textContent` and DOM APIs (never `innerHTML` with untrusted strings).
4. **Permissions & `tab.url`:** `tab.url` is `undefined` without `tabs` or `activeTab` (for the active tab on action click). Request minimal permissions (`storage`, `activeTab`, `scripting`, `contextMenus`) and narrow `host_permissions`.
5. **Async/Await & `onMessage`:** Prefer `async`/`await` for `chrome.*` promises. In `chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => { ... })`, validate `sender.id === chrome.runtime.id` (and origin if needed) and `return true` only when `sendResponse` is called asynchronously.
6. **Content Scripts & Main Thread:** Keep `document_start` scripts minimal and dependency-free. Batch heavy DOM updates (`requestAnimationFrame`), use `O(1)` `Set`/`Map` lookups, and debounce `MutationObserver` callbacks. Avoid brittle hashed CSS class names.
7. **Ephemeral Service Workers:** MV3 service workers terminate after ~30s of inactivity. Never keep critical state only in module variables — persist in `chrome.storage.local` / `chrome.storage.sync` / `IndexedDB` and use `chrome.alarms` instead of long `setTimeout`/`setInterval`.
8. **Cross-Context Messaging (`MAIN` <-> `ISOLATED`):** When bridging `world: "MAIN"` and `ISOLATED` content scripts via `window.postMessage`, always verify `event.source === window` and exact `event.origin === window.location.origin` (never trust `event.source === null` or empty `origin`).
9. **Context Menus:** Recreate menus idempotently on `chrome.runtime.onInstalled` (`removeAll` + `create` with `documentUrlPatterns`), check `chrome.runtime.lastError`, and provide user feedback (toast/badge) after menu action.
10. **Storage Quotas:** `chrome.storage.sync` enforces `8,192` UTF-8 bytes per item (`key + JSON.stringify(value)`) and `102,400` bytes total. Always account for UTF-8 byte lengths, clean up stale chunk keys, and fall back gracefully to `chrome.storage.local` on quota errors.

## Pre-Release Checklist

- Validate `manifest.json` (`manifest_version: 3`, matching version, all referenced scripts/icons/resources exist).
- Verify no unused permissions or overly broad host permissions (`<all_urls>`).
- Test both fresh install and update (`onInstalled` migration) paths, plus offline/quota-exceeded fallbacks.
- Confirm zero `eval`, zero `innerHTML` with external data, and zero unhandled promise rejections in the service worker.
