let realtimeData = {
  totalActiveTime: 0,
  totalTime: 0,
  sessions: []
};

let updateInterval;

// Track usage history for the chart (in-memory for session)
let usageHistory = [];
const CHART_POINTS = 6; // Number of points on the chart (e.g., 6 = every 4 hours)
const CHART_WIDTH = 240;
const CHART_HEIGHT = 48;

document.addEventListener('DOMContentLoaded', async () => {
  const enabled = await getCribbleEnabled();
  setToggleUI(enabled);
  document.getElementById('extensionToggle').addEventListener('change', onToggleChange);
  window.cribbleUpdateInterval = null;
  if (enabled) {
    enableCribble();
  }
});

function setupEventListeners() {
  document.getElementById('resetBtn')?.addEventListener('click', resetTodayStats);
}

function startRealtimeUpdates() {
  // Get initial realtime data
  chrome.runtime.sendMessage({ type: 'GET_REALTIME_DATA' }, (response) => {
    if (response) {
      realtimeData = response;
      updateRealtimeDisplay();
    }
  });

  // Listen for realtime updates from background
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'REALTIME_UPDATE') {
      realtimeData = message.data;
      updateRealtimeDisplay();
    }
  });

  // Force update display every second for live timer effect
  if (updateInterval) clearInterval(updateInterval);
  updateInterval = setInterval(() => {
    updateRealtimeDisplay();
  }, 1000);
}

function updateRealtimeDisplay() {
  const now = Date.now();
  
  // Get base times from stored data
  chrome.storage.local.get(['activeTimeTracking', 'timeTracking'], (data) => {
    const today = new Date().toISOString().split('T')[0];
    const storedActiveTime = data.activeTimeTracking?.[today] || {};
    const storedTotalTime = data.timeTracking?.[today] || {};
    
    // Calculate stored totals
    let baseActiveTime = Object.values(storedActiveTime).reduce((sum, time) => sum + time, 0);
    let baseTotalTime = Object.values(storedTotalTime).reduce((sum, time) => sum + time, 0);
    
    // Add current live session times
    let liveActiveTime = baseActiveTime;
    let liveTotalTime = baseTotalTime;
    
    if (realtimeData.sessions) {
      realtimeData.sessions.forEach(session => {
        if (session.isActive) {
          // Add time since last update for active sessions
          const timeSinceUpdate = now - realtimeData.timestamp;
          liveActiveTime += timeSinceUpdate;
          liveTotalTime += timeSinceUpdate;
        }
      });
    }

    // If no history, start at baseline (middle)
    const baseline = CHART_HEIGHT / 2;
    if (usageHistory.length === 0) {
      usageHistory.push({ time: now, value: 0 });
    }
    // Only add a new point if active time increased or enough time has passed
    const last = usageHistory[usageHistory.length - 1];
    if (liveActiveTime > last.value || now - last.time > 10 * 60 * 1000) {
      usageHistory.push({ time: now, value: liveActiveTime });
      if (usageHistory.length > CHART_POINTS) usageHistory.shift();
    } else if (liveActiveTime < last.value) {
      // If active time decreased (reset), add a new point at the new value
      usageHistory.push({ time: now, value: liveActiveTime });
      if (usageHistory.length > CHART_POINTS) usageHistory.shift();
    }
    updateChartPath();

    // Update active time display with live indicator
    const activeTimeElement = document.getElementById('activeTime');
    if (activeTimeElement) {
      const hasActiveSessions = realtimeData.sessions?.some(s => s.isActive) || false;
      activeTimeElement.innerHTML = hasActiveSessions 
        ? `${formatTime(liveActiveTime)}<span class="live-indicator"></span>`
        : formatTime(liveActiveTime);
    }

    // Update total time display
    const totalTimeElement = document.getElementById('totalTime');
    if (totalTimeElement) {
      totalTimeElement.textContent = formatTime(liveTotalTime);
    }

    // Update efficiency
    const efficiency = liveTotalTime > 0 ? Math.round((liveActiveTime / liveTotalTime) * 100) : 100;
    const efficiencyElement = document.getElementById('efficiency');
    const efficiencyBar = document.getElementById('efficiencyBar');
    
    if (efficiencyElement) {
      efficiencyElement.textContent = `${efficiency}%`;
      // Color code efficiency
      const color = efficiency >= 70 ? '#10b981' : efficiency >= 40 ? '#f59e0b' : '#ef4444';
      efficiencyElement.style.color = color;
    }
    
    if (efficiencyBar) {
      efficiencyBar.style.width = `${efficiency}%`;
    }
  });
}

function updateChartPath() {
  const chartPath = document.getElementById('chartPath');
  const chartArea = document.getElementById('chartArea');
  const chartDot = document.getElementById('chartDot');
  if (!chartPath || !chartArea || !chartDot) return;
  
  const baseline = CHART_HEIGHT / 2;
  const maxRise = 16; // Max pixels above baseline
  const maxX = CHART_WIDTH * 0.6; // Constrain to 60% of chart width
  
  // If no history, create a flat line at baseline (middle)
  if (usageHistory.length === 0) {
    const flatY = baseline;
    let d = `M0,${flatY} L${maxX},${flatY}`;
    chartPath.setAttribute('d', d);
    // No trail when no history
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

async function loadDashboard() {
  try {
    const data = await chrome.storage.local.get([
      'dailyStats', 
      'timeTracking', 
      'activeTimeTracking',
      'totalScore', 
      'userStats'
    ]);
    
    const today = new Date().toISOString().split('T')[0];
    const todayStats = data.dailyStats?.[today] || {};
    const todayTime = data.timeTracking?.[today] || {};
    const todayActiveTime = data.activeTimeTracking?.[today] || {};
    const userStats = data.userStats || {};
    const score = data.totalScore || 100;
    
    // Calculate today's totals
    const todayVisits = Object.values(todayStats).reduce((sum, count) => sum + count, 0);
    const todayTotalTime = Object.values(todayTime).reduce((sum, time) => sum + time, 0);
    const todayActiveTimeTotal = Object.values(todayActiveTime).reduce((sum, time) => sum + time, 0);
    
    // Update main score display and rank
    const newRank = calculateRank(todayActiveTimeTotal, todayVisits);
    updateScoreDisplay(score, newRank);
    
    // Update visits display
    const visitsElement = document.getElementById('todayVisits');
    if (visitsElement) visitsElement.textContent = todayVisits;
    
    // Update site breakdown
    updateSiteBreakdown(todayStats, todayTime, todayActiveTime);
    
  } catch (error) {
    console.error('Error loading dashboard:', error);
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

function updateScoreDisplay(score, rank) {
  const scoreElement = document.getElementById('score');
  const rankElement = document.getElementById('rank');
  const progressRing = document.querySelector('.progress-ring-circle');
  
  if (scoreElement) scoreElement.textContent = Math.round(score);
  if (rankElement) rankElement.textContent = rank;
  
  // Update progress ring
  if (progressRing) {
    const circumference = 2 * Math.PI * 30; // radius = 30
    const offset = circumference - (score / 100) * circumference;
    progressRing.style.strokeDasharray = circumference;
    progressRing.style.strokeDashoffset = offset;
    
    // Color based on score
    const color = score >= 70 ? '#10b981' : score >= 40 ? '#f59e0b' : '#ef4444';
    progressRing.style.stroke = color;
  }
}

function updateSiteBreakdown(stats, timeData, activeTimeData) {
  const container = document.getElementById('siteBreakdown');
  if (!container) return;
  
  // Combine all sites from stats and time data
  const allSites = new Set([
    ...Object.keys(stats),
    ...Object.keys(timeData),
    ...Object.keys(activeTimeData)
  ]);
  
  if (allSites.size === 0) {
    container.innerHTML = `
      <div class="site-item">
        <div class="site-info">
          <div class="site-name">No AI usage today</div>
        </div>
      </div>
    `;
    return;
  }
  
  const siteArray = Array.from(allSites).map(site => ({
    domain: site,
    visits: stats[site] || 0,
    totalTime: timeData[site] || 0,
    activeTime: activeTimeData[site] || 0
  }));
  
  // Sort by active time
  siteArray.sort((a, b) => b.activeTime - a.activeTime);
  
  // Show only top 3 sites to keep it minimal
  const topSites = siteArray.slice(0, 3);
  
  container.innerHTML = topSites.map(site => `
    <div class="site-item">
      <div class="site-info">
        <img src="https://www.google.com/s2/favicons?domain=${site.domain}" 
             alt="${site.domain}" class="site-favicon">
        <span class="site-name">${formatDomain(site.domain)}</span>
      </div>
      <div class="site-stats">
        <div class="site-time">${formatTime(site.activeTime)}</div>
        <div class="site-visits">${site.visits} visits</div>
      </div>
    </div>
  `).join('');
}

function formatTime(milliseconds) {
  if (milliseconds < 1000) {
    return '0s';
  }
  
  if (milliseconds < 60000) {
    return `${Math.round(milliseconds / 1000)}s`;
  }
  
  const minutes = Math.round(milliseconds / 60000);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function formatDomain(domain) {
  const cleanNames = {
    'chat.openai.com': 'ChatGPT',
    'claude.ai': 'Claude',
    'gemini.google.com': 'Gemini',
    'www.deepseek.com': 'DeepSeek',
    'cursor.sh': 'Cursor',
    'copilot.github.com': 'Copilot'
  };
  
  return cleanNames[domain] || domain.replace('www.', '');
}

async function resetTodayStats() {
  try {
    const today = new Date().toISOString().split('T')[0];
    const data = await chrome.storage.local.get(['dailyStats', 'timeTracking', 'activeTimeTracking']);
    
    // Clear today's stats
    if (data.dailyStats?.[today]) {
      delete data.dailyStats[today];
    }
    if (data.timeTracking?.[today]) {
      delete data.timeTracking[today];
    }
    if (data.activeTimeTracking?.[today]) {
      delete data.activeTimeTracking[today];
    }
    
    await chrome.storage.local.set({
      dailyStats: data.dailyStats || {},
      timeTracking: data.timeTracking || {},
      activeTimeTracking: data.activeTimeTracking || {},
      totalScore: 100
    });
    
    // Reset realtime data
    realtimeData = {
      totalActiveTime: 0,
      totalTime: 0,
      sessions: []
    };
    
    // Reload dashboard
    await loadDashboard();
    updateRealtimeDisplay();
    
    // Visual feedback
    const resetBtn = document.getElementById('resetBtn');
    const originalText = resetBtn.textContent;
    resetBtn.textContent = 'Reset ✓';
    resetBtn.style.background = 'rgba(16, 185, 129, 0.2)';
    resetBtn.style.color = '#10b981';
    
    setTimeout(() => {
      resetBtn.textContent = originalText;
      resetBtn.style.background = 'rgba(239, 68, 68, 0.1)';
      resetBtn.style.color = '#ef4444';
    }, 1500);
    
  } catch (error) {
    console.error('Error resetting stats:', error);
  }
}

// Clean up interval when popup closes
window.addEventListener('beforeunload', () => {
  if (updateInterval) {
    clearInterval(updateInterval);
  }
});

async function getCribbleEnabled() {
  return new Promise(resolve => {
    chrome.storage.local.get(['cribbleEnabled'], (data) => {
      resolve(data.cribbleEnabled !== false); // default ON
    });
  });
}

function setToggleUI(enabled) {
  document.getElementById('extensionToggle').checked = enabled;
  document.getElementById('disabledOverlay').style.display = enabled ? 'none' : 'block';
  document.getElementById('mainContainer').style.filter = enabled ? '' : 'grayscale(1) blur(1.5px)';
}

async function onToggleChange(e) {
  const enabled = e.target.checked;
  await chrome.storage.local.set({ cribbleEnabled: enabled });
  const confirmed = await getCribbleEnabled();
  setToggleUI(confirmed);
  if (confirmed) {
    enableCribble();
  } else {
    disableCribble();
  }
}

function enableCribble() {
  loadDashboard();
  startRealtimeUpdates();
  setupEventListeners();
}

function disableCribble() {
  if (window.cribbleUpdateInterval) clearInterval(window.cribbleUpdateInterval);
  window.cribbleUpdateInterval = null;
}