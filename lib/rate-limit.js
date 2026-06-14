// lib/rate-limit.js — Rate Limiting Pattern logic

'use strict';

const fs = require('fs');
const path = require('path');

// Default rate limits per category (calls per minute)
const DEFAULT_LIMITS = {
  github: { callsPerMinute: 30, callsPerHour: 5000 },
  llm:    { callsPerMinute: 50, callsPerHour: 1000 },
  mcp:    { callsPerMinute: 60, callsPerHour: 2000 },
  default:{ callsPerMinute: 60, callsPerHour: 5000 },
};

// Command patterns for categorization
const CATEGORY_PATTERNS = {
  github: [
    /^gh\s/i,
    /^git\s+(push|pull|fetch|clone)/i,
    /^git\s+api/i,
  ],
  llm: [
    /\banthropic\b/i,
    /\bopenai\b/i,
    /\bclaude\b.*api/i,
    /ANTHROPIC_API/i,
    /^curl.*api\.(openai|anthropic)/i,
  ],
  mcp: [
    /^mcp\s/i,
    /mcp-server/i,
  ],
};

/**
 * Categorize a command into rate-limit bucket.
 *
 * @param {string} command - Command to categorize
 * @returns {string} - Category name (github, llm, mcp, default)
 */
function categorize(command) {
  if (!command) return 'default';
  const cmd = command.trim();

  for (const [category, patterns] of Object.entries(CATEGORY_PATTERNS)) {
    for (const pattern of patterns) {
      if (pattern.test(cmd)) {
        return category;
      }
    }
  }

  return 'default';
}

/**
 * Get rate limit for a category.
 *
 * @param {string} category - Category name
 * @returns {object} - { callsPerMinute, callsPerHour }
 */
function getLimit(category) {
  return DEFAULT_LIMITS[category] || DEFAULT_LIMITS.default;
}

/**
 * Sliding window counter.
 * Returns true if the call is allowed, false if rate limit exceeded.
 *
 * @param {number[]} timestamps - Array of call timestamps
 * @param {number} now - Current timestamp
 * @param {number} limit - Max calls allowed
 * @param {number} windowMs - Window size in ms
 * @returns {boolean} - true if allowed
 */
function isAllowed(timestamps, now, limit, windowMs) {
  if (!Array.isArray(timestamps)) return true;

  // Filter to only timestamps in the window
  const windowStart = now - windowMs;
  const inWindow = timestamps.filter(ts => ts > windowStart);

  return inWindow.length < limit;
}

/**
 * Add a timestamp and prune old entries.
 *
 * @param {number[]} timestamps - Existing timestamps
 * @param {number} now - Current timestamp to add
 * @param {number} windowMs - Window size for pruning
 * @returns {number[]} - Updated timestamps
 */
function addTimestamp(timestamps, now, windowMs) {
  const arr = Array.isArray(timestamps) ? [...timestamps] : [];
  arr.push(now);

  // Prune entries older than window
  const cutoff = now - windowMs;
  return arr.filter(ts => ts > cutoff);
}

/**
 * Calculate time until next call is allowed.
 *
 * @param {number[]} timestamps - Existing timestamps
 * @param {number} now - Current timestamp
 * @param {number} limit - Max calls in window
 * @param {number} windowMs - Window size in ms
 * @returns {number} - Milliseconds to wait (0 if allowed now)
 */
function timeUntilAllowed(timestamps, now, limit, windowMs) {
  if (isAllowed(timestamps, now, limit, windowMs)) {
    return 0;
  }

  // Find oldest timestamp in window
  const windowStart = now - windowMs;
  const inWindow = timestamps.filter(ts => ts > windowStart).sort((a, b) => a - b);

  if (inWindow.length < limit) return 0;

  // Time until oldest expires from window
  const oldest = inWindow[0];
  return (oldest + windowMs) - now;
}

/**
 * Load state file.
 *
 * @param {string} stateFile - Path to state file
 * @returns {object} - State object
 */
function loadState(stateFile) {
  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { calls: {} };
  }
}

/**
 * Save state file.
 *
 * @param {string} stateFile - Path to state file
 * @param {object} state - State object
 */
function saveState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

/**
 * Get state key for category.
 *
 * @param {string} category - Category name
 * @returns {string} - State key
 */
function getStateKey(category) {
  return `rate:${category}`;
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

module.exports = {
  DEFAULT_LIMITS,
  CATEGORY_PATTERNS,
  MINUTE_MS,
  HOUR_MS,
  categorize,
  getLimit,
  isAllowed,
  addTimestamp,
  timeUntilAllowed,
  loadState,
  saveState,
  getStateKey,
};
