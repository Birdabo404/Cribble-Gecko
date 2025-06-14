// Usage tracking
let updateInterval;
let realtimeData = null;

// Score animation globals
let animatedScore = null;
let animFrame = null;
let animStart = 0;
let animFrom = 0;
let animTo = 0;
const ANIM_DURATION = 800; // ms

// Multiplier thresholds (mirror background)
const STREAK_MULTIPLIERS = [
  { days: 60, multiplier: 1.5 }, // late-quarter bonus
  { days: 30, multiplier: 1.3 },
  { days: 14, multiplier: 1.2 },
  { days: 7,  multiplier: 1.1 },
  { days: 0,  multiplier: 1 }
];

function getStreakMultiplier(streak) {
  for (const t of STREAK_MULTIPLIERS) {
    if (streak >= t.days) return t.multiplier;
  }
  return 1;
}

function easeOutQuad(t){return 1-(1-t)*(1-t);} // easing

function startScoreAnimation(target){
  if(animFrame) cancelAnimationFrame(animFrame);
  animFrom = animatedScore??0;
  animTo = target;
  animStart = performance.now();
  const step = (now)=>{
    const progress = Math.min((now-animStart)/ANIM_DURATION,1);
    animatedScore = Math.round(animFrom + (animTo-animFrom)*easeOutQuad(progress));
    const el=document.getElementById('activityScore');
    if(el) {
      const scoreText = animatedScore.toLocaleString();
      el.textContent = scoreText;
      el.setAttribute('data-text', scoreText); // For glitch effect pseudo-elements
    }
    if(progress<1){animFrame=requestAnimationFrame(step);} else {
       animFrame=null;
       if(Math.random()<0.25 && el){
         el.classList.add('flicker');
         setTimeout(()=>{
           if(el) el.classList.remove('flicker');
         },600);
       } 
       chrome.storage.local.set({[LAST_SCORE_KEY]: animatedScore});
    }
  };
  requestAnimationFrame(step);
}

const LAST_SCORE_KEY='lastDisplayedScore';

// Initialize popup
document.addEventListener('DOMContentLoaded', async () => {
  console.log('Popup loaded');
  await loadStoredData();
  setupEventListeners();
  setupRealtimeUpdates();
  updateDisplay();
  // Update every second
  if (updateInterval) clearInterval(updateInterval);
  updateInterval = setInterval(() => {
    updateDisplay();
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
        
        // Notify background script that tracking is re-enabled
        chrome.runtime.sendMessage({ type: 'EXTENSION_ENABLED' });
        
        // Refresh real-time data immediately
        chrome.runtime.sendMessage({ type: 'GET_REALTIME_DATA' }, (response) => {
          if (response) {
            realtimeData = response;
            updateDisplay();
          }
        });
      } else {
        if (overlay) overlay.style.display = 'flex';
        if (toggleStatus) toggleStatus.textContent = 'AI Tracking is OFF';
        
        // Notify background script that tracking is disabled
        chrome.runtime.sendMessage({ type: 'EXTENSION_DISABLED' });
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
    } else if (message.type === 'SCORE_UPDATE') {
      // Real-time score update - animate the change if popup is open
      const newScore = message.data.newScore;
      if (animatedScore !== null) { // Only if popup is currently open
        startScoreAnimation(newScore);
        console.log(`[Cribble] Score increased by +${message.data.increment} points from ${message.data.domain}`);
      }
    }
  });
}

async function loadStoredData() {
  try {
    const result = await chrome.storage.local.get([
      'dailyStats', 'activeTimeTracking', 'timeTracking', 'cribbleEnabled', 'userStats', 'leaderboardInfo', 'hasBeenInitialized', LAST_SCORE_KEY
    ]);
    
    // Ensure leaderboardInfo exists (stub for now)
    if (!result.leaderboardInfo) {
      const stubInfo = { rank: 33, total: 50000 };
      await chrome.storage.local.set({ leaderboardInfo: stubInfo });
      result.leaderboardInfo = stubInfo;
    }
    
    // Set toggle state
    const toggle = document.getElementById('extensionToggle');
    let isEnabled;
    if (!result.hasBeenInitialized) {
      // Fresh install - definitely disabled
      isEnabled = false;
    } else {
      // Existing install - check actual setting
      isEnabled = result.cribbleEnabled === true;
    }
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
  // Get stored data using background script keys plus userStats for scoring
  chrome.storage.local.get(['dailyStats', 'activeTimeTracking', 'timeTracking', 'userStats', 'leaderboardInfo'], (data) => {
    const today = new Date().toISOString().split('T')[0];
    const dailyStats = data.dailyStats?.[today] || {};
    const activeTimeData = data.activeTimeTracking?.[today] || {};
    const timeData = data.timeTracking?.[today] || {};
    const userStats = data.userStats || {};
    const leaderboardInfo = data.leaderboardInfo || {};
    
    // Visits for today
    let totalVisits = Object.values(dailyStats).reduce((sum, count) => sum + count, 0);

    // Combine stored data with real-time delta so counters progress smoothly
    let liveActiveTime, liveTotalTime;
    if (realtimeData) {
      liveActiveTime = realtimeData.totalActiveTime;
      liveTotalTime  = realtimeData.totalTime;
    } else {
      liveActiveTime = Object.values(activeTimeData).reduce((s,t)=>s+t,0);
      liveTotalTime  = Object.values(timeData).reduce((s,t)=>s+t,0);
    }

    // Convert milliseconds to seconds for display
    const activeTimeSeconds = Math.floor(liveActiveTime / 1000);
    const totalTimeSeconds = Math.floor(liveTotalTime / 1000);

    // Display total SCORE with animation ONLY on popup open
    const totalScore = userStats.totalScore || 0;
    const scoreElement = document.getElementById('activityScore');
    if (scoreElement) {
      if (animatedScore === null) {
        // This is the popup opening - get last stored score and animate from there
        chrome.storage.local.get([LAST_SCORE_KEY], (result) => {
          const lastStoredScore = result[LAST_SCORE_KEY] || 0;
          animatedScore = lastStoredScore;
          
          // Set initial display
          const initialText = animatedScore.toLocaleString();
          scoreElement.textContent = initialText;
          scoreElement.setAttribute('data-text', initialText);
          
          // Animate if there's a difference
          if (totalScore !== lastStoredScore) {
            startScoreAnimation(totalScore);
          }
        });
      } else {
        // Subsequent updates while popup is open - just update silently (no animation)
        animatedScore = totalScore;
        const scoreText = animatedScore.toLocaleString();
        scoreElement.textContent = scoreText;
        scoreElement.setAttribute('data-text', scoreText);
      }
    }
    
    // Update stats
    const visitsElement = document.getElementById('todayVisits');
    const activeTimeElement = document.getElementById('activeTime');
    const totalTimeElement = document.getElementById('totalTime');
    const efficiencyElement = document.getElementById('efficiency');
    
    if (visitsElement) visitsElement.textContent = totalVisits;
    
    // Show live indicator if there are active sessions
    if (activeTimeElement) {
      activeTimeElement.innerHTML = realtimeData?.sessions?.some(s => s.isActive) 
        ? `${formatTime(activeTimeSeconds)}<span class="live-indicator"></span>`
        : formatTime(activeTimeSeconds);
    }
    
    if (totalTimeElement) totalTimeElement.textContent = formatTime(totalTimeSeconds);
    
    // Calculate efficiency (active time / total time) with better edge case handling
    let efficiency = 0;
    if (totalTimeSeconds > 0 && activeTimeSeconds >= 0) {
      efficiency = Math.round((activeTimeSeconds / totalTimeSeconds) * 100);
      // Cap efficiency at 100% to handle any calculation edge cases
      efficiency = Math.min(efficiency, 100);
    } else if (totalTimeSeconds === 0 && activeTimeSeconds === 0) {
      efficiency = 0; // No usage yet
    } else if (totalTimeSeconds === 0 && activeTimeSeconds > 0) {
      // Edge case: somehow have active time but no total time (shouldn't happen)
      efficiency = 100;
    }
    if (efficiencyElement) {
      efficiencyElement.textContent = `${efficiency}%`;
      efficiencyElement.classList.remove('eff-good','eff-ok','eff-bad');
      if (efficiency >= 75) efficiencyElement.classList.add('eff-good');
      else if (efficiency >= 40) efficiencyElement.classList.add('eff-ok');
      else efficiencyElement.classList.add('eff-bad');
    }
    
    // Update multiplier & subs status
    const multiplierText = document.getElementById('multiplierText');
    if (multiplierText) {
      const streak = userStats.streak || 1;
      const mult = getStreakMultiplier(streak);
      multiplierText.textContent = `Multiplier: ${mult}x`;
      
      // Update badge styling based on multiplier
      multiplierText.className = mult === 1 ? 'multiplier-badge none' : 'multiplier-badge';
    }

    const subStatusText = document.getElementById('subStatusText');
    if (subStatusText) {
      // Map subscription tiers to developer-friendly terms
      const tierMap = {
        'Free Tier': 'DEV',
        'Pro': 'PRO',
        'Enterprise': 'ENTERPRISE',
        'Team': 'TEAM'
      };
      const currentTier = userStats.subscriptionTier || 'Free Tier';
      subStatusText.textContent = `Tier: ${tierMap[currentTier] || 'DEV'}`;
    }
    
    // Update global rank (# / total)
    const globalRankElem = document.getElementById('globalRank');
    if (globalRankElem) {
      const rankNum = leaderboardInfo.rank ?? '--';
      const totalNum = leaderboardInfo.total ?? '--';
      globalRankElem.textContent = `🏆 Rank #${rankNum} / ${totalNum}`;
    }

    // Live status indicator
    const statusDot = document.getElementById('statusDot');
    const statusText = document.getElementById('statusText');
    if (statusDot && statusText) {
      const activeThreshold = 30000; // 30 s
      const lastActiveAt = userStats.lastActiveAt || 0;
      const isActiveNow = Date.now() - lastActiveAt < activeThreshold;
      statusDot.className = `status-dot ${isActiveNow ? 'active' : 'inactive'}`;
      statusText.textContent = isActiveNow ? 'Active' : 'Inactive';
    }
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
      timeTracking
    });
    
    // Reset local state
    realtimeData = null;
    
    // Update display
    updateDisplay();
    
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