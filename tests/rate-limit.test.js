// tests/rate-limit.test.js — Rate Limiting Pattern unit tests

'use strict';

const fs = require('fs');
const path = require('path');

function createTestSuite(name) {
  let passed = 0;
  let failed = 0;

  return {
    test(description, fn) {
      try {
        fn();
        console.log(`  PASS: ${description}`);
        passed++;
      } catch (err) {
        console.log(`  FAIL: ${description}`);
        console.log(`    ${err.message}`);
        failed++;
      }
    },
    summary() {
      console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
      process.exit(failed > 0 ? 1 : 0);
    }
  };
}

const {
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
} = require('../lib/rate-limit');

const suite = createTestSuite('Rate Limiting Pattern Tests');

// === Constants ===
suite.test('MINUTE_MS is 60000', () => {
  if (MINUTE_MS !== 60 * 1000) throw new Error(`Expected 60000, got ${MINUTE_MS}`);
});

suite.test('HOUR_MS is 3600000', () => {
  if (HOUR_MS !== 60 * 60 * 1000) throw new Error(`Expected 3600000, got ${HOUR_MS}`);
});

suite.test('DEFAULT_LIMITS has github/llm/mcp/default', () => {
  const keys = Object.keys(DEFAULT_LIMITS).sort();
  const expected = ['default', 'github', 'llm', 'mcp'];
  if (JSON.stringify(keys) !== JSON.stringify(expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(keys)}`);
  }
});

suite.test('each DEFAULT_LIMITS has callsPerMinute and callsPerHour', () => {
  for (const [name, limit] of Object.entries(DEFAULT_LIMITS)) {
    if (typeof limit.callsPerMinute !== 'number') {
      throw new Error(`${name} missing callsPerMinute`);
    }
    if (typeof limit.callsPerHour !== 'number') {
      throw new Error(`${name} missing callsPerHour`);
    }
  }
});

// === Categorization ===
suite.test('categorize gh <cmd> → github', () => {
  if (categorize('gh pr list') !== 'github') throw new Error('gh command should be github');
});

suite.test('categorize git push → github', () => {
  if (categorize('git push origin main') !== 'github') throw new Error('git push should be github');
});

suite.test('categorize git pull → github', () => {
  if (categorize('git pull') !== 'github') throw new Error('git pull should be github');
});

suite.test('categorize git api → github', () => {
  if (categorize('git api user') !== 'github') throw new Error('git api should be github');
});

suite.test('categorize git status → default (not github)', () => {
  if (categorize('git status') !== 'default') throw new Error('git status should be default');
});

suite.test('categorize anthropic → llm', () => {
  if (categorize('curl https://api.anthropic.com/v1/messages') !== 'llm') {
    throw new Error('anthropic curl should be llm');
  }
});

suite.test('categorize openai → llm', () => {
  if (categorize('curl https://api.openai.com/v1/chat') !== 'llm') {
    throw new Error('openai curl should be llm');
  }
});

suite.test('categorize anthropic env var → llm', () => {
  if (categorize('export ANTHROPIC_API_KEY=sk-xxx') !== 'llm') {
    throw new Error('ANTHROPIC_API_KEY should be llm');
  }
});

suite.test('categorize mcp <cmd> → mcp', () => {
  if (categorize('mcp server start') !== 'mcp') throw new Error('mcp command should be mcp');
});

suite.test('categorize mcp-server reference → mcp', () => {
  if (categorize('run mcp-server.js') !== 'mcp') throw new Error('mcp-server should be mcp');
});

suite.test('categorize empty command → default', () => {
  if (categorize('') !== 'default') throw new Error('empty should be default');
});

suite.test('categorize null/undefined → default', () => {
  if (categorize(null) !== 'default') throw new Error('null should be default');
  if (categorize(undefined) !== 'default') throw new Error('undefined should be default');
});

suite.test('categorize random npm install → default', () => {
  if (categorize('npm install express') !== 'default') {
    throw new Error('npm install should be default');
  }
});

suite.test('categorize trims whitespace before matching', () => {
  if (categorize('   gh pr list   ') !== 'github') {
    throw new Error('whitespace-trimmed gh should match github');
  }
});

// === getLimit ===
suite.test('getLimit(github) returns github limits', () => {
  const limit = getLimit('github');
  if (limit.callsPerMinute !== DEFAULT_LIMITS.github.callsPerMinute) {
    throw new Error('wrong github per-minute');
  }
});

suite.test('getLimit(unknown) returns default limits', () => {
  const limit = getLimit('nonexistent-category');
  if (limit.callsPerMinute !== DEFAULT_LIMITS.default.callsPerMinute) {
    throw new Error('unknown category should fall through to default');
  }
});

// === isAllowed (sliding window) ===
suite.test('isAllowed with empty timestamps → true', () => {
  if (!isAllowed([], Date.now(), 30, MINUTE_MS)) {
    throw new Error('empty should be allowed');
  }
});

suite.test('isAllowed under limit → true', () => {
  const now = Date.now();
  const ts = [now - 1000, now - 2000, now - 3000];
  if (!isAllowed(ts, now, 30, MINUTE_MS)) throw new Error('under limit should be allowed');
});

suite.test('isAllowed at limit → false (no slot)', () => {
  const now = Date.now();
  const ts = [];
  for (let i = 0; i < 30; i++) ts.push(now - i * 100);
  if (isAllowed(ts, now, 30, MINUTE_MS)) {
    throw new Error('at limit should NOT be allowed');
  }
});

suite.test('isAllowed over limit → false', () => {
  const now = Date.now();
  const ts = [];
  for (let i = 0; i < 50; i++) ts.push(now - i * 100);
  if (isAllowed(ts, now, 30, MINUTE_MS)) {
    throw new Error('over limit should NOT be allowed');
  }
});

suite.test('isAllowed ignores timestamps outside window', () => {
  const now = Date.now();
  // 30 old timestamps (>1 min ago) + 5 recent — should still be allowed at limit=30
  const old = [];
  for (let i = 0; i < 30; i++) old.push(now - MINUTE_MS - 1000 - i * 100);
  const recent = [];
  for (let i = 0; i < 5; i++) recent.push(now - i * 100);
  if (!isAllowed([...old, ...recent], now, 30, MINUTE_MS)) {
    throw new Error('old timestamps should not count against current window');
  }
});

suite.test('isAllowed null/invalid input → true (fail open)', () => {
  if (!isAllowed(null, Date.now(), 30, MINUTE_MS)) {
    throw new Error('null timestamps should fail open');
  }
  if (!isAllowed('not-an-array', Date.now(), 30, MINUTE_MS)) {
    throw new Error('invalid timestamps should fail open');
  }
});

// === addTimestamp ===
suite.test('addTimestamp returns array with new timestamp', () => {
  const now = Date.now();
  const result = addTimestamp([], now, MINUTE_MS);
  if (!Array.isArray(result) || result.length !== 1) {
    throw new Error(`expected [now], got ${JSON.stringify(result)}`);
  }
  if (result[0] !== now) throw new Error('timestamp not added');
});

suite.test('addTimestamp appends to existing array (immutably)', () => {
  const now = Date.now();
  const original = [now - 5000];
  const result = addTimestamp(original, now, MINUTE_MS);
  if (original.length !== 1) throw new Error('original array mutated');
  if (result.length !== 2) throw new Error('new timestamp not appended');
});

suite.test('addTimestamp prunes entries older than window', () => {
  const now = Date.now();
  const oldTs = now - MINUTE_MS - 5000; // older than 1 min window
  const recentTs = now - 1000;
  const result = addTimestamp([oldTs, recentTs], now, MINUTE_MS);
  if (result.length !== 2) {
    throw new Error(`expected 2 (recent + new), got ${result.length}`);
  }
  if (result.includes(oldTs)) throw new Error('old timestamp was not pruned');
});

suite.test('addTimestamp handles null input', () => {
  const now = Date.now();
  const result = addTimestamp(null, now, MINUTE_MS);
  if (!Array.isArray(result) || result.length !== 1) {
    throw new Error('null should be coerced to [now]');
  }
});

// === timeUntilAllowed ===
suite.test('timeUntilAllowed returns 0 when allowed', () => {
  const now = Date.now();
  const wait = timeUntilAllowed([now - 1000], now, 30, MINUTE_MS);
  if (wait !== 0) throw new Error(`expected 0, got ${wait}`);
});

suite.test('timeUntilAllowed returns positive ms when at limit', () => {
  const now = Date.now();
  const ts = [];
  for (let i = 0; i < 30; i++) ts.push(now - i * 100);
  const wait = timeUntilAllowed(ts, now, 30, MINUTE_MS);
  if (wait <= 0) throw new Error(`expected positive, got ${wait}`);
});

suite.test('timeUntilAllowed equals (oldest + windowMs - now) at limit', () => {
  const now = 1000000;
  const oldest = now - 5000;
  const ts = [oldest];
  // limit=1, so [oldest] = at limit
  const wait = timeUntilAllowed(ts, now, 1, MINUTE_MS);
  const expected = oldest + MINUTE_MS - now;
  if (wait !== expected) {
    throw new Error(`expected ${expected}, got ${wait}`);
  }
});

suite.test('timeUntilAllowed bounded by window size', () => {
  const now = Date.now();
  const ts = [];
  for (let i = 0; i < 30; i++) ts.push(now - 100); // all very recent
  const wait = timeUntilAllowed(ts, now, 30, MINUTE_MS);
  if (wait > MINUTE_MS) throw new Error(`wait ${wait} exceeds window ${MINUTE_MS}`);
  if (wait < 0) throw new Error(`negative wait ${wait}`);
});

// === State persistence ===
suite.test('loadState returns empty calls when file missing', () => {
  const state = loadState('/nonexistent/path/state.json');
  if (!state || !state.calls || Object.keys(state.calls).length !== 0) {
    throw new Error('missing file should yield { calls: {} }');
  }
});

suite.test('loadState returns parsed JSON when file exists', () => {
  const tmp = path.join(__dirname, `.tmp-state-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify({ calls: { 'rate:github': { timestamps: [1, 2, 3] } } }));
  try {
    const state = loadState(tmp);
    if (!Array.isArray(state.calls['rate:github'].timestamps)) {
      throw new Error('parsed state missing nested structure');
    }
    if (state.calls['rate:github'].timestamps.length !== 3) {
      throw new Error('timestamps not parsed');
    }
  } finally {
    fs.unlinkSync(tmp);
  }
});

suite.test('saveState writes JSON to file', () => {
  const tmp = path.join(__dirname, `.temp-save-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`);
  try {
    saveState(tmp, { calls: { 'rate:llm': { timestamps: [42] } } });
    if (!fs.existsSync(tmp)) throw new Error('file not created');
    const raw = fs.readFileSync(tmp, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed.calls || !parsed.calls['rate:llm']) {
      throw new Error('structure not preserved');
    }
    if (parsed.calls['rate:llm'].timestamps[0] !== 42) {
      throw new Error('value not preserved');
    }
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});

suite.test('saveState creates nested directories', () => {
  const nested = path.join(__dirname, `.tmpdir-${Date.now()}`, 'deep', 'state.json');
  try {
    saveState(nested, { calls: {} });
    if (!fs.existsSync(nested)) throw new Error('nested file not created');
  } finally {
    const base = path.dirname(path.dirname(nested));
    if (fs.existsSync(base)) fs.rmSync(base, { recursive: true, force: true });
  }
});

suite.test('saveState then loadState round-trip', () => {
  const tmp = path.join(__dirname, `.tmp-roundtrip-${Date.now()}.json`);
  const original = { calls: { 'rate:mcp': { timestamps: [100, 200, 300] } } };
  try {
    saveState(tmp, original);
    const loaded = loadState(tmp);
    if (JSON.stringify(loaded) !== JSON.stringify(original)) {
      throw new Error('round-trip mismatch');
    }
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});

// === getStateKey ===
suite.test('getStateKey(github) → rate:github', () => {
  if (getStateKey('github') !== 'rate:github') {
    throw new Error(`got ${getStateKey('github')}`);
  }
});

suite.test('getStateKey(default) → rate:default', () => {
  if (getStateKey('default') !== 'rate:default') {
    throw new Error('default key mismatch');
  }
});

// === Edge cases: integration of multiple functions ===
suite.test('end-to-end: burst of github calls respects minute limit', () => {
  const limit = getLimit(categorize('gh pr list'));
  let now = 1000000;
  let timestamps = [];

  // Make 29 calls — all should be allowed (limit=30)
  for (let i = 0; i < 29; i++) {
    if (!isAllowed(timestamps, now, limit.callsPerMinute, MINUTE_MS)) {
      throw new Error(`call ${i} should be allowed`);
    }
    timestamps = addTimestamp(timestamps, now, MINUTE_MS);
    now += 100;
  }

  // 30th call should be allowed (at limit, not over)
  if (!isAllowed(timestamps, now, limit.callsPerMinute, MINUTE_MS)) {
    throw new Error('30th call should be allowed (still under after add)');
  }
  timestamps = addTimestamp(timestamps, now, MINUTE_MS);

  // 31st call should be rejected
  if (isAllowed(timestamps, now, limit.callsPerMinute, MINUTE_MS)) {
    throw new Error('31st call should be rejected');
  }
});

suite.test('end-to-end: window slides forward and frees slots', () => {
  const limit = { callsPerMinute: 5, callsPerHour: 100 };
  let now = 1000000;
  let timestamps = [];

  // Fill the window
  for (let i = 0; i < 5; i++) {
    timestamps = addTimestamp(timestamps, now, MINUTE_MS);
    now += 10;
  }
  if (isAllowed(timestamps, now, limit.callsPerMinute, MINUTE_MS)) {
    throw new Error('window full: should not be allowed');
  }

  // Advance past window — all old entries pruned
  now += MINUTE_MS + 100;
  timestamps = addTimestamp(timestamps, now, MINUTE_MS);
  if (timestamps.length !== 1) {
    throw new Error(`expected 1 after prune, got ${timestamps.length}`);
  }
});

suite.summary();
