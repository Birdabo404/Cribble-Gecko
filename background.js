/* global isDomainTracked, createDeviceStateStore, createSyncQueue, createMessageDispatcher */
// Service workers (Chrome) need importScripts. Firefox MV3 uses an event page
// and loads the same files via background.scripts — calling importScripts
// there throws because it is not a worker global.
if (typeof importScripts === 'function') {
  importScripts('config/ai-tools.js', 'lib/device-state.js', 'lib/sync-queue.js', 'handlers/messages.js')
}

const DEFAULT_API_BASE_URL = 'https://cribble.dev'
// Period of the recurring sync alarm created in startTimers (chrome.alarms,
// since setInterval does not survive MV3 worker suspension).
const SYNC_INTERVAL_MS = 30 * 1000
// 5 min: reconcile is a safety net (link state is pushed via the dashboard
// handshake); polling every minute tripped the verify endpoint's rate limit.
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000

// Alarm names used by chrome.alarms API.
const ALARM_SYNC = 'cribble_sync'
const ALARM_RECONCILE = 'cribble_reconcile'

// Tab URL patterns for open dashboard pages. Pattern-filtered tabs.query
// works without the "tabs" permission because these origins are host
// permissions. Match patterns can't carry ports, so localhost matches any
// port here; the content script only acts on the exact :3000/:3001 origins.
const DASHBOARD_TAB_URL_PATTERNS = [
  'https://cribble.dev/*',
  'https://*.cribble.dev/*',
  'http://localhost/*'
]

function broadcastRuntime(payload) {
  // Reaches extension pages (popup). runtime.sendMessage is never delivered
  // to content scripts, so dashboard tabs need a targeted copy below.
  try {
    chrome.runtime.sendMessage(payload, () => void chrome.runtime.lastError)
  } catch {}

  // Query each origin pattern independently. The AMO package removes the
  // localhost host permission; on browsers that reject an unauthorized URL
  // filter, that one failed query must not suppress delivery to cribble.dev.
  const deliveredTabIds = new Set()
  for (const url of DASHBOARD_TAB_URL_PATTERNS) {
    try {
      chrome.tabs.query({ url }, (tabs) => {
        void chrome.runtime.lastError
        for (const tab of tabs || []) {
          if (typeof tab.id === 'number' && !deliveredTabIds.has(tab.id)) {
            deliveredTabIds.add(tab.id)
            chrome.tabs.sendMessage(tab.id, payload, () => void chrome.runtime.lastError)
          }
        }
      })
    } catch {}
  }
}

const deviceState = createDeviceStateStore({ defaultApiBaseUrl: DEFAULT_API_BASE_URL })

const syncQueue = createSyncQueue({
  deviceState,
  broadcast: broadcastRuntime,
  onQueueSizeChange(queueSize) {
    broadcastRuntime({ type: 'QUEUE_SIZE_CHANGED', queueSize })
  },
  onSyncSuccess(payload) {
    broadcastRuntime({ type: 'SYNC_COMPLETE', ...payload })
  }
})

const dispatcher = createMessageDispatcher({
  deviceState,
  syncQueue,
  broadcastRuntime
})

chrome.runtime.onMessage.addListener(dispatcher.onMessage)

async function startTimers(options) {
  // chrome.alarms survive MV3 background suspension (setInterval does not).
  // Alarm delivery can be delayed by either browser; opportunistic sync on
  // queueEvent still covers active-use gaps between scheduled 30s runs.
  //
  // Recreating an alarm resets its countdown, and this runs on every worker
  // wake (~every 30-60s under active use) — unconditional creation kept
  // pushing the 5-min reconcile alarm into the future so it never fired.
  // Only create an alarm when it doesn't already exist; onInstalled passes
  // force so a fresh install/update re-arms cleanly.
  const force = !!(options && options.force)
  try {
    if (force || !(await chrome.alarms.get(ALARM_SYNC))) {
      chrome.alarms.create(ALARM_SYNC, {
        delayInMinutes: SYNC_INTERVAL_MS / 60000,
        periodInMinutes: SYNC_INTERVAL_MS / 60000
      })
    }
    if (force || !(await chrome.alarms.get(ALARM_RECONCILE))) {
      chrome.alarms.create(ALARM_RECONCILE, {
        delayInMinutes: RECONCILE_INTERVAL_MS / 60000,
        periodInMinutes: RECONCILE_INTERVAL_MS / 60000
      })
    }
  } catch {}
}

// storage.session survives service-worker suspensions but is cleared when
// the browser exits — exactly the horizon the boot-reconcile gate needs (a
// fresh browser start should verify immediately). try/catch is defensive
// only; session storage failing must never block the reconcile itself.
async function noteReconcileAttempt() {
  try {
    await chrome.storage.session.set({ lastReconcileAt: Date.now() })
  } catch {}
}

async function reconcileOnBootIfDue() {
  // initializeExtension runs on every worker wake, so an unconditional
  // reconcile here hit /api/device/verify at ~10x the intended 5-min
  // cadence. Skip unless the last attempt (boot- or alarm-driven) is
  // missing or stale.
  try {
    const stored = await chrome.storage.session.get(['lastReconcileAt'])
    const lastReconcileAt = Number(stored.lastReconcileAt) || 0
    if (Date.now() - lastReconcileAt < RECONCILE_INTERVAL_MS) return
  } catch {}
  await noteReconcileAttempt()
  void dispatcher.reconcileRegistrationTimer()
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_SYNC) {
    void syncQueue.syncNow({ reason: 'interval' })
  } else if (alarm.name === ALARM_RECONCILE) {
    void noteReconcileAttempt()
    void dispatcher.reconcileRegistrationTimer()
  }
})

async function initializeExtension(options) {
  await deviceState.load()
  await syncQueue.load()
  void startTimers({ force: !!(options && options.forceTimers) })

  const snapshot = await dispatcher.getSnapshot()
  broadcastRuntime({
    type: 'REGISTRATION_CHANGED',
    deviceUuid: snapshot.deviceUuid,
    userId: snapshot.userId,
    isDeviceRegistered: snapshot.isRegistered,
    hasSyncToken: !!snapshot.hasSyncToken
  })

  void reconcileOnBootIfDue()
}

function maybeInjectTrackingScript(tabId, tabUrl) {
  try {
    const parsed = new URL(tabUrl)
    if (!isDomainTracked(parsed.hostname, parsed.pathname)) return

    chrome.scripting
      .executeScript({
        target: { tabId },
        // ai-tools.js first: content.js gates its 5s tick on the registry's
        // isDomainTracked. Re-running the registry IIFE is safe (function-
        // scoped consts, plain global assignment), and content.js keeps its
        // own singleton guard.
        files: ['config/ai-tools.js', 'content.js']
      })
      .catch((error) => {
        const message = (error && error.message) || ''
        if (!message.includes('Cannot access') && !message.includes('already')) {
          console.warn('[Cribble Extension] Script inject failed:', error)
        }
      })
  } catch {}
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // changeInfo.url also fires on SPA history navigations (x.com/home →
  // x.com/i/grok), where no load-completion event will ever come. The
  // content script's singleton guard makes double injection a no-op.
  if ((changeInfo.status === 'complete' || changeInfo.url) && tab && typeof tab.url === 'string') {
    maybeInjectTrackingScript(tabId, tab.url)
  }
})

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId)
    if (tab && typeof tab.url === 'string') {
      maybeInjectTrackingScript(activeInfo.tabId, tab.url)
    }
  } catch {}
})

// Firefox is less consistent than Chrome about tabs.onUpdated + changeInfo.url
// on history.pushState. webNavigation.onHistoryStateUpdated is the portable
// SPA hook for path-scoped tools (x.com/i/grok, github.com/copilot).
if (chrome.webNavigation && chrome.webNavigation.onHistoryStateUpdated) {
  chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (!details || details.frameId !== 0 || typeof details.url !== 'string') return
    maybeInjectTrackingScript(details.tabId, details.url)
  })
}

chrome.runtime.onInstalled.addListener(() => {
  // Fresh install/update: re-arm the alarms unconditionally (creating over
  // an existing name replaces it, so this is a clean clear+create).
  void initializeExtension({ forceTimers: true })
})

chrome.runtime.onStartup.addListener(() => {
  void initializeExtension()
})

void initializeExtension()
