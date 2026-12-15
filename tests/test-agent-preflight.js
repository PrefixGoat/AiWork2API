'use strict';
// 回归：agent 模式的空 prompt 与未登录必须在发 200/启动 CLI 前同步拒绝（覆盖流式三协议）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-preflight-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

const API_KEY = 'sk-agent-preflight';

function request(base, method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(route, base), { method, headers, timeout: 15000 }, (res) => {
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

async function main() {
  const chatLog = path.join(TMP, 'chat-argv.jsonl');
  const cliScript = path.join(TMP, 'fake-cli.js');
  fs.writeFileSync(cliScript, `
    const fs = require('fs');
    const argv = process.argv.slice(2);
    if (argv.includes('auth') && argv.includes('status')) {
      process.stdout.write(JSON.stringify({ status: 'logged_out' }) + '\\n');
      process.exit(0);
    }
    if (argv.includes('chat')) {
      fs.appendFileSync(${JSON.stringify(chatLog)}, JSON.stringify(argv) + '\\n');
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

  const port = 20900 + Math.floor(Math.random() * 300);
  let logs = '';
  const gw = cp.fork(path.join(__dirname, '..', 'src', 'api-bridge.js'), [], {
    env: {
      ...process.env,
      PORT: String(port), BIND: '127.0.0.1', UPSTREAM: 'agent',
      DTCODER_BIN: process.execPath, CLI_DIST_ARGS: cliScript,
      AGENTIX_STATE_DIR: stateDir, GATEWAY_DATA_DIR: dataDir,
      STATE_PATH: path.join(dataDir, 'usage-state.json'),
      API_KEYS: `${API_KEY}:agent-preflight`, ADMIN_PASSWORD: '',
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

    const empty = await request(base, 'POST', '/v1/chat/completions', {
      model: 'deepseek-flash', stream: true, messages: [],
    }, auth);
    assert.equal(empty.status, 400, empty.text);
    assert.equal(empty.json.error.code, 'empty_prompt');

    const chatStream = await request(base, 'POST', '/v1/chat/completions', {
      model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }],
    }, auth);
    assert.equal(chatStream.status, 503, chatStream.text);
    assert.equal(chatStream.json.error.code, 'cli_not_logged_in');
    assert.match(chatStream.json.error.message, /宿主机/);

    const chatPlain = await request(base, 'POST', '/v1/chat/completions', {
      model: 'deepseek-flash', stream: false, messages: [{ role: 'user', content: 'hi' }],
    }, auth);
    assert.equal(chatPlain.status, 503, chatPlain.text);
    assert.equal(chatPlain.json.error.code, 'cli_not_logged_in');

    const responsesStream = await request(base, 'POST', '/v1/responses', {
      model: 'deepseek-flash', stream: true, input: 'hello',
    }, auth);
    assert.equal(responsesStream.status, 503, responsesStream.text);
    assert.equal(responsesStream.json.error.code, 'cli_not_logged_in');
    assert.doesNotMatch(responsesStream.text, /response\.created/, '未登录必须同步拒绝，不能先发 200 流');

    assert.ok(!fs.existsSync(chatLog), '预检拒绝时不得启动 CLI chat 子进程');

    console.log('✓ agent 预检：空 prompt 400、未登录 503（含 Responses 流式）且不启动 CLI');
  } finally {
    try { gw.kill('SIGTERM'); } catch (_) {}
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
