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

// Flush batched events every 30 s
setInterval(async () => {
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
    // Push events back in case of failure (simple retry)
    pendingEvents.unshift(...events);
  }
}, 30000);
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
      streak: 0,
      rank: 'Beginner'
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
  if (!CRIBBLE_ENABLED) return;
  if (message.type === 'USER_ACTIVITY' && sender.tab) {
    handleUserActivity(sender.tab.id);
  } else if (message.type === 'USER_IDLE' && sender.tab) {
    handleUserIdle(sender.tab.id);
  } else if (message.type === 'GET_REALTIME_DATA') {
    sendResponse(getCurrentSessionData());
  }
});

function getCurrentSessionData() {
  const now = Date.now();
  let totalActiveTime = 0;
  let totalTime = 0;
  let currentSessions = [];

  // Get stored data for today first
  const today = new Date().toISOString().split('T')[0];
  
  chrome.storage.local.get(['activeTimeTracking', 'timeTracking'], (data) => {
    const storedActiveTime = data.activeTimeTracking?.[today] || {};
    const storedTotalTime = data.timeTracking?.[today] || {};
    
    // Add stored times
    Object.values(storedActiveTime).forEach(time => totalActiveTime += time);
    Object.values(storedTotalTime).forEach(time => totalTime += time);
  });

  // Add current live session times
  Object.entries(activeTabData).forEach(([tabId, session]) => {
    const sessionTotalTime = now - session.startTime;
    let sessionActiveTime = session.activeTime;
    
    if (session.isCurrentlyActive) {
      sessionActiveTime += now - session.lastActiveStart;
    }
    
    totalTime += sessionTotalTime;
    totalActiveTime += sessionActiveTime;
    
    currentSessions.push({
      domain: session.domain,
      activeTime: sessionActiveTime,
      totalTime: sessionTotalTime,
      isActive: session.isCurrentlyActive
    });
  });

  return {
    totalActiveTime,
    totalTime,
    sessions: currentSessions,
    timestamp: now
  };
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
  try {
    chrome.runtime.sendMessage({
      type: 'REALTIME_UPDATE',
      data: getCurrentSessionData()
    });
  } catch (error) {
    // Popup not open, ignore error
  }
}

// Save current progress to storage every second
async function saveCurrentProgress() {
  if (Object.keys(activeTabData).length === 0) return;
  
  const today = new Date().toISOString().split('T')[0];
  const now = Date.now();
  
  try {
    const data = await chrome.storage.local.get(['activeTimeTracking', 'timeTracking']);
    const activeTimeTracking = data.activeTimeTracking || {};
    const timeTracking = data.timeTracking || {};
    
    if (!activeTimeTracking[today]) activeTimeTracking[today] = {};
    if (!timeTracking[today]) timeTracking[today] = {};
    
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
      
      // Reset session counters to avoid double counting
      session.startTime = now;
      session.activeTime = 0;
      if (session.isCurrentlyActive) {
        session.lastActiveStart = now;
      }
    });
    
    await chrome.storage.local.set({ activeTimeTracking, timeTracking });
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

function trackAIVisit(domain, tabId) {
  const today = new Date().toISOString().split('T')[0];
  
  chrome.storage.local.get(['dailyStats', 'userStats'], (data) => {
    const dailyStats = data.dailyStats || {};
    const userStats = data.userStats || {};
    
    if (!dailyStats[today]) dailyStats[today] = {};
    dailyStats[today][domain] = (dailyStats[today][domain] || 0) + 1;
    
    userStats.totalVisits = (userStats.totalVisits || 0) + 1;
    
    // NEW: queue visit event (no time data yet)
    pendingEvents.push({
      user_id: extensionUserId,
      timestamp: new Date().toISOString(),
      domain,
      active_ms: 0,
      total_ms: 0,
      visits: 1,
      version: 'v1'
    });
    
    chrome.storage.local.set({ dailyStats, userStats });
    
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

function calculateRank(activeTimeToday, visitsToday) {
  const activeMinutes = activeTimeToday / 60000;
  
  if (activeMinutes < 15 && visitsToday < 5) return 'AI Minimalist';
  if (activeMinutes < 60 && visitsToday < 15) return 'Balanced Coder';
  if (activeMinutes < 120 && visitsToday < 25) return 'AI Helper';
  if (activeMinutes < 240 && visitsToday < 40) return 'AI Dependent';
  return 'AI Addict';
}

// Start real-time updates when service worker starts
startRealtimeUpdates();