// Cribble Content Script: Detects user activity and idle state, sends messages to background

const CRIBBLE_ACTIVITY_EVENTS = [
  'mousedown', 'mousemove', 'keypress', 'scroll', 'click', 'touchstart'
];

let idleTimer;
let isActive = false; // Start as inactive - require real user interaction
let eventListenersAttached = false;
let lastActivityTime = 0;

function resetIdleTimer() {
  clearTimeout(idleTimer);
  const now = Date.now();
  
  // Debounce rapid activity events (max 1 message per 500ms)
  if (now - lastActivityTime < 500) {
    // Still reset the idle timer but don't send another message
    idleTimer = setTimeout(handleIdleTimeout, 30000);
    return;
  }
  lastActivityTime = now;
  
  if (!isActive) {
    isActive = true;
    console.log('[Cribble Content] User became active on:', window.location.hostname);
    chrome.runtime.sendMessage({ type: 'USER_ACTIVITY' }).catch((error) => {
      console.log('[Cribble Content] Failed to send USER_ACTIVITY:', error.message);
    });
  }
  
  idleTimer = setTimeout(handleIdleTimeout, 30000); // 30s idle timeout
}

function handleIdleTimeout() {
  if (isActive) {
    isActive = false;
    console.log('[Cribble Content] User went idle on:', window.location.hostname);
    chrome.runtime.sendMessage({ type: 'USER_IDLE' }).catch((error) => {
      console.log('[Cribble Content] Failed to send USER_IDLE:', error.message);
    });
  }
}

// Cleanup function to prevent memory leaks
function cleanup() {
  console.log('[Cribble Content] Cleaning up event listeners and timers');
  
  // Clear timer
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  
  // Remove event listeners
  if (eventListenersAttached) {
    CRIBBLE_ACTIVITY_EVENTS.forEach(event => {
      document.removeEventListener(event, resetIdleTimer, true);
    });
    eventListenersAttached = false;
  }
  
  // Send final idle state if was active
  if (isActive) {
    isActive = false;
    chrome.runtime.sendMessage({ type: 'USER_IDLE' }).catch(() => {
      // Ignore errors if background script isn't ready
    });
  }
}

// Listen for messages from background script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'EXTENSION_RE_ENABLED') {
    console.log('[Cribble Content] Extension re-enabled, resetting activity state');
    isActive = false; // Reset to inactive state
    clearTimeout(idleTimer); // Clear any existing timer
    resetIdleTimer(); // Restart the idle timer
  } else if (message.type === 'TAB_ACTIVATED') {
    console.log('[Cribble Content] Tab activated, checking for immediate activity');
    // When tab is activated, immediately check if we should be active
    if (document.hasFocus() && document.visibilityState === 'visible') {
      console.log('[Cribble Content] Tab is visible and focused, triggering activity');
      resetIdleTimer();
    }
  }
});

// Listen for visibility changes (tab switching)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    console.log('[Cribble Content] Tab became visible, checking for activity');
    // When tab becomes visible, check if we should immediately be active
    if (document.hasFocus()) {
      console.log('[Cribble Content] Tab is focused on visibility change, triggering activity');
      resetIdleTimer();
    }
  } else {
    console.log('[Cribble Content] Tab became hidden');
    // When tab becomes hidden, send idle immediately
    if (isActive) {
      isActive = false;
      clearTimeout(idleTimer);
      chrome.runtime.sendMessage({ type: 'USER_IDLE' }).catch(() => {});
    }
  }
});

// Listen for window focus changes
window.addEventListener('focus', () => {
  console.log('[Cribble Content] Window gained focus, triggering activity');
  resetIdleTimer();
});

window.addEventListener('blur', () => {
  console.log('[Cribble Content] Window lost focus');
  if (isActive) {
    isActive = false;
    clearTimeout(idleTimer);
    chrome.runtime.sendMessage({ type: 'USER_IDLE' }).catch(() => {});
  }
});

// Set up event listeners
if (!eventListenersAttached) {
  CRIBBLE_ACTIVITY_EVENTS.forEach(event => {
    document.addEventListener(event, resetIdleTimer, true);
  });
  eventListenersAttached = true;
  console.log('[Cribble Content] Event listeners attached for:', CRIBBLE_ACTIVITY_EVENTS.join(', '));
}

// Cleanup on page unload
window.addEventListener('beforeunload', cleanup);
window.addEventListener('pagehide', cleanup);

// Initialize timer but don't mark as active yet
resetIdleTimer();

// Notify background script that content script is ready (with retry logic)
function notifyReady() {
  chrome.runtime.sendMessage({ 
    type: 'CONTENT_SCRIPT_READY', 
    domain: window.location.hostname 
  }).then(() => {
    console.log('[Cribble Content] Successfully notified background script ready');
  }).catch((error) => {
    console.log('[Cribble Content] Failed to notify ready, retrying in 1s:', error.message);
    // Retry after 1 second if background script isn't ready
    setTimeout(notifyReady, 1000);
  });
}

// Wait a bit for background script to be ready, then notify
setTimeout(notifyReady, 100);

// Check if user is already active (multiple checks for reliability)
setTimeout(() => {
  if (document.hasFocus() && document.visibilityState === 'visible' && !isActive) {
    console.log('[Cribble Content] Page has focus on load, simulating initial activity');
    resetIdleTimer();
  }
}, 200); // Reduced from 500ms to 200ms

// Additional check after a bit more time
setTimeout(() => {
  if (document.hasFocus() && document.visibilityState === 'visible' && !isActive) {
    console.log('[Cribble Content] Secondary focus check - triggering activity');
    resetIdleTimer();
  }
}, 1000);

console.log('[Cribble Content] Activity detection initialized on:', window.location.hostname); 