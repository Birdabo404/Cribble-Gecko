const AI_DOMAINS = [
  "chat.openai.com",
  "claude.ai", 
  "gemini.google.com",
  "bard.google.com",
  "www.deepseek.com",
  "deepseek.com",
  "chat.deepseek.com",
  "cursor.sh",
  "copilot.github.com",
  "github.com/features/copilot",
  "openai.com",
  "anthropic.com",
  "perplexity.ai",
  "you.com",
  "character.ai",
  "poe.com",
  "replika.ai",
  "jasper.ai",
  "writesonic.com",
  "copy.ai",
  "rytr.me",
  "chatbot.com",
  "huggingface.co",
  "cohere.ai",
  "ai21.com",
  "together.ai",
  "mistral.ai",
  "groq.com",
  "replicate.com",
  "runpod.io",
  "beta.character.ai",
  "chat.lmsys.org",
  "chatgpt.com",
  "phind.com",
  "codeium.com",
  "tabnine.com",
  "github.com/copilot",
  "labs.openai.com",
  "playground.openai.com",
  "beta.openai.com",
  "lovable.ai"
];

// --- QUARTERLY LEADERBOARD: 100M in 3 months (FIXED RATES) ---
const SCORE_RULES = {
  ACTIVE_MS: 0.001,             // 1 pt/sec = 3,600 pts/hour (reasonable active scoring)
  VISIT: 50,                    // 50 pts per visit (down from 400)  
  UNIQUE_TOOL_BONUS: 200        // 200 pts first time per tool per day (down from 2000)
};

// Maximum score cap (100 million points)
const MAX_SCORE = 100_000_000;

// Daily limits to prevent grinding abuse but allow ~274k/day for reaching 100M in 1 year
const DAILY_LIMITS = {
  MAX_ACTIVE_POINTS: 100_000,   // ~28 hours max elapsed time per day (100k ÷ 3600)
  MAX_VISIT_POINTS: 10_000,     // ~200 visits max per day (10k ÷ 50)
  MAX_UNIQUE_BONUS: 5_000,      // ~25 unique tools max per day (5k ÷ 200)
  MAX_TOTAL_DAILY: 150_000      // 150k daily cap (allows steady progress)
};

// 3-month seasons - Update this date to your actual launch date
const SEASON_START = new Date('2024-12-01'); // Current season start (adjust for production launch)
const SEASON_LENGTH_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

// Anti-reload protection constants
const VISIT_DEBOUNCE_MS = 30 * 1000; // 30 seconds
const MIN_ONPAGE_MS = 2 * 1000; // 2 seconds

// Reduced multipliers since base rates are higher
const STREAK_MULTIPLIERS = [
  { days: 60, multiplier: 1.5 }, // late-quarter bonus
  { days: 30, multiplier: 1.3 },
  { days: 14, multiplier: 1.2 },
  { days: 7,  multiplier: 1.1 },
  { days: 0,  multiplier: 1 }
];

function getStreakMultiplier(streak) {
  for (const tier of STREAK_MULTIPLIERS) {
    if (streak >= tier.days) return tier.multiplier;
  }
  return 1;
}

// Quarterly rank progression (adjusted for new scoring rates)
const SCORE_RANKS = [
  { min: 0,           title: 'Rookie' },
  { min: 1_000_000,   title: 'Developer' },      // 1M (~7 days of good usage)
  { min: 5_000_000,   title: 'Senior Dev' },     // 5M (~33 days)  
  { min: 15_000_000,  title: 'Tech Lead' },      // 15M (~100 days)
  { min: 35_000_000,  title: 'Architect' },      // 35M (~233 days)
  { min: 60_000_000,  title: 'Principal' },      // 60M (~400 days)
  { min: 100_000_000, title: 'AI Overlord' }     // 100M (~667 days)
];

function calculateRankByScore(score) {
  // Iterate descending so we return the highest applicable title
  for (let i = SCORE_RANKS.length - 1; i >= 0; i--) {
    if (score >= SCORE_RANKS[i].min) return SCORE_RANKS[i].title;
  }
  return SCORE_RANKS[0].title;
}

// QUARTERLY RESET SYSTEM
function getCurrentSeason() {
  const now = Date.now();
  const seasonNumber = Math.floor((now - SEASON_START.getTime()) / SEASON_LENGTH_MS) + 1;
  const seasonStart = new Date(SEASON_START.getTime() + (seasonNumber - 1) * SEASON_LENGTH_MS);
  const seasonEnd = new Date(seasonStart.getTime() + SEASON_LENGTH_MS);
  
  return {
    season: seasonNumber,
    start: seasonStart,
    end: seasonEnd,
    daysRemaining: Math.ceil((seasonEnd.getTime() - now) / (24 * 60 * 60 * 1000))
  };
}

function checkSeasonReset(userStats) {
  const currentSeason = getCurrentSeason();
  
  // If user is from previous season, reset their score
  if (!userStats.season || userStats.season < currentSeason.season) {
    return {
      ...userStats,
      totalScore: 0,
      season: currentSeason.season,
      seasonStartDate: currentSeason.start.toISOString(),
      // Keep some stats but reset competitive ones
      prevSeasonScore: userStats.totalScore || 0,
      prevSeasonRank: userStats.rank || 'Rookie',
      dailyScores: {} // Reset daily tracking
    };
  }
  
  return userStats;
}

// Utility to determine streak value & update storage date
async function updateStreak(today) {
  const res = await chrome.storage.local.get(['lastActive', 'userStats']);
  const lastActive = res.lastActive || today;
  const userStats = res.userStats || {};

  // Calculate days difference (ignoring timezone nuances)
  const diffDays = (new Date(today) - new Date(lastActive)) / 86_400_000;
  if (diffDays === 1) {
    userStats.streak = (userStats.streak || 0) + 1;
  } else if (diffDays > 1) {
    userStats.streak = 1; // reset streak
  } else if (userStats.streak === undefined) {
    userStats.streak = 1;
  }

  await chrome.storage.local.set({ userStats, lastActive: today });
  return userStats.streak;
}

// --- NEW: Telemetry upload config ---
const CRIBBLE_API_URL = 'https://cribble.dev/api/events/bulk';
let extensionUserId = null;
const pendingEvents = [];

// Initialise / load persistent userId
chrome.storage.local.get(['userId'], (res) => {
  if (res.userId) {
    extensionUserId = res.userId;
  } else {
    extensionUserId = crypto.randomUUID();
    chrome.storage.local.set({ userId: extensionUserId });
  }
});

// Track time spent on sites with activity detection
let activeTabData = {};
let realtimeInterval = null;
let batchUploadInterval = null;
let CRIBBLE_ENABLED = null; // FIX: Start as null (pending) instead of false to allow initialization
let isInitialized = false;
let lastTelemetryError = 0; // Track last telemetry error time

// FIX: Track content script injection to prevent spam
let injectedTabs = new Set(); // Track which tabs have content scripts

// Storage operation mutex to prevent race conditions
let storageOperationLock = false;

// Anti-reload protection cache
const lastVisitTimes = {}; // key => timestamp
const lastResumeTime = {}; // Debounce resumeTimeTracking calls
const RESUME_DEBOUNCE_MS = 1000; // 1 second debounce

// FIX: Add memory management for cache objects to prevent unbounded growth
const CACHE_CLEANUP_INTERVAL = 60 * 60 * 1000; // 1 hour
const CACHE_MAX_AGE = 24 * 60 * 60 * 1000; // 24 hours
const CACHE_MAX_SIZE = 1000; // Maximum entries per cache

function cleanupCaches() {
  const now = Date.now();
  
  // Clean up lastVisitTimes - remove entries older than 24 hours
  Object.keys(lastVisitTimes).forEach(key => {
    if (now - lastVisitTimes[key] > CACHE_MAX_AGE) {
      delete lastVisitTimes[key];
    }
  });
  
  // Clean up lastResumeTime - remove entries older than 1 hour (debounce only needs recent entries)
  Object.keys(lastResumeTime).forEach(key => {
    if (now - lastResumeTime[key] > 60 * 60 * 1000) {
      delete lastResumeTime[key];
    }
  });
  
  // If still too large, remove oldest entries
  if (Object.keys(lastVisitTimes).length > CACHE_MAX_SIZE) {
    const sortedEntries = Object.entries(lastVisitTimes).sort((a, b) => a[1] - b[1]);
    const toRemove = sortedEntries.slice(0, sortedEntries.length - CACHE_MAX_SIZE);
    toRemove.forEach(([key]) => delete lastVisitTimes[key]);
  }
  
  if (Object.keys(lastResumeTime).length > CACHE_MAX_SIZE) {
    const sortedEntries = Object.entries(lastResumeTime).sort((a, b) => a[1] - b[1]);
    const toRemove = sortedEntries.slice(0, sortedEntries.length - CACHE_MAX_SIZE);
    toRemove.forEach(([key]) => delete lastResumeTime[key]);
  }
  
  console.log(`[Cribble] Cache cleanup: ${Object.keys(lastVisitTimes).length} visit entries, ${Object.keys(lastResumeTime).length} resume entries`);
}

// Start cache cleanup timer
let cacheCleanupInterval = null;
function startCacheCleanup() {
  if (cacheCleanupInterval) clearInterval(cacheCleanupInterval);
  cacheCleanupInterval = setInterval(cleanupCaches, CACHE_CLEANUP_INTERVAL);
}

function stopCacheCleanup() {
  if (cacheCleanupInterval) {
    clearInterval(cacheCleanupInterval);
    cacheCleanupInterval = null;
  }
}

// STEP 1: Initialize storage on install
chrome.runtime.onInstalled.addListener((details) => {
  // Only reset storage on actual install or update, not on developer reload
  if (details.reason === 'install' || details.reason === 'update') {
    const today = new Date().toISOString().split('T')[0];
    chrome.storage.local.set({ 
      dailyStats: {},
      timeTracking: {},
      activeTimeTracking: {},
      totalScore: 100,
      lastActive: today,
      cribbleEnabled: false, // Always start disabled
      hasBeenInitialized: true,
      userStats: {
        totalVisits: 0,
        totalTimeSpent: 0,
        elapsedTimeSpent: 0,
        streak: 1,
        rank: 'Novice',
        totalScore: 0,
        lastActiveAt: Date.now()
      }
    }, () => {
      console.log(`[Cribble] Extension ${details.reason} - disabled by default`);
      // Force initialization after storage is set
      initializeExtension();
    });
  } else {
    console.log(`[Cribble] Extension reload detected (reason: ${details.reason}) - skipping storage reset`);
  }
});

// STEP 4: Robust timer management functions
function startTimers() {
  console.log('[Cribble] Starting timers...');
  
  // Start realtime updates
  if (realtimeInterval) {
    console.log('[Cribble] Clearing existing realtime interval');
    clearInterval(realtimeInterval);
  }
  realtimeInterval = setInterval(() => {
    updateActiveTimers();
    broadcastTimeUpdate();
    saveCurrentProgress();
  }, 1000);
  console.log('[Cribble] Realtime timer started');
  
  // Start batch upload
  if (batchUploadInterval) {
    console.log('[Cribble] Clearing existing batch upload interval');
    clearInterval(batchUploadInterval);
  }
  batchUploadInterval = setInterval(async () => {
    if (pendingEvents.length === 0) return;
    try {
      const events = [...pendingEvents];
      pendingEvents.length = 0;
      
      // Add timeout and better error handling
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout
      
      await fetch(CRIBBLE_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events }),
        signal: controller.signal
      });
      
      clearTimeout(timeoutId);
      console.log(`[Cribble] Uploaded ${events.length} events`);
    } catch (err) {
      // Don't spam console with network errors - just log once per minute
      const now = Date.now();
      if (!lastTelemetryError || now - lastTelemetryError > 60000) {
        console.warn('[Cribble] Telemetry upload failed (will retry):', err.message);
        lastTelemetryError = now;
      }
      // Put events back for retry (but limit to prevent memory issues)
      if (pendingEvents.length < 1000) {
        pendingEvents.unshift(...events.slice(-100)); // Keep only last 100 events
      }
    }
  }, 30000);
  console.log('[Cribble] Batch upload timer started');
  
  // FIX: Start cache cleanup timer
  startCacheCleanup();
}

function stopTimers() {
  console.log('[Cribble] Stopping timers...');
  
  if (realtimeInterval) {
    clearInterval(realtimeInterval);
    realtimeInterval = null;
    console.log('[Cribble] Realtime timer stopped');
  }
  
  if (batchUploadInterval) {
    clearInterval(batchUploadInterval);
    batchUploadInterval = null;
    console.log('[Cribble] Batch upload timer stopped');
  }
  
  // FIX: Stop cache cleanup timer
  stopCacheCleanup();
}

// Legacy function for compatibility
function startRealtimeUpdates() {
  startTimers();
}

// STEP 2: Initialize extension state synchronously
function initializeExtensionState() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['cribbleEnabled', 'hasBeenInitialized'], (data) => {
      if (!data.hasBeenInitialized) {
        // First install - wait for onInstalled to complete, don't initialize yet
        console.log('[Cribble] First install detected - waiting for onInstalled to complete');
        CRIBBLE_ENABLED = false;
        isInitialized = false; // Don't mark as initialized yet
        resolve(false); // Return false to prevent timer startup
      } else {
        // Existing install - use stored value
        CRIBBLE_ENABLED = data.cribbleEnabled === true;
        console.log(`[Cribble] Extension state loaded: ${CRIBBLE_ENABLED ? 'ENABLED' : 'DISABLED'}`);
        isInitialized = true;
        resolve(CRIBBLE_ENABLED);
      }
    });
  });
}

// FIX: Helper function to check if tracking should be allowed
function shouldAllowTracking() {
  // Allow tracking if explicitly enabled OR if still initializing (null state)
  // This prevents the race condition where tabs are switched before init completes
  return CRIBBLE_ENABLED === true || (CRIBBLE_ENABLED === null && !isInitialized);
}

// STEP 3: Storage change listener - only for UI sync, not logic control
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.cribbleEnabled && isInitialized) {
    const newValue = changes.cribbleEnabled.newValue === true;
    console.log(`[Cribble] Storage change detected: ${newValue ? 'ENABLED' : 'DISABLED'}`);
    // Only update the flag - popup messages will handle timer management
    CRIBBLE_ENABLED = newValue;
  }
});

// Enhanced tab tracking
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!shouldAllowTracking()) return; // FIX: Use permissive check during initialization
  if (changeInfo.status === 'complete' && tab.url) {
    const domain = getDomainFromUrl(tab.url);
    if (isAIDomain(domain)) {
      trackAIVisit(domain, tabId);
    } else {
      // Just pause instead of ending - user might navigate back
      pauseTimeTracking(tabId);
    }
  }
});

// Track when user switches tabs
chrome.tabs.onActivated.addListener((activeInfo) => {
  if (!shouldAllowTracking()) return; // FIX: Use permissive check during initialization
  
  console.log(`[Cribble] Tab activated: ${activeInfo.tabId}`);
  
  // End sessions for all other tabs when switching
  Object.keys(activeTabData).forEach(tabId => {
    if (parseInt(tabId) !== activeInfo.tabId) {
      pauseTimeTracking(parseInt(tabId));
    }
  });
  
  chrome.tabs.get(activeInfo.tabId, (tab) => {
    if (tab && tab.url) {
      const domain = getDomainFromUrl(tab.url);
      console.log(`[Cribble] Switched to tab ${activeInfo.tabId} on domain: ${domain}`);
      
      if (isAIDomain(domain)) {
        // For AI domains, ensure tracking starts immediately
        if (activeTabData[activeInfo.tabId]) {
          // Resume existing session
          resumeTimeTracking(activeInfo.tabId, domain);
        } else {
          // Start new session with content script injection
          console.log(`[Cribble] Starting fresh tracking for ${domain} on tab ${activeInfo.tabId}`);
          startTimeTrackingWithContentScript(activeInfo.tabId, domain);
        }
        
        // Notify content script that tab was activated
        chrome.tabs.sendMessage(activeInfo.tabId, { type: 'TAB_ACTIVATED' }).catch(() => {
          console.log(`[Cribble] Could not notify content script on tab ${activeInfo.tabId} - might not be ready yet`);
        });
      } else {
        // Just pause for non-AI sites - don't end completely
        pauseTimeTracking(activeInfo.tabId);
      }
    }
  });
});

// Listen for window focus changes
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (!shouldAllowTracking()) return; // FIX: Use permissive check during initialization
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    // User focused away from browser - pause all sessions
    Object.keys(activeTabData).forEach(tabId => {
      pauseTimeTracking(parseInt(tabId));
    });
  } else {
    chrome.tabs.query({active: true, windowId: windowId}, (tabs) => {
      if (tabs[0] && tabs[0].url) {
        const domain = getDomainFromUrl(tabs[0].url);
        if (isAIDomain(domain)) {
          resumeTimeTracking(tabs[0].id, domain);
        } else {
          // Just pause for non-AI sites when focused
          pauseTimeTracking(tabs[0].id);
        }
      }
    });
  }
});

// Listen for activity messages from content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_REALTIME_DATA') {
    getCurrentSessionData().then(data => sendResponse(data));
    return true;
  } else if (message.type === 'EXTENSION_ENABLED') {
    console.log('[Cribble] EXTENSION_ENABLED message received');
    
    // Update state and storage
    CRIBBLE_ENABLED = true;
    chrome.storage.local.set({ cribbleEnabled: true }, () => {
      console.log('[Cribble] Extension enabled state saved to storage');
    });
    
    // Start timers (with safety checks)
    startTimers();
    
    // Resume tracking for existing AI tabs
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach(tab => {
        if (tab.url) {
          const domain = getDomainFromUrl(tab.url);
          if (isAIDomain(domain)) {
            console.log(`[Cribble] Resuming tracking for ${domain} on tab ${tab.id}`);
            startTimeTrackingWithContentScript(tab.id, domain);
          }
        }
      });
    });
    
    console.log('[Cribble] Extension successfully enabled');
    return;
  } else if (message.type === 'EXTENSION_DISABLED') {
    console.log('[Cribble] EXTENSION_DISABLED message received');
    
    // Update state and storage
    CRIBBLE_ENABLED = false;
    chrome.storage.local.set({ cribbleEnabled: false }, () => {
      console.log('[Cribble] Extension disabled state saved to storage');
    });
    
    // Stop all timers and end sessions
    stopTimers();
    Object.keys(activeTabData).forEach(tabId => endSession(parseInt(tabId)));
    
    console.log('[Cribble] Extension successfully disabled');
    return;
  }
  
  // FIX: Allow message processing during initialization, but still respect explicit disable
  if (CRIBBLE_ENABLED === false) return; // Only block if explicitly disabled, not during init
  
  if (message.type === 'USER_ACTIVITY' && sender.tab) {
    console.log(`[Cribble] Received USER_ACTIVITY from tab ${sender.tab.id}`);
    // Process activity if we have a session for this tab (more permissive than active-only)
    if (activeTabData[sender.tab.id]) {
      console.log(`[Cribble] Processing USER_ACTIVITY for tab ${sender.tab.id} (${activeTabData[sender.tab.id].domain})`);
      handleUserActivity(sender.tab.id);
    } else {
      console.log(`[Cribble] No session found for tab ${sender.tab.id}, attempting to start tracking`);
      // Try to start tracking if this is an AI domain
      const domain = getDomainFromUrl(sender.tab.url);
      if (isAIDomain(domain)) {
        startTimeTracking(sender.tab.id, domain);
        // Process the activity immediately after starting tracking
        setTimeout(() => handleUserActivity(sender.tab.id), 100);
      }
    }
  } else if (message.type === 'USER_IDLE' && sender.tab) {
    console.log(`[Cribble] Received USER_IDLE from tab ${sender.tab.id}`);
    // Process idle if we have a session for this tab
    if (activeTabData[sender.tab.id]) {
      console.log(`[Cribble] Processing USER_IDLE for tab ${sender.tab.id} (${activeTabData[sender.tab.id].domain})`);
      handleUserIdle(sender.tab.id);
    } else {
      console.log(`[Cribble] No session found for tab ${sender.tab.id} - ignoring idle message`);
    }
  } else if (message.type === 'CONTENT_SCRIPT_READY' && sender.tab) {
    // Content script is ready - ensure tracking is started for this tab
    const domain = getDomainFromUrl(sender.tab.url);
    if (isAIDomain(domain)) {
      console.log(`[Cribble] Content script ready for ${domain} on tab ${sender.tab.id}`);
      if (!activeTabData[sender.tab.id]) {
        // Start tracking since content script is confirmed ready
        startTimeTracking(sender.tab.id, domain);
      } else {
        console.log(`[Cribble] Session already exists for tab ${sender.tab.id} - resuming`);
        // Resume the existing session
        activeTabData[sender.tab.id].lastUpdateTime = Date.now();
      }
    }
  }
});

// After existing runtime message listener add
// Alarm listener for delayed visit scoring
function handleVisitAlarm(alarm){
    if(!alarm.name.startsWith('visit-')) return;
    const parts = alarm.name.split('-'); // ['visit', tabId, domain(with dashes)]
    if(parts.length < 3) return;
    const tabId = parseInt(parts[1]);
    // FIX: Convert dashed domain back to dotted format for proper matching
    // The alarm name format is 'visit-{tabId}-{domain-with-dashes}' 
    const domain = parts.slice(2).join('-').replace(/-/g, '.'); // Convert dashes back to dots
    chrome.tabs.get(tabId, (tab)=>{
        if(!tab || !tab.url || getDomainFromUrl(tab.url)!==domain) return; // user navigated away
        const today = new Date().toISOString().split('T')[0];
        const key = `${today}:${domain}`;
        if(lastVisitTimes[key] && Date.now()-lastVisitTimes[key] < VISIT_DEBOUNCE_MS) return;
        
        // FIX: Add proper mutex protection to prevent race conditions with saveCurrentProgress
        if (storageOperationLock) {
            console.log('[Cribble] Storage operation in progress, skipping visit scoring');
            return;
        }
        storageOperationLock = true;
        
        chrome.storage.local.get(['dailyStats','userStats'], (data)=>{
            try {
                const dailyStats=data.dailyStats||{};
                const userStats=data.userStats||{ totalVisits:0,totalScore:0,streak:1,rank:'Novice' };
                if(!dailyStats[today]) dailyStats[today] = {};
                dailyStats[today][domain] = (dailyStats[today][domain]||0)+1;
                userStats.totalVisits = (userStats.totalVisits||0)+1;
                applyVisitScoring(domain,today,userStats,dailyStats);
                lastVisitTimes[key]=Date.now();
                chrome.storage.local.set({dailyStats,userStats});
            } finally {
                // Always release the lock, even if an error occurs
                storageOperationLock = false;
            }
        });
    });
}

function registerAlarmListener(){
  try {
    if(chrome.alarms && chrome.alarms.onAlarm){
       chrome.alarms.onAlarm.addListener(handleVisitAlarm);
       console.log('[Cribble] Alarm listener registered successfully');
    } else {
       console.error('[Cribble] chrome.alarms API unavailable');
    }
  } catch (error) {
    console.error('[Cribble] Error registering alarm listener:', error);
  }
}

async function getCurrentSessionData() {
  const now = Date.now();
  let totalActiveTime = 0;
  let totalTime = 0;
  const currentSessions = [];

  // Get stored times for today (only what's already been saved)
  const today = new Date().toISOString().split('T')[0];
  const data = await chrome.storage.local.get(['activeTimeTracking', 'timeTracking']);
  const storedActive = data.activeTimeTracking?.[today] || {};
  const storedTotal = data.timeTracking?.[today] || {};
  Object.values(storedActive).forEach(t => totalActiveTime += t);
  Object.values(storedTotal).forEach(t => totalTime += t);

  // Get the currently active tab
  const activeTabs = await chrome.tabs.query({active: true, lastFocusedWindow: true});
  const activeTabId = activeTabs[0]?.id;

  // Add live session deltas (time since last storage save)
  for (const [tabId, session] of Object.entries(activeTabData)) {
    // Calculate time since last update (incremental, same as saveCurrentProgress)
    let timeSinceLastUpdate = now - session.lastUpdateTime;
    let elapsedTimeDelta = 0;
    const tabIdNum = parseInt(tabId);
    
    // Prevent huge time jumps (consistent with saveCurrentProgress)
    timeSinceLastUpdate = Math.min(timeSinceLastUpdate, 5000);
    
    // ONLY process time for the currently focused tab
    if (tabIdNum === activeTabId) {
      // Add total time for focused tab
      totalTime += timeSinceLastUpdate;
      
      // Only count elapsed time if user is currently active
      if (session.isCurrentlyActive) {
        elapsedTimeDelta = timeSinceLastUpdate;
        
        // Only count elapsed time for AI domains
        if (isAIDomain(session.domain)) {
          totalActiveTime += elapsedTimeDelta;
        }
      }
    }
    
    currentSessions.push({
      domain: session.domain,
      elapsedTime: elapsedTimeDelta, // renamed from activeTime
      totalTime: tabIdNum === activeTabId ? timeSinceLastUpdate : 0,
      isActive: session.isCurrentlyActive && tabIdNum === activeTabId
    });
  }

  return { totalActiveTime, totalTime, sessions: currentSessions, timestamp: now };
}

function updateActiveTimers() {
  // This function intentionally left empty - lastUpdateTime is managed by saveCurrentProgress
}

function broadcastTimeUpdate() {
  // Send update to any listening popups
  getCurrentSessionData().then(data=>{
    chrome.runtime.sendMessage({type:'REALTIME_UPDATE',data}).catch(() => {
      // Ignore if popup is not open
    });
  });
}

// Save current progress to storage every second
async function saveCurrentProgress() {
  if (Object.keys(activeTabData).length === 0) return;
  
  // Prevent concurrent storage operations
  if (storageOperationLock) {
    console.log('[Cribble] Storage operation in progress, skipping this cycle');
    return;
  }
  storageOperationLock = true;
  
  const today = new Date().toISOString().split('T')[0];
  const now = Date.now();
  
  try {
    const data = await chrome.storage.local.get(['activeTimeTracking', 'timeTracking', 'userStats']);
    const activeTimeTracking = data.activeTimeTracking || {};
    const timeTracking = data.timeTracking || {};
    let userStats = data.userStats || {
      totalVisits: 0,
      totalTimeSpent: 0,
      elapsedTimeSpent: 0,
      streak: 1,
      rank: 'Rookie',
      totalScore: 0,
      season: 1,
      dailyScores: {}
    };

    // Check for season reset first
    userStats = checkSeasonReset(userStats);
    
    // Ensure streak is up-to-date daily
    const currentStreak = await updateStreak(today);
    const streakMultiplier = getStreakMultiplier(currentStreak);
    
    // Initialize daily tracking
    if (!activeTimeTracking[today]) activeTimeTracking[today] = {};
    if (!timeTracking[today]) timeTracking[today] = {};
    if (!userStats.dailyScores) userStats.dailyScores = {};
    if (!userStats.dailyScores[today]) userStats.dailyScores[today] = { active: 0, visits: 0, unique: 0, total: 0 };
    
    let scoreDelta = 0;
    let totalActiveDelta = 0;
    let totalTimeDelta = 0;

    // Get the currently active tab to only process time for focused tabs
    const activeTabs = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    const activeTabId = activeTabs[0]?.id;
    
    Object.entries(activeTabData).forEach(([tabId, session]) => {
      const domain = session.domain;
      const tabIdNum = parseInt(tabId);
      
      // Calculate time deltas since last update (incremental, not cumulative)
      let timeSinceLastUpdate = now - session.lastUpdateTime;
      let activeTimeDelta = 0;
      
      // Prevent huge time jumps (max 5 seconds per interval to handle delays/pauses)
      timeSinceLastUpdate = Math.min(timeSinceLastUpdate, 5000);
      
      // ONLY process time for the currently focused tab
      if (tabIdNum === activeTabId) {
        // Always track total time for focused tab (regardless of activity)
        timeTracking[today][domain] = (timeTracking[today][domain] || 0) + timeSinceLastUpdate;
        totalTimeDelta += timeSinceLastUpdate;
        
        // Only track elapsed time when user is actually active
        if (session.isCurrentlyActive) {
          activeTimeDelta = timeSinceLastUpdate;
        }
        
        // ONLY track elapsed time and scoring for AI domains
        if (isAIDomain(domain)) {
          // Only add to elapsed time if user was active
          if (session.isCurrentlyActive) {
            activeTimeTracking[today][domain] = (activeTimeTracking[today][domain] || 0) + activeTimeDelta;
          }
          
          // NEW: queue event for telemetry upload
          pendingEvents.push({
            user_id: extensionUserId,
            timestamp: new Date().toISOString(),
            domain,
            elapsed_ms: activeTimeDelta, // renamed from active_ms
            total_ms: timeSinceLastUpdate,
            visits: 0, // visit already counted separately
            version: 'v1'
          });
          
          // ---- SCORING WITH DAILY LIMITS (ONLY FOR AI DOMAINS) ----
          const elapsedPoints = activeTimeDelta * SCORE_RULES.ACTIVE_MS;
          const dailyElapsedPoints = userStats.dailyScores[today].active;
          
          // Apply daily limits
          const allowedElapsedPoints = Math.min(elapsedPoints, Math.max(0, DAILY_LIMITS.MAX_ACTIVE_POINTS - dailyElapsedPoints));
          
          // Debug logging for scoring and activity
          if (activeTimeDelta > 0) {
            console.log(`[Cribble] Activity: ${domain} - Elapsed: ${activeTimeDelta}ms, Points: +${allowedElapsedPoints.toFixed(2)}`);
          }
          
          scoreDelta += allowedElapsedPoints;
          userStats.dailyScores[today].active += allowedElapsedPoints;
          
          totalActiveDelta += activeTimeDelta;
        }
      }

      // Always update session tracking for next cycle (for all sessions)
      session.lastUpdateTime = now;
    });

    // Apply streak multiplier
    scoreDelta *= streakMultiplier;

    // Apply total daily limit
    const dailyTotal = userStats.dailyScores[today].total;
    const allowedScoreDelta = Math.min(scoreDelta, Math.max(0, DAILY_LIMITS.MAX_TOTAL_DAILY - dailyTotal));
    
    // Update user stats
    userStats.elapsedTimeSpent = (userStats.elapsedTimeSpent || 0) + totalActiveDelta;
    userStats.totalTimeSpent = (userStats.totalTimeSpent || 0) + totalTimeDelta;
    const oldScore = userStats.totalScore || 0;
    userStats.totalScore = Math.min(oldScore + Math.round(allowedScoreDelta), MAX_SCORE);
    userStats.streak = currentStreak;
    userStats.rank = calculateRankByScore(userStats.totalScore);
    userStats.dailyScores[today].total += Math.round(allowedScoreDelta);
    userStats.lastActiveAt = Date.now();
    
    // Only broadcast score updates if there's a meaningful change (reduce UI spam)
    if (Math.round(allowedScoreDelta) > 0 && userStats.totalScore !== oldScore) {
      chrome.runtime.sendMessage({
        type: 'SCORE_UPDATE',
        data: {
          newScore: userStats.totalScore,
          increment: Math.round(allowedScoreDelta),
          domain: 'elapsed-time'
        }
      }).catch(() => {}); // Ignore if popup is not open
    }
    
    await chrome.storage.local.set({ activeTimeTracking, timeTracking, userStats });
  } catch (error) {
    console.error('Error saving progress:', error);
  } finally {
    storageOperationLock = false;
  }
}

function isAIDomain(domain) {
  return AI_DOMAINS.some(aiDomain => 
    domain === aiDomain || 
    domain.endsWith('.' + aiDomain)
  );
}

function getDomainFromUrl(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// Award score for a visit, apply streak multiplier, update userStats & limits
function applyVisitScoring(domain, today, userStats, dailyStats) {
  // Check for season reset first
  userStats = checkSeasonReset(userStats);
  
  // Initialize daily tracking
  if (!userStats.dailyScores) userStats.dailyScores = {};
  if (!userStats.dailyScores[today]) userStats.dailyScores[today] = { active: 0, visits: 0, unique: 0, total: 0 };
  
  let visitPoints = SCORE_RULES.VISIT;
  let uniquePoints = 0;
  
  // Check daily limits for visits
  if (userStats.dailyScores[today].visits < DAILY_LIMITS.MAX_VISIT_POINTS) {
    const allowedVisitPoints = Math.min(visitPoints, DAILY_LIMITS.MAX_VISIT_POINTS - userStats.dailyScores[today].visits);
    visitPoints = allowedVisitPoints;
    userStats.dailyScores[today].visits += allowedVisitPoints;
  } else {
    visitPoints = 0;
  }
  
  // Check for unique tool bonus and daily limits
  if (dailyStats[today][domain] === 1) {
    if (userStats.dailyScores[today].unique < DAILY_LIMITS.MAX_UNIQUE_BONUS) {
      const allowedUniquePoints = Math.min(SCORE_RULES.UNIQUE_TOOL_BONUS, DAILY_LIMITS.MAX_UNIQUE_BONUS - userStats.dailyScores[today].unique);
      uniquePoints = allowedUniquePoints;
      userStats.dailyScores[today].unique += allowedUniquePoints;
    }
  }
  
  let increment = visitPoints + uniquePoints;
  increment = Math.round(increment * getStreakMultiplier(userStats.streak || 1));
  
  // Apply total daily limit
  const dailyTotal = userStats.dailyScores[today].total;
  const allowedIncrement = Math.min(increment, Math.max(0, DAILY_LIMITS.MAX_TOTAL_DAILY - dailyTotal));
  
  userStats.totalScore = Math.min((userStats.totalScore || 0) + allowedIncrement, MAX_SCORE);
  userStats.rank = calculateRankByScore(userStats.totalScore);
  userStats.dailyScores[today].total += allowedIncrement;
  userStats.lastActiveAt = Date.now();
  
  // Broadcast score update to popup for real-time animation
  chrome.runtime.sendMessage({
    type: 'SCORE_UPDATE',
    data: {
      newScore: userStats.totalScore,
      increment: allowedIncrement,
      domain: domain
    }
  }).catch(() => {}); // Ignore if popup is not open
}

function trackAIVisit(domain, tabId) {
  const today = new Date().toISOString().split('T')[0];
  const key = `${today}:${domain}`;
  const now = Date.now();
  // If within debounce window simply start tracking time but no score
  if(lastVisitTimes[key] && (now - lastVisitTimes[key] < VISIT_DEBOUNCE_MS)){
     startTimeTrackingWithContentScript(tabId, domain);
     return;
  }

  chrome.storage.local.get(['dailyStats', 'userStats'], (data) => {
    const dailyStats = data.dailyStats || {};
    const userStats = data.userStats || {
      totalVisits: 0,
      totalTimeSpent: 0,
      elapsedTimeSpent: 0,
      streak: 1,
      rank: 'Novice',
      totalScore: 0
    };
    
    if (!dailyStats[today]) dailyStats[today] = {};
    dailyStats[today][domain] = (dailyStats[today][domain] || 0) + 1;
    
    userStats.totalVisits = (userStats.totalVisits || 0) + 1;

    // schedule alarm to check after MIN_ONPAGE_MS
    try {
      if (chrome.alarms) {
        // FIX: Replace dots with dashes in domain for consistent alarm name parsing
        const alarmDomain = domain.replace(/\./g, '-');
        chrome.alarms.create(`visit-${tabId}-${alarmDomain}`, { when: Date.now() + MIN_ONPAGE_MS });
      }
    } catch (error) {
      console.error('[Cribble] Error creating alarm:', error);
    }
    
    startTimeTrackingWithContentScript(tabId, domain);
  });
}

function startTimeTrackingWithContentScript(tabId, domain) {
  // FIX: Check if content script is already injected to prevent spam
  if (injectedTabs.has(tabId)) {
    console.log(`[Cribble] Content script already injected for tab ${tabId}, starting tracking directly`);
    startTimeTracking(tabId, domain);
    
    // Send activation message since content script should be ready
    setTimeout(() => {
      chrome.tabs.sendMessage(tabId, { type: 'TAB_ACTIVATED' }).catch(() => {
        console.log(`[Cribble] Could not send activation message to tab ${tabId}`);
      });
    }, 100);
    return;
  }
  
  // First inject content script, then start tracking
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    files: ['content.js']
  }).then(() => {
    console.log(`[Cribble] Content script injected for new visit to ${domain} on tab ${tabId}`);
    injectedTabs.add(tabId); // Track successful injection
    startTimeTracking(tabId, domain);
    
    // Send activation message after a short delay to ensure content script is ready
    setTimeout(() => {
      chrome.tabs.sendMessage(tabId, { type: 'TAB_ACTIVATED' }).catch(() => {
        console.log(`[Cribble] Could not send activation message to tab ${tabId}`);
      });
    }, 300);
  }).catch(err => {
    console.log(`[Cribble] Could not inject content script into tab ${tabId}: ${err.message}`);
    // Still try to start tracking - content script might already be there
    startTimeTracking(tabId, domain);
    
    // Try alternative injection method after a delay
    setTimeout(() => {
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        files: ['content.js']
      }).then(() => {
        console.log(`[Cribble] Retry injection successful for tab ${tabId}`);
        injectedTabs.add(tabId); // Track successful retry injection
        // Send activation message
        setTimeout(() => {
          chrome.tabs.sendMessage(tabId, { type: 'TAB_ACTIVATED' }).catch(() => {});
        }, 300);
      }).catch(() => {
        console.log(`[Cribble] Retry injection also failed for tab ${tabId}`);
      });
    }, 1000);
  });
}

function startTimeTracking(tabId, domain) {
  // Don't create duplicate sessions
  if (activeTabData[tabId]) {
    console.log(`[Cribble] Session already active for tab ${tabId} on ${domain}`);
    return;
  }
  
  const now = Date.now();
  activeTabData[tabId] = {
    domain: domain,
    startTime: now,
    lastUpdateTime: now,
    totalTime: 0,
    activeTime: 0,
    isCurrentlyActive: false  // Start as inactive - require real user activity to score!
  };
  console.log(`[Cribble] Started tracking tab ${tabId} on ${domain} (waiting for user activity)`);
}

function pauseTimeTracking(tabId) {
  if (activeTabData[tabId]) {
    const now = Date.now();
    const session = activeTabData[tabId];
    
    session.isCurrentlyActive = false;
    session.lastUpdateTime = now;
  }
}

function resumeTimeTracking(tabId, domain) {
  const now = Date.now();
  const resumeKey = `${tabId}:${domain}`;
  
  // Debounce multiple rapid calls (from onActivated + onFocusChanged + onUpdated)
  if (lastResumeTime[resumeKey] && (now - lastResumeTime[resumeKey] < RESUME_DEBOUNCE_MS)) {
    console.log(`[Cribble] Debouncing resume call for tab ${tabId} on ${domain}`);
    return;
  }
  lastResumeTime[resumeKey] = now;
  
  if (activeTabData[tabId]) {
    // Check if domain changed - if so, end old session and start new one
    if (activeTabData[tabId].domain !== domain) {
      console.log(`[Cribble] Domain changed for tab ${tabId}: ${activeTabData[tabId].domain} -> ${domain}`);
      endSession(tabId);
      startTimeTrackingWithContentScript(tabId, domain);
    } else {
      // Same domain - just resume (but ensure content script is there)
      activeTabData[tabId].lastUpdateTime = now;
      activeTabData[tabId].isCurrentlyActive = false; // Wait for real user activity
      console.log(`[Cribble] Resumed tracking for tab ${tabId} on ${domain}`);
      
      // FIX: Only re-inject if not already tracked to prevent spam
      if (!injectedTabs.has(tabId)) {
        // Ensure content script is injected (in case tab was reloaded)
        chrome.scripting.executeScript({
          target: { tabId: tabId },
          files: ['content.js']
        }).then(() => {
          console.log(`[Cribble] Content script re-injected for resumed session on tab ${tabId}`);
          injectedTabs.add(tabId); // Track successful injection
        }).catch(err => {
          console.log(`[Cribble] Content script already present or injection failed for tab ${tabId}: ${err.message}`);
        });
      } else {
        console.log(`[Cribble] Content script already present for tab ${tabId}, skipping re-injection`);
      }
    }
  } else {
    // No existing session - start fresh with content script injection
    console.log(`[Cribble] No existing session for tab ${tabId}, starting fresh tracking for ${domain}`);
    startTimeTrackingWithContentScript(tabId, domain);
  }
}

function endSession(tabId) {
  if (activeTabData[tabId]) {
    saveSessionToStorage(tabId).then(() => {
      delete activeTabData[tabId];
      // FIX: Clean up injection tracking when session ends
      injectedTabs.delete(tabId);
    });
  }
}

// FIX: Clean up injection tracking when tabs are closed
chrome.tabs.onRemoved.addListener((tabId) => {
  injectedTabs.delete(tabId);
  if (activeTabData[tabId]) {
    endSession(tabId);
  }
});

async function saveSessionToStorage(tabId) {
  const session = activeTabData[tabId];
  if (!session) return;
  const today = new Date().toISOString().split('T')[0];
  const now = Date.now();
  const sessionTotalTime = now - session.startTime;
  
  // FIX: Calculate actual accumulated active time instead of using session.activeTime (always 0)
  // This should match the logic used in saveCurrentProgress for consistency
  let sessionActiveTime = 0;
  if (session.isCurrentlyActive && isAIDomain(session.domain)) {
    // Only count time since last update if currently active
    const timeSinceLastUpdate = Math.min(now - session.lastUpdateTime, 5000);
    sessionActiveTime = timeSinceLastUpdate;
  }
  
  const data = await chrome.storage.local.get(['activeTimeTracking', 'timeTracking']);
  const activeTimeTracking = data.activeTimeTracking || {};
  const timeTracking = data.timeTracking || {};
  if (!activeTimeTracking[today]) activeTimeTracking[today] = {};
  if (!timeTracking[today]) timeTracking[today] = {};
  activeTimeTracking[today][session.domain] = (activeTimeTracking[today][session.domain] || 0) + sessionActiveTime;
  timeTracking[today][session.domain] = (timeTracking[today][session.domain] || 0) + sessionTotalTime;
  await chrome.storage.local.set({ activeTimeTracking, timeTracking });
}

function handleUserActivity(tabId) {
  if (activeTabData[tabId]) {
    const now = Date.now();
    if (!activeTabData[tabId].isCurrentlyActive) {
      activeTabData[tabId].isCurrentlyActive = true;
      console.log(`[Cribble] User became active on tab ${tabId} (${activeTabData[tabId].domain})`);
    }
    // Update last active time regardless
    activeTabData[tabId].lastUpdateTime = now;
  } else {
    console.log(`[Cribble] WARNING: Received activity for tab ${tabId} but no session exists!`);
  }
}

function handleUserIdle(tabId) {
  if (activeTabData[tabId] && activeTabData[tabId].isCurrentlyActive) {
    const now = Date.now();
    activeTabData[tabId].isCurrentlyActive = false;
    activeTabData[tabId].lastUpdateTime = now;
    console.log(`[Cribble] User went idle on tab ${tabId} (${activeTabData[tabId].domain})`);
  }
}

// STEP 5: Main initialization function - called AFTER state is loaded
async function initializeExtension() {
  console.log('[Cribble] ========== INITIALIZING EXTENSION ==========');
  
  try {
    // Load extension state first
    if (!isInitialized) {
      console.log('[Cribble] Loading extension state...');
      await initializeExtensionState();
    }
    
    // Register alarm listener (always needed)
    registerAlarmListener();
    
    // Start timers only if enabled
    if (CRIBBLE_ENABLED) {
      console.log('[Cribble] Extension is ENABLED - starting timers');
      startTimers();
    } else {
      console.log('[Cribble] Extension is DISABLED - timers not started');
    }
    
    console.log(`[Cribble] ========== INITIALIZATION COMPLETE: ${CRIBBLE_ENABLED ? 'ENABLED' : 'DISABLED'} ==========`);
  } catch (error) {
    console.error('[Cribble] INITIALIZATION FAILED:', error);
  }
}

// Legacy function for compatibility (now handled in startTimers)
function startBatchUpload() {
  console.log('[Cribble] startBatchUpload called - delegating to startTimers');
  startTimers();
}

// STEP 6: Start initialization when service worker starts  
console.log('[Cribble] Service worker starting...');

// FIX: Start initialization immediately to prevent race conditions
// Try to initialize right away, then check storage for confirmation
initializeExtension().catch(error => {
  console.error('[Cribble] Immediate initialization failed:', error);
});

// Also check storage as backup (original logic)
chrome.storage.local.get(['hasBeenInitialized'], (data) => {
  if (data.hasBeenInitialized) {
    console.log('[Cribble] Existing install detected - ensuring initialization is complete');
    if (!isInitialized) {
      initializeExtension();
    }
  } else {
    console.log('[Cribble] Fresh install detected - waiting for onInstalled');
  }
});