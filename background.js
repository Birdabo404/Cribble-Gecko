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

// Track time spent on sites
let activeTabData = {};

// Initialize storage
chrome.runtime.onInstalled.addListener(() => {
  const today = new Date().toISOString().split('T')[0];
  chrome.storage.local.set({ 
    dailyStats: {},
    timeTracking: {},
    totalScore: 100,
    lastActive: today,
    userStats: {
      totalVisits: 0,
      totalTimeSpent: 0,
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
      
      // Check if it's an AI domain
      if (AI_DOMAINS.some(aiDomain => 
        domain === aiDomain || domain.endsWith('.' + aiDomain.split('.')[aiDomain.split('.').length - 2] + '.' + aiDomain.split('.')[aiDomain.split('.').length - 1])
      )) {
        trackAIVisit(domain, tabId);
      }
    }
  } catch (error) {
    console.error('Cribble tracking error:', error);
  }
});

// Track when user switches tabs
chrome.tabs.onActivated.addListener((activeInfo) => {
  try {
    // Stop tracking previous tab
    Object.keys(activeTabData).forEach(tabId => {
      if (parseInt(tabId) !== activeInfo.tabId) {
        stopTimeTracking(parseInt(tabId));
      }
    });
    
    // Start tracking new tab if it's AI domain
    chrome.tabs.get(activeInfo.tabId, (tab) => {
      if (tab.url) {
        const url = new URL(tab.url);
        if (AI_DOMAINS.some(domain => url.hostname.includes(domain))) {
          startTimeTracking(activeInfo.tabId, url.hostname);
        }
      }
    });
  } catch (error) {
    console.error('Tab switching error:', error);
  }
});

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
    
    // Calculate new score
    const todayTotal = Object.values(dailyStats[today]).reduce((sum, count) => sum + count, 0);
    const score = Math.max(0, 100 - (todayTotal * 3)); // Less harsh penalty
    
    // Update rank based on usage pattern
    userStats.rank = calculateRank(userStats.totalVisits, score);
    
    chrome.storage.local.set({ 
      dailyStats, 
      userStats,
      totalScore: score 
    });
    
    // Start time tracking
    startTimeTracking(tabId, domain);
  });
}

function startTimeTracking(tabId, domain) {
  activeTabData[tabId] = {
    domain: domain,
    startTime: Date.now()
  };
}

function stopTimeTracking(tabId) {
  if (activeTabData[tabId]) {
    const timeSpent = Date.now() - activeTabData[tabId].startTime;
    const domain = activeTabData[tabId].domain;
    
    // Save time data
    chrome.storage.local.get(['timeTracking', 'userStats'], (data) => {
      const timeTracking = data.timeTracking || {};
      const userStats = data.userStats || {};
      const today = new Date().toISOString().split('T')[0];
      
      if (!timeTracking[today]) timeTracking[today] = {};
      timeTracking[today][domain] = (timeTracking[today][domain] || 0) + timeSpent;
      
      userStats.totalTimeSpent = (userStats.totalTimeSpent || 0) + timeSpent;
      
      chrome.storage.local.set({ timeTracking, userStats });
    });
    
    delete activeTabData[tabId];
  }
}

function calculateRank(totalVisits, currentScore) {
  if (currentScore >= 90) return 'AI Minimalist';
  if (currentScore >= 70) return 'Balanced Coder';
  if (currentScore >= 50) return 'AI Helper';
  if (currentScore >= 30) return 'AI Dependent';
  return 'AI Addict';
}