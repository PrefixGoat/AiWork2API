'use strict';
// 回归：agent 模式下 prompt_cache_key 原值只进入 CLI --session，不落入响应 ID / 日志 / 用量。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-session-privacy-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

const API_KEY = 'sk-agent-privacy';
const RAW_KEY = 'client-prompts-cache-raw-secret-key';
const CTRL_KEY = 'ctrl\u0000session-key';
const CTRL_ESCAPED = JSON.stringify(CTRL_KEY).slice(1, -1);
const PERCENT_KEY = 'ctrl%00session-key';

function request(base, method, route, body, headers = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(route, base), { method, headers, timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, json, text: data });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('client timeout')));
    if (body) {
      req.setHeader('Content-Type', 'application/json');
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

function argValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main() {
  const argvLog = path.join(TMP, 'argv.jsonl');
  const cliScript = path.join(TMP, 'fake-cli.js');
  fs.writeFileSync(cliScript, `
    const fs = require('fs');
    const argv = process.argv.slice(2);
    if (argv.includes('auth') && argv.includes('status')) {
      process.stdout.write(JSON.stringify({ status: 'active' }) + '\\n');
      process.exit(0);
    }
    if (argv.includes('chat')) {
      fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(argv) + '\\n');
      process.stdout.write(JSON.stringify({ event: { name: 'stream.text_delta', data: { text: 'ok' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ event: { name: 'stream.usage', data: { input_tokens: 5, output_tokens: 2 } } }) + '\\n');
      process.stdout.write(JSON.stringify({ event: { name: 'stream.completed', data: { final_text: 'ok', model: 'deepseek-flash' } } }) + '\\n');
      process.exit(0);
    }
    process.exit(0);
  `);

  const stateDir = path.join(TMP, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-agent-router-dummy\n');
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({
    config_protocol_version: '1.1',
    models: { 'aiwork-router': { models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }] } },
  }));
  const dataDir = path.join(TMP, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const port = 20600 + Math.floor(Math.random() * 300);
  let logs = '';
  const gw = cp.fork(path.join(__dirname, '..', 'src', 'api-bridge.js'), [], {
    env: {
      ...process.env,
      PORT: String(port), BIND: '127.0.0.1', UPSTREAM: 'agent',
      DTCODER_BIN: process.execPath, CLI_DIST_ARGS: cliScript,
      AGENTIX_STATE_DIR: stateDir, GATEWAY_DATA_DIR: dataDir,
      STATE_PATH: path.join(dataDir, 'usage-state.json'),
      API_KEYS: `${API_KEY}:agent-privacy`, ADMIN_PASSWORD: '',
      QUIET: '1', LOG_LEVEL: 'error', REQUEST_LOG_ARCHIVE: '0', LOG_REQUESTS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  gw.stdout.on('data', (chunk) => { logs += chunk; });
  gw.stderr.on('data', (chunk) => { logs += chunk; });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await request(base, 'GET', '/healthz')).status === 200) { ready = true; break; }
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.ok(ready, `网关未启动。日志:\n${logs.slice(-1500)}`);

  try {
    const auth = { Authorization: `Bearer ${API_KEY}` };
    const body = {
      model: 'deepseek-flash', stream: false, prompt_cache_key: RAW_KEY,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const first = await request(base, 'POST', '/v1/chat/completions', body, auth);
    assert.equal(first.status, 200, first.text);
    const second = await request(base, 'POST', '/v1/chat/completions', body, auth);
    assert.equal(second.status, 200, second.text);
    assert.equal(first.json.id, second.json.id, '同一 prompt_cache_key 应映射到同一会话 ID');
    assert.match(first.json.id, /^chatcmpl-pck-[0-9a-f]{32}$/);
    assert.ok(!first.text.includes(RAW_KEY), '响应不得回显 prompt_cache_key 原值');

    const control = await request(base, 'POST', '/v1/chat/completions', {
      model: 'deepseek-flash', stream: false, prompt_cache_key: CTRL_KEY,
      messages: [{ role: 'user', content: 'hi' }],
    }, auth);
    assert.equal(control.status, 200, control.text);
    assert.ok(!control.text.includes(CTRL_KEY) && !control.text.includes(CTRL_ESCAPED),
      '响应不得回显含控制字符的 prompt_cache_key 原值');
    assert.match(control.json.id, /^chatcmpl-pck-[0-9a-f]{32}$/);

    const percent = await request(base, 'POST', '/v1/chat/completions', {
      model: 'deepseek-flash', stream: false, prompt_cache_key: PERCENT_KEY,
      messages: [{ role: 'user', content: 'nul\u0000prompt' }],
    }, auth);
    assert.equal(percent.status, 200, percent.text);
    assert.notEqual(percent.json.id, control.json.id, '字面 %00 与 NUL 转义后不得碰撞');
    assert.ok(!percent.text.includes(PERCENT_KEY), '响应不得回显 prompt_cache_key 原值');

    const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 4, '四次请求都应调用 CLI');
    for (const argv of lines.slice(0, 2)) {
      assert.equal(argValue(argv, '--session'), RAW_KEY, 'CLI --session 应保留原值以维持续接');
      assert.equal(argv.filter((arg) => String(arg).includes(RAW_KEY)).length, 1,
        'prompt_cache_key 原值只应出现在 --session 参数');
    }
    assert.equal(argValue(lines[2], '--session'), 'ctrl%00session-key',
      'CLI 参数中的控制字符应确定性转义，避免 spawn 失败并回显原值');
    assert.equal(argValue(lines[3], '--session'), 'ctrl%2500session-key',
      '转义前必须先转义 %，避免与字面 %00 碰撞');
    assert.equal(argValue(lines[3], '--message'), 'User: nul\uFFFDprompt', 'message 中 NUL 应以占位符替换');
    for (const argv of lines) {
      assert.ok(!argv.some((arg) => String(arg).includes('\u0000')), 'CLI 参数不得含 NUL');
    }

    const requestLogs = await request(base, 'GET', '/api/logs?limit=50', null, auth);
    assert.equal(requestLogs.status, 200);
    const chatLogs = (requestLogs.json && requestLogs.json.entries || []).filter((e) => e.path === '/v1/chat/completions');
    assert.ok(chatLogs.length >= 4, '请求日志应有成功记录以供泄漏检查');
    const usage = await request(base, 'GET', '/api/usage?force=1', null, auth);
    assert.equal(usage.status, 200);
    assert.ok(Number(usage.json && usage.json.requests) >= 4, '用量统计应记录成功请求');
    for (const leaked of [RAW_KEY, CTRL_KEY, CTRL_ESCAPED, PERCENT_KEY]) {
      assert.ok(!requestLogs.text.includes(leaked), `prompt_cache_key 原值不得进入请求日志: ${JSON.stringify(leaked)}`);
      assert.ok(!usage.text.includes(leaked), `prompt_cache_key 原值不得进入用量/会话统计: ${JSON.stringify(leaked)}`);
    }

    console.log('✓ agent 会话：prompt_cache_key 原值仅进 CLI --session，不落入响应/日志/用量');
  } finally {
    try { gw.kill('SIGTERM'); } catch (_) {}
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
