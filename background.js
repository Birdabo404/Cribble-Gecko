const AI_DOMAINS = [
  "chat.openai.com",
  "claude.ai", 
  "gemini.google.com",
  "www.deepseek.com",
  "cursor.sh",
  "copilot.github.com",
  "github.com/features/copilot",
  "openai.com",
  "anthropic.com"
];

// Track time spent on sites with activity detection
let activeTabData = {};
let activityTimers = {};
const IDLE_THRESHOLD = 120000; // 2 minutes of inactivity = idle

// Initialize storage
chrome.runtime.onInstalled.addListener(() => {
  const today = new Date().toISOString().split('T')[0];
  chrome.storage.local.set({ 
    dailyStats: {},
    timeTracking: {},
    activeTimeTracking: {}, // NEW: Track only active time
    totalScore: 100,
    lastActive: today,
    userStats: {
      totalVisits: 0,
      totalTimeSpent: 0,
      activeTimeSpent: 0, // NEW: Only active usage time
      streak: 0,
      rank: 'Beginner'
    }
  });
});

// Enhanced tab tracking
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  try {
    if (changeInfo.status === 'complete' && tab.url) {
      const url = new URL(tab.url);
      const domain = url.hostname;
      
      if (isAIDomain(domain)) {
        trackAIVisit(domain, tabId);
        // Inject activity detection script
        injectActivityDetection(tabId);
      }
    }
  } catch (error) {
    console.error('Cribble tracking error:', error);
  }
});

// Track when user switches tabs
chrome.tabs.onActivated.addListener((activeInfo) => {
  try {
    // Stop tracking previous tabs
    Object.keys(activeTabData).forEach(tabId => {
      if (parseInt(tabId) !== activeInfo.tabId) {
        pauseTimeTracking(parseInt(tabId));
      }
    });
    
    // Start tracking new tab if it's AI domain
    chrome.tabs.get(activeInfo.tabId, (tab) => {
      if (tab.url) {
        const url = new URL(tab.url);
        if (isAIDomain(url.hostname)) {
          resumeTimeTracking(activeInfo.tabId, url.hostname);
        }
      }
    });
  } catch (error) {
    console.error('Tab switching error:', error);
  }
});

// Listen for window focus changes
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    // Browser lost focus - pause all tracking
    Object.keys(activeTabData).forEach(tabId => {
      pauseTimeTracking(parseInt(tabId));
    });
  } else {
    // Browser gained focus - resume active tab tracking
    chrome.tabs.query({active: true, windowId: windowId}, (tabs) => {
      if (tabs[0] && tabs[0].url) {
        const url = new URL(tabs[0].url);
        if (isAIDomain(url.hostname)) {
          resumeTimeTracking(tabs[0].id, url.hostname);
        }
      }
    });
  }
});

// Listen for activity messages from content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'USER_ACTIVITY' && sender.tab) {
    handleUserActivity(sender.tab.id);
  } else if (message.type === 'USER_IDLE' && sender.tab) {
    handleUserIdle(sender.tab.id);
  }
});

function isAIDomain(domain) {
  return AI_DOMAINS.some(aiDomain => 
    domain === aiDomain || 
    domain.endsWith('.' + aiDomain) ||
    domain.includes(aiDomain.split('.')[0])
  );
}

function injectActivityDetection(tabId) {
  // Inject content script for activity detection
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: setupActivityDetection
  });
}

// This function gets injected into the page
function setupActivityDetection() {
  let idleTimer;
  let isActive = true;
  
  // Activity event listeners
  const activityEvents = ['mousedown', 'mousemove', 'keypress', 'scroll', 'click', 'touchstart'];
  
  function resetIdleTimer() {
    clearTimeout(idleTimer);
    
    if (!isActive) {
      isActive = true;
      chrome.runtime.sendMessage({ type: 'USER_ACTIVITY' });
    }
    
    idleTimer = setTimeout(() => {
      isActive = false;
      chrome.runtime.sendMessage({ type: 'USER_IDLE' });
    }, 120000); // 2 minutes
  }
  
  // Set up activity listeners
  activityEvents.forEach(event => {
    document.addEventListener(event, resetIdleTimer, true);
  });
  
  // Initialize
  resetIdleTimer();
}

function trackAIVisit(domain, tabId) {
  const today = new Date().toISOString().split('T')[0];
  
  chrome.storage.local.get(['dailyStats', 'userStats'], (data) => {
    const dailyStats = data.dailyStats || {};
    const userStats = data.userStats || {};
    
    // Update daily stats
    if (!dailyStats[today]) dailyStats[today] = {};
    dailyStats[today][domain] = (dailyStats[today][domain] || 0) + 1;
    
    // Update total stats
    userStats.totalVisits = (userStats.totalVisits || 0) + 1;
    
    // Calculate new score based on ACTIVE time, not total time
    chrome.storage.local.get(['activeTimeTracking'], (timeData) => {
      const activeTime = timeData.activeTimeTracking || {};
      const todayActiveTime = activeTime[today] ? Object.values(activeTime[today]).reduce((sum, time) => sum + time, 0) : 0;
      const todayVisits = Object.values(dailyStats[today]).reduce((sum, count) => sum + count, 0);
      
      // New scoring algorithm: Time weighted more heavily than visits
      const timeScore = Math.min(50, (todayActiveTime / 60000) * 2); // 1 minute = 2 points, max 50
      const visitScore = Math.min(30, todayVisits * 3); // 1 visit = 3 points, max 30
      const totalPenalty = timeScore + visitScore;
      const score = Math.max(0, 100 - totalPenalty);
      
      userStats.rank = calculateRank(todayActiveTime, todayVisits);
      
      chrome.storage.local.set({ 
        dailyStats, 
        userStats,
        totalScore: score 
      });
    });
    
    // Start time tracking
    startTimeTracking(tabId, domain);
  });
}

function startTimeTracking(tabId, domain) {
  activeTabData[tabId] = {
    domain: domain,
    startTime: Date.now(),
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
      const sessionTime = now - session.startTime;
      session.activeTime += sessionTime;
    }
    
    session.totalTime += now - session.startTime;
    session.startTime = now; // Reset for potential resume
    session.isCurrentlyActive = false;
  }
}

function resumeTimeTracking(tabId, domain) {
  if (activeTabData[tabId]) {
    activeTabData[tabId].startTime = Date.now();
    activeTabData[tabId].isCurrentlyActive = true;
  } else {
    startTimeTracking(tabId, domain);
  }
}

function handleUserActivity(tabId) {
  if (activeTabData[tabId] && !activeTabData[tabId].isCurrentlyActive) {
    activeTabData[tabId].isCurrentlyActive = true;
    activeTabData[tabId].startTime = Date.now();
  }
}

function handleUserIdle(tabId) {
  if (activeTabData[tabId] && activeTabData[tabId].isCurrentlyActive) {
    const now = Date.now();
    const activeTime = now - activeTabData[tabId].startTime;
    activeTabData[tabId].activeTime += activeTime;
    activeTabData[tabId].isCurrentlyActive = false;
  }
}

function stopTimeTracking(tabId) {
  if (activeTabData[tabId]) {
    const session = activeTabData[tabId];
    const now = Date.now();
    
    // Add any remaining active time
    if (session.isCurrentlyActive) {
      session.activeTime += now - session.startTime;
    }
    
    // Save both total and active time
    chrome.storage.local.get(['timeTracking', 'activeTimeTracking', 'userStats'], (data) => {
      const timeTracking = data.timeTracking || {};
      const activeTimeTracking = data.activeTimeTracking || {};
      const userStats = data.userStats || {};
      const today = new Date().toISOString().split('T')[0];
      
      if (!timeTracking[today]) timeTracking[today] = {};
      if (!activeTimeTracking[today]) activeTimeTracking[today] = {};
      
      timeTracking[today][session.domain] = (timeTracking[today][session.domain] || 0) + session.totalTime;
      activeTimeTracking[today][session.domain] = (activeTimeTracking[today][session.domain] || 0) + session.activeTime;
      
      userStats.totalTimeSpent = (userStats.totalTimeSpent || 0) + session.totalTime;
      userStats.activeTimeSpent = (userStats.activeTimeSpent || 0) + session.activeTime;
      
      chrome.storage.local.set({ timeTracking, activeTimeTracking, userStats });
    });
    
    delete activeTabData[tabId];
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