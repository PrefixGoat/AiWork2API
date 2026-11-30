'use strict';
/**
 * 回归：上游前缀缓存键注入与会话识别（ADR-0025）。
 *
 * 断言外部可观察行为：
 *   1) direct 出站 body 携带按账号隔离的 prompt_cache_key；
 *   2) 不同账号的键不同，同账号同会话稳定；
 *   3) 客户端自带键被追加账号段，不原样透传；
 *   4) PROMPT_CACHE_KEY_INJECT=0 时不注入；
 *   5) 会话识别覆盖 metadata.conversation_id / conversationId / prompt_cache_key；
 *   6) cache_write 进入用量账本。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { MockUpstream } = require('./mock-upstream');

const TMP = path.join(os.tmpdir(), `aiwork-cache-key-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
fs.mkdirSync(TMP, { recursive: true });
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

const MODEL = 'qwen3.8-max';
const KEY_A = 'sk-cache-key-a';
const KEY_B = 'sk-cache-key-b';
const KEY_ALL = 'sk-cache-key-all';

function request(port, method, urlPath, { body = null, headers = {}, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers, timeout }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, json: j, text: d });
      });
    });
    req.on('error', reject);
    if (body) {
      const s = JSON.stringify(body);
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Content-Length', Buffer.byteLength(s));
      req.write(s);
    }
    req.end();
  });
}

function startGateway(port, mockUrl, accountDirs, dataDir, extraEnv = {}) {
  const gw = cp.fork(path.join(__dirname, '..', 'src', 'api-bridge.js'), [], {
    env: {
      ...process.env,
      PORT: String(port), BIND: '127.0.0.1',
      UPSTREAM: 'direct', UPSTREAM_FALLBACK: '0',
      ROUTER_BASE_URL: mockUrl,
      UPSTREAM_ACCOUNTS: JSON.stringify(Object.values(accountDirs)),
      GATEWAY_DATA_DIR: dataDir,
      STATE_PATH: path.join(dataDir, 'usage-state.json'),
      AGENTIX_STATE_DIR: path.join(TMP, 'nonexistent-default-state'),
      QUIET: '1', LOG_LEVEL: 'error',
      LOG_REQUESTS: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = '';
  gw.stdout.on('data', (d) => { logs += d; });
  gw.stderr.on('data', (d) => { logs += d; });
  return { gw, getLogs: () => logs };
}

async function waitReady(port) {
  for (let i = 0; i < 60; i++) {
    try { if ((await request(port, 'GET', '/healthz')).status === 200) return true; } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function lastChatBody(mock) {
  const rows = mock.getRecordedRequests('/v1/chat/completions');
  return rows.length ? rows[rows.length - 1].body : null;
}

async function run() {
  const mock = new MockUpstream();
  const mockUrl = await mock.start(0);
  mock.setHandler('/v1/chat/completions', (req, res, parsedBody) => {
    const parsed = parsedBody && typeof parsedBody === 'object' ? parsedBody : {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-cache-test',
      object: 'chat.completion',
      model: parsed.model || MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_cache_hit_tokens: 40,
        prompt_cache_write_tokens: 20,
      },
    }));
  });

  const configJson = JSON.stringify({
    config_protocol_version: '1.1',
    models: { 'aiwork-router': { models: [{ id: MODEL, name: 'Qwen Max' }] } },
  }, null, 2);
  const accountDirs = {};
  for (const id of ['acc-one', 'acc-two']) {
    const dir = path.join(TMP, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.env'), `AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-${id}\n`);
    fs.writeFileSync(path.join(dir, 'config.json'), configJson);
    accountDirs[id] = { id, name: id === 'acc-one' ? '账号一' : '账号二', stateDir: dir };
  }

  const dataA = path.join(TMP, 'data-a');
  fs.mkdirSync(dataA, { recursive: true });
  fs.writeFileSync(path.join(dataA, 'api-keys.json'), JSON.stringify({
    version: 1,
    keys: [
      { id: 'key-a', token: KEY_A, name: 'cache-a', account_policy: { mode: 'explicit', accounts: ['acc-one'] }, created_at: new Date().toISOString(), revoked: false },
      { id: 'key-b', token: KEY_B, name: 'cache-b', account_policy: { mode: 'explicit', accounts: ['acc-two'] }, created_at: new Date().toISOString(), revoked: false },
      { id: 'key-all', token: KEY_ALL, name: 'cache-all', account_policy: {}, created_at: new Date().toISOString(), revoked: false },
    ],
  }, null, 2));

  const PORT = 19700 + Math.floor(Math.random() * 150);
  const PORT_OFF = PORT + 200;
  const dataOff = path.join(TMP, 'data-off');
  fs.mkdirSync(dataOff, { recursive: true });
  fs.writeFileSync(path.join(dataOff, 'api-keys.json'), fs.readFileSync(path.join(dataA, 'api-keys.json')));

  const a = startGateway(PORT, mockUrl, accountDirs, dataA);
  const off = startGateway(PORT_OFF, mockUrl, accountDirs, dataOff, { PROMPT_CACHE_KEY_INJECT: '0' });

  try {
    assert(await waitReady(PORT), `主网关未启动:\n${a.getLogs().slice(-1500)}`);
    assert(await waitReady(PORT_OFF), `关闭注入的网关未启动:\n${off.getLogs().slice(-1500)}`);

    const msg = [{ role: 'user', content: '同一个会话' }];
    const authA = { Authorization: `Bearer ${KEY_A}` };
    const authB = { Authorization: `Bearer ${KEY_B}` };
    const authAll = { Authorization: `Bearer ${KEY_ALL}` };

    // 1) 账号隔离：两个账号的键不同，且都带各自前缀
    await request(PORT, 'POST', '/v1/chat/completions', { headers: { ...authA, 'x-session-id': 'sess-1' }, body: { model: MODEL, messages: msg } });
    const bodyA = lastChatBody(mock);
    assert(bodyA, '未记录到出站请求体');
    assert(/^awg-acc-one-[0-9a-f]{16}$/.test(bodyA.prompt_cache_key || ''), `账号一缓存键格式不对: ${bodyA.prompt_cache_key}`);

    await request(PORT, 'POST', '/v1/chat/completions', { headers: { ...authB, 'x-session-id': 'sess-1' }, body: { model: MODEL, messages: msg } });
    const bodyB = lastChatBody(mock);
    assert(/^awg-acc-two-[0-9a-f]{16}$/.test(bodyB.prompt_cache_key || ''), `账号二缓存键格式不对: ${bodyB.prompt_cache_key}`);
    assert.notStrictEqual(bodyA.prompt_cache_key, bodyB.prompt_cache_key, '不同账号的缓存键必须不同');

    // 2) 同账号同会话稳定
    await request(PORT, 'POST', '/v1/chat/completions', { headers: { ...authA, 'x-session-id': 'sess-1' }, body: { model: MODEL, messages: msg } });
    assert.strictEqual(lastChatBody(mock).prompt_cache_key, bodyA.prompt_cache_key, '同账号同会话的键必须稳定');

    // 3) 客户端自带键追加账号段
    await request(PORT, 'POST', '/v1/chat/completions', {
      headers: { ...authA, 'x-session-id': 'sess-2' },
      body: { model: MODEL, messages: msg, prompt_cache_key: 'client-key-1' },
    });
    assert.strictEqual(lastChatBody(mock).prompt_cache_key, 'client-key-1|acc-one', '客户端键应追加账号段');

    // 4) 开关关闭：不注入
    await request(PORT_OFF, 'POST', '/v1/chat/completions', { headers: { ...authA, 'x-session-id': 'sess-off' }, body: { model: MODEL, messages: msg } });
    assert.strictEqual(lastChatBody(mock).prompt_cache_key, undefined, '关闭注入后不得出现 prompt_cache_key');

    // 5) 会话识别：metadata.conversation_id 与 conversationId 都生效
    const beforeMeta = mock.getRecordedRequests('/v1/chat/completions').length;
    await request(PORT, 'POST', '/v1/chat/completions', {
      headers: authAll,
      body: { model: MODEL, messages: msg, metadata: { conversation_id: 'conv-meta' } },
    });
    const metaKey1 = lastChatBody(mock).prompt_cache_key;
    await request(PORT, 'POST', '/v1/chat/completions', {
      headers: authAll,
      body: { model: MODEL, messages: msg, metadata: { conversation_id: 'conv-meta' } },
    });
    const metaKey2 = lastChatBody(mock).prompt_cache_key;
    assert.strictEqual(metaKey1, metaKey2, 'metadata.conversation_id 相同的请求应得到同一个缓存键');
    assert(mock.getRecordedRequests('/v1/chat/completions').length >= beforeMeta + 2, 'metadata 会话请求未被转发');

    await request(PORT, 'POST', '/v1/chat/completions', {
      headers: authAll,
      body: { model: MODEL, messages: msg, conversationId: 'conv-camel' },
    });
    const camelKey = lastChatBody(mock).prompt_cache_key;
    assert(camelKey && camelKey !== metaKey1, 'camelCase conversationId 应产生独立会话键');

    await request(PORT, 'POST', '/v1/chat/completions', {
      headers: authAll,
      body: { model: MODEL, messages: msg, prompt_cache_key: 'session-from-client' },
    });
    assert(lastChatBody(mock).prompt_cache_key.startsWith('session-from-client|'), 'prompt_cache_key 也应作为会话源');

    // 6) cache_write 入账
    let totals = null;
    for (let i = 0; i < 40; i++) {
      const r = await request(PORT, 'GET', '/api/usage/buckets?hours=1', { headers: authAll });
      if (r.status === 200) {
        totals = r.json;
        if (Number(totals.cache_write) > 0) break;
      }
      await new Promise((r2) => setTimeout(r2, 50));
    }
    assert(totals, '用量桶接口无返回');
    assert(Number(totals.requests) > 0, '账本应记录请求');
    assert.strictEqual(Number(totals.cache_write), Number(totals.requests) * 20, 'cache_write 应等于成功请求数 × 上游写入量');
    assert(Number(totals.cache_hit) > 0, 'cache_hit 应来自上游 usage');

    // 7) 请求日志条目携带缓存命中字段与 token，供页面「缓存」列渲染
    let first = null;
    for (let i = 0; i < 40; i++) {
      const logs = await request(PORT, 'GET', '/api/logs?limit=20', { headers: authAll });
      const entries = (logs.json && logs.json.entries ? logs.json.entries : [])
        .filter((e) => e.path === '/v1/chat/completions');
      if (entries.length) { first = entries[0]; break; }
      await new Promise((r2) => setTimeout(r2, 50));
    }
    assert(first, '请求日志应有记录');
    assert.strictEqual(first.cached_tokens, 40, `日志条目 cached_tokens 应为 40，实际 ${first.cached_tokens}`);
    assert.strictEqual(first.prompt_tokens, 100, `日志条目 prompt_tokens 应为 100，实际 ${first.prompt_tokens}`);

    console.log('✓ [All Passed] 缓存键注入：账号隔离 / 客户端键 / 开关 / 会话识别 / cache_write');
  } finally {
    try { a.gw.kill('SIGKILL'); } catch (_) {}
    try { off.gw.kill('SIGKILL'); } catch (_) {}
    try { if (mock.server && mock.server.closeAllConnections) mock.server.closeAllConnections(); } catch (_) {}
    await mock.stop();
  }
}

run().then(() => process.exit(0)).catch((e) => {
  console.error('[test-prompt-cache-injection] FAIL:', e.message);
  process.exit(1);
});
