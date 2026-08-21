# Cribble-Gecko

Firefox / Gecko (MV3, `strict_min_version` 140) port of the Cribble AI usage
tracker. Tracks time on AI tools (ChatGPT, Claude, Cursor, Gemini, etc.),
batches events locally, and syncs them to the Cribble dashboard. Plain JS, no
build step — load the folder as a temporary add-on via `about:debugging`.

This tree is a sibling of `cribble-extension` (the Chromium listing). Keep
behaviour aligned; engine-specific differences live in the manifest and a
few load-path / sender-check branches.

## Files

| File                   | Role |
|------------------------|------|
| `manifest.json`        | MV3 manifest (v2.6.1). Host + content-script matchlist for AI domains; path-scoped for `x.com/i/grok` and `github.com/copilot`. Dual `background` key (Chrome 121+ `service_worker` + Firefox `scripts`). Gecko id `cribble@cribble.dev`; minimum Firefox 140 desktop / 142 Android for built-in data consent. Permissions: `storage`, `scripting`, `alarms`, `webNavigation` (no `tabs` — tab URLs are visible via host permissions where needed). |
| `background.js`        | Background script. Wires the modules below (`importScripts` in a service worker; `background.scripts` on Firefox event pages), owns `chrome.alarms` scheduling (30s sync, 5min reconcile), programmatic content-script injection (SPA via `tabs.onUpdated` + `webNavigation.onHistoryStateUpdated`), and push delivery to open dashboard tabs via `tabs.sendMessage` (runtime broadcasts never reach content scripts). |
| `config/ai-tools.js`   | `AI_TOOLS` registry + `resolveTool()` / `isDomainTracked()` (subdomain walk, per-domain path prefixes). |
| `lib/device-state.js`  | Device UUID, registration state, `apiBaseUrl` (exact-origin allowlist), sync token storage, server reconcile (`/api/device/verify`). |
| `lib/sync-queue.js`    | Event queue + batched POST to `/api/extension/sync`, authenticated with the `X-Cribble-Device-Token` header. Failure retry via a one-shot `chrome.alarms` alarm, backoff clamped between a 30s floor (Chrome's alarm minimum) and a 60s cap. |
| `handlers/messages.js` | Runtime message dispatcher with per-type sender validation (extension pages vs. content scripts vs. dashboard origins). |
| `content.js`           | Injected into AI pages (manifest + `chrome.scripting`). Reports visits/active time; on dashboard origins, relays the registration handshake via `window.postMessage`. |
| `popup.html/js/css`    | Toolbar popup: onboarding wizard → live stats dashboard. Pure UI; talks to `background.js` with runtime messages. |
| `vendor/paper-shaders.js` | Committed bundle: the LiquidMetal subset of [`@paper-design/shaders`](https://github.com/paper-design/shaders) (Apache-2.0) — powers the first-run boot intro. Regenerate with `vendor-build/build.sh`; never edit by hand. |
| `vendor-build/`        | Dev-only toolbox (not shipped): rebuilds the vendor bundle, precomputes `icons/hive-liquid-mask.png` (the shader's edge-gradient texture, so the popup skips the Poisson solve), and drives headless-Brave screenshot runs of the preview harness. |

## Tracking policy

Only **usage surfaces** are registered — hosts where the user actually
operates an AI tool in the browser (types a prompt, generates media, runs an
agent): `chatgpt.com`, `claude.ai`, `chat.mistral.ai`, `cursor.com/agents`,
`app.runwayml.com`, … Corporate/marketing sites (`openai.com`,
`anthropic.com`, `mistral.ai`, …) are deliberately **not** tracked; visiting
a vendor homepage is not AI usage. On multi-use domains, tracking is limited
by path prefix (`x.com/i/grok`, `github.com/copilot`, `cursor.com/agents`,
`huggingface.co/chat|/spaces`, `elevenlabs.io/app`). For some of those the
manifest matchlist is deliberately broader than the registry (e.g. all of
`cursor.com`): the content script may inject, but `isDomainTracked()` gates
every event by the sender tab's current path, which keeps SPA navigations
counted correctly.

The server mirrors this registry in `Cribble/src/lib/aiDomains.ts` (+ display
names in `Cribble/src/lib/toolNames.ts`) and rejects events for anything
else at ingestion — keep all three in sync when adding a tool.

Each module is an IIFE attaching factories to the global scope (`self`), so
`background.js` can compose them without a bundler and `popup.html` can reuse
`config/ai-tools.js` directly.

## Popup UX: intro + privacy transparency

- **Boot intro** — on the true first open (no resumed wizard screen), the
  popup plays a ~2.4s liquid-metal render of the hive mark (WebGL, vendored
  Paper Shaders runtime; preset `colorTint #ff4400 · repetition 1.92 ·
  shiftRed −0.38 · shiftBlue −0.1 · contour 0.12 · angle 90 · speed 0.52`).
  Click skips it; `prefers-reduced-motion`, missing WebGL, or a texture
  failure suppress it entirely — it can never block boot. The mask texture
  (`icons/hive-liquid-mask.png`, R = Poisson edge gradient, G = alpha) is
  precomputed by `vendor-build/gen-mask.js` from `icons/hive-mark.svg`.
- **Privacy screen = "watch the wire"** — wizard step 2 doubles as a
  permanent inspector (reachable from the live screen via *"What leaves this
  device"*). A canvas scene models the actual pipeline: prompt scribbles
  shatter against the extension membrane while only domain+seconds packets
  cross (5s activity ticks, 40-pt visits, 30s sync batches — the real
  mechanics from `content.js`/`lib/sync-queue.js`). Below it, a payload
  inspector types out a literal sync event — `type, domain, duration, score,
  timestamp, id` are the *entire* event object built by `queueEvent()`; if
  that shape ever changes, update the inspector copy in `popup.js` too.

## Sync + auth model

- The device generates a UUID locally. Linking happens on the dashboard: the
  page posts `CRIBBLE_DEVICE_REGISTERED` (with `deviceUuid`, `userId`, and a
  secret `syncToken`) to the content script, which forwards
  `SETUP_REGISTRATION_COMPLETE` to the background worker.
- The `syncToken` is stored in `chrome.storage.local` and sent as
  `X-Cribble-Device-Token` on every sync POST. It is never exposed to web
  pages — snapshots relayed to the dashboard only carry a `hasSyncToken`
  boolean.
- A 401 on sync drops the token (only if it still matches the one that
  failed, so an in-flight batch can't wipe a freshly relinked token); the
  popup then shows "Relink needed" until the dashboard handshake issues a
  fresh one.
- **Account switch is a first-class flow**: the background remembers the last
  linked account (`lastLinkedUserId`, survives unlink/token loss). When a
  link completes for a *different* `userId`, it drops the old account's
  unsent event queue, resets the locally cached stats (XP/streak/tools), and
  broadcasts `ACCOUNT_SWITCHED` — so relinking under a new account starts
  clean instead of leaking the previous account's data. Same-account relinks
  keep queue and stats (idempotent).
- Dashboard-privileged messages (`GET_DEVICE_SNAPSHOT`, `FORCE_SYNC`,
  registration) are only accepted from exact origins: `https://cribble.dev`,
  `https://www.cribble.dev`, `http://localhost:3000`, `http://localhost:3001`.
  The same allowlist gates `apiBaseUrl`, so the token can only ever be POSTed
  to those origins.

## Popup ↔ background messages

| Type                          | Purpose |
|-------------------------------|---------|
| `GET_DEVICE_SNAPSHOT`         | `{ deviceUuid, userId, isRegistered, hasSyncToken, queueSize }` |
| `RECONCILE_REGISTRATION`      | Re-verify registration against the server; `force: true` (sent after an API-host switch) bypasses the 5s cooldown and never reuses an in-flight verify |
| `FORCE_SYNC`                  | Flush the event queue now |
| `RESET_DEVICE_LINK`           | Unlink device (clears userId, registration, token) |
| `SCORE_UPDATE` / `REALTIME_UPDATE` / `QUEUE_SIZE_CHANGED` / `SYNC_COMPLETE` / `RELINK_REQUIRED` / `REGISTRATION_CHANGED` / `ACCOUNT_SWITCHED` | Pushed bg → popup |

## Packaging for AMO (addons.mozilla.org)

```bash
node scripts/package-store.mjs
# → dist/cribble-gecko-v<version>-amo.zip
```

The script reads the version from `manifest.json`, stages only the runtime
files (manifest, `background.js`, `content.js`, popup files, `config/`,
`lib/`, `handlers/`, `fonts/`, `icons/`, `vendor/`), and strips the dev-only
`http://localhost/*` pattern from `host_permissions` and
`content_scripts[].matches` in the packaged copy — the working
`manifest.json` on disk is never modified. It also removes the Chrome-only
`background.service_worker` entry so AMO receives a Firefox-native manifest
without an ignored-key warning. Dev-only artifacts
(`preview-handshake.html`, `.preview-shots/`, `vendor-build/`, `scripts/`,
`README.md`, dotfiles, the SVG icon sources) are excluded, and the script
fails if `localhost` survives anywhere in the packaged manifest.

### Submission checklist

- **Visibility**: Unlisted during the invite beta (flip to Public later).
- **Privacy policy URL**: `https://cribble.dev/privacy`.
- **Single-purpose description**: the extension does one thing — measures
  time spent on AI tools and syncs it to the user's Cribble dashboard.
- **Screenshots**: 1–5 images at 1280×800 (AMO also accepts 2400×1800).
- **Data collection**: `authenticationInfo` + `browsingActivity` +
  `personallyIdentifyingInfo` + `websiteActivity`. The extension transmits a
  sync token, device/account identifiers, tool domains, and active-time
  duration — never prompts, replies, files, or page content. New AMO listings
  must declare transmitted data; Firefox 140+ desktop / 142+ Android shows the
  built-in consent prompt.
- **Permission justifications**: the many AI-site host permissions exist
  because the extension measures time spent on those AI tools; the content
  script only reports an activity signal (event type + duration), which the
  background attributes to the sender tab's domain — never page content.
  `storage` holds the device state and event queue, `scripting` injects the
  tracker on SPA navigations, `alarms` schedules sync/retry,
  `webNavigation` sees history.pushState so path-scoped tools still inject.

## Local dev

Load unpacked in Firefox: `about:debugging#/runtime/this-firefox` →
**Load Temporary Add-on** → pick `manifest.json`. Temporary add-ons are
cleared when Firefox restarts.

The manifest matches `http://localhost/*` (host permission + content script;
match patterns can't carry ports, so this covers any port — the extension
still only ever *acts* on the exact `:3000`/`:3001` origins). Visit the local
dashboard at `http://localhost:3000` or `http://localhost:3001`; its content
script repoints `apiBaseUrl` at that exact origin, then the normal dashboard
handshake links the device. Visit the production dashboard to link against
production again.

`apiBaseUrl` is validated against the exact-origin allowlist in
`lib/device-state.js`, so arbitrary origins can never become the sync target.
The AMO packaging command strips the localhost manifest permissions
automatically; no source edit is needed before release.
