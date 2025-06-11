// Chart configuration
const CHART_WIDTH = 244;
const CHART_HEIGHT = 38;
const CHART_POINTS = 20;

// Usage tracking
let usageHistory = [];
let updateInterval;
let realtimeData = null;

// AI domains to track
const AI_DOMAINS = [
  'openai.com', 'chat.openai.com', 'chatgpt.com',
  'claude.ai', 'anthropic.com',
  'bard.google.com', 'gemini.google.com',
  'copilot.microsoft.com', 'bing.com/chat',
  'perplexity.ai', 'you.com', 'character.ai',
  'poe.com', 'replika.ai', 'jasper.ai',
  'writesonic.com', 'copy.ai', 'rytr.me'
];

// Initialize popup
document.addEventListener('DOMContentLoaded', async () => {
  console.log('Popup loaded');
  await loadStoredData();
  setupEventListeners();
  setupRealtimeUpdates();
  updateDisplay();
  updateChartPath();
  
  // Update every second
  if (updateInterval) clearInterval(updateInterval);
  updateInterval = setInterval(() => {
    updateDisplay();
    updateChartPath();
  }, 1000);
});

function setupEventListeners() {
  // Toggle switch - Fixed for proper interaction
  const toggle = document.getElementById('extensionToggle');
  if (toggle) {
    toggle.addEventListener('change', (e) => {
      const isEnabled = e.target.checked;
      chrome.storage.local.set({ cribbleEnabled: isEnabled });
      
      const overlay = document.getElementById('disabledOverlay');
      const toggleStatus = document.getElementById('toggleStatus');
      
      if (isEnabled) {
        if (overlay) overlay.style.display = 'none';
        if (toggleStatus) toggleStatus.textContent = 'AI Tracking is ON';
      } else {
        if (overlay) overlay.style.display = 'flex';
        if (toggleStatus) toggleStatus.textContent = 'AI Tracking is OFF';
      }
    });
  }

  // Reset button
  const resetBtn = document.getElementById('resetBtn');
  if (resetBtn) {
    resetBtn.addEventListener('click', resetTodayData);
  }
}

function setupRealtimeUpdates() {
  // Get initial realtime data from background
  chrome.runtime.sendMessage({ type: 'GET_REALTIME_DATA' }, (response) => {
    if (response) {
      realtimeData = response;
      updateDisplay();
    }
  });

  // Listen for real-time updates from background
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'REALTIME_UPDATE') {
      realtimeData = message.data;
      updateDisplay();
    }
  });
}

async function loadStoredData() {
  try {
    const result = await chrome.storage.local.get([
      'dailyStats', 'activeTimeTracking', 'timeTracking', 'usageHistory', 'cribbleEnabled'
    ]);
    
    if (result.usageHistory) {
      usageHistory = result.usageHistory;
    }
    
    // Set toggle state
    const toggle = document.getElementById('extensionToggle');
    const isEnabled = result.cribbleEnabled !== false; // Default to true
    if (toggle) {
      toggle.checked = isEnabled;
    }
    
    const overlay = document.getElementById('disabledOverlay');
    const toggleStatus = document.getElementById('toggleStatus');
    
    if (!isEnabled) {
      if (overlay) overlay.style.display = 'flex';
      if (toggleStatus) toggleStatus.textContent = 'AI Tracking is OFF';
    } else {
      if (overlay) overlay.style.display = 'none';
      if (toggleStatus) toggleStatus.textContent = 'AI Tracking is ON';
    }
  } catch (error) {
    console.error('Error loading stored data:', error);
  }
}

function updateDisplay() {
  // Get stored data using background script keys
  chrome.storage.local.get(['dailyStats', 'activeTimeTracking', 'timeTracking'], (data) => {
    const today = new Date().toISOString().split('T')[0];
    const dailyStats = data.dailyStats?.[today] || {};
    const activeTimeData = data.activeTimeTracking?.[today] || {};
    const timeData = data.timeTracking?.[today] || {};
    
    // Calculate totals from stored data
    let totalVisits = Object.values(dailyStats).reduce((sum, count) => sum + count, 0);
    let storedActiveTime = Object.values(activeTimeData).reduce((sum, time) => sum + time, 0);
    let storedTotalTime = Object.values(timeData).reduce((sum, time) => sum + time, 0);
    
    // Add real-time data if available
    let liveActiveTime = storedActiveTime;
    let liveTotalTime = storedTotalTime;
    
    if (realtimeData) {
      const now = Date.now();
      const timeSinceUpdate = now - realtimeData.timestamp;
      
      // Add current session times
    if (realtimeData.sessions) {
      realtimeData.sessions.forEach(session => {
        if (session.isActive) {
          liveActiveTime += timeSinceUpdate;
          liveTotalTime += timeSinceUpdate;
        }
      });
    }
    }

    // Convert milliseconds to seconds for display
    const activeTimeSeconds = Math.floor(liveActiveTime / 1000);
    const totalTimeSeconds = Math.floor(liveTotalTime / 1000);

    // Update activity score (based on active time in minutes)
    const activityScore = Math.min(Math.floor(activeTimeSeconds / 60), 999);
    const scoreElement = document.getElementById('activityScore');
    if (scoreElement) {
      scoreElement.textContent = activityScore;
    }
    
    // Update stats
    const visitsElement = document.getElementById('todayVisits');
    const activeTimeElement = document.getElementById('activeTime');
    const totalTimeElement = document.getElementById('totalTime');
    const efficiencyElement = document.getElementById('efficiency');
    
    if (visitsElement) visitsElement.textContent = totalVisits;
    
    // Show live indicator if there are active sessions
    const hasActiveSessions = realtimeData?.sessions?.some(s => s.isActive) || false;
    if (activeTimeElement) {
      activeTimeElement.innerHTML = hasActiveSessions 
        ? `${formatTime(activeTimeSeconds)}<span class="live-indicator"></span>`
        : formatTime(activeTimeSeconds);
    }
    
    if (totalTimeElement) totalTimeElement.textContent = formatTime(totalTimeSeconds);
    
    // Calculate efficiency (active time / total time)
    const efficiency = totalTimeSeconds > 0 ? Math.round((activeTimeSeconds / totalTimeSeconds) * 100) : 100;
    if (efficiencyElement) efficiencyElement.textContent = `${efficiency}%`;
    
    // Update rank based on activity
    updateRank(activityScore, totalVisits);
    
    // Update site breakdown using stored data
    updateSiteBreakdown(dailyStats, activeTimeData, totalVisits);
    
    // Update chart data
    updateUsageHistory(activeTimeSeconds);
  });
}

function updateRank(score, visits) {
  const rankElement = document.getElementById('rank');
  if (!rankElement) return;
  
  // Use same ranking logic as background script
  const activeMinutes = score; // score is already in minutes
  
  let rank = 'AI Minimalist';
  if (activeMinutes >= 240 || visits >= 40) rank = 'AI Addict';
  else if (activeMinutes >= 120 || visits >= 25) rank = 'AI Dependent'; 
  else if (activeMinutes >= 60 || visits >= 15) rank = 'AI Helper';
  else if (activeMinutes >= 15 || visits >= 5) rank = 'Balanced Coder';
  
  rankElement.textContent = rank;
}

function updateSiteBreakdown(dailyStats, activeTimeData, totalVisits) {
  const breakdown = document.getElementById('siteBreakdown');
  if (!breakdown) return;
  
  breakdown.innerHTML = '';
  
  // Combine sites from both stats and time data
  const allSites = new Set([
    ...Object.keys(dailyStats),
    ...Object.keys(activeTimeData)
  ]);
  
  if (allSites.size === 0 || totalVisits === 0) {
    breakdown.innerHTML = `
      <div class="site-item">
        <div class="site-left">
          <div class="site-favicon"></div>
          <span class="site-name">No AI usage today</span>
        </div>
        <div class="site-right">
          <div class="site-time">0s</div>
          <div class="site-visits">0 visits</div>
        </div>
      </div>
    `;
    return;
  }
  
  // Create array of sites with their data
  const sites = Array.from(allSites).map(domain => ({
    domain,
    visits: dailyStats[domain] || 0,
    activeTime: activeTimeData[domain] || 0
  }));
  
  // Sort by active time, then by visits
  sites.sort((a, b) => {
    if (b.activeTime !== a.activeTime) return b.activeTime - a.activeTime;
    return b.visits - a.visits;
  });
  
  // Show top sites
  sites.slice(0, 5).forEach(site => {
    const siteItem = document.createElement('div');
    siteItem.className = 'site-item';
    
    const displayName = formatDomainName(site.domain);
    const timeInSeconds = Math.floor(site.activeTime / 1000);
    
    siteItem.innerHTML = `
      <div class="site-left">
        <div class="site-favicon"></div>
        <span class="site-name">${displayName}</span>
      </div>
      <div class="site-right">
        <div class="site-time">${formatTime(timeInSeconds)}</div>
        <div class="site-visits">${site.visits} visits</div>
      </div>
    `;
    
    breakdown.appendChild(siteItem);
  });
  }
  
function formatDomainName(domain) {
  // Clean domain names for display
  const cleanNames = {
    'chat.openai.com': 'ChatGPT',
    'chatgpt.com': 'ChatGPT',
    'openai.com': 'OpenAI',
    'labs.openai.com': 'OpenAI Labs',
    'playground.openai.com': 'OpenAI Playground',
    'beta.openai.com': 'OpenAI Beta',
    'claude.ai': 'Claude',
    'anthropic.com': 'Anthropic',
    'gemini.google.com': 'Gemini',
    'bard.google.com': 'Bard',
    'www.deepseek.com': 'DeepSeek',
    'deepseek.com': 'DeepSeek',
    'chat.deepseek.com': 'DeepSeek',
    'cursor.sh': 'Cursor',
    'copilot.github.com': 'GitHub Copilot',
    'github.com/features/copilot': 'GitHub Copilot',
    'github.com/copilot': 'GitHub Copilot',
    'perplexity.ai': 'Perplexity',
    'you.com': 'You.com',
    'character.ai': 'Character.AI',
    'beta.character.ai': 'Character.AI',
    'poe.com': 'Poe',
    'replika.ai': 'Replika',
    'jasper.ai': 'Jasper',
    'writesonic.com': 'Writesonic',
    'copy.ai': 'Copy.ai',
    'rytr.me': 'Rytr',
    'chatbot.com': 'Chatbot',
    'huggingface.co': 'Hugging Face',
    'cohere.ai': 'Cohere',
    'ai21.com': 'AI21 Labs',
    'together.ai': 'Together AI',
    'mistral.ai': 'Mistral',
    'groq.com': 'Groq',
    'replicate.com': 'Replicate',
    'runpod.io': 'RunPod',
    'chat.lmsys.org': 'Chatbot Arena',
    'phind.com': 'Phind',
    'codeium.com': 'Codeium',
    'tabnine.com': 'Tabnine'
  };
  
  if (cleanNames[domain]) return cleanNames[domain];
  
  // Handle subdomain cases
  for (const [key, value] of Object.entries(cleanNames)) {
    if (domain.includes(key.split('.')[0]) && domain.includes(key.split('.').slice(-2).join('.'))) {
      return value;
}
  }
  
  // Fallback: capitalize first letter of domain name
  const siteName = domain.split('.')[0];
  return siteName.charAt(0).toUpperCase() + siteName.slice(1);
}

function updateUsageHistory(currentActiveTime) {
  const now = Date.now();
  
  // If no history, start with baseline
  if (usageHistory.length === 0) {
    usageHistory.push({ time: now, value: currentActiveTime });
    return;
  }
  
  const last = usageHistory[usageHistory.length - 1];
  
  // Add new point if time has changed significantly or enough time has passed
  if (currentActiveTime !== last.value || now - last.time > 30000) { // 30 seconds
    usageHistory.push({ time: now, value: currentActiveTime });
    
    // Keep only last CHART_POINTS
    if (usageHistory.length > CHART_POINTS) {
      usageHistory.shift();
    }
    
    // Save updated history
    chrome.storage.local.set({ usageHistory });
  }
}

function updateChartPath() {
  const chartPath = document.getElementById('chartPath');
  const chartArea = document.getElementById('chartArea');
  const chartDot = document.getElementById('chartDot');
  if (!chartPath || !chartArea || !chartDot) return;
  
  const baseline = CHART_HEIGHT / 2; // Middle of chart (22px)
  const maxRise = 12; // Max pixels above baseline  
  const maxX = CHART_WIDTH * 0.6; // Constrain to 60% of chart width
  
  // If no history, create a flat line at baseline (middle)
  if (usageHistory.length === 0) {
    const flatY = baseline;
    let d = `M0,${flatY} L${maxX},${flatY}`;
    chartPath.setAttribute('d', d);
    chartArea.setAttribute('d', '');
    chartDot.setAttribute('cx', 0);
    chartDot.setAttribute('cy', flatY);
    return;
  }
  
  const maxValue = Math.max(...usageHistory.map(p => p.value), 1);
    
  // Create points for the line - only rise above baseline when there's actual activity
  const points = usageHistory.map((p, i) => {
    const x = Math.min((i / (CHART_POINTS - 1)) * maxX, maxX);
    // If no activity (value = 0), stay at baseline. Otherwise rise above baseline.
    const y = p.value === 0 ? baseline : baseline - (p.value / maxValue) * maxRise;
    return { x, y: Math.min(baseline, y) };
  });
  
  // Fill to have enough points
  while (points.length < CHART_POINTS) {
    const x = Math.min((points.length / (CHART_POINTS - 1)) * maxX, maxX);
    points.push({ x, y: baseline });
  }
  
  // Build the line path
  let d = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length; i++) {
    d += ` L${points[i].x},${points[i].y}`;
  }
  chartPath.setAttribute('d', d);
  
  // Build the trail - follows the line then drops dramatically to bottom
  const last = points[points.length - 1];
  const hasActivity = usageHistory.some(p => p.value > 0);
  
  if (hasActivity) {
    // Create trail: start at bottom-left, go up to follow line, then drop back down
    let areaD = `M${points[0].x},${CHART_HEIGHT}`; // Start at bottom
    
    // Go up to the start of the line
    areaD += ` L${points[0].x},${points[0].y}`;
    
    // Follow the line path exactly
    for (let i = 1; i < points.length; i++) {
      areaD += ` L${points[i].x},${points[i].y}`;
    }
    
    // Drop straight down from end of line to bottom
    areaD += ` L${last.x},${CHART_HEIGHT}`;
    
    // Close the path back to start
    areaD += ` Z`;
    
    chartArea.setAttribute('d', areaD);
  } else {
    // No trail when just coasting
    chartArea.setAttribute('d', '');
    }
  
  // Position the dot at the end of the line
  chartDot.setAttribute('cx', last.x);
  chartDot.setAttribute('cy', last.y);
}

function formatTime(seconds) {
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

function resetTodayData() {
  const today = new Date().toISOString().split('T')[0];
  
  // Reset all today's data using background script keys
  chrome.storage.local.get(['dailyStats', 'activeTimeTracking', 'timeTracking'], (data) => {
    const dailyStats = data.dailyStats || {};
    const activeTimeTracking = data.activeTimeTracking || {};
    const timeTracking = data.timeTracking || {};
    
    // Clear today's data
    if (dailyStats[today]) delete dailyStats[today];
    if (activeTimeTracking[today]) delete activeTimeTracking[today];
    if (timeTracking[today]) delete timeTracking[today];
    
    chrome.storage.local.set({
      dailyStats,
      activeTimeTracking,
      timeTracking,
      usageHistory: []
    });
    
    // Reset local state
    usageHistory = [];
    realtimeData = null;
    
    // Update display
    updateDisplay();
    updateChartPath();
    
    // Visual feedback
    const resetBtn = document.getElementById('resetBtn');
    const originalText = resetBtn.textContent;
    resetBtn.textContent = 'Reset ✓';
    resetBtn.style.background = 'rgba(16, 185, 129, 0.2)';
    resetBtn.style.borderColor = 'rgba(16, 185, 129, 0.3)';
    
    setTimeout(() => {
      resetBtn.textContent = originalText;
      resetBtn.style.background = 'rgba(255, 255, 255, 0.08)';
      resetBtn.style.borderColor = 'rgba(255, 255, 255, 0.15)';
    }, 1500);
  });
  }