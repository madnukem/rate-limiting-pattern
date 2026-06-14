#!/usr/bin/env node
// hooks/rate-limit-hook.js — PreToolUse hook enforcing per-category rate limits

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_FILE = process.env.RATE_LIMIT_STATE ||
  path.join(os.homedir(), '.claude', 'rate-limit-state.json');
const RATE_LIMIT_ENABLED = process.env.RATE_LIMIT_ENABLED !== '0';

const {
  DEFAULT_LIMITS,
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
} = require('../lib/rate-limit');

function readInput() {
  return new Promise((resolve) => {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { input += chunk; });
    process.stdin.on('end', () => resolve(input));
  });
}

function formatWait(ms) {
  if (ms < 1000) return `${ms}ms`;
  if (ms < MINUTE_MS) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / MINUTE_MS).toFixed(1)}min`;
}

function getEntry(state, category) {
  const key = getStateKey(category);
  if (!state.calls[key]) {
    state.calls[key] = { timestamps: [] };
  }
  if (!Array.isArray(state.calls[key].timestamps)) {
    state.calls[key].timestamps = [];
  }
  return state.calls[key];
}

function pruneOld(entry, now) {
  entry.timestamps = entry.timestamps.filter(ts => ts > now - HOUR_MS);
}

function buildBlockBanner(category, limit, waitMs, action) {
  const bar = '═'.repeat(60);
  const lines = [
    '',
    '╔' + bar + '╗',
    '║  RATE LIMIT EXCEEDED                                   ║',
    '╠' + bar + '╣',
    `║  Category: ${category.padEnd(46)}║`,
    `║  Limit:    ${limit.callsPerMinute} calls/min, ${String(limit.callsPerHour).padEnd(7)} calls/hour`.padEnd(62) + '║',
    `║  Wait:     ${formatWait(waitMs).padEnd(48)}║`,
    '║' + ' '.repeat(60) + '║',
    '║  The agent is firing commands too fast. Step back and  ║',
    '║  reconsider — do you really need another call now, or  ║',
    '║  can you batch / cache / skip it?                      ║',
    '╠' + bar + '╣',
    `║  Blocked: ${action.substring(0, 48).padEnd(48)}║`,
    '╚' + bar + '╝',
    '',
  ];
  return lines.join('\n');
}

async function handlePreToolUse(data) {
  if (!RATE_LIMIT_ENABLED) return { allowed: true, reason: 'disabled' };

  const toolName = data.tool_name || data.toolName;
  if (toolName !== 'Bash') return { allowed: true, reason: 'not-bash' };

  const toolInput = data.tool_input || data.toolInput || {};
  const command = toolInput.command || data.command;
  if (!command || typeof command !== 'string') {
    return { allowed: true, reason: 'no-command' };
  }

  const category = categorize(command);
  const limit = getLimit(category);
  const now = Date.now();

  const state = loadState(STATE_FILE);
  const entry = getEntry(state, category);
  pruneOld(entry, now);

  // Check minute window
  const minuteTs = entry.timestamps.filter(ts => ts > now - MINUTE_MS);
  if (!isAllowed(minuteTs, now, limit.callsPerMinute, MINUTE_MS)) {
    const waitMs = timeUntilAllowed(minuteTs, now, limit.callsPerMinute, MINUTE_MS);
    const banner = buildBlockBanner(category, limit, waitMs, `[per-minute] ${command}`);
    process.stderr.write(banner + '\n');
    process.exit(2);
  }

  // Check hour window
  if (!isAllowed(entry.timestamps, now, limit.callsPerHour, HOUR_MS)) {
    const waitMs = timeUntilAllowed(entry.timestamps, now, limit.callsPerHour, HOUR_MS);
    const banner = buildBlockBanner(category, limit, waitMs, `[per-hour] ${command}`);
    process.stderr.write(banner + '\n');
    process.exit(2);
  }

  // Allowed — record the timestamp
  entry.timestamps = addTimestamp(entry.timestamps, now, HOUR_MS);
  saveState(STATE_FILE, state);

  return { allowed: true, category, totalInWindow: entry.timestamps.length };
}

async function main() {
  const input = await readInput();
  if (!input) {
    return;
  }

  let data;
  try {
    data = JSON.parse(input);
  } catch {
    return;
  }

  const hookEvent = data.hook_event_name || data.hookEvent || data.hook_event;
  if (hookEvent === 'PreToolUse') {
    await handlePreToolUse(data);
  }
}

// CLI: list per-category status
function listStatus() {
  const state = loadState(STATE_FILE);
  const now = Date.now();
  const categories = Object.keys(DEFAULT_LIMITS);

  console.log('Rate Limit Status');
  console.log('='.repeat(60));
  for (const category of categories) {
    const limit = getLimit(category);
    const key = getStateKey(category);
    const entry = state.calls[key];
    if (!entry || !Array.isArray(entry.timestamps)) {
      console.log(`  ${category.padEnd(8)}: 0/min (limit ${limit.callsPerMinute}/min, ${limit.callsPerHour}/h) — no recent calls`);
      continue;
    }
    const minuteCount = entry.timestamps.filter(ts => ts > now - MINUTE_MS).length;
    const hourCount = entry.timestamps.filter(ts => ts > now - HOUR_MS).length;
    const minuteRatio = (minuteCount / limit.callsPerMinute * 100).toFixed(0);
    console.log(`  ${category.padEnd(8)}: ${minuteCount}/min (${minuteRatio}%), ${hourCount}/h (limit ${limit.callsPerMinute}/min, ${limit.callsPerHour}/h)`);
  }
  console.log('='.repeat(60));
  console.log(`State file: ${STATE_FILE}`);
}

function clearState() {
  try {
    fs.unlinkSync(STATE_FILE);
    console.log(`Cleared rate limit state: ${STATE_FILE}`);
  } catch {
    console.log('No state file to clear');
  }
}

if (process.argv[2] === '--list' || process.argv[2] === 'list') {
  listStatus();
  process.exit(0);
}

if (process.argv[2] === '--clear' || process.argv[2] === 'clear') {
  clearState();
  process.exit(0);
}

if (process.argv[2] === '--help' || process.argv[2] === '-h') {
  console.log('Rate Limiting Pattern — PreToolUse hook');
  console.log('');
  console.log('Usage:');
  console.log('  rate-limit-hook.js              Run as hook (reads stdin)');
  console.log('  rate-limit-hook.js --list       Show current rate-limit status');
  console.log('  rate-limit-hook.js --clear      Reset all rate-limit state');
  console.log('');
  console.log('Env vars:');
  console.log('  RATE_LIMIT_STATE     Path to state file');
  console.log('  RATE_LIMIT_ENABLED   Set to "0" to disable');
  process.exit(0);
}

main();

module.exports = { handlePreToolUse, buildBlockBanner, formatWait };
