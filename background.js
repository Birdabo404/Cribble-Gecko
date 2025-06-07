// AI domains to track
const AI_DOMAINS = [
  "chat.openai.com",
  "claude.ai",
  "gemini.google.com",
  "www.deepseek.com",
  "cursor.sh",
  "copilot.github.com"
];

let dailyStats = {};

// Initialize storage
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ dailyStats: {} });
});

// Tab update listener
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    const url = new URL(tab.url);
    
    // Check if AI domain
    if (AI_DOMAINS.some(domain => url.hostname.includes(domain))) {
      const today = new Date().toISOString().split('T')[0];
      
      // Update count
      chrome.storage.local.get('dailyStats', (data) => {
        dailyStats = data.dailyStats || {};
        dailyStats[today] = (dailyStats[today] || 0) + 1;
        chrome.storage.local.set({ dailyStats });
      });
    }
  }
});