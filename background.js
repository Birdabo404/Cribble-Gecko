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
  "beta.openai.com"
];

// --- NEW: Gamified scoring system constants ---
// Points awarded for various activities – tuned so that reaching 1 000 000 points takes months of steady use
const SCORE_RULES = {
  ACTIVE_MS: 0.0001,            // 0.1 pts / sec  (= 6 pts / min  ➜ 8 h active ≈ 2 880 pts)
  VISIT: 50,                    // 50 pts per distinct page visit
  UNIQUE_TOOL_BONUS: 250        // bonus the first time a specific AI tool is used each day
};

// Maximum score cap (100 million points)
const MAX_SCORE = 100_000_000;

// Anti-reload protection constants
const VISIT_DEBOUNCE_MS = 30 * 1000; // 30 seconds (demo)
const MIN_ONPAGE_MS = 2 * 1000; // 2 seconds (demo)

// Streak-based multiplier tiers (highest condition met wins)
const STREAK_MULTIPLIERS = [
  { days: 100, multiplier: 3 },   // huge boost on the century mark
  { days: 30,  multiplier: 1.7 },
  { days: 7,   multiplier: 1.2 },
  { days: 0,   multiplier: 1 }    // fallback
];

function getStreakMultiplier(streak) {
  for (const tier of STREAK_MULTIPLIERS) {
    if (streak >= tier.days) return tier.multiplier;
  }
  return 1;
}

// Rank titles based purely on totalScore
const SCORE_RANKS = [
  { min: 0,          title: 'Novice' },
  { min: 100_000,    title: 'Apprentice' },
  { min: 250_000,    title: 'Journeyman' },
  { min: 500_000,    title: 'Expert' },
  { min: 1_000_000,  title: 'Master' },
  { min: 5_000_000,  title: 'Grandmaster' },
  { min: 25_000_000, title: 'Legend' },
  { min: 50_000_000, title: 'Mythic' },
  { min: 75_000_000, title: 'God-Mode' }
];

function calculateRankByScore(score) {
  // Iterate descending so we return the highest applicable title
  for (let i = SCORE_RANKS.length - 1; i >= 0; i--) {
    if (score >= SCORE_RANKS[i].min) return SCORE_RANKS[i].title;
  }
  return SCORE_RANKS[0].title;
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

// --- END NEW SCORING CODE ---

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

// Batch upload will be started by initializeExtension()
// --- END NEW CODE ---

// Track time spent on sites with activity detection
let activeTabData = {};
let realtimeInterval;
let CRIBBLE_ENABLED = true;

// Initialize storage
chrome.runtime.onInstalled.addListener(() => {
  const today = new Date().toISOString().split('T')[0];
  chrome.storage.local.set({ 
    dailyStats: {},
    timeTracking: {},
    activeTimeTracking: {},
    totalScore: 100,
    lastActive: today,
    userStats: {
      totalVisits: 0,
      totalTimeSpent: 0,
      activeTimeSpent: 0,
      streak: 1,
      rank: 'Novice',
      totalScore: 0,
      lastActiveAt: Date.now()
    }
  });
  startRealtimeUpdates();
});

// Start real-time updates - runs continuously
function startRealtimeUpdates() {
  if (realtimeInterval) clearInterval(realtimeInterval);
  
  realtimeInterval = setInterval(() => {
    updateActiveTimers();
    broadcastTimeUpdate();
    saveCurrentProgress(); // Save progress every second
  }, 1000);
}

// Initialize cribbleEnabled
chrome.storage.local.get(['cribbleEnabled'], (data) => {
  CRIBBLE_ENABLED = data.cribbleEnabled !== false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.cribbleEnabled) {
    CRIBBLE_ENABLED = changes.cribbleEnabled.newValue !== false;
    if (!CRIBBLE_ENABLED) {
       clearInterval(realtimeInterval);
       realtimeInterval = null;
       clearInterval(batchUploadInterval);
       batchUploadInterval = null;
       // End any live sessions to flush progress
       Object.keys(activeTabData).forEach(tabId=>endSession(parseInt(tabId)));
     } else {
       startRealtimeUpdates();
       startBatchUpload();
     }
  }
});

// Enhanced tab tracking
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!CRIBBLE_ENABLED) return;
  if (changeInfo.status === 'complete' && tab.url) {
    const domain = getDomainFromUrl(tab.url);
    if (isAIDomain(domain)) {
      trackAIVisit(domain, tabId);
    } else {
      endSession(tabId);
    }
  }
});

// Track when user switches tabs
chrome.tabs.onActivated.addListener((activeInfo) => {
  if (!CRIBBLE_ENABLED) return;
  chrome.tabs.get(activeInfo.tabId, (tab) => {
    if (tab && tab.url) {
      const domain = getDomainFromUrl(tab.url);
      if (isAIDomain(domain)) {
        resumeTimeTracking(activeInfo.tabId, domain);
      } else {
        pauseTimeTracking(activeInfo.tabId);
      }
    }
  });
});

// Listen for window focus changes
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (!CRIBBLE_ENABLED) return;
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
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
    // Extension was re-enabled, restart tracking
    CRIBBLE_ENABLED = true;
    startRealtimeUpdates();
    startBatchUpload();
    
    // Immediately check all open tabs for AI domains and resume tracking
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach(tab => {
        if (tab.url) {
          const domain = getDomainFromUrl(tab.url);
          if (isAIDomain(domain)) {
            console.log(`[Cribble] Resuming tracking for ${domain} on tab ${tab.id}`);
            startTimeTracking(tab.id, domain);
          }
        }
      });
    });
    
    console.log('[Cribble] Extension re-enabled, tracking resumed');
    return;
  } else if (message.type === 'EXTENSION_DISABLED') {
    // Extension was disabled, stop tracking
    CRIBBLE_ENABLED = false;
    if (realtimeInterval) {
      clearInterval(realtimeInterval);
      realtimeInterval = null;
    }
    if (batchUploadInterval) {
      clearInterval(batchUploadInterval);
      batchUploadInterval = null;
    }
    // End any live sessions to flush progress
    Object.keys(activeTabData).forEach(tabId => endSession(parseInt(tabId)));
    console.log('[Cribble] Extension disabled, tracking stopped');
    return;
  }
  
  if (!CRIBBLE_ENABLED) return;
  
  if (message.type === 'USER_ACTIVITY' && sender.tab) {
    handleUserActivity(sender.tab.id);
  } else if (message.type === 'USER_IDLE' && sender.tab) {
    handleUserIdle(sender.tab.id);
  }
});

// After existing runtime message listener add
// Alarm listener for delayed visit scoring
function handleVisitAlarm(alarm){
    if(!alarm.name.startsWith('visit-')) return;
    const parts = alarm.name.split('-'); // ['visit', tabId, domain(with dots)]
    if(parts.length < 3) return;
    const tabId = parseInt(parts[1]);
    const domain = parts.slice(2).join('-');
    chrome.tabs.get(tabId, (tab)=>{
        if(!tab || !tab.url || getDomainFromUrl(tab.url)!==domain) return; // user navigated away
        const today = new Date().toISOString().split('T')[0];
        const key = `${today}:${domain}`;
        if(lastVisitTimes[key] && Date.now()-lastVisitTimes[key] < VISIT_DEBOUNCE_MS) return;
        chrome.storage.local.get(['dailyStats','userStats'], (data)=>{
            const dailyStats=data.dailyStats||{};
            const userStats=data.userStats||{ totalVisits:0,totalScore:0,streak:1,rank:'Novice' };
            if(!dailyStats[today]) dailyStats[today] = {};
            dailyStats[today][domain] = (dailyStats[today][domain]||0)+1;
            userStats.totalVisits = (userStats.totalVisits||0)+1;
            applyVisitScoring(domain,today,userStats,dailyStats);
            lastVisitTimes[key]=Date.now();
            chrome.storage.local.set({dailyStats,userStats});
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

  // stored times for today
  const today = new Date().toISOString().split('T')[0];
  const data = await chrome.storage.local.get(['activeTimeTracking', 'timeTracking']);
  const storedActive = data.activeTimeTracking?.[today] || {};
  const storedTotal = data.timeTracking?.[today] || {};
  Object.values(storedActive).forEach(t => totalActiveTime += t);
  Object.values(storedTotal).forEach(t => totalTime += t);

  // live sessions
  for (const session of Object.values(activeTabData)) {
    const sessionTotal = now - session.startTime;
    let sessionActive = session.activeTime;
    if (session.isCurrentlyActive) {
      sessionActive += now - session.lastActiveStart;
    }
    totalTime += sessionTotal;
    totalActiveTime += sessionActive;
    currentSessions.push({
      domain: session.domain,
      activeTime: sessionActive,
      totalTime: sessionTotal,
      isActive: session.isCurrentlyActive
    });
  }

  return { totalActiveTime, totalTime, sessions: currentSessions, timestamp: now };
}

function updateActiveTimers() {
  const now = Date.now();
  
  Object.keys(activeTabData).forEach(tabId => {
    const session = activeTabData[tabId];
    if (session.isCurrentlyActive) {
      session.lastUpdateTime = now;
    }
  });
}

function broadcastTimeUpdate() {
  // Send update to any listening popups
  getCurrentSessionData().then(data=>{
    chrome.runtime.sendMessage({type:'REALTIME_UPDATE',data});
  });
}

// Save current progress to storage every second
async function saveCurrentProgress() {
  if (Object.keys(activeTabData).length === 0) return;
  
  const today = new Date().toISOString().split('T')[0];
  const now = Date.now();
  
  try {
    const data = await chrome.storage.local.get(['activeTimeTracking', 'timeTracking', 'userStats']);
    const activeTimeTracking = data.activeTimeTracking || {};
    const timeTracking = data.timeTracking || {};
    const userStats = data.userStats || {
      totalVisits: 0,
      totalTimeSpent: 0,
      activeTimeSpent: 0,
      streak: 1,
      rank: 'Novice',
      totalScore: 0
    };
    // Ensure streak is up-to-date daily
    const currentStreak = await updateStreak(today);
    const streakMultiplier = getStreakMultiplier(currentStreak);
    
    if (!activeTimeTracking[today]) activeTimeTracking[today] = {};
    if (!timeTracking[today]) timeTracking[today] = {};
    
    let scoreDelta = 0;
    let totalActiveDelta = 0;
    let totalTimeDelta = 0;

    Object.entries(activeTabData).forEach(([tabId, session]) => {
      const domain = session.domain;
      
      // Calculate current session times
      const sessionTotalTime = now - session.startTime;
      let sessionActiveTime = session.activeTime;
      
      if (session.isCurrentlyActive) {
        sessionActiveTime += now - session.lastActiveStart;
      }
      
      // Add to stored times (don't overwrite, add to existing)
      timeTracking[today][domain] = (timeTracking[today][domain] || 0) + sessionTotalTime;
      activeTimeTracking[today][domain] = (activeTimeTracking[today][domain] || 0) + sessionActiveTime;
      
      // NEW: queue event for telemetry upload
      pendingEvents.push({
        user_id: extensionUserId,
        timestamp: new Date().toISOString(),
        domain,
        active_ms: sessionActiveTime,
        total_ms: sessionTotalTime,
        visits: 0, // visit already counted separately
        version: 'v1'
      });
      
      // ---- SCORING ----
      scoreDelta += sessionActiveTime * SCORE_RULES.ACTIVE_MS;
      totalActiveDelta += sessionActiveTime;
      totalTimeDelta += sessionTotalTime;

      // Reset session counters to avoid double counting
      session.startTime = now;
      session.activeTime = 0;
      if (session.isCurrentlyActive) {
        session.lastActiveStart = now;
      }
    });
    // Apply streak multiplier
    scoreDelta *= streakMultiplier;

    // Update user stats
    userStats.activeTimeSpent = (userStats.activeTimeSpent || 0) + totalActiveDelta;
    userStats.totalTimeSpent = (userStats.totalTimeSpent || 0) + totalTimeDelta;
    userStats.totalScore = (userStats.totalScore || 0) + Math.round(scoreDelta);
    userStats.streak = currentStreak;
    userStats.rank = calculateRankByScore(userStats.totalScore);
    // Keep totalScore bounded at 100 million (visual cap)
    if (userStats.totalScore > 100_000_000) userStats.totalScore = 100_000_000;
    // Mark last active timestamp (ms) – helps determine active / inactive
    userStats.lastActiveAt = Date.now();
    
    await chrome.storage.local.set({ activeTimeTracking, timeTracking, userStats });
  } catch (error) {
    console.error('Error saving progress:', error);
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
  let increment = SCORE_RULES.VISIT;
  if (dailyStats[today][domain] === 1) {
    increment += SCORE_RULES.UNIQUE_TOOL_BONUS;
  }
  increment = Math.round(increment * getStreakMultiplier(userStats.streak || 1));
  userStats.totalScore = Math.min((userStats.totalScore || 0) + increment, MAX_SCORE);
  userStats.rank = calculateRankByScore(userStats.totalScore);
  userStats.lastActiveAt = Date.now();
}

function trackAIVisit(domain, tabId) {
  const today = new Date().toISOString().split('T')[0];
  const key = `${today}:${domain}`;
  const now = Date.now();
  // If within debounce window simply start tracking time but no score
  if(lastVisitTimes[key] && (now - lastVisitTimes[key] < VISIT_DEBOUNCE_MS)){
     startTimeTracking(tabId, domain);
     return;
  }

  chrome.storage.local.get(['dailyStats', 'userStats'], (data) => {
    const dailyStats = data.dailyStats || {};
    const userStats = data.userStats || {
      totalVisits: 0,
      totalTimeSpent: 0,
      activeTimeSpent: 0,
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
        chrome.alarms.create(`visit-${tabId}-${domain}`, { when: Date.now() + MIN_ONPAGE_MS });
      }
    } catch (error) {
      console.error('[Cribble] Error creating alarm:', error);
    }
    
    startTimeTracking(tabId, domain);
  });
}

function startTimeTracking(tabId, domain) {
  const now = Date.now();
  activeTabData[tabId] = {
    domain: domain,
    startTime: now,
    lastUpdateTime: now,
    lastActiveStart: now,
    totalTime: 0,
    activeTime: 0,
    isCurrentlyActive: true
  };
}

function pauseTimeTracking(tabId) {
  if (activeTabData[tabId]) {
    const now = Date.now();
    const session = activeTabData[tabId];
    
    if (session.isCurrentlyActive) {
      session.activeTime += now - session.lastActiveStart;
    }
    
    session.isCurrentlyActive = false;
    session.lastUpdateTime = now;
  }
}

function resumeTimeTracking(tabId, domain) {
  const now = Date.now();
  if (activeTabData[tabId]) {
    activeTabData[tabId].lastUpdateTime = now;
    activeTabData[tabId].lastActiveStart = now;
    activeTabData[tabId].isCurrentlyActive = true;
  } else {
    startTimeTracking(tabId, domain);
  }
}

function endSession(tabId) {
  if (activeTabData[tabId]) {
    saveSessionToStorage(tabId).then(() => {
      delete activeTabData[tabId];
    });
  }
}

async function saveSessionToStorage(tabId) {
  const session = activeTabData[tabId];
  if (!session) return;
  const today = new Date().toISOString().split('T')[0];
  const now = Date.now();
  const sessionTotalTime = now - session.startTime;
  let sessionActiveTime = session.activeTime;
  if (session.isCurrentlyActive) {
    sessionActiveTime += now - session.lastActiveStart;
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
  if (activeTabData[tabId] && !activeTabData[tabId].isCurrentlyActive) {
    const now = Date.now();
    activeTabData[tabId].isCurrentlyActive = true;
    activeTabData[tabId].lastActiveStart = now;
  }
}

function handleUserIdle(tabId) {
  if (activeTabData[tabId] && activeTabData[tabId].isCurrentlyActive) {
    const now = Date.now();
    activeTabData[tabId].activeTime += now - activeTabData[tabId].lastActiveStart;
    activeTabData[tabId].isCurrentlyActive = false;
  }
}

// Anti-reload protection cache
const lastVisitTimes = {}; // key => timestamp

// Batch upload tracking
let batchUploadInterval = null;

// Initialize extension when service worker starts
function initializeExtension() {
  console.log('[Cribble] Extension initializing...');
  startRealtimeUpdates();
  startBatchUpload();
  registerAlarmListener();
}

// Start batch upload for telemetry
function startBatchUpload() {
  if (batchUploadInterval) clearInterval(batchUploadInterval);
  
  batchUploadInterval = setInterval(async () => {
    if (pendingEvents.length === 0) return;
    try {
      const events = [...pendingEvents];
      pendingEvents.length = 0; // clear early to avoid duplicate flush in case of success
      await fetch(CRIBBLE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ events })
      });
    } catch (err) {
      console.error('[Cribble] Failed to upload events:', err);
      // Don't push events back to avoid infinite retry loops
    }
  }, 30000);
}

// Initialize when the service worker starts
initializeExtension();