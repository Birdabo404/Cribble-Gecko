(function initMessageHandlers(globalScope) {
  const REGISTRATION_REFRESH_COOLDOWN_MS = 5000

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  // ── Sender validation ──────────────────────────────────────────────────
  // chrome.runtime.onMessage only receives messages from this extension,
  // but "this extension" includes content scripts injected into dozens of
  // third-party AI sites. Privileged operations must therefore be gated on
  // WHERE the message came from:
  //   - extension pages (popup): no sender.tab, URL under our own
  //     extension origin (chrome-extension:// or moz-extension://)
  //   - dashboard content script: tab on an exact allowlisted origin
  //   - any tracked-site content script: only tracking events, attributed
  //     to the sender tab's own URL (never a claimed domain)

  // Exact origins only — deliberately NOT *.cribble.dev, so an XSS on a
  // random subdomain cannot drive the handshake. Keep in sync with the
  // allowlists in lib/device-state.js and content.js.
  const DASHBOARD_ORIGINS = Object.freeze([
    'https://cribble.dev',
    'https://www.cribble.dev',
    'http://localhost:3000',
    'http://localhost:3001'
  ])

  function senderPageUrl(sender) {
    if (!sender) return null
    const raw =
      typeof sender.url === 'string' && sender.url
        ? sender.url
        : sender.tab && typeof sender.tab.url === 'string'
          ? sender.tab.url
          : ''
    if (!raw) return null
    try {
      return new URL(raw)
    } catch {
      return null
    }
  }

  function isExtensionSender(sender) {
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false
    if (typeof sender.url !== 'string' || !sender.url) return false
    // runtime.id is the add-on id on Gecko (cribble@cribble.dev), not the
    // UUID in moz-extension:// URLs. getURL('') is the portable origin.
    try {
      return sender.url.startsWith(chrome.runtime.getURL(''))
    } catch {
      return false
    }
  }

  function isContentScriptSender(sender) {
    return !!sender && sender.id === chrome.runtime.id && !!sender.tab
  }

  function isDashboardSender(sender) {
    if (!isContentScriptSender(sender)) return false
    const url = senderPageUrl(sender)
    return !!url && DASHBOARD_ORIGINS.includes(url.origin)
  }

  function createMessageDispatcher(options) {
    const deviceState = options.deviceState
    const syncQueue = options.syncQueue
    const broadcastRuntime = options.broadcastRuntime

    let lastReconcileAt = 0
    let lastReconcileResult = null
    let reconcileInFlight = null

    // Snapshots cross the extension/page boundary (content script relays them
    // to the dashboard), so they must never contain the sync token itself —
    // only whether one is present.
    function snapshotPayload(state) {
      return {
        deviceUuid: state.deviceUuid,
        userId: state.userId,
        isRegistered: state.isDeviceRegistered,
        hasSyncToken: !!state.syncToken,
        queueSize: syncQueue.queueSize()
      }
    }

    function notifyRegistrationChanged(state) {
      broadcastRuntime({
        type: 'REGISTRATION_CHANGED',
        deviceUuid: state.deviceUuid,
        userId: state.userId,
        isDeviceRegistered: state.isDeviceRegistered,
        hasSyncToken: !!state.syncToken
      })
    }

    async function getDeviceSnapshot() {
      const state = await deviceState.load()
      return {
        success: true,
        ...snapshotPayload(state)
      }
    }

    async function reconcileRegistration(reason, force) {
      const now = Date.now()
      if (reconcileInFlight) {
        if (!force) return reconcileInFlight
        // A forced reconcile (API host switch) must verify against the
        // CURRENT base URL, and the in-flight run may still be talking to
        // the previous host — so force never coalesces onto it. Chain a
        // fresh forced pass after it settles and surface that result.
        const rerun = () => reconcileRegistration(reason, true)
        return reconcileInFlight.then(rerun, rerun)
      }

      if (!force && now - lastReconcileAt < REGISTRATION_REFRESH_COOLDOWN_MS && lastReconcileResult) {
        return {
          success: true,
          debounced: true,
          reason,
          result: lastReconcileResult,
          cooldownMs: REGISTRATION_REFRESH_COOLDOWN_MS
        }
      }

      reconcileInFlight = (async () => {
        const result = await deviceState.reconcileFromServer()
        lastReconcileAt = Date.now()
        lastReconcileResult = result

        if (result.ok && result.changed) {
          notifyRegistrationChanged(result.state)
          if (result.state.isDeviceRegistered && syncQueue.queueSize() > 0) {
            await syncQueue.syncNow({ reason: 'post_reconcile' })
          }
        }

        return {
          success: !!result.ok,
          reason,
          verify: result,
          ...(result.ok ? snapshotPayload(result.state) : {})
        }
      })()

      try {
        return await reconcileInFlight
      } finally {
        reconcileInFlight = null
      }
    }

    function reply(sendResponse, payload) {
      try {
        sendResponse(payload)
      } catch {}
    }

    async function handle(message, sender) {
      if (!isObject(message) || typeof message.type !== 'string') {
        return { success: false, error: 'invalid_message' }
      }

      // Hard floor: nothing outside this extension may reach any handler.
      if (!sender || sender.id !== chrome.runtime.id) {
        return { success: false, error: 'sender_not_allowed' }
      }

      switch (message.type) {
        case 'TRACK_VISIT':
        case 'TRACK_ACTIVE_TIME': {
          // Tracking events may only come from content scripts and carry
          // only type + duration; attribution comes from the sender tab's
          // real URL. Honoring a sender-claimed domain would allow forged
          // score events for other tools and let arbitrary strings (stored
          // XSS payloads) become stat keys rendered in the popup.
          if (!isContentScriptSender(sender)) {
            return { success: false, error: 'sender_not_allowed' }
          }
          const url = senderPageUrl(sender)
          if (!url) {
            return { success: false, error: 'unknown_sender_url' }
          }
          if (!isDomainTracked(url.hostname, url.pathname)) {
            return { success: true, ignored: true, reason: 'domain_not_tracked' }
          }
          const duration = Number(message.duration || 0)
          if (message.type === 'TRACK_VISIT') {
            return syncQueue.queueEvent({
              type: 'visit',
              domain: url.hostname,
              duration,
              score: syncQueue.SCORE_RULES.VISIT
            })
          }
          return syncQueue.queueEvent({
            type: 'active_time',
            domain: url.hostname,
            duration,
            score: Math.round(duration * syncQueue.SCORE_RULES.ACTIVE_MS)
          })
        }

        case 'GET_DEVICE_SNAPSHOT':
          if (!isExtensionSender(sender) && !isDashboardSender(sender)) {
            return { success: false, error: 'sender_not_allowed' }
          }
          return getDeviceSnapshot()

        case 'RECONCILE_REGISTRATION':
          if (!isExtensionSender(sender) && !isDashboardSender(sender)) {
            return { success: false, error: 'sender_not_allowed' }
          }
          // force bypasses the reconcile cooldown — used by the popup's API
          // host switch, which must verify against the NEW host immediately.
          return reconcileRegistration('runtime_message', message.force === true)

        case 'FORCE_SYNC':
          if (!isExtensionSender(sender) && !isDashboardSender(sender)) {
            return { success: false, error: 'sender_not_allowed' }
          }
          return syncQueue.syncNow({ reason: 'force', force: true })

        case 'RESET_DEVICE_LINK': {
          // Unlink is popup-only; a content script must never be able to
          // grief the device link.
          if (!isExtensionSender(sender)) {
            return { success: false, error: 'sender_not_allowed' }
          }
          const state = await deviceState.unlink()
          notifyRegistrationChanged(state)
          return { success: true, ...snapshotPayload(state) }
        }

        case 'SETUP_REGISTRATION_COMPLETE': {
          // Link completion (which carries the sync token) may only arrive
          // from the dashboard's own content script or an extension page.
          if (!isDashboardSender(sender) && !isExtensionSender(sender)) {
            return { success: false, error: 'sender_not_allowed' }
          }
          if (typeof message.deviceUuid !== 'string' || !message.deviceUuid.trim()) {
            return { success: false, error: 'missing_device_uuid' }
          }
          if (typeof message.userId !== 'number') {
            return { success: false, error: 'missing_user_id' }
          }

          const local = await deviceState.load()
          if (message.deviceUuid !== local.deviceUuid) {
            return {
              success: false,
              error: 'device_uuid_mismatch',
              expectedDeviceUuid: local.deviceUuid,
              receivedDeviceUuid: message.deviceUuid
            }
          }

          // Account switch is a first-class flow, not an error. lastLinkedUserId
          // survives unlink/token loss, so "logout → sign in with another
          // account → relink" is detected even when the link was torn down in
          // between. Same-account relinks (token rotation, re-registration)
          // fall through untouched, which keeps relinking idempotent.
          const previousUserId =
            typeof local.lastLinkedUserId === 'number'
              ? local.lastLinkedUserId
              : typeof local.userId === 'number'
                ? local.userId
                : null
          const isAccountSwitch =
            typeof previousUserId === 'number' && previousUserId !== message.userId

          const incomingSyncToken =
            typeof message.syncToken === 'string' && message.syncToken.trim()
              ? message.syncToken.trim()
              : null

          if (isAccountSwitch) {
            // Old-account state must not leak into the new account: unsent
            // queued events would be attributed to the new user server-side
            // (attribution follows the device binding at flush time), and the
            // cached stats are the old account's XP/streak display.
            await syncQueue.clearQueue()
            await syncQueue.resetLocalStats()
          }

          const linked = await deviceState.link({
            deviceUuid: message.deviceUuid,
            userId: message.userId,
            // On switch with no fresh token, force-drop the old account's
            // token instead of keeping it (it can never be valid for the new
            // user); syncs stay paused until the dashboard issues a new one.
            syncToken: incomingSyncToken !== null ? incomingSyncToken : isAccountSwitch ? null : undefined
          })

          if (isAccountSwitch) {
            broadcastRuntime({
              type: 'ACCOUNT_SWITCHED',
              previousUserId,
              userId: message.userId
            })
          }

          notifyRegistrationChanged(linked)

          if (syncQueue.queueSize() > 0) {
            void syncQueue.syncNow({ reason: 'post_link' })
          }

          return { success: true, accountSwitched: isAccountSwitch, ...snapshotPayload(linked) }
        }

        // NOTE: the SET_API_BASE_URL message type was removed. Repointing the
        // API base (and therefore where the sync token is POSTed) via a
        // runtime message allowed token exfiltration. The base URL is only
        // set by the dashboard content script on the dashboard's own origin.

        default:
          return { success: false, error: 'unknown_message_type', type: message.type }
      }
    }

    function onMessage(message, sender, sendResponse) {
      void handle(message, sender)
        .then((payload) => reply(sendResponse, payload))
        .catch((error) => reply(sendResponse, { success: false, error: String(error) }))
      return true
    }

    return {
      onMessage,
      reconcileRegistrationTimer: () => reconcileRegistration('timer', false),
      getSnapshot: getDeviceSnapshot
    }
  }

  globalScope.createMessageDispatcher = createMessageDispatcher
})(self)
