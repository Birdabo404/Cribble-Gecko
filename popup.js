document.addEventListener('DOMContentLoaded', () => {
  const today = new Date().toISOString().split('T')[0];
  
  // Get all stored data
  chrome.storage.local.get(['dailyStats', 'timeTracking', 'totalScore', 'userStats'], (data) => {
    const dailyStats = data.dailyStats || {};
    const timeTracking = data.timeTracking || {};
    const totalScore = data.totalScore || 100;
    const userStats = data.userStats || {};
    
    // Update score display
    const scoreEl = document.getElementById('score');
    const scoreCircle = document.getElementById('scoreCircle');
    scoreEl.textContent = totalScore;
    
    // Style score circle based on score
    scoreCircle.className = 'score-circle ' + 
      (totalScore >= 70 ? 'score-good' : 
       totalScore >= 40 ? 'score-medium' : 'score-bad');
    
    // Update rank
    document.getElementById('rank').textContent = userStats.rank || 'AI Minimalist';
    
    // Calculate today's visits
    const todayStats = dailyStats[today] || {};
    const todayVisits = Object.values(todayStats).reduce((sum, count) => sum + count, 0);
    document.getElementById('todayVisits').textContent = todayVisits;
    
    // Calculate today's time spent
    const todayTime = timeTracking[today] || {};
    const totalTimeMs = Object.values(todayTime).reduce((sum, time) => sum + time, 0);
    const totalTimeMin = Math.round(totalTimeMs / (1000 * 60));
    document.getElementById('timeSpent').textContent = totalTimeMin + 'm';
    
    // Update total visits
    document.getElementById('totalVisits').textContent = userStats.totalVisits || 0;
    
    // Show AI sites breakdown
    const aiSitesEl = document.getElementById('aiSites');
    if (todayVisits > 0) {
      aiSitesEl.innerHTML = '';
      Object.entries(todayStats).forEach(([domain, count]) => {
        const timeForSite = Math.round((todayTime[domain] || 0) / (1000 * 60));
        aiSitesEl.innerHTML += `
          <div class="site-item">
            <span>${domain.replace('www.', '')}</span>
            <span>${count} visits, ${timeForSite}m</span>
          </div>
        `;
      });
    }
  });
  
  // Reset button
  document.getElementById('resetBtn').addEventListener('click', () => {
    const today = new Date().toISOString().split('T')[0];
    chrome.storage.local.get(['dailyStats', 'timeTracking'], (data) => {
      const dailyStats = data.dailyStats || {};
      const timeTracking = data.timeTracking || {};
      
      delete dailyStats[today];
      delete timeTracking[today];
      
      chrome.storage.local.set({ 
        dailyStats, 
        timeTracking,
        totalScore: 100 
      }, () => {
        window.location.reload();
      });
    });
  });
  
  // Leaderboard button (placeholder for now)
  document.getElementById('leaderboardBtn').addEventListener('click', () => {
    // TODO: Open leaderboard page
    chrome.tabs.create({ url: 'https://cribble.dev/leaderboard' });
  });
});