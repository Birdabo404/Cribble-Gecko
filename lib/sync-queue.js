/* global generateUuid */
(function initSyncQueue(globalScope) {
  // Local optimistic display only — authoritative scoring happens server-side
  // (see Cribble/src/lib/scoring.ts SCORE_POLICY: 1 pt / 1000ms active,
  // 40 pts / visit, plus session multipliers this client-side preview omits).
  const SCORE_RULES = {
    ACTIVE_MS: 0.001,
    VISIT: 40
  }

  const BATCH_INTERVAL_MS = 30 * 1000
  const MAX_BATCH_SIZE = 100
  // Single cap for BOTH the in-memory queue and the persisted copy — a lower
  // persisted cap would silently truncate the backlog across a worker restart.
  const MAX_QUEUE_EVENTS = 1000
  // Single 24h cutoff for stale events — applied when loading the persisted
  // queue and on the pre-queue/pre-sync sweeps.
  const MAX_EVENT_AGE_HOURS = 24
  const SYNC_TIMEOUT_MS = 30 * 1000
  // Per-day stats maps are rewritten wholesale on every event; entries older
  // than this are pruned so the maps can't grow unbounded.
  const STATS_RETENTION_DAYS = 90
  const DEVICE_TOKEN_HEADER = 'X-Cribble-Device-Token'

  function sendRuntimeMessage(payload) {
    try {
      const maybePromise = chrome.runtime.sendMessage(payload)
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {})
      }
    } catch {}
  }

  function createSyncQueue(options) {
    const deviceState = options.deviceState
    // Prefer the caller's broadcaster: SCORE_UPDATE must also reach dashboard
    // tabs (via tabs.sendMessage), which plain runtime.sendMessage cannot do.
    const broadcast =
      typeof options.broadcast === 'function' ? options.broadcast : sendRuntimeMessage

    let eventQueue = []
    let lastSyncAttempt = 0
    let consecutiveFailures = 0
    // Coalesces concurrent syncNow callers (interval alarm, FORCE_SYNC,
    // opportunistic queueEvent): overlapping runs would build batches from
    // the same queue snapshot and double-POST every event.
    let syncInFlight = null
    // Serializes updateStats calls. Each call is an awaited read-modify-write
    // against chrome.storage.local; overlapping events (visit + active tick,
    // multiple tabs) could otherwise read the same totals and drop increments.
    let statsWriteChain = Promise.resolve()

    function queueSize() {
      return eventQueue.length
    }

    function notifyQueueSize() {
      if (typeof options.onQueueSizeChange === 'function') {
        options.onQueueSizeChange(eventQueue.length)
      }
    }

    async function loadFromStorage() {
      try {
        const stored = await chrome.storage.local.get(['eventQueue'])
        if (Array.isArray(stored.eventQueue)) {
          const cutoff = Date.now() - MAX_EVENT_AGE_HOURS * 60 * 60 * 1000
          eventQueue = stored.eventQueue.filter((event) => event && event.timestamp > cutoff)
        }
      } catch {
        eventQueue = []
      }
      notifyQueueSize()
      return queueSize()
    }

    // Memoized: every caller converges on the single storage read. Mutators
    // (queueEvent/performSync/clearQueue) must await this before touching
    // eventQueue — a mutator racing ahead of the initial read would save()
    // the pre-load empty queue over the persisted backlog and drop it.
    let loadPromise = null
    function load() {
      if (!loadPromise) loadPromise = loadFromStorage()
      return loadPromise
    }

    async function save() {
      const queueToSave = eventQueue.slice(-MAX_QUEUE_EVENTS)
      await chrome.storage.local.set({ eventQueue: queueToSave })
    }

    async function cleanOldEvents() {
      const cutoff = Date.now() - MAX_EVENT_AGE_HOURS * 60 * 60 * 1000
      const before = eventQueue.length
      eventQueue = eventQueue.filter((event) => event && event.timestamp > cutoff)
      if (eventQueue.length !== before) {
        await save()
        notifyQueueSize()
      }
    }

    // Account-switch reset: unsent events queued under the previous account
    // are dropped, not carried over. The server attributes ingested events to
    // whichever user the DEVICE is bound to at flush time, so flushing them
    // after a rebind would credit the old account's activity to the new one.
    async function clearQueue() {
      // Never mutate before the initial storage read (see load()).
      await load()
      const dropped = eventQueue.length
      eventQueue = []
      await save()
      notifyQueueSize()
      return dropped
    }

    // Wipes the locally cached per-account display stats (XP, streak, daily
    // tool totals). Chained on statsWriteChain so an in-flight updateStats
    // read-modify-write cannot resurrect the old account's totals.
    function resetLocalStats() {
      const next = statsWriteChain.then(async () => {
        await chrome.storage.local.remove([
          'userStats',
          'dailyStats',
          'activeTimeTracking',
          // timeTracking + lastActive are legacy keys no longer written
          // anywhere; removing them here sheds them from upgraded installs.
          'timeTracking',
          'lastActive',
          'lastSyncedAt'
        ])

        broadcast({
          type: 'REALTIME_UPDATE',
          data: {
            todayActiveTime: 0,
            todayScore: 0,
            totalScore: 0
          }
        })
      })
      statsWriteChain = next.catch(() => {})
      return next
    }

    function enqueueStatsUpdate(event) {
      const next = statsWriteChain.then(() => updateStats(event))
      // Keep the chain usable after a failure; the caller still observes
      // this update's own rejection through `next`.
      statsWriteChain = next.catch(() => {})
      return next
    }

    async function updateStats(event) {
      const today = new Date().toISOString().split('T')[0]
      const keys = ['userStats', 'dailyStats', 'activeTimeTracking']
      const stored = await chrome.storage.local.get(keys)
      const userStats = stored.userStats || {}
      const dailyStats = stored.dailyStats || {}
      const activeTimeTracking = stored.activeTimeTracking || {}

      if (!dailyStats[today]) dailyStats[today] = {}
      if (!activeTimeTracking[today]) activeTimeTracking[today] = {}
      if (!userStats.dailyScores) userStats.dailyScores = {}
      if (!userStats.dailyScores[today]) userStats.dailyScores[today] = { total: 0 }

      const scoreToAdd = Number(event.score || 0)
      userStats.totalScore = Number(userStats.totalScore || 0) + scoreToAdd
      userStats.dailyScores[today].total = Number(userStats.dailyScores[today].total || 0) + scoreToAdd
      userStats.totalVisits = Number(userStats.totalVisits || 0)

      if (event.type === 'visit') {
        dailyStats[today][event.domain] = Number(dailyStats[today][event.domain] || 0) + 1
        userStats.totalVisits += 1
      }

      if (event.type === 'active_time' && typeof event.duration === 'number') {
        activeTimeTracking[today][event.domain] = Number(activeTimeTracking[today][event.domain] || 0) + event.duration
      }

      // Keys are UTC "YYYY-MM-DD", so a lexicographic compare against the
      // cutoff key is a correct date compare.
      const cutoffDay = new Date(Date.now() - STATS_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
      for (const dayMap of [dailyStats, activeTimeTracking, userStats.dailyScores]) {
        for (const key of Object.keys(dayMap)) {
          if (key < cutoffDay) delete dayMap[key]
        }
      }

      await chrome.storage.local.set({
        userStats,
        dailyStats,
        activeTimeTracking
      })

      broadcast({
        type: 'SCORE_UPDATE',
        data: {
          increment: scoreToAdd,
          domain: event.domain,
          newScore: userStats.totalScore,
          todayScore: userStats.dailyScores[today].total
        }
      })

      const todayActiveTime = Object.values(activeTimeTracking[today] || {}).reduce((sum, value) => sum + Number(value || 0), 0)

      broadcast({
        type: 'REALTIME_UPDATE',
        data: {
          todayActiveTime,
          todayScore: userStats.dailyScores[today].total,
          totalScore: userStats.totalScore
        }
      })
    }

    // The local score is a base-rate preview (SCORE_RULES omits the server's
    // session multipliers and daily caps), so it drifts. Every successful
    // sync snaps the displayed totals back to the server-authoritative
    // values carried in the sync response.
    async function applyServerScore(serverScore) {
      const today = new Date().toISOString().split('T')[0]
      const stored = await chrome.storage.local.get(['userStats', 'activeTimeTracking'])
      const userStats = stored.userStats || {}
      const activeTimeTracking = stored.activeTimeTracking || {}

      if (!userStats.dailyScores) userStats.dailyScores = {}
      userStats.totalScore = serverScore.totalScore
      userStats.dailyScores[today] = { total: serverScore.todayScore }

      await chrome.storage.local.set({ userStats })

      const todayActiveTime = Object.values(activeTimeTracking[today] || {}).reduce((sum, value) => sum + Number(value || 0), 0)

      broadcast({
        type: 'REALTIME_UPDATE',
        data: {
          todayActiveTime,
          todayScore: serverScore.todayScore,
          totalScore: serverScore.totalScore
        }
      })
    }

    // Chained on statsWriteChain so the snap cannot interleave with an
    // in-flight updateStats read-modify-write (which would resurrect the
    // pre-snap totals).
    function enqueueServerScoreReconcile(serverScore) {
      const next = statsWriteChain.then(() => applyServerScore(serverScore))
      statsWriteChain = next.catch(() => {})
      return next
    }

    async function queueEvent(event) {
      // Never mutate before the initial storage read (see load()).
      await load()
      if (!event || typeof event.type !== 'string' || typeof event.domain !== 'string') {
        return { success: false, error: 'invalid_event' }
      }

      if (event.type === 'active_time') {
        if (typeof event.duration !== 'number' || event.duration < 0) {
          return { success: false, error: 'invalid_duration' }
        }
      }

      const now = Date.now()
      const normalizedDomain = event.domain.toLowerCase().trim()
      const eventWithMetadata = {
        ...event,
        domain: normalizedDomain,
        timestamp: now,
        id: generateUuid(),
        score:
          typeof event.score === 'number'
            ? event.score
            : event.type === 'visit'
              ? SCORE_RULES.VISIT
              : Math.round(Number(event.duration || 0) * SCORE_RULES.ACTIVE_MS)
      }

      await cleanOldEvents()
      eventQueue.push(eventWithMetadata)

      if (eventQueue.length > MAX_QUEUE_EVENTS) {
        eventQueue = eventQueue.slice(-MAX_QUEUE_EVENTS)
      }

      await save()
      notifyQueueSize()

      try {
        await enqueueStatsUpdate(eventWithMetadata)
      } catch (error) {
        console.warn('[Cribble Extension] Failed to update stats:', error)
      }

      if (now - lastSyncAttempt > BATCH_INTERVAL_MS) {
        void syncNow({ reason: 'opportunistic' })
      }

      return { success: true, queueSize: eventQueue.length }
    }

    // Retry scheduling uses a one-shot chrome.alarms alarm, not setTimeout:
    // an MV3 service worker can be suspended before a timeout fires, silently
    // dropping the retry. Chrome clamps alarms to a >=30s minimum, so the
    // backoff is floored there (acceptable — the periodic sync alarm and
    // opportunistic syncs on queueEvent cover shorter gaps anyway).
    const RETRY_ALARM = 'cribble_sync_retry'
    const RETRY_MIN_DELAY_MS = 30 * 1000
    const RETRY_MAX_DELAY_MS = 60 * 1000

    function clearRetryTimer() {
      try {
        void chrome.alarms.clear(RETRY_ALARM)
      } catch {}
    }

    function scheduleRetry() {
      const baseDelay = 5000 * Math.pow(2, Math.max(0, consecutiveFailures - 1))
      const jitter = Math.random() * 1000
      const delay = Math.min(Math.max(baseDelay + jitter, RETRY_MIN_DELAY_MS), RETRY_MAX_DELAY_MS)
      try {
        // Creating an alarm with the same name replaces any pending one.
        chrome.alarms.create(RETRY_ALARM, { when: Date.now() + delay })
      } catch {}
    }

    // Registered synchronously at worker startup (createSyncQueue is called
    // from background.js top level), as MV3 event listeners must be.
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== RETRY_ALARM) return
      void syncNow({ reason: 'retry' })
    })

    function syncNow(optionsOverride) {
      if (syncInFlight) return syncInFlight
      const run = performSync(optionsOverride).finally(() => {
        syncInFlight = null
      })
      syncInFlight = run
      return run
    }

    async function performSync(optionsOverride) {
      // Never mutate before the initial storage read (see load()).
      await load()
      const opts = optionsOverride || {}
      const reason = opts.reason || 'timer'

      const state = await deviceState.load()
      if (!state.deviceUuid) {
        return { success: false, reason: 'missing_device_uuid', processed: 0, remaining: eventQueue.length }
      }

      if (!state.isDeviceRegistered) {
        return { success: false, reason: 'device_not_registered', processed: 0, remaining: eventQueue.length }
      }

      if (!state.syncToken) {
        // Registered before the token rollout (or token lost). Ingestion will
        // be rejected until the dashboard handshake re-issues a token, so skip
        // the network round-trip entirely.
        return { success: false, reason: 'missing_sync_token', processed: 0, remaining: eventQueue.length }
      }

      if (eventQueue.length === 0) {
        return { success: true, reason: 'queue_empty', processed: 0, remaining: 0 }
      }

      const now = Date.now()
      if (!opts.force && now - lastSyncAttempt < 5000) {
        return { success: false, reason: 'sync_throttled', processed: 0, remaining: eventQueue.length }
      }
      lastSyncAttempt = now

      let totalProcessed = 0
      let attemptedBatches = 0
      let successfulBatches = 0
      let syncFailed = false
      // Server-authoritative totals from the sync response (last batch wins —
      // the server recalculates after each batch, so the last one reflects
      // the final state).
      let serverScore = null

      await cleanOldEvents()
      const batches = []
      for (let i = 0; i < eventQueue.length; i += MAX_BATCH_SIZE) {
        batches.push(eventQueue.slice(i, i + MAX_BATCH_SIZE))
      }

      const apiBaseUrl = await deviceState.getFreshApiBaseUrl()

      for (let i = 0; i < batches.length; i += 1) {
        attemptedBatches += 1
        const batch = batches[i]
        const payload = {
          deviceUuid: state.deviceUuid,
          events: batch,
          batchId: generateUuid()
        }
        if (typeof state.userId === 'number') {
          payload.userId = state.userId
        }

        try {
          const controller = new AbortController()
          const timeout = setTimeout(() => controller.abort(), SYNC_TIMEOUT_MS)

          const response = await fetch(`${apiBaseUrl}/api/extension/sync`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              [DEVICE_TOKEN_HEADER]: state.syncToken
            },
            body: JSON.stringify(payload),
            signal: controller.signal
          })

          clearTimeout(timeout)

          if (response.status === 401) {
            // Token rejected — rotated away by a newer registration, revoked,
            // or the device was rebound to a different account (the userId
            // claim in the payload no longer matches the server-side
            // binding). Drop the token so snapshots report
            // hasSyncToken=false and the next dashboard handshake re-issues
            // a fresh one; holding onto the dead token would make the
            // dashboard believe the link is healthy and never re-register
            // (permanent 401 deadlock). ifMatches guards the race where a
            // relink already stored a NEW token while this batch (built with
            // the old one) was in flight. A retry still gets scheduled: with
            // the token dropped it early-returns (missing_sync_token) until
            // relink; in the raced case it re-syncs with the fresh token.
            syncFailed = true
            consecutiveFailures += 1
            const clearResult = await deviceState.clearSyncToken({ ifMatches: state.syncToken })
            if (clearResult.cleared) {
              broadcast({ type: 'RELINK_REQUIRED' })
            }
            break
          }

          if (response.status === 400) {
            // Permanently rejected payload (server-side schema validation) —
            // a retry can never succeed, and keeping the batch would pin the
            // queue until its events age out. Drop it and keep flushing the
            // remaining batches; not a transient failure, so it feeds
            // neither the failure count nor the retry backoff.
            const rejectedIds = new Set(batch.map((event) => event.id))
            eventQueue = eventQueue.filter((event) => !rejectedIds.has(event.id))
            await save()
            console.warn('[Cribble Extension] Dropped permanently rejected sync batch:', batch.length, 'events')
            continue
          }

          if (!response.ok) {
            syncFailed = true
            consecutiveFailures += 1
            break
          }

          const result = await response.json()
          if (!result || result.success === false) {
            syncFailed = true
            consecutiveFailures += 1
            break
          }

          totalProcessed += Number(result.processed || 0)
          successfulBatches += 1
          serverScore = result.serverScore

          const syncedIds = new Set(batch.map((event) => event.id))
          eventQueue = eventQueue.filter((event) => !syncedIds.has(event.id))
          // Persist immediately: if the worker dies mid-loop, the next wake
          // must not reload (and re-POST) batches the server already
          // accepted.
          await save()
        } catch {
          syncFailed = true
          consecutiveFailures += 1
          break
        }
      }

      await save()
      notifyQueueSize()

      if (!syncFailed) {
        clearRetryTimer()
        consecutiveFailures = 0
        await chrome.storage.local.set({ lastSyncedAt: Date.now() })

        // Malformed or absent serverScore (e.g. server not yet upgraded) is
        // skipped silently — the local preview simply keeps running.
        if (
          serverScore &&
          typeof serverScore === 'object' &&
          Number.isFinite(serverScore.totalScore) &&
          Number.isFinite(serverScore.todayScore)
        ) {
          try {
            await enqueueServerScoreReconcile(serverScore)
          } catch (error) {
            console.warn('[Cribble Extension] Failed to apply server score:', error)
          }
        }

        const payload = {
          success: true,
          reason,
          processed: totalProcessed,
          remaining: eventQueue.length,
          attemptedBatches,
          successfulBatches
        }

        if (typeof options.onSyncSuccess === 'function') {
          options.onSyncSuccess(payload)
        }

        return payload
      }

      scheduleRetry()

      return {
        success: false,
        reason: 'sync_failed',
        processed: totalProcessed,
        remaining: eventQueue.length,
        attemptedBatches,
        successfulBatches
      }
    }

    return {
      load,
      queueEvent,
      syncNow,
      queueSize,
      clearQueue,
      resetLocalStats,
      SCORE_RULES
    }
  }

  globalScope.createSyncQueue = createSyncQueue
})(self)
