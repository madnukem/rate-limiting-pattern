// tests/integration.test.js — Rate Limiting Pattern integration tests

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'rate-limit-hook.js');
const LIB_PATH = path.join(__dirname, '..', 'lib', 'rate-limit.js');

function createTestSuite() {
  let passed = 0;
  let failed = 0;
  const tempFiles = [];

  return {
    tempFiles,
    addTempFile(p) { tempFiles.push(p); },
    test(description, fn) {
      return Promise.resolve().then(() => fn()).then(() => {
        console.log(`  PASS: ${description}`);
        passed++;
      }).catch((err) => {
        console.log(`  FAIL: ${description}`);
        console.log(`    ${err.message}`);
        failed++;
      });
    },
    async summary() {
      for (const f of tempFiles) {
        try { fs.unlinkSync(f); } catch {}
      }
      console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
      process.exit(failed > 0 ? 1 : 0);
    }
  };
}

function runHook(input, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', [HOOK_PATH], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => { stdout += c; });
    proc.stderr.on('data', (c) => { stderr += c; });
    proc.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    proc.on('error', reject);
    proc.stdin.write(typeof input === 'string' ? input : JSON.stringify(input));
    proc.stdin.end();
  });
}

function uniqueStatePath(label) {
  return path.join(__dirname, `.temp-state-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`);
}

const suite = createTestSuite();

(async () => {
  // === Hook wiring ===
  await suite.test('non-Bash tool exits 0 and does nothing', async () => {
    const statePath = uniqueStatePath('nonbash');
    suite.addTempFile(statePath);
    const result = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/x' },
    }, { RATE_LIMIT_STATE: statePath });

    if (result.code !== 0) throw new Error(`expected 0, got ${result.code}`);
    if (fs.existsSync(statePath)) throw new Error('state should not be created for non-Bash');
  });

  await suite.test('Bash without command exits 0', async () => {
    const statePath = uniqueStatePath('nocommand');
    suite.addTempFile(statePath);
    const result = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: {},
    }, { RATE_LIMIT_STATE: statePath });

    if (result.code !== 0) throw new Error(`expected 0, got ${result.code}`);
  });

  await suite.test('malformed JSON exits 0 silently', async () => {
    const result = await runHook('not-valid-json');
    if (result.code !== 0) throw new Error(`expected 0, got ${result.code}`);
  });

  await suite.test('empty stdin exits 0 silently', async () => {
    const result = await runHook('');
    if (result.code !== 0) throw new Error(`expected 0, got ${result.code}`);
  });

  // === Allowed flow ===
  await suite.test('first github call is allowed (exit 0)', async () => {
    const statePath = uniqueStatePath('first-gh');
    suite.addTempFile(statePath);
    const result = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr list' },
    }, { RATE_LIMIT_STATE: statePath });

    if (result.code !== 0) throw new Error(`expected 0, got ${result.code}: ${result.stderr}`);
  });

  await suite.test('first allowed call creates state file with timestamp', async () => {
    const statePath = uniqueStatePath('state-create');
    suite.addTempFile(statePath);
    await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr list' },
    }, { RATE_LIMIT_STATE: statePath });

    if (!fs.existsSync(statePath)) throw new Error('state file not created');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!state.calls['rate:github']) throw new Error('github key missing');
    if (!Array.isArray(state.calls['rate:github'].timestamps)) throw new Error('timestamps not array');
    if (state.calls['rate:github'].timestamps.length !== 1) {
      throw new Error(`expected 1 timestamp, got ${state.calls['rate:github'].timestamps.length}`);
    }
  });

  await suite.test('default category is used for unknown command', async () => {
    const statePath = uniqueStatePath('default-cat');
    suite.addTempFile(statePath);
    await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls -la' },
    }, { RATE_LIMIT_STATE: statePath });

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!state.calls['rate:default']) throw new Error('default key missing');
    if (state.calls['rate:github']) throw new Error('github should not be set');
  });

  await suite.test('llm category detected from anthropic curl', async () => {
    const statePath = uniqueStatePath('llm-cat');
    suite.addTempFile(statePath);
    await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'curl https://api.anthropic.com/v1/messages -d @body.json' },
    }, { RATE_LIMIT_STATE: statePath });

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!state.calls['rate:llm']) throw new Error('llm key missing');
  });

  // === Minute limit enforcement ===
  await suite.test('bursts over github minute limit are blocked', async () => {
    const statePath = uniqueStatePath('minute-burst');
    suite.addTempFile(statePath);

    // Pre-populate state at the limit
    const now = Date.now();
    const { MINUTE_MS } = require(LIB_PATH);
    const timestamps = [];
    for (let i = 0; i < 30; i++) timestamps.push(now - i * 100);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({
      calls: { 'rate:github': { timestamps } },
    }));

    const result = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr list' },
    }, { RATE_LIMIT_STATE: statePath });

    if (result.code !== 2) throw new Error(`expected exit 2, got ${result.code}`);
    if (!result.stderr.includes('RATE LIMIT EXCEEDED')) {
      throw new Error(`expected banner in stderr, got: ${result.stderr}`);
    }
    if (!result.stderr.includes('github')) {
      throw new Error(`expected category in banner, got: ${result.stderr}`);
    }
  });

  await suite.test('banner includes formatted wait time', async () => {
    const statePath = uniqueStatePath('wait-banner');
    suite.addTempFile(statePath);

    const now = Date.now();
    const timestamps = [];
    for (let i = 0; i < 30; i++) timestamps.push(now - 100); // all very recent, ~full minute wait
    fs.writeFileSync(statePath, JSON.stringify({
      calls: { 'rate:github': { timestamps } },
    }));

    const result = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr list' },
    }, { RATE_LIMIT_STATE: statePath });

    if (result.code !== 2) throw new Error(`expected 2, got ${result.code}`);
    if (!result.stderr.toLowerCase().includes('s') && !result.stderr.toLowerCase().includes('min')) {
      throw new Error(`expected time unit, got: ${result.stderr}`);
    }
  });

  // === Hour limit ===
  await suite.test('hour limit blocks when per-minute under but per-hour over', async () => {
    const statePath = uniqueStatePath('hour-burst');
    suite.addTempFile(statePath);

    const now = Date.now();
    const { HOUR_MS, MINUTE_MS } = require(LIB_PATH);
    // Spread 5001 calls across the hour, but ALL outside the last minute
    // (so per-minute check passes, per-hour fails)
    const startOffset = MINUTE_MS + 1000; // 1 min + 1s ago
    const endOffset = HOUR_MS - 1000;
    const span = endOffset - startOffset;
    const timestamps = [];
    for (let i = 0; i < 5001; i++) {
      timestamps.push(now - (startOffset + (i * span / 5001)));
    }
    fs.writeFileSync(statePath, JSON.stringify({
      calls: { 'rate:github': { timestamps } },
    }));

    const result = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr list' },
    }, { RATE_LIMIT_STATE: statePath });

    if (result.code !== 2) throw new Error(`expected 2, got ${result.code}`);
    if (!result.stderr.includes('per-hour')) {
      throw new Error(`expected per-hour indicator, got: ${result.stderr}`);
    }
  });

  // === Env controls ===
  await suite.test('RATE_LIMIT_ENABLED=0 disables hook', async () => {
    const statePath = uniqueStatePath('disabled');
    suite.addTempFile(statePath);

    const now = Date.now();
    const timestamps = [];
    for (let i = 0; i < 50; i++) timestamps.push(now - i * 100);
    fs.writeFileSync(statePath, JSON.stringify({
      calls: { 'rate:github': { timestamps } },
    }));

    const result = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr list' },
    }, { RATE_LIMIT_STATE: statePath, RATE_LIMIT_ENABLED: '0' });

    if (result.code !== 0) throw new Error(`disabled hook should exit 0, got ${result.code}`);
  });

  // === State persistence ===
  await suite.test('multiple allowed calls accumulate in state', async () => {
    const statePath = uniqueStatePath('accumulate');
    suite.addTempFile(statePath);

    for (let i = 0; i < 5; i++) {
      await runHook({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'gh issue list' },
      }, { RATE_LIMIT_STATE: statePath });
    }

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (state.calls['rate:github'].timestamps.length !== 5) {
      throw new Error(`expected 5 timestamps, got ${state.calls['rate:github'].timestamps.length}`);
    }
  });

  await suite.test('categories tracked separately', async () => {
    const statePath = uniqueStatePath('separate');
    suite.addTempFile(statePath);

    await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr list' },
    }, { RATE_LIMIT_STATE: statePath });

    await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'curl https://api.anthropic.com/v1/messages' },
    }, { RATE_LIMIT_STATE: statePath });

    await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'mcp serve' },
    }, { RATE_LIMIT_STATE: statePath });

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!state.calls['rate:github'] || state.calls['rate:github'].timestamps.length !== 1) {
      throw new Error('github not tracked');
    }
    if (!state.calls['rate:llm'] || state.calls['rate:llm'].timestamps.length !== 1) {
      throw new Error('llm not tracked');
    }
    if (!state.calls['rate:mcp'] || state.calls['rate:mcp'].timestamps.length !== 1) {
      throw new Error('mcp not tracked');
    }
  });

  // === CLI ===
  await suite.test('--list runs without error', async () => {
    const result = await new Promise((resolve, reject) => {
      const proc = spawn('node', [HOOK_PATH, '--list'], {
        env: { ...process.env, RATE_LIMIT_STATE: uniqueStatePath('list-cli') },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      proc.stdout.on('data', (c) => { stdout += c; });
      proc.on('close', (code) => resolve({ code, stdout }));
      proc.on('error', reject);
      proc.stdin.end();
    });

    if (result.code !== 0) throw new Error(`--list failed: ${result.code}`);
    if (!result.stdout.includes('Rate Limit Status')) {
      throw new Error(`unexpected output: ${result.stdout}`);
    }
  });

  await suite.test('--clear removes state file', async () => {
    const statePath = uniqueStatePath('clear-cli');
    suite.addTempFile(statePath);
    fs.writeFileSync(statePath, JSON.stringify({ calls: { 'rate:github': { timestamps: [1] } } }));

    const result = await new Promise((resolve, reject) => {
      const proc = spawn('node', [HOOK_PATH, '--clear'], {
        env: { ...process.env, RATE_LIMIT_STATE: statePath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      proc.on('close', (code) => resolve({ code }));
      proc.on('error', reject);
      proc.stdin.end();
    });

    if (result.code !== 0) throw new Error(`--clear failed: ${result.code}`);
    if (fs.existsSync(statePath)) throw new Error('state file still exists');
  });

  await suite.test('--help shows usage', async () => {
    const result = await new Promise((resolve, reject) => {
      const proc = spawn('node', [HOOK_PATH, '--help'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      proc.stdout.on('data', (c) => { stdout += c; });
      proc.on('close', (code) => resolve({ code, stdout }));
      proc.on('error', reject);
      proc.stdin.end();
    });

    if (result.code !== 0) throw new Error(`--help failed: ${result.code}`);
    if (!result.stdout.includes('RATE_LIMIT_STATE')) {
      throw new Error(`expected env docs, got: ${result.stdout}`);
    }
  });

  await suite.summary();
})();
