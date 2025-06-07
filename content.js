// Cribble Content Script: Detects user activity and idle state, sends messages to background

const CRIBBLE_ACTIVITY_EVENTS = [
  'mousedown', 'mousemove', 'keypress', 'scroll', 'click', 'touchstart'
];

let idleTimer;
let isActive = true;

function resetIdleTimer() {
  clearTimeout(idleTimer);
  if (!isActive) {
    isActive = true;
    chrome.runtime.sendMessage({ type: 'USER_ACTIVITY' });
  }
  idleTimer = setTimeout(() => {
    isActive = false;
    chrome.runtime.sendMessage({ type: 'USER_IDLE' });
  }, 30000); // 30s idle
}

CRIBBLE_ACTIVITY_EVENTS.forEach(event => {
  window.addEventListener(event, resetIdleTimer, true);
});

resetIdleTimer(); 