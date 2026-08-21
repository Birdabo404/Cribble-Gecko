// Enhanced Cribble Extension - Content Script
/* global isDomainTracked */

// Keep every lexical declaration inside an IIFE. Firefox gives all content
// scripts from an extension one global scope per frame; evaluating this file
// twice with top-level `let` declarations would fail during script setup,
// before a singleton guard could run. The IIFE makes manifest injection and
// scripting.executeScript safely idempotent in both Gecko and Chromium.
;(function initCribbleContent() {
  if (globalThis.__cribbleContentLoaded) return
  globalThis.__cribbleContentLoaded = true

let lastActivityTime = Date.now()
// Tabs opened in the background (ctrl-click, window.open, prerender) start
// hidden; don't presume activity until the tab is actually visible —
// visibilitychange only fires on a change, so a true default would stick.
let isPageActive = !document.hidden
let activityCheckInterval
let visitStartTime = Date.now()
// Guard so only ONE visit event is recorded per visit window (reset on SPA
// path change) regardless of how many times trackVisit() is called
// (timeout + 5s tick + beforeunload + cleanup).
let visitRecorded = false
// SPA navigations swap the path without re-injecting this script; the 5s
// tick compares against this to restart the visit window on path change.
let currentPathname = window.location.pathname

const ACTIVITY_TIMEOUT = 30000
const ACTIVITY_CHECK_INTERVAL = 5000
const MIN_VISIT_DURATION = 2000

// config/ai-tools.js is injected ahead of this file (manifest js order and
// the background's executeScript files order). Fall back to the old
// track-everything behavior if the registry somehow failed to load — the
// background's sender-URL check remains the authoritative filter.
function isCurrentPathTracked() {
  return typeof isDomainTracked === 'function'
    ? isDomainTracked(window.location.hostname, window.location.pathname)
    : true
}

// After an extension reload/update this orphaned copy of the script keeps
// running, and its chrome.runtime calls then throw synchronously ("Extension
// context invalidated") — the async .catch alone can't stop the 5s tick from
// spamming the page console. On that throw, clear the interval so the orphan
// goes quiet; the freshly injected script (new context) takes over tracking.
function sendTrackingMessage(payload) {
  try {
    chrome.runtime.sendMessage(payload).catch(() => {})
  } catch {
    if (activityCheckInterval) {
      clearInterval(activityCheckInterval)
      activityCheckInterval = null
    }
  }
}

function trackActivity() {
  const now = Date.now()

  // SPA navigations swap the path under us without a re-injection. Restart
  // the visit window ONLY when the previous path was untracked, so an SPA
  // entry into a tracked path (e.g. huggingface.co/blog → /chat) records a
  // fresh visit. A tracked → tracked change (switching ChatGPT/Claude
  // conversations) must NOT mint a new visit — one visit per page-load
  // session.
  if (window.location.pathname !== currentPathname) {
    const wasTracked = typeof isDomainTracked === 'function'
      ? isDomainTracked(window.location.hostname, currentPathname)
      : true
    currentPathname = window.location.pathname
    if (!wasTracked) {
      visitRecorded = false
      visitStartTime = now
    }
  }

  if (!visitRecorded && now - visitStartTime >= MIN_VISIT_DURATION && isCurrentPathTracked()) {
    trackVisit()
  }

  if (!isPageActive) return
  // Untracked paths on broad-pattern hosts (e.g. huggingface.co outside
  // /chat and /spaces) would otherwise wake the service worker every 5s
  // just for the background to discard the event.
  if (!isCurrentPathTracked()) return

  const timeSinceLastActivity = now - lastActivityTime
  if (timeSinceLastActivity < ACTIVITY_TIMEOUT) {
    // No domain/pathname on the wire: the background attributes tracking
    // events to the sender tab's real URL only.
    sendTrackingMessage({
      type: 'TRACK_ACTIVE_TIME',
      duration: ACTIVITY_CHECK_INTERVAL
    })
  }
}

function resetActivityTimer() {
  lastActivityTime = Date.now()
  if (!isPageActive) {
    isPageActive = true
  }
}

function handleVisibilityChange() {
  if (document.hidden) {
    isPageActive = false
  } else {
    isPageActive = true
    resetActivityTimer()
  }
}

function trackVisit() {
  // Idempotency guard: only send one TRACK_VISIT per visit window (reset on
  // SPA path change). This prevents the setTimeout(trackVisit,
  // MIN_VISIT_DURATION) in initializeTracking AND the beforeunload listener
  // in cleanup from both firing (or the two beforeunload listeners that
  // previously existed from setupEventListeners + the module-level
  // window.addEventListener call).
  if (visitRecorded) return
  // Checked BEFORE visitRecorded is set: an untracked-path visit must not
  // burn the once-per-window guard, or a later SPA entry into a tracked
  // path could never record.
  if (!isCurrentPathTracked()) return
  const visitDuration = Date.now() - visitStartTime
  if (visitDuration < MIN_VISIT_DURATION) return
  // Background-opened / prerendered tabs must not book a visit sight-unseen.
  // Checked before visitRecorded is burned, so once the tab actually becomes
  // visible a later tick records the visit normally.
  if (document.hidden) return
  visitRecorded = true

  sendTrackingMessage({
    type: 'TRACK_VISIT',
    duration: visitDuration
  })
}

function setupEventListeners() {
  ;['mousedown', 'mousemove', 'keypress', 'scroll', 'touchstart', 'click'].forEach((eventName) => {
    document.addEventListener(eventName, resetActivityTimer, { passive: true })
  })

  document.addEventListener('visibilitychange', handleVisibilityChange)
  // Use cleanup() so the interval is also cleared on unload.
  // trackVisit() inside cleanup() is idempotent (visitRecorded guard),
  // so calling it here AND from the setTimeout in initializeTracking()
  // produces exactly one TRACK_VISIT message per session.
  window.addEventListener('beforeunload', cleanup)
  // Firefox can keep a content script attached after navigation (window
  // props cleared, interval still live). pagehide is the portable "this
  // document is going away" signal; trackVisit inside cleanup is idempotent.
  window.addEventListener('pagehide', cleanup)
  // cleanup() on beforeunload/pagehide cleared the activity interval, but a
  // bfcache (back/forward) restore revives the page without re-running this
  // script, leaving tracking dead — restart it.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && !activityCheckInterval) {
      lastActivityTime = Date.now()
      activityCheckInterval = setInterval(trackActivity, ACTIVITY_CHECK_INTERVAL)
    }
  })
  window.addEventListener('focus', () => {
    isPageActive = true
    resetActivityTimer()
  })
  window.addEventListener('blur', () => {
    isPageActive = false
  })
}

function safePostToWindow(payload) {
  try {
    window.postMessage(payload, window.location.origin)
  } catch {}
}

// Exact origins only — deliberately NOT *.cribble.dev, so an XSS on a random
// subdomain cannot drive the handshake. Keep in sync with the allowlists in
// handlers/messages.js and lib/device-state.js.
const DASHBOARD_ORIGINS = [
  'https://cribble.dev',
  'https://www.cribble.dev',
  'http://localhost:3000',
  'http://localhost:3001'
]

function isDashboardOrigin() {
  return DASHBOARD_ORIGINS.includes(window.location.origin)
}

function communicateWithDashboard() {
  if (!isDashboardOrigin()) return

  const runtimeMessageHandler = (message) => {
    if (!message || typeof message.type !== 'string') return

    if (message.type === 'SCORE_UPDATE') {
      safePostToWindow({
        type: 'CRIBBLE_POINTS_EARNED',
        points: message.data && typeof message.data.increment === 'number' ? message.data.increment : 0,
        domain: message.data && typeof message.data.domain === 'string' ? message.data.domain : 'unknown',
        newScore: message.data ? message.data.newScore : undefined,
        todayScore: message.data ? message.data.todayScore : undefined
      })
      return
    }

    if (message.type === 'REGISTRATION_CHANGED') {
      safePostToWindow({
        type: 'CRIBBLE_EXTENSION_DETECTED',
        uuid: typeof message.deviceUuid === 'string' ? message.deviceUuid : null,
        userId: typeof message.userId === 'number' ? message.userId : null,
        isRegistered: !!message.isDeviceRegistered,
        hasSyncToken: !!message.hasSyncToken
      })
    }
  }

  chrome.runtime.onMessage.addListener(runtimeMessageHandler)

  window.addEventListener('message', (event) => {
    // Only accept messages posted by this page's own window — not iframes
    // or opened windows that share the origin check via a crafted event.
    if (event.source !== window) return
    if (event.origin !== window.location.origin) return
    if (!event.data || typeof event.data.type !== 'string') return

    if (event.data.type === 'CRIBBLE_WEB_REQUEST_ID') {
      chrome.runtime
        .sendMessage({ type: 'GET_DEVICE_SNAPSHOT' })
        .then((response) => {
          if (!response || !response.success) {
            safePostToWindow({ type: 'CRIBBLE_EXTENSION_ERROR', error: 'Failed to get device snapshot' })
            return
          }

          safePostToWindow({
            type: 'CRIBBLE_EXTENSION_DETECTED',
            uuid: response.deviceUuid,
            userId: response.userId,
            isRegistered: response.isRegistered,
            hasSyncToken: !!response.hasSyncToken,
            queueSize: response.queueSize
          })
        })
        .catch(() => {
          safePostToWindow({
            type: 'CRIBBLE_EXTENSION_ERROR',
            error: 'Failed to get device snapshot'
          })
        })
      return
    }

    if (event.data.type === 'CRIBBLE_DEVICE_REGISTERED') {
      if (event.data.success && event.data.deviceUuid && event.data.userId) {
        chrome.runtime
          .sendMessage({
            type: 'SETUP_REGISTRATION_COMPLETE',
            deviceUuid: event.data.deviceUuid,
            userId: event.data.userId,
            ...(typeof event.data.syncToken === 'string' && event.data.syncToken
              ? { syncToken: event.data.syncToken }
              : {})
          })
          .then((response) => {
            if (!response || !response.success) {
              safePostToWindow({
                type: 'CRIBBLE_EXTENSION_ERROR',
                error: (response && response.error) || 'Registration mismatch'
              })
            }
          })
          .catch((error) => {
            safePostToWindow({
              type: 'CRIBBLE_EXTENSION_ERROR',
              error: error && error.message ? error.message : 'Registration setup failed'
            })
          })
      }
      return
    }

    if (event.data.type === 'CRIBBLE_WEB_FORCE_SYNC') {
      chrome.runtime
        .sendMessage({ type: 'FORCE_SYNC' })
        .then((response) => {
          if (response && response.success) {
            safePostToWindow({
              type: 'CRIBBLE_SYNC_COMPLETE',
              success: true,
              response
            })
          } else {
            safePostToWindow({
              type: 'CRIBBLE_EXTENSION_ERROR',
              error: (response && response.error) || 'Force sync failed'
            })
          }
        })
        .catch((error) => {
          safePostToWindow({
            type: 'CRIBBLE_EXTENSION_ERROR',
            error: (error && error.message) || 'Force sync failed'
          })
        })
    }
  })

  // Dev convenience: visiting the local dashboard repoints sync at localhost.
  // Restricted to the two exact localhost origins — cribble.dev is already
  // the stored default, and writing arbitrary origins here would bypass the
  // message-layer allowlist and redirect the sync token POST.
  if (window.location.origin === 'http://localhost:3000' || window.location.origin === 'http://localhost:3001') {
    try {
      chrome.storage.local.set({ apiBaseUrl: window.location.origin }).catch(() => {})
    } catch {}
  }
}

function initializeTracking() {
  setupEventListeners()
  activityCheckInterval = setInterval(trackActivity, ACTIVITY_CHECK_INTERVAL)
  setTimeout(trackVisit, MIN_VISIT_DURATION)
  communicateWithDashboard()
}

function cleanup() {
  if (activityCheckInterval) {
    clearInterval(activityCheckInterval)
    // Nulled (not just cleared) so the pageshow bfcache handler can tell
    // the interval is dead and restart it.
    activityCheckInterval = null
  }
  trackVisit()
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializeTracking)
} else {
  initializeTracking()
}
})()
