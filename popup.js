/* =============================================================================
   CRIBBLE EXTENSION — popup.js

   PURPOSE
     Drives the popup UI. Pure UI / state machine. All persistent state and
     network sync lives in background.js — this file only:
       (a) talks to background.js via chrome.runtime.sendMessage
       (b) reads/writes a small bag of preferences via chrome.storage.local
       (c) renders the right screen.

   SCREEN FLOW
     First launch:  welcome → privacy → link → done(auto 1.8s) → live
     Returning:     live
     Reset link:    live → link

   STORAGE KEYS (chrome.storage.local)
     cribble_onboarded          : boolean   — true once user finished wizard
     cribble_onboarding_screen  : string    — last seen wizard screen (resume)
     cribble_theme              : 'dark' | 'light' — user theme preference
     apiBaseUrl                 : string    — set by background.js / dashboard
     deviceUuid                 : string    — set by background.js
     userId                     : number    — set after dashboard link
     isDeviceRegistered         : boolean   — set after dashboard link
     userStats / dailyStats / activeTimeTracking / lastSyncedAt
                                : written by lib/sync-queue.js, read-only here

   BACKEND HOOKS (sent to background.js)
     { type: 'GET_DEVICE_SNAPSHOT' } → { deviceUuid, userId, isRegistered, queueSize }
     { type: 'FORCE_SYNC' }          → { success, processed, remaining }
     { type: 'RESET_DEVICE_LINK' }   → { success }
   =========================================================================== */

/* global AI_TOOLS, resolveTool, PaperShaders */

(() => {
  'use strict'

  // ─── CONFIG ───────────────────────────────────────────────────────────────

  const PROD_URL = 'https://cribble.dev'

  // Selectable sync targets. Must stay a subset of the exact-origin allowlist
  // in lib/device-state.js — anything else is silently ignored there.
  const API_HOSTS = [PROD_URL, 'http://localhost:3000', 'http://localhost:3001']

  const WIZARD_STEPS = ['welcome', 'privacy', 'link']

  const LIVE_REFRESH_MS = 2_500
  const LINK_POLL_MS    = 2_000

  // Level curve: total XP needed to *reach* level n = 250 · n · (n − 1).
  // L2 = 500 XP, L3 = 1 500, L4 = 3 000, L5 = 5 000 … (visit = 40, 1 XP/sec active)
  function xpForLevel (level) {
    return 250 * level * (level - 1)
  }

  function levelFromXp (xp) {
    // Non-finite XP (corrupted storage) reads as 0 → level 1 — Infinity
    // would otherwise spin the while loop forever.
    if (typeof xp !== 'number' || !Number.isFinite(xp)) return 1
    let level = 1
    while (xpForLevel(level + 1) <= xp) level += 1
    return level
  }

  const RANK_TITLES = [
    'Prompt Rookie',      // 1
    'Curious Clicker',    // 2
    'Token Tinkerer',     // 3
    'Context Builder',    // 4
    'Prompt Artisan',     // 5
    'Model Whisperer',    // 6
    'Agent Wrangler',     // 7
    'Inference Machine',  // 8
    'Latent Legend',      // 9
    'Singularity Adjacent'// 10+
  ]

  // ─── DOM HANDLES ─────────────────────────────────────────────────────────

  const $  = (id) => document.getElementById(id)
  const $$ = (sel) => Array.from(document.querySelectorAll(sel))

  const statusPill     = $('statusPill')
  const statusPillText = $('statusPillText')
  const themeBtn       = $('themeBtn')
  const settingsBtn    = $('settingsBtn')
  const wizardProgress = $('wizardProgress')

  const onboardDeviceId  = $('onboardDeviceId')
  const onboardCopyBtn   = $('onboardCopyBtn')
  const openDashboardOnb = $('openDashboardOnboard')

  const relinkCard  = $('relinkCard')
  const relinkTitle = $('relinkTitle')
  const relinkBody  = $('relinkBody')
  const relinkBtn   = $('relinkBtn')
  const liveContent = $('liveContent')

  const levelNum      = $('levelNum')
  const rankTitle     = $('rankTitle')
  const todayXp       = $('todayXp')
  const xpBarFill     = $('xpBarFill')
  const xpCaption     = $('xpCaption')

  const streakValue     = $('streakValue')
  const activeTimeValue = $('activeTimeValue')
  const toolsList       = $('toolsList')
  const toolsEmpty      = $('toolsEmpty')
  const toolsCount      = $('toolsCount')
  const totalXpEl       = $('totalXp')
  const totalVisitsEl   = $('totalVisits')

  const syncStateText = $('syncStateText')
  const syncDetail    = $('syncDetail')
  const syncBtn       = $('syncBtn')
  const syncBtnText   = $('syncBtnText')

  const settingsPanel  = $('settingsPanel')
  const themeSegmented = $('themeSegmented')
  const apiSegmented   = $('apiSegmented')
  const resetBtn       = $('resetBtn')
  const versionLabel   = $('versionLabel')
  const deviceShort    = $('deviceShort')
  const apiHostLabel   = $('apiHost')

  const openDashboardLive = $('openDashboardLive')
  const openPrivacyLive   = $('openPrivacyLive')
  const privacyBackBtn    = $('privacyBackBtn')
  const privacyNextBtn    = $('privacyNextBtn')

  // ─── LOCAL UI STATE ──────────────────────────────────────────────────────

  let device = { deviceUuid: null, userId: null, isRegistered: false, hasSyncToken: false, queueSize: 0 }
  let apiBaseUrl = PROD_URL
  let stats = {
    totalScore: 0,
    todayScore: 0,
    totalVisits: 0,
    todayActiveMs: 0,
    streakDays: 0,
    lastSync: null,
    toolsToday: [] // [{ name, score, ms, visits }]
  }

  let currentScreen = 'welcome'
  let liveTimer = null
  let linkPollTimer = null
  let settingsOpen = false
  // True while the privacy screen is being viewed as an inspector from the
  // live dashboard (vs as wizard step 2). Changes buttons + skips persistence.
  let privacyFromLive = false

  // ─── THEME ───────────────────────────────────────────────────────────────

  function applyTheme (theme) {
    document.documentElement.dataset.theme = theme
    $$('#themeSegmented button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themePick === theme)
    })
  }

  async function setTheme (theme) {
    applyTheme(theme)
    try { await chrome.storage.local.set({ cribble_theme: theme }) } catch {}
  }

  async function initTheme () {
    let theme = null
    try {
      const store = await chrome.storage.local.get(['cribble_theme'])
      if (store.cribble_theme === 'light' || store.cribble_theme === 'dark') {
        theme = store.cribble_theme
      }
    } catch {}
    if (!theme) {
      theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    }
    applyTheme(theme)
  }

  // ─── HELPERS ─────────────────────────────────────────────────────────────

  function formatNumber (n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '0'
    return Math.round(n).toLocaleString('en-US')
  }

  function formatCompact (n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '0'
    // 999,950+ would render as "1000.0k" via the k branch — promote to M.
    if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 10_000)  return `${(n / 1_000).toFixed(1)}k`
    return Math.round(n).toLocaleString('en-US')
  }

  function formatDuration (ms) {
    if (!ms || ms < 60_000) return ms > 0 ? '<1m' : '0m'
    const totalMinutes = Math.floor(ms / 60_000)
    const hours = Math.floor(totalMinutes / 60)
    const minutes = totalMinutes % 60
    return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
  }

  function formatRelative (epochMs) {
    if (!epochMs) return 'never'
    const diff = Date.now() - epochMs
    if (diff < 60_000)     return 'just now'
    if (diff < 3_600_000)  return `${Math.floor(diff / 60_000)}m ago`
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
    return `${Math.floor(diff / 86_400_000)}d ago`
  }

  function shortUuid (uuid) {
    if (!uuid) return '—'
    return uuid.length > 12 ? `${uuid.slice(0, 8)}…${uuid.slice(-4)}` : uuid
  }

  function utcDateKey (offsetDays = 0) {
    const d = new Date(Date.now() - offsetDays * 86_400_000)
    return d.toISOString().split('T')[0]
  }

  function toolNameForDomain (domain) {
    if (typeof resolveTool === 'function') {
      const tool = resolveTool(domain)
      if (tool) return tool.name
    }
    if (typeof AI_TOOLS === 'object' && AI_TOOLS[domain]) return AI_TOOLS[domain].name
    return domain.replace(/^www\./, '')
  }

  function setStatusPill (state, label) {
    // state: 'live' | 'setup' | 'error'
    statusPill.classList.remove('live', 'setup', 'error')
    statusPill.classList.add(state)
    statusPillText.textContent = label
  }

  // A usable link needs BOTH the registration flag and a sync token.
  // "Registered but token missing" (revoked/rotated/account switched away)
  // means sync is blocked, so it must never be presented as linked — the old
  // isRegistered-only checks made the relink screen declare instant success
  // while the relink card was still telling the user the link was broken.
  function isLinked () {
    return device.isRegistered && device.hasSyncToken
  }

  // ─── SCREEN MACHINE ──────────────────────────────────────────────────────

  function showScreen (name) {
    // Body is the scroller — without this, leaving a scrolled screen (e.g.
    // privacy) would open the next one mid-page.
    document.body.scrollTop = 0
    document.documentElement.scrollTop = 0
    if (name !== 'privacy') privacyFromLive = false
    currentScreen = name
    $$('section.screen').forEach((s) => {
      s.classList.toggle('active', s.dataset.screen === name)
    })

    const wizardIdx = WIZARD_STEPS.indexOf(name)
    const inWizard = wizardIdx >= 0 && !privacyFromLive
    if (inWizard) {
      wizardProgress.hidden = false
      $$('.wizard-progress span').forEach((bar, i) => {
        bar.classList.toggle('done', i <= wizardIdx)
      })
      settingsBtn.hidden = true
      setStatusPill(isLinked() ? 'live' : 'setup', isLinked() ? 'Linked' : 'Setup')
    } else if (name === 'privacy' && privacyFromLive) {
      wizardProgress.hidden = true
      settingsBtn.hidden = true
      setStatusPill(isLinked() ? 'live' : 'setup', isLinked() ? 'Live' : 'Not linked')
    } else if (name === 'done') {
      wizardProgress.hidden = true
      settingsBtn.hidden = true
      setStatusPill('live', 'Linked')
    } else if (name === 'live') {
      wizardProgress.hidden = true
      settingsBtn.hidden = false
      setStatusPill(isLinked() ? 'live' : 'setup', isLinked() ? 'Live' : 'Not linked')
    }

    // Privacy screen buttons flip between wizard flow and inspector mode.
    if (name === 'privacy' && privacyBackBtn && privacyNextBtn) {
      privacyBackBtn.hidden = privacyFromLive
      privacyNextBtn.textContent = privacyFromLive ? 'Done' : 'I understand'
      privacyNextBtn.dataset.go = privacyFromLive ? 'live' : 'link'
    }

    if ((inWizard || name === 'live') && !privacyFromLive) {
      chrome.storage.local.set({ cribble_onboarding_screen: name }).catch(() => {})
    }

    if (name === 'link') {
      startLinkPolling()
    } else {
      stopLinkPolling()
      handshake.stop()
    }

    if (name === 'privacy') {
      privacyWire.start()
      payloadInspector.start()
    } else {
      privacyWire.stop()
      payloadInspector.stop()
    }

    if (name === 'live') startLiveLoop()
    else                 stopLiveLoop()
  }

  // ─── BACKEND BRIDGE ──────────────────────────────────────────────────────

  async function bgSend (message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            console.warn('[popup] bgSend', message.type, chrome.runtime.lastError.message)
            resolve(null)
            return
          }
          resolve(response || null)
        })
      } catch (err) {
        console.warn('[popup] bgSend threw', err)
        resolve(null)
      }
    })
  }

  async function refreshDevice () {
    const resp = await bgSend({ type: 'GET_DEVICE_SNAPSHOT' })
    if (resp) {
      device = {
        deviceUuid:   resp.deviceUuid || null,
        userId:       resp.userId || null,
        isRegistered: !!resp.isRegistered,
        hasSyncToken: !!resp.hasSyncToken,
        queueSize:    typeof resp.queueSize === 'number' ? resp.queueSize : 0
      }
    }
  }

  function computeStreak (dailyScores) {
    if (!dailyScores || typeof dailyScores !== 'object') return 0
    let streak = 0
    let offset = 0
    // Today may still be empty — a streak survives until the day is over.
    if (!Number(dailyScores[utcDateKey(0)]?.total)) offset = 1
    else { streak = 1; offset = 1 }
    while (Number(dailyScores[utcDateKey(offset)]?.total) > 0) {
      streak += 1
      offset += 1
    }
    return streak
  }

  function computeToolsToday (dailyStats, activeTimeTracking) {
    const today = utcDateKey(0)
    const visits = (dailyStats && dailyStats[today]) || {}
    const activeMs = (activeTimeTracking && activeTimeTracking[today]) || {}
    const domains = new Set([...Object.keys(visits), ...Object.keys(activeMs)])

    const tools = []
    for (const domain of domains) {
      const v = Number(visits[domain] || 0)
      const ms = Number(activeMs[domain] || 0)
      tools.push({
        name: toolNameForDomain(domain),
        visits: v,
        ms,
        // Same base rules as lib/sync-queue.js SCORE_RULES (40/visit, 1/sec).
        score: v * 40 + Math.round(ms * 0.001)
      })
    }
    tools.sort((a, b) => b.score - a.score)
    return tools
  }

  async function refreshPrefs () {
    try {
      const store = await chrome.storage.local.get([
        'apiBaseUrl',
        'cribble_onboarded',
        'cribble_onboarding_screen',
        'userStats',
        'dailyStats',
        'activeTimeTracking',
        'lastSyncedAt'
      ])
      apiBaseUrl = (typeof store.apiBaseUrl === 'string' && store.apiBaseUrl.length > 0)
        ? store.apiBaseUrl.replace(/\/+$/, '')
        : PROD_URL

      const userStats = (store.userStats && typeof store.userStats === 'object') ? store.userStats : {}
      const today = utcDateKey(0)
      const todayActive = store.activeTimeTracking?.[today] || {}

      stats = {
        totalScore:  Number(userStats.totalScore || 0),
        todayScore:  Number(userStats.dailyScores?.[today]?.total || 0),
        totalVisits: Number(userStats.totalVisits || 0),
        todayActiveMs: Object.values(todayActive).reduce((sum, v) => sum + Number(v || 0), 0),
        streakDays:  computeStreak(userStats.dailyScores),
        lastSync:    Number(store.lastSyncedAt || 0) || null,
        toolsToday:  computeToolsToday(store.dailyStats, store.activeTimeTracking)
      }

      return {
        onboarded: !!store.cribble_onboarded,
        resumeScreen: typeof store.cribble_onboarding_screen === 'string'
          ? store.cribble_onboarding_screen
          : null
      }
    } catch {
      return { onboarded: false, resumeScreen: null }
    }
  }

  async function markOnboarded () {
    try { await chrome.storage.local.set({ cribble_onboarded: true }) } catch {}
  }

  async function resetDeviceLink () {
    // Background's unlink() already persists userId / isDeviceRegistered /
    // syncToken — only the popup-owned onboarding flag needs clearing here.
    await bgSend({ type: 'RESET_DEVICE_LINK' })
    try {
      await chrome.storage.local.set({ cribble_onboarded: false })
    } catch {}
  }

  // ── Handshake stage — live canvas scene on the link screen ───────────────
  //
  //     [device orb] ─ ─ ─ probe pings ─ ─ ─ [dashboard hex]
  //
  //   searching   orb breathes and emits probe packets that die mid-wire;
  //               the dashboard hex sits dormant (dim, dashed outline)
  //   engage()    packet volley: SYN → / ← SYN·ACK / ACK → , the hex wakes
  //               on first contact, then both nodes fire energy streams that
  //               clasp in the middle — burst, energized wire, done
  //   linked      solid glowing wire with a travelling light pulse
  //
  //   Colors are read from CSS custom properties so the scene follows the
  //   active theme. All timing is wall-clock (dt-based), not frame-count.

  const handshake = (() => {
    const stage  = $('handshakeStage')
    const canvas = $('handshakeCanvas')
    const logEl  = $('handshakeLogText')
    const hostEl = $('handshakeHost')
    const ctx    = canvas?.getContext('2d')

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

    const H = 84
    let W = 320
    const NODE_L = { x: 34, y: H / 2 }
    const NODE_R = { x: 286, y: H / 2 }

    // engage() timeline, seconds from sequence start
    const SEQ = {
      syn:    { t0: 0.00, t1: 0.55 },  // device → dashboard
      synack: { t0: 0.70, t1: 1.25 },  // dashboard → device
      ack:    { t0: 1.40, t1: 1.80 },  // device → dashboard, snappier
      clasp:  { t0: 1.82, t1: 2.02 },  // both ends → center
      doneT:  2.75
    }

    const SEARCH_LINES = [
      'scanning for dashboard…',
      'broadcasting device beacon…',
      'awaiting response…',
      'sign in on the dashboard tab to link'
    ]

    let rafId = null
    let mode = 'idle'          // 'searching' | 'engaging' | 'linked'
    let t = 0
    let lastNow = 0
    let seqT0 = 0
    let hit = null             // per-engage arrival flags
    let onLinked = null

    let sparks = []            // clasp burst particles
    let flashes = []           // node-arrival rings

    let logTimer = null
    let typeTimer = null
    let seqTimers = []
    let searchLineIdx = 0

    let colors = { accent: '#ff5c16', hi: '#ff7a3d', dim: '#5e5951' }
    let colorTick = 0

    function refreshColors () {
      const cs = getComputedStyle(document.documentElement)
      colors = {
        accent: cs.getPropertyValue('--accent').trim() || '#ff5c16',
        hi:     cs.getPropertyValue('--accent-hi').trim() || '#ff7a3d',
        dim:    cs.getPropertyValue('--text-3').trim() || '#5e5951'
      }
    }

    function setupCanvas () {
      const dpr = window.devicePixelRatio || 1
      const rect = canvas.getBoundingClientRect()
      W = Math.max(Math.round(rect.width) || 0, 220)
      canvas.width = W * dpr
      canvas.height = H * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      NODE_L.x = 34
      NODE_R.x = W - 34
    }

    const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)

    // ── typed terminal log ──────────────────────────────────────────────────

    function typeLine (text) {
      clearInterval(typeTimer)
      if (reducedMotion.matches) {
        logEl.textContent = text
        return
      }
      let i = 0
      logEl.textContent = ''
      typeTimer = setInterval(() => {
        i += 1
        logEl.textContent = text.slice(0, i)
        if (i >= text.length) clearInterval(typeTimer)
      }, 14)
    }

    function startSearchLog () {
      searchLineIdx = 0
      const next = () => {
        typeLine(SEARCH_LINES[searchLineIdx % SEARCH_LINES.length])
        searchLineIdx += 1
        logTimer = setTimeout(next, 3200)
      }
      next()
    }

    function clearAllTimers () {
      clearTimeout(logTimer)
      clearInterval(typeTimer)
      seqTimers.forEach(clearTimeout)
      seqTimers = []
    }

    // ── scene geometry ──────────────────────────────────────────────────────

    function wireEnds () {
      return { x0: NODE_L.x + 15, x1: NODE_R.x - 15, cy: H / 2 + 7 + Math.sin(t * 0.8) * 2 }
    }

    function wirePoint (u) {
      const { x0, x1, cy } = wireEnds()
      const cx = (x0 + x1) / 2
      const a = 1 - u
      return {
        x: a * a * x0 + 2 * a * u * cx + u * u * x1,
        y: a * a * NODE_L.y + 2 * a * u * cy + u * u * NODE_R.y
      }
    }

    // ── scene pieces ────────────────────────────────────────────────────────

    function drawWire (energy) {
      const { x0, x1, cy } = wireEnds()
      const trace = () => {
        ctx.beginPath()
        ctx.moveTo(x0, NODE_L.y)
        ctx.quadraticCurveTo((x0 + x1) / 2, cy, x1, NODE_R.y)
      }

      if (energy < 1) {
        trace()
        ctx.setLineDash([3, 5])
        ctx.lineDashOffset = -t * 14
        ctx.strokeStyle = colors.dim
        ctx.globalAlpha = 0.5 * (1 - energy)
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.setLineDash([])
      }

      if (energy > 0) {
        trace()
        ctx.strokeStyle = colors.accent
        ctx.globalAlpha = 0.16 * energy
        ctx.lineWidth = 4
        ctx.stroke()
        trace()
        ctx.globalAlpha = 0.85 * energy
        ctx.lineWidth = 1.4
        ctx.stroke()

        // travelling light pulse
        const p = wirePoint((t * 0.45) % 1)
        const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 8)
        g.addColorStop(0, colors.hi)
        g.addColorStop(1, 'transparent')
        ctx.globalAlpha = 0.8 * energy
        ctx.fillStyle = g
        ctx.fillRect(p.x - 8, p.y - 8, 16, 16)
      }
      ctx.globalAlpha = 1
    }

    function drawOrb (excite) {
      const { x, y } = NODE_L
      const base = 8.5 + excite * 1.5
      const additive = document.documentElement.dataset.theme !== 'light'
      if (additive) ctx.globalCompositeOperation = 'lighter'

      const lobes = [
        { speed: 1.7,  freq: 3, amp: 1.7, phase: 0.0, alpha: 0.50 },
        { speed: -1.2, freq: 4, amp: 1.3, phase: 2.1, alpha: 0.36 },
        { speed: 2.3,  freq: 2, amp: 2.0, phase: 4.2, alpha: 0.26 }
      ]
      for (const lobe of lobes) {
        ctx.beginPath()
        for (let step = 0; step <= 48; step += 1) {
          const theta = (step / 48) * Math.PI * 2
          const wobble = Math.sin(theta * lobe.freq + t * lobe.speed + lobe.phase) * lobe.amp
          const breathe = Math.sin(t * 1.4 + lobe.phase) * 0.7
          const r = base + wobble + breathe
          const px = x + Math.cos(theta) * r
          const py = y + Math.sin(theta) * r
          if (step === 0) ctx.moveTo(px, py)
          else ctx.lineTo(px, py)
        }
        ctx.closePath()
        ctx.globalAlpha = lobe.alpha
        ctx.fillStyle = colors.accent
        ctx.fill()
      }

      const coreR = base * (0.45 + Math.sin(t * 2.1) * 0.05) + excite * 1.2
      const glow = ctx.createRadialGradient(x, y, 0, x, y, coreR * 2)
      glow.addColorStop(0, colors.accent)
      glow.addColorStop(1, 'transparent')
      ctx.globalAlpha = 0.9
      ctx.fillStyle = glow
      ctx.beginPath()
      ctx.arc(x, y, coreR * 2, 0, Math.PI * 2)
      ctx.fill()

      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
    }

    function hexPath (x, y, r, rot) {
      ctx.beginPath()
      for (let i = 0; i <= 6; i += 1) {
        const a = rot + (i / 6) * Math.PI * 2
        const px = x + Math.cos(a) * r
        const py = y + Math.sin(a) * r
        if (i === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      }
    }

    function drawHex (awake) {
      const { x, y } = NODE_R
      const rot = t * 0.35
      const r = 11 + awake * 1.5

      if (awake < 1) {
        // dormant: dim dashed outline, slow pulse core
        hexPath(x, y, r, rot)
        ctx.setLineDash([3, 4])
        ctx.strokeStyle = colors.dim
        ctx.globalAlpha = 0.8 * (1 - awake)
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.setLineDash([])

        ctx.globalAlpha = (0.35 + Math.sin(t * 1.6) * 0.2) * (1 - awake)
        ctx.fillStyle = colors.dim
        ctx.beginPath()
        ctx.arc(x, y, 2.2, 0, Math.PI * 2)
        ctx.fill()
      }

      if (awake > 0) {
        hexPath(x, y, r, rot)
        ctx.strokeStyle = colors.accent
        ctx.globalAlpha = 0.9 * awake
        ctx.lineWidth = 1.4
        ctx.stroke()

        // inner counter-rotating hex core
        hexPath(x, y, r * 0.5, -rot * 1.6)
        ctx.globalAlpha = 0.55 * awake
        ctx.fillStyle = colors.accent
        ctx.fill()

        const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 1.6)
        glow.addColorStop(0, colors.accent)
        glow.addColorStop(1, 'transparent')
        ctx.globalAlpha = 0.25 * awake
        ctx.fillStyle = glow
        ctx.beginPath()
        ctx.arc(x, y, r * 1.6, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }

    // dir 0: device → dashboard, dir 1: dashboard → device
    function drawPacket (u, dir, alpha = 1) {
      for (let k = 6; k >= 0; k -= 1) {
        const uu = u - k * 0.024
        if (uu < 0) continue
        const p = wirePoint(dir ? 1 - uu : uu)
        const fade = 1 - k / 7
        ctx.globalAlpha = fade * 0.9 * alpha
        ctx.fillStyle = k === 0 ? colors.hi : colors.accent
        ctx.beginPath()
        ctx.arc(p.x, p.y, k === 0 ? 3 : Math.max(2.2 - k * 0.25, 0.6), 0, Math.PI * 2)
        ctx.fill()
      }
      const head = wirePoint(dir ? 1 - u : u)
      const g = ctx.createRadialGradient(head.x, head.y, 0, head.x, head.y, 9)
      g.addColorStop(0, colors.accent)
      g.addColorStop(1, 'transparent')
      ctx.globalAlpha = 0.55 * alpha
      ctx.fillStyle = g
      ctx.fillRect(head.x - 9, head.y - 9, 18, 18)
      ctx.globalAlpha = 1
    }

    function drawFlashes () {
      flashes = flashes.filter((f) => t - f.at < 0.5)
      for (const f of flashes) {
        if (t < f.at) continue // scheduled for a future frame
        const p = (t - f.at) / 0.5
        ctx.globalAlpha = (1 - p) * 0.7
        ctx.strokeStyle = colors.accent
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.arc(f.x, f.y, 10 + p * 18, 0, Math.PI * 2)
        ctx.stroke()
      }
      ctx.globalAlpha = 1
    }

    function burst (x, y) {
      for (let i = 0; i < 26; i += 1) {
        const a = Math.random() * Math.PI * 2
        const sp = 26 + Math.random() * 78
        sparks.push({
          x, y,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp * 0.7,
          life: 0.45 + Math.random() * 0.5,
          age: 0,
          hot: Math.random() < 0.4
        })
      }
      flashes.push({ x, y, at: t })
      flashes.push({ x, y, at: t + 0.09 })
    }

    function stepSparks (dt) {
      sparks = sparks.filter((s) => s.age < s.life)
      for (const s of sparks) {
        s.age += dt
        s.x += s.vx * dt
        s.y += s.vy * dt
        s.vx *= 0.97
        s.vy = s.vy * 0.97 + 26 * dt // slight gravity
      }
    }

    function drawSparks () {
      for (const s of sparks) {
        const k = 1 - s.age / s.life
        ctx.globalAlpha = k
        ctx.fillStyle = s.hot ? colors.hi : colors.accent
        ctx.beginPath()
        ctx.arc(s.x, s.y, 1 + k * 1.4, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }

    // ── per-mode frames ─────────────────────────────────────────────────────

    function frameSearching () {
      drawWire(0)

      // sonar ring emitted from the orb
      const ringP = (t % 1.9) / 1.9
      ctx.globalAlpha = (1 - ringP) * 0.3
      ctx.strokeStyle = colors.accent
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.arc(NODE_L.x, NODE_L.y, 12 + ringP * 20, 0, Math.PI * 2)
      ctx.stroke()
      ctx.globalAlpha = 1

      // probe packet: leaves the orb, decelerates, dies mid-wire (no answer)
      const probeP = (t % 2.4) / 1.15
      if (probeP < 1) {
        const u = easeInOut(Math.min(probeP, 1)) * 0.62
        const fade = probeP < 0.7 ? 1 : 1 - (probeP - 0.7) / 0.3
        drawPacket(u, 0, fade * 0.8)
      }

      drawOrb(0)
      drawHex(0)
    }

    function frameEngaging () {
      const s = t - seqT0

      const awake = hit.syn ? 1 : 0
      const energy = s >= SEQ.clasp.t1 ? Math.min((s - SEQ.clasp.t1) / 0.3, 1) : 0
      drawWire(energy)

      const inWindow = (w) => s >= w.t0 && s <= w.t1
      const winU = (w) => easeInOut((s - w.t0) / (w.t1 - w.t0))

      if (inWindow(SEQ.syn))    drawPacket(winU(SEQ.syn), 0)
      if (inWindow(SEQ.synack)) drawPacket(winU(SEQ.synack), 1)
      if (inWindow(SEQ.ack))    drawPacket(winU(SEQ.ack), 0)

      // arrival events
      if (!hit.syn && s >= SEQ.syn.t1) {
        hit.syn = true
        flashes.push({ x: NODE_R.x, y: NODE_R.y, at: t })
      }
      if (!hit.synack && s >= SEQ.synack.t1) {
        hit.synack = true
        flashes.push({ x: NODE_L.x, y: NODE_L.y, at: t })
      }

      // clasp: both nodes fire streams that meet in the middle
      if (inWindow(SEQ.clasp)) {
        const u = easeInOut((s - SEQ.clasp.t0) / (SEQ.clasp.t1 - SEQ.clasp.t0)) * 0.5
        drawPacket(u, 0)
        drawPacket(u, 1)
      }
      if (!hit.clasp && s >= SEQ.clasp.t1) {
        hit.clasp = true
        const c = wirePoint(0.5)
        burst(c.x, c.y)
        stage.classList.add('linked')
      }

      drawOrb(hit.synack ? 1 : 0.3)
      drawHex(awake)

      if (!hit.done && s >= SEQ.doneT) {
        hit.done = true
        mode = 'linked'
        if (onLinked) {
          const cb = onLinked
          onLinked = null
          seqTimers.push(setTimeout(cb, 250))
        }
      }
    }

    function frameLinked () {
      drawWire(1)
      drawOrb(0.4)
      drawHex(1)
    }

    function draw () {
      ctx.clearRect(0, 0, W, H)
      colorTick += 1
      if (colorTick % 30 === 0) refreshColors() // follow live theme toggles

      switch (mode) {
        case 'searching': frameSearching(); break
        case 'engaging':  frameEngaging();  break
        case 'linked':    frameLinked();    break
        case 'idle':      break
        default:          break
      }

      drawFlashes()
      drawSparks()
    }

    function loop (nowMs) {
      const now = nowMs / 1000
      const dt = Math.min(Math.max(now - lastNow, 0), 0.05)
      lastNow = now
      t += dt
      stepSparks(dt)
      draw()
      rafId = requestAnimationFrame(loop)
    }

    function startLoop () {
      if (rafId) return
      lastNow = performance.now() / 1000
      rafId = requestAnimationFrame(loop)
    }

    // ── public API ──────────────────────────────────────────────────────────

    function setHost (url) {
      if (hostEl) hostEl.textContent = String(url || '').replace(/^https?:\/\//, '') || 'cribble.dev'
    }

    function startSearch () {
      if (!ctx) return
      stop()
      refreshColors()
      setupCanvas()
      mode = 'searching'

      if (reducedMotion.matches) {
        typeLine('awaiting dashboard link…')
        draw() // single static frame
        return
      }
      startSearchLog()
      startLoop()
    }

    function engage (done) {
      if (mode === 'engaging' || mode === 'linked') return
      if (!ctx) { done(); return } // canvas unavailable — never block the flow
      clearAllTimers()
      refreshColors()
      setupCanvas()

      if (reducedMotion.matches) {
        mode = 'linked'
        stage.classList.add('linked')
        typeLine('LINK ESTABLISHED ▸ device paired')
        draw()
        seqTimers.push(setTimeout(done, 700))
        return
      }

      mode = 'engaging'
      seqT0 = t
      hit = { syn: false, synack: false, clasp: false, done: false }
      onLinked = done

      typeLine('→ SYN  ·  requesting link')
      seqTimers.push(setTimeout(() => typeLine('← SYN·ACK  ·  dashboard answered'), 700))
      seqTimers.push(setTimeout(() => typeLine('→ ACK  ·  sealing the link'), 1400))
      seqTimers.push(setTimeout(() => typeLine('LINK ESTABLISHED ▸ device paired'), 2050))

      startLoop()
    }

    function stop () {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null }
      clearAllTimers()
      mode = 'idle'
      sparks = []
      flashes = []
      onLinked = null
      stage?.classList.remove('linked')
      if (ctx) ctx.clearRect(0, 0, W, H)
    }

    return { startSearch, engage, stop, setHost }
  })()

  // ── Boot intro — liquid-metal hive splash ─────────────────────────────────
  //
  //   First-run only. Mounts a WebGL LiquidMetal shader (vendored Paper
  //   Shaders runtime) over the hive mark. The mask texture is precomputed
  //   offline (icons/hive-liquid-mask.png, R = edge gradient, G = alpha) so
  //   the popup never runs the Poisson solver. Click anywhere skips; WebGL
  //   or texture failure dismisses instantly — the intro must never block.

  const intro = (() => {
    const overlay    = $('introOverlay')
    const shaderHost = $('introShader')
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

    const INTRO_MS = 2400
    const FADE_MS  = 420

    let mount = null
    let timers = []
    let dismissed = false

    function dispose () {
      timers.forEach(clearTimeout)
      timers = []
      if (mount) {
        try { mount.dispose() } catch {}
        mount = null
      }
      if (overlay) {
        overlay.hidden = true
        overlay.classList.remove('leaving', 'running')
      }
    }

    function dismiss () {
      if (dismissed) return
      dismissed = true
      if (!overlay || overlay.hidden) { dispose(); return }
      overlay.classList.add('leaving')
      timers.push(setTimeout(dispose, FADE_MS + 60))
    }

    function play () {
      if (!overlay || !shaderHost) return
      if (reducedMotion.matches) return
      if (typeof PaperShaders === 'undefined') return

      const cs = getComputedStyle(document.documentElement)
      const bg = cs.getPropertyValue('--bg').trim() || '#0a0a0a'
      const tint = document.documentElement.dataset.theme === 'light' ? '#c74a0a' : '#ff4400'

      overlay.hidden = false
      overlay.addEventListener('click', dismiss, { once: true })

      const img = new Image()
      img.onload = () => {
        if (dismissed) return
        try {
          mount = new PaperShaders.ShaderMount(
            shaderHost,
            PaperShaders.liquidMetalFragmentShader,
            {
              u_colorBack:  PaperShaders.getShaderColorFromString(bg),
              u_colorTint:  PaperShaders.getShaderColorFromString(tint),
              u_image:      img,
              u_repetition: 1.92,
              u_softness:   0,
              u_shiftRed:   -0.38,
              u_shiftBlue:  -0.1,
              u_distortion: 0,
              u_contour:    0.12,
              u_angle:      90,
              u_shape:      0,
              u_isImage:    true,
              u_fit:        PaperShaders.ShaderFitOptions.contain,
              u_scale:      0.8,
              u_rotation:   0,
              u_offsetX:    0,
              u_offsetY:    0,
              u_originX:    0.5,
              u_originY:    0.5,
              u_worldWidth: 0,
              u_worldHeight: 0
            },
            undefined,
            0.52 // playback speed, matches the paper.design preset
          )
        } catch {
          dismiss()
          return
        }
        overlay.style.setProperty('--intro-ms', `${INTRO_MS}ms`)
        overlay.classList.add('running')
        timers.push(setTimeout(dismiss, INTRO_MS))
      }
      img.onerror = dismiss
      img.src = 'icons/hive-liquid-mask.png'
    }

    return { play }
  })()

  // ── Privacy wire — live model of what the extension can and cannot see ───
  //
  //     [ chat page ] ── membrane ── [ cribble.dev ]
  //
  //   The chat window keeps "typing" prompt lines (unreadable scribbles —
  //   we couldn't render real text even if we wanted to, which is the
  //   point). Every few seconds a scribble tries to cross the wire and
  //   shatters against the membrane. The only thing that passes is a tiny
  //   packet stamped with the domain and seconds — exactly the fields
  //   content.js reports. The log narrates each event with the real
  //   mechanics (5s activity ticks, 40-pt visits, 30s sync batches).

  const privacyWire = (() => {
    const stage  = $('wireStage')
    const canvas = $('wireCanvas')
    const logEl  = $('wireLogText')
    const ctx    = canvas?.getContext('2d')

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

    const H = 118
    let W = 320

    let rafId = null
    let t = 0
    let lastNow = 0
    let typeTimer = null

    let colors = { accent: '#ff5c16', hi: '#ff7a3d', dim: '#5e5951', text2: '#99938a', danger: '#e05656' }
    let colorTick = 0

    // scene geometry (recomputed on canvas resize)
    let chat = { x: 6, y: 12, w: 88, h: 92 }
    let server = { x: 226, y: 18, w: 88, h: 80 }
    let membraneX = 160

    // chat typing state
    const LINE_COUNT = 5
    const LINE_H = 13
    let lines = []          // [{ progress 0..1, seed }]
    let scrollShift = 0     // animates 0 → LINE_H when lines wrap

    // travelling actors
    let ghosts = []         // blocked prompt fragments
    let packets = []        // clean domain+seconds packets
    let shards = []         // shatter particles
    let rings = []          // impact rings   [{x, y, at, color}]
    let floaters = []       // "+5s" texts    [{x, y, at, label}]
    let serverFill = [0.15, 0.05, 0.1]
    let nextGhostAt = 1.6
    let nextPacketAt = 0.7
    let packetCount = 0

    const LOG_BLOCKED = [
      '\u2717 prompt text \u2014 no read, no copy, no pipe',
      '\u2717 blocked: page content never crosses',
      '\u2717 keystrokes only nudge the idle timer'
    ]
    let logBlockedIdx = 0

    function refreshColors () {
      const cs = getComputedStyle(document.documentElement)
      colors = {
        accent: cs.getPropertyValue('--accent').trim() || '#ff5c16',
        hi:     cs.getPropertyValue('--accent-hi').trim() || '#ff7a3d',
        dim:    cs.getPropertyValue('--text-3').trim() || '#5e5951',
        text2:  cs.getPropertyValue('--text-2').trim() || '#99938a',
        danger: cs.getPropertyValue('--danger').trim() || '#e05656'
      }
    }

    function setupCanvas () {
      const dpr = window.devicePixelRatio || 1
      const rect = canvas.getBoundingClientRect()
      W = Math.max(Math.round(rect.width) || 0, 240)
      canvas.width = W * dpr
      canvas.height = H * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      chat = { x: 6, y: 12, w: 90, h: 92 }
      server = { x: W - 96, y: 18, w: 90, h: 80 }
      membraneX = Math.round(W * 0.52)
    }

    function typeLine (text) {
      clearInterval(typeTimer)
      if (reducedMotion.matches) {
        logEl.textContent = text
        return
      }
      let i = 0
      logEl.textContent = ''
      typeTimer = setInterval(() => {
        i += 1
        logEl.textContent = text.slice(0, i)
        if (i >= text.length) clearInterval(typeTimer)
      }, 13)
    }

    const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)

    function roundRect (x, y, w, h, r) {
      ctx.beginPath()
      ctx.moveTo(x + r, y)
      ctx.arcTo(x + w, y, x + w, y + h, r)
      ctx.arcTo(x + w, y + h, x, y + h, r)
      ctx.arcTo(x, y + h, x, y, r)
      ctx.arcTo(x, y, x + w, y, r)
      ctx.closePath()
    }

    // A prompt line: a wavy unreadable stroke. seed varies the waveform so
    // no two "sentences" look alike.
    function traceScribble (x0, y, len, seed, progress) {
      ctx.beginPath()
      const steps = Math.max(Math.floor(len * progress / 3), 2)
      for (let i = 0; i <= steps; i += 1) {
        const px = x0 + (i / steps) * len * progress
        const py = y +
          Math.sin(i * 0.9 + seed * 7.3) * 1.4 +
          Math.sin(i * 2.3 + seed * 3.1) * 0.7
        if (i === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      }
    }

    function drawChat () {
      const { x, y, w, h } = chat
      roundRect(x, y, w, h, 7)
      ctx.strokeStyle = colors.dim
      ctx.globalAlpha = 0.55
      ctx.lineWidth = 1
      ctx.stroke()

      // window header dots
      ctx.globalAlpha = 0.7
      for (let i = 0; i < 3; i += 1) {
        ctx.fillStyle = colors.dim
        ctx.beginPath()
        ctx.arc(x + 10 + i * 8, y + 9, 1.6, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 0.4
      ctx.beginPath()
      ctx.moveTo(x + 1, y + 16.5)
      ctx.lineTo(x + w - 1, y + 16.5)
      ctx.strokeStyle = colors.dim
      ctx.stroke()

      // prompt scribbles (clipped so wrap-scroll stays inside the window)
      ctx.save()
      roundRect(x + 1, y + 17, w - 2, h - 18, 6)
      ctx.clip()
      const innerX = x + 9
      const innerLen = w - 20
      const baseY = y + 28 - scrollShift
      ctx.lineWidth = 1.2
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        const isLast = i === lines.length - 1
        ctx.globalAlpha = isLast ? 0.85 : 0.45
        ctx.strokeStyle = isLast ? colors.text2 : colors.dim
        traceScribble(innerX, baseY + i * LINE_H, innerLen * line.len, line.seed, line.progress)
        ctx.stroke()

        // caret on the active line
        if (isLast && line.progress < 1 && Math.sin(t * 7) > -0.3) {
          const cx = innerX + innerLen * line.len * line.progress + 2
          ctx.globalAlpha = 0.9
          ctx.fillStyle = colors.accent
          ctx.fillRect(cx, baseY + i * LINE_H - 4, 1.4, 8)
        }
      }
      ctx.restore()
      ctx.globalAlpha = 1
    }

    function drawMembrane (gapY) {
      const x = membraneX
      ctx.save()
      ctx.setLineDash([3, 4])
      ctx.lineDashOffset = -t * 8
      ctx.strokeStyle = colors.accent
      ctx.globalAlpha = 0.55
      ctx.lineWidth = 1

      if (gapY === null) {
        ctx.beginPath()
        ctx.moveTo(x, 6)
        ctx.lineTo(x, H - 6)
        ctx.stroke()
      } else {
        // packet passing: the membrane parts around it
        ctx.beginPath()
        ctx.moveTo(x, 6)
        ctx.lineTo(x, Math.max(gapY - 9, 6))
        ctx.moveTo(x, Math.min(gapY + 9, H - 6))
        ctx.lineTo(x, H - 6)
        ctx.stroke()
      }
      ctx.setLineDash([])

      // sentinel node at the middle — the extension itself
      const my = H / 2
      const r = 4.5 + Math.sin(t * 2.2) * 0.6
      const glow = ctx.createRadialGradient(x, my, 0, x, my, r * 3)
      glow.addColorStop(0, colors.accent)
      glow.addColorStop(1, 'transparent')
      ctx.globalAlpha = 0.5
      ctx.fillStyle = glow
      ctx.beginPath()
      ctx.arc(x, my, r * 3, 0, Math.PI * 2)
      ctx.fill()
      ctx.globalAlpha = 0.95
      ctx.fillStyle = colors.accent
      ctx.beginPath()
      ctx.arc(x, my, r * 0.55, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
      ctx.globalAlpha = 1
    }

    function drawServer () {
      const { x, y, w, h } = server
      roundRect(x, y, w, h, 7)
      ctx.strokeStyle = colors.dim
      ctx.globalAlpha = 0.55
      ctx.lineWidth = 1
      ctx.stroke()

      // leaderboard bars — only aggregates live here
      const bx = x + 10
      const bw = w - 20
      for (let i = 0; i < 3; i += 1) {
        const by = y + 18 + i * 16
        ctx.globalAlpha = 0.25
        ctx.fillStyle = colors.dim
        ctx.fillRect(bx, by, bw, 3)
        ctx.globalAlpha = i === 0 ? 0.95 : 0.5
        ctx.fillStyle = i === 0 ? colors.accent : colors.dim
        ctx.fillRect(bx, by, bw * Math.min(serverFill[i], 1), 3)
      }

      // caption: aggregate points only
      ctx.globalAlpha = 0.8
      ctx.fillStyle = colors.dim
      ctx.font = '500 8px "JetBrains Mono", monospace'
      ctx.fillText('pts only', bx, y + h - 10)
      ctx.globalAlpha = 1
    }

    function drawGhosts () {
      for (const g of ghosts) {
        const u = easeInOut(Math.min(g.age / g.dur, 1))
        const gx = g.x0 + (membraneX - 6 - g.x0) * u
        ctx.globalAlpha = 0.7 * (1 - u * 0.25)
        ctx.strokeStyle = colors.text2
        ctx.lineWidth = 1.2
        traceScribble(gx - g.len, g.y, g.len, g.seed, 1)
        ctx.stroke()
      }
      ctx.globalAlpha = 1
    }

    function drawPackets (gapYRef) {
      for (const p of packets) {
        const u = easeInOut(Math.min(p.age / p.dur, 1))
        const px = p.x0 + (p.x1 - p.x0) * u
        const py = p.y0 + (p.y1 - p.y0) * u + Math.sin(u * Math.PI) * -6

        if (Math.abs(px - membraneX) < 14) gapYRef.y = py

        // trail
        for (let k = 5; k >= 1; k -= 1) {
          const uu = Math.max(u - k * 0.02, 0)
          const tx = p.x0 + (p.x1 - p.x0) * uu
          const ty = p.y0 + (p.y1 - p.y0) * uu + Math.sin(uu * Math.PI) * -6
          ctx.globalAlpha = (1 - k / 6) * 0.5
          ctx.fillStyle = colors.accent
          ctx.beginPath()
          ctx.arc(tx, ty, Math.max(2 - k * 0.3, 0.6), 0, Math.PI * 2)
          ctx.fill()
        }
        // head + glow
        const g = ctx.createRadialGradient(px, py, 0, px, py, 8)
        g.addColorStop(0, colors.hi)
        g.addColorStop(1, 'transparent')
        ctx.globalAlpha = 0.6
        ctx.fillStyle = g
        ctx.fillRect(px - 8, py - 8, 16, 16)
        ctx.globalAlpha = 1
        ctx.fillStyle = colors.hi
        ctx.beginPath()
        ctx.arc(px, py, 2.4, 0, Math.PI * 2)
        ctx.fill()

        // label riding the packet
        ctx.globalAlpha = 0.9
        ctx.fillStyle = colors.accent
        ctx.font = '500 8px "JetBrains Mono", monospace'
        ctx.fillText(p.label, px - 8, py - 7)
      }
      ctx.globalAlpha = 1
    }

    function drawShards (dt) {
      shards = shards.filter((s) => s.age < s.life)
      for (const s of shards) {
        s.age += dt
        s.x += s.vx * dt
        s.y += s.vy * dt
        s.vy += 60 * dt
        s.vx *= 0.96
        const k = 1 - s.age / s.life
        ctx.globalAlpha = k * 0.9
        ctx.strokeStyle = s.hot ? colors.danger : colors.dim
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(s.x, s.y)
        ctx.lineTo(s.x - s.vx * 0.03, s.y - s.vy * 0.03)
        ctx.stroke()
      }
      ctx.globalAlpha = 1
    }

    function drawRings () {
      rings = rings.filter((r) => t - r.at < 0.5)
      for (const r of rings) {
        const p = (t - r.at) / 0.5
        ctx.globalAlpha = (1 - p) * 0.7
        ctx.strokeStyle = r.color
        ctx.lineWidth = 1.4
        ctx.beginPath()
        ctx.arc(r.x, r.y, 4 + p * 15, 0, Math.PI * 2)
        ctx.stroke()
      }
      ctx.globalAlpha = 1
    }

    function drawFloaters () {
      floaters = floaters.filter((f) => t - f.at < 1.1)
      for (const f of floaters) {
        const p = (t - f.at) / 1.1
        ctx.globalAlpha = (1 - p) * 0.9
        ctx.fillStyle = colors.accent
        ctx.font = '600 9px "JetBrains Mono", monospace'
        ctx.fillText(f.label, f.x, f.y - p * 12)
      }
      ctx.globalAlpha = 1
    }

    // ── simulation steps ────────────────────────────────────────────────────

    function stepTyping (dt) {
      if (lines.length === 0) {
        lines.push({ progress: 0, len: 0.55 + Math.random() * 0.4, seed: Math.random() })
      }
      const line = lines[lines.length - 1]
      line.progress = Math.min(line.progress + dt * (0.55 + Math.random() * 0.2), 1)

      if (scrollShift > 0) {
        scrollShift = Math.max(scrollShift - dt * LINE_H * 5, 0)
      } else if (line.progress >= 1) {
        if (lines.length >= LINE_COUNT) {
          lines.shift()
          scrollShift = LINE_H
        }
        lines.push({ progress: 0, len: 0.55 + Math.random() * 0.4, seed: Math.random() })
      }
    }

    function stepGhosts (dt) {
      if (t >= nextGhostAt) {
        nextGhostAt = t + 2.6 + Math.random() * 0.9
        const source = lines[Math.max(lines.length - 2, 0)]
        ghosts.push({
          x0: chat.x + chat.w - 4,
          y: chat.y + 30 + Math.random() * (chat.h - 45),
          len: 30 + Math.random() * 14,
          seed: source ? source.seed : Math.random(),
          age: 0,
          dur: 0.85
        })
      }
      for (const g of ghosts) g.age += dt
      const arrived = ghosts.filter((g) => g.age >= g.dur)
      ghosts = ghosts.filter((g) => g.age < g.dur)
      for (const g of arrived) {
        // shatter against the membrane
        for (let i = 0; i < 13; i += 1) {
          const a = Math.PI * (0.65 + Math.random() * 0.7) // bounce back-left
          const sp = 30 + Math.random() * 60
          shards.push({
            x: membraneX - 4,
            y: g.y,
            vx: Math.cos(a) * sp,
            vy: Math.sin(a) * sp * 0.6 - 12,
            life: 0.4 + Math.random() * 0.4,
            age: 0,
            hot: Math.random() < 0.5
          })
        }
        rings.push({ x: membraneX, y: g.y, at: t, color: colors.danger })
        typeLine(LOG_BLOCKED[logBlockedIdx % LOG_BLOCKED.length])
        logBlockedIdx += 1
      }
    }

    function stepPackets (dt) {
      if (t >= nextPacketAt) {
        nextPacketAt = t + 2.1 + Math.random() * 0.7
        packetCount += 1
        const isVisit = packetCount % 4 === 0
        packets.push({
          x0: chat.x + chat.w - 6,
          y0: chat.y + chat.h - 14,
          x1: server.x + 10,
          y1: server.y + 21,
          age: 0,
          dur: 1.25,
          label: isVisit ? '+40' : '+5s',
          isVisit
        })
      }
      for (const p of packets) p.age += dt
      const arrived = packets.filter((p) => p.age >= p.dur)
      packets = packets.filter((p) => p.age < p.dur)
      for (const p of arrived) {
        serverFill[0] = serverFill[0] >= 1 ? 0.3 : serverFill[0] + 0.14
        serverFill[1] = Math.min(serverFill[1] + 0.04, 0.85)
        serverFill[2] = Math.min(serverFill[2] + 0.06, 0.7)
        rings.push({ x: p.x1, y: p.y1, at: t, color: colors.accent })
        floaters.push({ x: p.x1 + 4, y: p.y1 - 4, at: t, label: p.label })
        if (p.isVisit) {
          typeLine('\u2192 visit \u00b7 claude.ai \u00b7 +40 pts \u2192 queued')
        } else if (packetCount % 3 === 0) {
          typeLine('\u2192 batch \u2192 POST /api/extension/sync')
        } else {
          typeLine('\u2192 active_time \u00b7 claude.ai \u00b7 +5s \u2192 queued')
        }
      }
    }

    // ── frame loop ──────────────────────────────────────────────────────────

    function draw (dt) {
      ctx.clearRect(0, 0, W, H)
      colorTick += 1
      if (colorTick % 30 === 0) refreshColors()

      // base wire behind everything — traces the exact packet route
      const wx0 = chat.x + chat.w - 6
      const wy0 = chat.y + chat.h - 14
      const wx1 = server.x + 10
      const wy1 = server.y + 21
      ctx.setLineDash([2, 5])
      ctx.strokeStyle = colors.dim
      ctx.globalAlpha = 0.35
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let i = 0; i <= 24; i += 1) {
        const u = i / 24
        const px = wx0 + (wx1 - wx0) * u
        const py = wy0 + (wy1 - wy0) * u + Math.sin(u * Math.PI) * -6
        if (i === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      }
      ctx.stroke()
      ctx.setLineDash([])
      ctx.globalAlpha = 1

      const gapYRef = { y: null }
      drawGhosts()
      drawPackets(gapYRef)
      drawMembrane(gapYRef.y)
      drawChat()
      drawServer()
      drawShards(dt)
      drawRings()
      drawFloaters()
    }

    function loop (nowMs) {
      const now = nowMs / 1000
      const dt = Math.min(Math.max(now - lastNow, 0), 0.05)
      lastNow = now
      t += dt

      stepTyping(dt)
      stepGhosts(dt)
      stepPackets(dt)
      draw(dt)

      rafId = requestAnimationFrame(loop)
    }

    function start () {
      if (!ctx || !stage) return
      stop()
      refreshColors()
      setupCanvas()

      if (reducedMotion.matches) {
        // one legible still: mid-typing chat, one packet on the wire
        lines = [
          { progress: 1, len: 0.9, seed: 0.2 },
          { progress: 1, len: 0.7, seed: 0.5 },
          { progress: 0.6, len: 0.8, seed: 0.8 }
        ]
        packets = [{ x0: chat.x + chat.w - 6, y0: chat.y + chat.h - 14, x1: server.x + 10, y1: server.y + 21, age: 0.6, dur: 1.25, label: '+5s' }]
        draw(0)
        packets = []
        typeLine('only the tool domain and seconds cross this line')
        return
      }

      lastNow = performance.now() / 1000
      rafId = requestAnimationFrame(loop)
      typeLine('watching the wire\u2026')
    }

    function stop () {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null }
      clearInterval(typeTimer)
      t = 0
      lines = []
      ghosts = []
      packets = []
      shards = []
      rings = []
      floaters = []
      serverFill = [0.15, 0.05, 0.1]
      nextGhostAt = 1.6
      nextPacketAt = 0.7
      packetCount = 0
      scrollShift = 0
      if (ctx) ctx.clearRect(0, 0, W, H)
    }

    return { start, stop }
  })()

  // ── Payload inspector — types the literal sync event ─────────────────────
  //
  //   Mirrors lib/sync-queue.js queueEvent(): type, domain, duration, score,
  //   timestamp, id are the ENTIRE event object. The timestamp is the real
  //   current time and the id a real random UUID, because nothing here is a
  //   mock-up of something bigger — this is the whole thing.

  const payloadInspector = (() => {
    const codeEl = document.querySelector('#payloadCode code')
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

    const SCENARIOS = [
      { type: 'active_time', domain: 'claude.ai',         duration: 5000,   score: 5 },
      { type: 'visit',       domain: 'chatgpt.com',       duration: 34210,  score: 40 },
      { type: 'active_time', domain: 'gemini.google.com', duration: 5000,   score: 5 },
      { type: 'visit',       domain: 'cursor.com',        duration: 128040, score: 40 }
    ]

    const TYPE_TICK_MS = 16
    const CHARS_PER_TICK = 3
    const HOLD_MS = 3400

    let timer = null
    let holdTimer = null
    let scenarioIdx = 0

    function shortUuidLocal () {
      try { return crypto.randomUUID().slice(0, 13) + '\u2026' } catch { return '3f9c2d1e-8a41\u2026' }
    }

    function fmtSeconds (ms) {
      const s = ms / 1000
      return s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`
    }

    // token stream: [{ text, cls }] — cls maps to .payload-code colors
    function eventTokens (ev) {
      const comment = {
        type:     ev.type === 'visit' ? '// you showed up' : '// you were active',
        domain:   '// host only',
        duration: `// = ${fmtSeconds(ev.duration)} active`,
        score:    '// points'
      }
      return [
        { text: '{\n', cls: 'c' },
        { text: '  "type"', cls: 'k' }, { text: ': ', cls: 'c' },
        { text: `"${ev.type}"`, cls: 's' }, { text: ',', cls: 'c' },
        { text: `  ${comment.type}\n`, cls: 'c' },
        { text: '  "domain"', cls: 'k' }, { text: ': ', cls: 'c' },
        { text: `"${ev.domain}"`, cls: 's' }, { text: ',', cls: 'c' },
        { text: `  ${comment.domain}\n`, cls: 'c' },
        { text: '  "duration"', cls: 'k' }, { text: ': ', cls: 'c' },
        { text: String(ev.duration), cls: 'n' }, { text: ',', cls: 'c' },
        { text: `  ${comment.duration}\n`, cls: 'c' },
        { text: '  "score"', cls: 'k' }, { text: ': ', cls: 'c' },
        { text: String(ev.score), cls: 'n' }, { text: ',', cls: 'c' },
        { text: `  ${comment.score}\n`, cls: 'c' },
        { text: '  "timestamp"', cls: 'k' }, { text: ': ', cls: 'c' },
        { text: String(Date.now()), cls: 'n' }, { text: ',\n', cls: 'c' },
        { text: '  "id"', cls: 'k' }, { text: ': ', cls: 'c' },
        { text: `"${shortUuidLocal()}"`, cls: 's' }, { text: '\n', cls: 'c' },
        { text: '}', cls: 'c' }
      ]
    }

    function renderInstant (tokens) {
      codeEl.replaceChildren(...tokens.map((tok) => {
        const span = document.createElement('span')
        span.className = tok.cls
        span.textContent = tok.text
        return span
      }))
    }

    function typeTokens (tokens, done) {
      codeEl.replaceChildren()
      let tokenIdx = 0
      let charIdx = 0
      let span = null

      timer = setInterval(() => {
        for (let n = 0; n < CHARS_PER_TICK; n += 1) {
          if (tokenIdx >= tokens.length) {
            clearInterval(timer)
            timer = null
            done()
            return
          }
          const tok = tokens[tokenIdx]
          if (!span) {
            span = document.createElement('span')
            span.className = tok.cls
            codeEl.appendChild(span)
          }
          charIdx += 1
          span.textContent = tok.text.slice(0, charIdx)
          if (charIdx >= tok.text.length) {
            tokenIdx += 1
            charIdx = 0
            span = null
          }
        }
      }, TYPE_TICK_MS)
    }

    function cycle () {
      const tokens = eventTokens(SCENARIOS[scenarioIdx % SCENARIOS.length])
      scenarioIdx += 1
      typeTokens(tokens, () => {
        holdTimer = setTimeout(cycle, HOLD_MS)
      })
    }

    function start () {
      if (!codeEl) return
      stop()
      if (reducedMotion.matches) {
        renderInstant(eventTokens(SCENARIOS[0]))
        return
      }
      cycle()
    }

    function stop () {
      if (timer) { clearInterval(timer); timer = null }
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null }
      if (codeEl) codeEl.replaceChildren()
      scenarioIdx = 0
    }

    return { start, stop }
  })()

  // ─── RENDERERS ───────────────────────────────────────────────────────────

  function renderOnboardDeviceId () {
    onboardDeviceId.textContent = device.deviceUuid || 'generating…'
    onboardCopyBtn.disabled = !device.deviceUuid
  }

  function renderLevel () {
    const xp = stats.totalScore
    const level = levelFromXp(xp)
    const currentFloor = xpForLevel(level)
    const nextCeiling = xpForLevel(level + 1)
    const span = nextCeiling - currentFloor
    const progress = span > 0 ? Math.min((xp - currentFloor) / span, 1) : 0

    levelNum.textContent = String(level)
    rankTitle.textContent = RANK_TITLES[Math.min(level, RANK_TITLES.length) - 1]
    xpBarFill.style.width = `${Math.round(progress * 100)}%`

    const remaining = Math.max(nextCeiling - xp, 0)
    xpCaption.replaceChildren()
    const remainingEl = document.createElement('b')
    remainingEl.textContent = formatNumber(remaining)
    xpCaption.append(remainingEl, ` pts to Lv ${level + 1}`)
  }

  function renderTools () {
    const tools = stats.toolsToday
    // Rows show only the top 4 tools, but the "N active" label counts all of
    // them — slicing before counting made 6 tools read as "4 active".
    const shown = tools.slice(0, 4)
    toolsEmpty.style.display = tools.length === 0 ? 'block' : 'none'
    toolsCount.textContent = tools.length > 0 ? `${tools.length} active` : ''

    const maxScore = shown.length > 0 ? Math.max(...shown.map((t) => t.score), 1) : 1
    // Built with DOM APIs (not an innerHTML template): tool names derive from
    // stored domain strings, which must never be parsed as HTML.
    toolsList.replaceChildren(...shown.map((tool) => {
      const pct = Math.max(Math.round((tool.score / maxScore) * 100), 5)

      const row = document.createElement('div')
      row.className = 'tool-row'

      const name = document.createElement('span')
      name.className = 'tool-name'
      name.title = tool.name
      name.textContent = tool.name

      const bar = document.createElement('span')
      bar.className = 'tool-bar'
      const fill = document.createElement('span')
      fill.className = 'fill'
      fill.style.width = `${pct}%`
      bar.appendChild(fill)

      const meta = document.createElement('span')
      meta.className = 'tool-meta'
      meta.textContent = tool.ms > 0 ? formatDuration(tool.ms) : `${tool.visits}×`

      row.append(name, bar, meta)
      return row
    }))
  }

  function renderSyncRow () {
    const queued = device.queueSize
    if (queued > 0) {
      syncStateText.textContent = `${queued} event${queued === 1 ? '' : 's'} queued`
    } else {
      syncStateText.textContent = 'Synced'
    }
    syncDetail.textContent = `last sync ${formatRelative(stats.lastSync)}`
  }

  function renderLive () {
    // A device without a sync token can't ingest — surface the relink card so
    // the user re-links via the dashboard (which issues a fresh token).
    // "Registered but token missing/revoked" is a distinct state from "never
    // linked": sync is silently blocked, so never present it as healthy.
    const tokenMissing = device.isRegistered && !device.hasSyncToken
    const connected = isLinked()
    relinkCard.hidden = connected
    liveContent.style.display = connected ? 'block' : 'none'

    if (tokenMissing) {
      setStatusPill('error', 'Relink needed')
      if (relinkTitle) relinkTitle.textContent = 'Relink needed.'
      if (relinkBody) {
        relinkBody.textContent =
          'This device\u2019s sync credential is no longer valid \u2014 this happens after signing out or switching accounts on cribble.dev. Sign in on the dashboard to relink; new activity is paused until then.'
      }
    } else if (!connected) {
      setStatusPill('setup', 'Not linked')
      if (relinkTitle) relinkTitle.textContent = 'Device not linked.'
      if (relinkBody) {
        relinkBody.textContent =
          'Sign in on the cribble.dev dashboard to link this device and start earning points \u2014 the link completes automatically.'
      }
    } else {
      setStatusPill('live', 'Live')
    }

    // Settings drawer content stays live even when unlinked — switching the
    // API host is part of the relink path.
    deviceShort.textContent = shortUuid(device.deviceUuid)
    apiHostLabel.textContent = apiBaseUrl.replace(/^https?:\/\//, '')
    renderApiSegmented()

    if (!connected) return

    todayXp.textContent = formatNumber(stats.todayScore)
    totalXpEl.textContent = formatCompact(stats.totalScore)
    totalVisitsEl.textContent = formatCompact(stats.totalVisits)
    streakValue.textContent = `${stats.streakDays}d`
    activeTimeValue.textContent = formatDuration(stats.todayActiveMs)

    renderLevel()
    renderTools()
    renderSyncRow()
  }

  function renderApiSegmented () {
    $$('#apiSegmented button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.apiPick === apiBaseUrl)
    })
  }

  // ─── LIVE LOOPS ──────────────────────────────────────────────────────────

  async function refreshAll () {
    await refreshDevice()
    await refreshPrefs()
    if (currentScreen === 'live') renderLive()
    if (currentScreen === 'link') renderOnboardDeviceId()
  }

  function startLiveLoop () {
    stopLiveLoop()
    refreshAll()
    liveTimer = setInterval(refreshAll, LIVE_REFRESH_MS)
  }
  function stopLiveLoop () {
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null }
  }

  function advanceToLive () {
    stopLinkPolling()
    void markOnboarded().then(() => {
      showScreen('done')
      setTimeout(() => showScreen('live'), 1800)
    })
  }

  // Registration confirmed while on the link screen: stop polling, let the
  // handshake scene play its SYN → SYN·ACK → ACK sequence, then advance.
  let linkCelebrating = false

  function triggerLinkSuccess () {
    if (linkCelebrating || currentScreen !== 'link') return
    linkCelebrating = true
    stopLinkPolling()
    setStatusPill('live', 'Linked')
    handshake.engage(advanceToLive)
  }

  function startLinkPolling () {
    stopLinkPolling()
    linkCelebrating = false
    handshake.startSearch()
    refreshAll().then(() => {
      renderOnboardDeviceId()
      handshake.setHost(apiBaseUrl)
      if (isLinked()) triggerLinkSuccess()
    })
    linkPollTimer = setInterval(async () => {
      await refreshAll()
      renderOnboardDeviceId()
      if (isLinked()) triggerLinkSuccess()
    }, LINK_POLL_MS)
  }
  function stopLinkPolling () {
    if (linkPollTimer) { clearInterval(linkPollTimer); linkPollTimer = null }
  }

  // ─── EVENT WIRES ─────────────────────────────────────────────────────────

  $$('[data-go]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.go
      if (target) showScreen(target)
    })
  })

  themeBtn?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
    void setTheme(next)
  })

  themeSegmented?.addEventListener('click', (event) => {
    const pick = event.target?.dataset?.themePick
    if (pick === 'light' || pick === 'dark') void setTheme(pick)
  })

  apiSegmented?.addEventListener('click', async (event) => {
    const pick = event.target?.dataset?.apiPick
    if (!pick || !API_HOSTS.includes(pick) || pick === apiBaseUrl) return

    apiBaseUrl = pick
    renderApiSegmented()
    apiHostLabel.textContent = pick.replace(/^https?:\/\//, '')
    try { await chrome.storage.local.set({ apiBaseUrl: pick }) } catch {}

    // Verify against the new host right away so the link state shown is for
    // this host, not a stale one. Tokens are per-host, so flipping typically
    // surfaces the relink card until the dashboard handshake re-issues one.
    // force skips the 5s reconcile cooldown, which the popup-open reconcile
    // has usually just armed — without it this check returns the OLD host's
    // cached result.
    await bgSend({ type: 'RECONCILE_REGISTRATION', force: true })
    await refreshAll()
  })

  onboardCopyBtn?.addEventListener('click', async () => {
    if (!device.deviceUuid) return
    try {
      await navigator.clipboard.writeText(device.deviceUuid)
      onboardCopyBtn.classList.add('copied')
      onboardCopyBtn.textContent = 'Copied'
      setTimeout(() => {
        onboardCopyBtn.textContent = 'Copy'
        onboardCopyBtn.classList.remove('copied')
      }, 1500)
    } catch {
      onboardCopyBtn.textContent = 'Copy?'
    }
  })

  function openDashboard () {
    chrome.tabs.create({ url: `${apiBaseUrl}/dashboard` })
  }
  openDashboardOnb?.addEventListener('click', openDashboard)
  openDashboardLive?.addEventListener('click', openDashboard)

  openPrivacyLive?.addEventListener('click', () => {
    privacyFromLive = true
    showScreen('privacy')
  })

  settingsBtn?.addEventListener('click', () => {
    settingsOpen = !settingsOpen
    settingsPanel.classList.toggle('open', settingsOpen)
  })

  resetBtn?.addEventListener('click', async () => {
    await resetDeviceLink()
    settingsOpen = false
    settingsPanel.classList.remove('open')
    showScreen('link')
  })

  relinkBtn?.addEventListener('click', () => {
    showScreen('link')
  })

  // ── Sync orb — floating "AI confirming" bubble ───────────────────────────
  //
  //   A Siri-style orb (three drifting sine-lobes on canvas) with an ASCII
  //   waveform underneath. Lives in a frosted pill anchored to the bottom of
  //   the popup. States: thinking (animated) → success (check pop) / error.

  const syncOrb = (() => {
    const overlay = $('syncOrbOverlay')
    const canvas  = $('syncOrbCanvas')
    const titleEl = $('syncOrbTitle')
    const waveEl  = $('syncOrbWave')
    const ctx     = canvas?.getContext('2d')

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

    const WAVE_GLYPHS  = ' ▁▂▃▄▅▆▇█'
    const WAVE_COLS    = 14
    const WAVE_TICK_MS = 90
    const WAVE_IDLE    = '▁▁▂▁▁▁▂▁▁▁▁▂▁▁'

    let rafId = null
    let waveTimer = null
    let hideTimer = null
    let t = 0

    function accentColor () {
      return getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#ff5c16'
    }

    function setupCanvas () {
      const dpr = window.devicePixelRatio || 1
      const size = 34
      canvas.width = size * dpr
      canvas.height = size * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      return size
    }

    // Three overlapping lobes, each a circle whose radius is modulated by a
    // travelling sine — the classic "voice assistant is listening" look.
    function drawOrb (size) {
      const cx = size / 2
      const cy = size / 2
      const base = size * 0.30
      const color = accentColor()

      ctx.clearRect(0, 0, size, size)
      ctx.globalCompositeOperation = 'lighter'

      const lobes = [
        { speed: 1.9,  freq: 3, amp: 2.6, phase: 0.0, alpha: 0.55 },
        { speed: -1.3, freq: 4, amp: 2.0, phase: 2.1, alpha: 0.40 },
        { speed: 2.6,  freq: 2, amp: 3.0, phase: 4.2, alpha: 0.30 }
      ]

      for (const lobe of lobes) {
        ctx.beginPath()
        for (let step = 0; step <= 64; step += 1) {
          const theta = (step / 64) * Math.PI * 2
          const wobble = Math.sin(theta * lobe.freq + t * lobe.speed + lobe.phase) * lobe.amp
          const breathe = Math.sin(t * 1.4 + lobe.phase) * 0.8
          const r = base + wobble + breathe
          const x = cx + Math.cos(theta) * r
          const y = cy + Math.sin(theta) * r
          if (step === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.closePath()
        ctx.globalAlpha = lobe.alpha
        ctx.fillStyle = color
        ctx.fill()
      }

      // bright pulsing core
      const coreR = base * (0.42 + Math.sin(t * 2.2) * 0.06)
      const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR * 2)
      glow.addColorStop(0, color)
      glow.addColorStop(1, 'transparent')
      ctx.globalAlpha = 0.9
      ctx.fillStyle = glow
      ctx.beginPath()
      ctx.arc(cx, cy, coreR * 2, 0, Math.PI * 2)
      ctx.fill()

      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
    }

    function waveFrame () {
      let line = ''
      for (let col = 0; col < WAVE_COLS; col += 1) {
        const v =
          Math.sin(t * 3.1 + col * 0.9) * 0.5 +
          Math.sin(t * 5.3 - col * 0.6) * 0.3 +
          (Math.random() - 0.5) * 0.35
        const idx = Math.round(((v + 1.15) / 2.3) * (WAVE_GLYPHS.length - 1))
        line += WAVE_GLYPHS[Math.max(0, Math.min(WAVE_GLYPHS.length - 1, idx))]
      }
      return line
    }

    function startTickers () {
      if (reducedMotion.matches) {
        waveEl.textContent = WAVE_IDLE
        drawOrb(setupCanvas()) // single static frame
        return
      }
      const size = setupCanvas()
      const loop = () => {
        t += 0.045
        drawOrb(size)
        rafId = requestAnimationFrame(loop)
      }
      rafId = requestAnimationFrame(loop)
      waveTimer = setInterval(() => { waveEl.textContent = waveFrame() }, WAVE_TICK_MS)
      waveEl.textContent = waveFrame()
    }

    function stopTickers () {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null }
      if (waveTimer) { clearInterval(waveTimer); waveTimer = null }
    }

    function show (title) {
      if (!overlay || !ctx) return
      clearTimeout(hideTimer)
      stopTickers()
      overlay.classList.remove('leaving', 'success', 'error')
      titleEl.textContent = title
      overlay.hidden = false
      startTickers()
    }

    function settle (state, title, dismissAfterMs) {
      if (!overlay || !ctx) return
      stopTickers()
      overlay.classList.add(state) // 'success' | 'error'
      titleEl.textContent = title
      waveEl.textContent = WAVE_IDLE
      clearTimeout(hideTimer)
      hideTimer = setTimeout(hide, dismissAfterMs)
    }

    function hide () {
      // Tickers stop before the hidden check: a hide() that finds the overlay
      // already hidden must still kill the rAF loop and wave interval, or they
      // keep running invisibly.
      stopTickers()
      if (!overlay || overlay.hidden) return
      if (reducedMotion.matches) {
        overlay.hidden = true
        overlay.classList.remove('leaving', 'success', 'error')
        return
      }
      overlay.classList.add('leaving')
      // Tracked via hideTimer so show() can cancel the fade — an anonymous
      // timeout here could hide the orb mid-sync when Sync is clicked again
      // within the 320ms fade-out.
      hideTimer = setTimeout(() => {
        overlay.hidden = true
        overlay.classList.remove('leaving', 'success', 'error')
      }, 320)
    }

    // Quick confirmation pulse for background syncs (no thinking phase).
    function pulse (title, dismissAfterMs) {
      if (!overlay || !ctx) return
      show(title)
      settle('success', title, dismissAfterMs)
    }

    return { show, settle, hide, pulse }
  })()

  // ── Sync animation orchestration ─────────────────────────────────────────
  //
  //   click → orb rises: [thinking] (Siri lobes + ASCII wave)   ≥ 1100ms
  //         → [success]  (orb morphs into check, wave settles)  ≈ 1400ms
  //         → orb sinks away
  //
  //   Background syncs (30s alarm) show a short confirmation pulse instead.

  const SYNC_MIN_BUSY_MS   = 1100
  const SYNC_SUCCESS_MS    = 1400
  const SYNC_BG_PULSE_MS   = 1600

  let manualSyncBusy = false

  function flashStats () {
    [todayXp.parentElement, totalXpEl].forEach((el) => {
      if (!el) return
      el.classList.remove('flash')
      void el.offsetWidth // restart the animation
      el.classList.add('flash')
    })
  }

  function syncResultTitle (resp) {
    if (!resp || resp.success === false) return 'Sync failed'
    const n = Number(resp.processed || 0)
    if (n > 0) return `Synced ${n} event${n === 1 ? '' : 's'}`
    return 'Up to date'
  }

  syncBtn?.addEventListener('click', async () => {
    if (manualSyncBusy) return
    manualSyncBusy = true

    syncBtn.classList.remove('success', 'error')
    syncBtn.classList.add('syncing')
    syncBtnText.textContent = 'Syncing'
    syncOrb.show('Syncing')

    const started = performance.now()
    const resp = await bgSend({ type: 'FORCE_SYNC' })

    const elapsed = performance.now() - started
    await new Promise((r) => setTimeout(r, Math.max(SYNC_MIN_BUSY_MS - elapsed, 0)))

    await refreshAll()

    const failed = !resp || resp.success === false
    syncBtn.classList.remove('syncing')
    syncBtn.classList.add(failed ? 'error' : 'success')
    syncBtnText.textContent = failed ? 'Failed' : 'Done'
    syncOrb.settle(failed ? 'error' : 'success', syncResultTitle(resp), SYNC_SUCCESS_MS)
    if (!failed) flashStats()

    setTimeout(() => {
      syncBtn.classList.remove('success', 'error')
      syncBtnText.textContent = 'Sync'
      manualSyncBusy = false
    }, SYNC_SUCCESS_MS)
  })

  // ─── BACKGROUND PUSH UPDATES ─────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return

    if (message.type === 'REALTIME_UPDATE' && message.data) {
      stats.totalScore = Number(message.data.totalScore ?? stats.totalScore)
      stats.todayScore = Number(message.data.todayScore ?? stats.todayScore)
      if (typeof message.data.todayActiveTime === 'number') {
        stats.todayActiveMs = message.data.todayActiveTime
      }
      if (currentScreen === 'live') renderLive()
      return
    }

    if (message.type === 'SCORE_UPDATE' && message.data) {
      stats.totalScore = Number(message.data.newScore ?? stats.totalScore)
      stats.todayScore = Number(message.data.todayScore ?? stats.todayScore)
      if (currentScreen === 'live') renderLive()
      return
    }

    if (message.type === 'QUEUE_SIZE_CHANGED' && typeof message.queueSize === 'number') {
      device.queueSize = message.queueSize
      if (currentScreen === 'live') renderSyncRow()
      return
    }

    // Background sync (30s alarm / opportunistic) finished while popup is open:
    // confirm it with a short orb pulse. Manual syncs run their own sequence.
    if (message.type === 'SYNC_COMPLETE') {
      if (currentScreen === 'live' && !manualSyncBusy && Number(message.processed || 0) > 0) {
        syncOrb.pulse(syncResultTitle(message), SYNC_BG_PULSE_MS)
        void refreshAll()
      }
      return
    }

    if (message.type === 'RELINK_REQUIRED') {
      device = { ...device, hasSyncToken: false }
      if (currentScreen === 'live') renderLive()
      return
    }

    // A different account just linked this device: the background dropped the
    // old account's queue and cached stats, so re-read everything instead of
    // keeping the previous user's numbers on screen.
    if (message.type === 'ACCOUNT_SWITCHED') {
      stats = {
        totalScore: 0,
        todayScore: 0,
        totalVisits: 0,
        todayActiveMs: 0,
        streakDays: 0,
        lastSync: null,
        toolsToday: []
      }
      void refreshAll()
      return
    }

    if (message.type === 'REGISTRATION_CHANGED') {
      device = {
        ...device,
        deviceUuid: typeof message.deviceUuid === 'string' ? message.deviceUuid : device.deviceUuid,
        userId: typeof message.userId === 'number' ? message.userId : null,
        isRegistered: !!message.isDeviceRegistered,
        hasSyncToken: !!message.hasSyncToken
      }

      if (currentScreen === 'link') {
        renderOnboardDeviceId()
        if (isLinked()) triggerLinkSuccess()
      } else if (currentScreen === 'live') {
        renderLive()
      }
    }
  })

  // ─── BOOT ────────────────────────────────────────────────────────────────

  async function boot () {
    await initTheme()

    try {
      versionLabel.textContent = `v${chrome.runtime.getManifest().version}`
    } catch {}

    const prefs = await refreshPrefs()
    await refreshDevice()

    if (prefs.onboarded) {
      showScreen('live')
      return
    }

    const candidate = prefs.resumeScreen
    if (candidate && WIZARD_STEPS.includes(candidate)) {
      showScreen(candidate)
    } else {
      // True first open: play the liquid-metal boot intro over the welcome
      // screen. Resumed wizard sessions and onboarded users skip it.
      intro.play()
      showScreen('welcome')
    }
  }

  document.addEventListener('DOMContentLoaded', boot)
  if (document.readyState !== 'loading') boot()
})()
