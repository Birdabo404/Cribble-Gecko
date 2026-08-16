(function initDeviceState(globalScope) {
  const STORAGE_KEYS = [
    'deviceUuid',
    'userId',
    'isDeviceRegistered',
    'apiBaseUrl',
    'syncToken',
    'lastLinkedUserId'
  ]
  const DEFAULT_API_BASE_URL = 'https://cribble.dev'
  // The sync token is POSTed to whatever apiBaseUrl points at, so repointing
  // it is a token-exfiltration primitive. Exact origins only — keep in sync
  // with the allowlists in handlers/messages.js and content.js.
  const ALLOWED_API_BASE_URLS = Object.freeze([
    'https://cribble.dev',
    'https://www.cribble.dev',
    'http://localhost:3000',
    'http://localhost:3001'
  ])
  // Matches SYNC_TIMEOUT_MS in lib/sync-queue.js.
  const VERIFY_TIMEOUT_MS = 30 * 1000

  function trimTrailingSlash(value) {
    if (typeof value !== 'string') return ''
    return value.replace(/\/+$/, '')
  }

  function isAllowedApiBaseUrl(value) {
    return ALLOWED_API_BASE_URLS.includes(value)
  }

  function generateUuid() {
    // The device UUID gates event attribution server-side, so it must come
    // from a CSPRNG — Math.random() output is predictable. Also used by
    // lib/sync-queue.js (event/batch IDs) via the shared worker global —
    // background.js importScripts loads this file first.
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  // Explicit parser for /api/device/verify response payload.
  // The endpoint intentionally never returns account identity (userId); the
  // local userId is set during the dashboard link flow and kept as-is here.
  function parseVerifyResponse(payload) {
    if (!isObject(payload)) return null

    const isRegistered = payload.verified === true || payload.isActive === true

    let deviceUuid = null
    if (isObject(payload.device) && typeof payload.device.uuid === 'string') {
      const candidate = payload.device.uuid.trim()
      if (candidate) deviceUuid = candidate
    } else if (typeof payload.deviceUuid === 'string') {
      const candidate = payload.deviceUuid.trim()
      if (candidate) deviceUuid = candidate
    }

    return {
      isRegistered,
      deviceUuid,
      message: typeof payload.message === 'string' ? payload.message : null
    }
  }

  function createDeviceStateStore(options) {
    const defaultApiBaseUrl =
      options && typeof options.defaultApiBaseUrl === 'string'
        ? options.defaultApiBaseUrl
        : DEFAULT_API_BASE_URL

    const state = {
      deviceUuid: '',
      userId: null,
      isDeviceRegistered: false,
      apiBaseUrl: trimTrailingSlash(defaultApiBaseUrl),
      // Secret issued by the server at registration; sent as a header on every
      // sync POST. Never exposed to web pages (snapshots sent to the dashboard
      // only carry a hasSyncToken boolean).
      syncToken: '',
      // Identity of the account this device was MOST RECENTLY linked to.
      // Unlike userId, this survives unlink / token loss, so a later relink
      // can tell "same account again" (keep local data) from "different
      // account" (per-account state must be reset).
      lastLinkedUserId: null
    }

    let loaded = false
    let listenerAttached = false

    function snapshot() {
      return {
        deviceUuid: state.deviceUuid,
        userId: state.userId,
        isDeviceRegistered: state.isDeviceRegistered,
        apiBaseUrl: state.apiBaseUrl,
        syncToken: state.syncToken,
        lastLinkedUserId: state.lastLinkedUserId
      }
    }

    function applyPatch(values) {
      if (typeof values.deviceUuid === 'string' && values.deviceUuid.trim()) {
        state.deviceUuid = values.deviceUuid.trim()
      }

      if (typeof values.userId === 'number') {
        state.userId = values.userId
      } else if (values.userId === null) {
        state.userId = null
      }

      if (typeof values.isDeviceRegistered === 'boolean') {
        state.isDeviceRegistered = values.isDeviceRegistered
      }

      if (typeof values.apiBaseUrl === 'string' && values.apiBaseUrl.trim()) {
        const candidate = trimTrailingSlash(values.apiBaseUrl.trim())
        // Storage can be written by other extension contexts; never let a
        // non-allowlisted origin become the sync target.
        if (isAllowedApiBaseUrl(candidate)) {
          state.apiBaseUrl = candidate
        }
      }

      if (typeof values.syncToken === 'string') {
        state.syncToken = values.syncToken.trim()
      } else if (values.syncToken === null) {
        state.syncToken = ''
      }

      if (typeof values.lastLinkedUserId === 'number') {
        state.lastLinkedUserId = values.lastLinkedUserId
      } else if (values.lastLinkedUserId === null) {
        state.lastLinkedUserId = null
      }
    }

    function attachStorageListener() {
      if (listenerAttached) return
      listenerAttached = true

      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return

        const patch = {}
        for (const key of STORAGE_KEYS) {
          if (Object.prototype.hasOwnProperty.call(changes, key)) {
            patch[key] = changes[key].newValue
          }
        }

        applyPatch(patch)
      })
    }

    async function ensureLoaded() {
      if (loaded) return snapshot()
      return load()
    }

    async function load() {
      attachStorageListener()

      const stored = await chrome.storage.local.get(STORAGE_KEYS)
      applyPatch(stored)

      const toPersist = {}
      if (!state.deviceUuid) {
        state.deviceUuid = generateUuid()
        toPersist.deviceUuid = state.deviceUuid
      }
      if (!state.apiBaseUrl) {
        state.apiBaseUrl = trimTrailingSlash(defaultApiBaseUrl)
        toPersist.apiBaseUrl = state.apiBaseUrl
      }
      if (stored.userId === undefined) {
        toPersist.userId = state.userId
      }
      if (stored.isDeviceRegistered === undefined) {
        toPersist.isDeviceRegistered = state.isDeviceRegistered
      }
      // Migration: installs linked before lastLinkedUserId existed. Backfill
      // from the live userId so their first relink can still detect an
      // account change.
      if (stored.lastLinkedUserId === undefined && typeof state.userId === 'number') {
        state.lastLinkedUserId = state.userId
        toPersist.lastLinkedUserId = state.userId
      }

      if (Object.keys(toPersist).length > 0) {
        await chrome.storage.local.set(toPersist)
      }

      loaded = true
      return snapshot()
    }

    async function getFreshApiBaseUrl() {
      await ensureLoaded()
      const stored = await chrome.storage.local.get(['apiBaseUrl'])
      if (typeof stored.apiBaseUrl === 'string' && stored.apiBaseUrl.trim()) {
        const candidate = trimTrailingSlash(stored.apiBaseUrl.trim())
        if (isAllowedApiBaseUrl(candidate)) {
          state.apiBaseUrl = candidate
        }
      }
      return state.apiBaseUrl
    }

    async function link(params) {
      await ensureLoaded()

      if (params && typeof params.deviceUuid === 'string' && params.deviceUuid.trim()) {
        state.deviceUuid = params.deviceUuid.trim()
      }
      state.userId = params && typeof params.userId === 'number' ? params.userId : null
      if (params && typeof params.syncToken === 'string' && params.syncToken.trim()) {
        state.syncToken = params.syncToken.trim()
      } else if (params && params.syncToken === null) {
        // Explicit clear: on an account switch with no fresh token, the old
        // account's token must never be carried over to the new identity.
        state.syncToken = ''
      }
      state.isDeviceRegistered = true
      if (typeof state.userId === 'number') {
        state.lastLinkedUserId = state.userId
      }

      await chrome.storage.local.set({
        deviceUuid: state.deviceUuid,
        userId: state.userId,
        isDeviceRegistered: true,
        syncToken: state.syncToken,
        lastLinkedUserId: state.lastLinkedUserId
      })

      return snapshot()
    }

    async function unlink() {
      await ensureLoaded()

      state.userId = null
      state.isDeviceRegistered = false
      state.syncToken = ''

      await chrome.storage.local.set({
        userId: null,
        isDeviceRegistered: false,
        syncToken: ''
      })

      return snapshot()
    }

    // Drops only the sync token (registration state stays). Used when the
    // server rejects the token (rotated away or revoked): snapshots then
    // report hasSyncToken=false, which is the signal the dashboard handshake
    // needs to re-register and issue a fresh token. Keeping a dead token
    // would deadlock — the dashboard would consider the link healthy and
    // never rotate a new token to us.
    // options.ifMatches: only clear when the stored token still equals the
    // token that was rejected. A relink can land while a sync built with the
    // OLD token is in flight; its trailing 401 must not wipe the fresh token.
    async function clearSyncToken(options) {
      await ensureLoaded()

      if (!state.syncToken) return { cleared: false, state: snapshot() }
      if (
        options &&
        typeof options.ifMatches === 'string' &&
        options.ifMatches !== state.syncToken
      ) {
        return { cleared: false, state: snapshot() }
      }
      state.syncToken = ''
      await chrome.storage.local.set({ syncToken: '' })

      return { cleared: true, state: snapshot() }
    }

    async function reconcileFromServer() {
      await ensureLoaded()

      if (!state.deviceUuid) {
        return { ok: false, error: 'missing_device_uuid', state: snapshot() }
      }

      const apiBaseUrl = await getFreshApiBaseUrl()
      const verifyUrl = `${apiBaseUrl}/api/device/verify?deviceUuid=${encodeURIComponent(state.deviceUuid)}`

      // Captured just before the network round-trip: a link() can land while
      // the verify fetch is in flight, and a stale not-registered verdict
      // must not wipe the fresh token (checked below before any write).
      const preFetch = snapshot()

      let response
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS)
        response = await fetch(verifyUrl, {
          method: 'GET',
          credentials: 'include',
          signal: controller.signal
        })
        clearTimeout(timeout)
      } catch (error) {
        return {
          ok: false,
          error: 'verify_fetch_failed',
          details: String(error),
          state: snapshot()
        }
      }

      let payload = null
      try {
        payload = await response.json()
      } catch {
        return { ok: false, error: 'invalid_verify_json', status: response.status, state: snapshot() }
      }

      if (!response.ok) {
        return {
          ok: false,
          error: 'verify_http_error',
          status: response.status,
          payload,
          state: snapshot()
        }
      }

      // A 200 without an explicit success:true is a server that conflated an
      // internal failure with a "not registered" answer (e.g. a DB error
      // rendered as verified:false). Accepting that as authoritative would
      // self-unlink a healthy device — legitimate verify responses always
      // carry success:true, so anything else is inconclusive and must leave
      // local state untouched.
      if (!payload || payload.success !== true) {
        return {
          ok: false,
          error: 'verify_unsuccessful',
          status: response.status,
          payload,
          state: snapshot()
        }
      }

      const parsed = parseVerifyResponse(payload)
      if (!parsed) {
        return { ok: false, error: 'invalid_verify_payload', payload, state: snapshot() }
      }

      if (parsed.deviceUuid && parsed.deviceUuid !== state.deviceUuid) {
        return {
          ok: false,
          error: 'device_uuid_mismatch',
          expectedDeviceUuid: state.deviceUuid,
          receivedDeviceUuid: parsed.deviceUuid,
          payload,
          state: snapshot()
        }
      }

      // Bail if a concurrent link()/unlink()/token change landed while the
      // fetch was in flight — this verdict describes the pre-fetch state and
      // applying it could wipe the fresh token/identity.
      if (
        state.syncToken !== preFetch.syncToken ||
        state.isDeviceRegistered !== preFetch.isDeviceRegistered ||
        state.userId !== preFetch.userId
      ) {
        return { ok: false, error: 'state_changed_during_verify', state: snapshot() }
      }

      const before = snapshot()

      if (parsed.deviceUuid) {
        state.deviceUuid = parsed.deviceUuid
      }
      state.isDeviceRegistered = parsed.isRegistered
      // The verify endpoint never returns userId; keep the locally stored
      // identity from the link flow while registered, clear it otherwise.
      if (!parsed.isRegistered) {
        state.userId = null
        state.syncToken = ''
      }

      await chrome.storage.local.set({
        deviceUuid: state.deviceUuid,
        userId: state.userId,
        isDeviceRegistered: state.isDeviceRegistered,
        syncToken: state.syncToken
      })

      const after = snapshot()
      const changed =
        before.deviceUuid !== after.deviceUuid ||
        before.userId !== after.userId ||
        before.isDeviceRegistered !== after.isDeviceRegistered

      return {
        ok: true,
        changed,
        parsed,
        state: after
      }
    }

    return {
      load,
      link,
      unlink,
      clearSyncToken,
      reconcileFromServer,
      getFreshApiBaseUrl
    }
  }

  globalScope.generateUuid = generateUuid
  globalScope.createDeviceStateStore = createDeviceStateStore
})(self)
