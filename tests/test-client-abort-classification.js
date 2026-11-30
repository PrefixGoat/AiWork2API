'use strict';
/**
 * 自查 loop：验证 client_abort 日志分类的双向正确性。
 *
 * 背景 bug：direct 流式路径把上游 [DONE] 转发给客户端后，要等上游连接 end 才 res.end()；
 * 客户端读到 [DONE] 即断开，此时 res.writableEnded=false，原判定用 !res.writableFinished
 * 把一次完整、成功的调用记成「客户端中断」。
 *
 * 双向断言（两侧都必须成立，缺一不可）：
 *   A. 客户端完整读取 SSE [DONE] 后断开 → outcome = success（不能误报中断）
 *   B. 客户端只收到部分内容、未拿到 [DONE] 就断开 → outcome = client_abort（不能漏报真中断）
 *
 * 完全脱敏、不碰正在运行的容器、不依赖真实网络与凭据。
 * 用法：node tests/test-client-abort-classification.js
 * 退出码 0 = 绿；非 0 = 红（会打印实际 outcome）。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { MockUpstream } = require('./mock-upstream');

const TMP = path.join(os.tmpdir(), `aiwork-abort-selfcheck-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
fs.mkdirSync(TMP, { recursive: true });
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

const GW_PORT = 19700 + Math.floor(Math.random() * 300);
const KEY = 'sk-selfcheck-key';
const MODEL = 'qwen3.8-max';
const ACCOUNT_ID = 'acc-selfcheck';
const ACCOUNT_NAME = '自查账号';

function request(method, urlPath, { body = null, headers = {}, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: GW_PORT, path: urlPath, method, headers, timeout,
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, json: j, text: d });
      });
    });
    req.on('error', reject);
    if (body) {
      const s = typeof body === 'string' ? body : JSON.stringify(body);
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Content-Length', Buffer.byteLength(s));
      req.write(s);
    }
    req.end();
  });
}

/**
 * 客户端：读取 SSE 流，在指定时机断开 socket。
 * stopAt = 'done'    → 收到 data: [DONE] 后断开（正常使用完成）
 * stopAt = 'partial' → 收到第一个正文 chunk、尚未拿到 [DONE] 就断开（真中断）
 */
function streamThenDisconnect(body, headers, stopAt) {
  return new Promise((resolve) => {
    const s = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port: GW_PORT, path: '/v1/chat/completions', method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s), Connection: 'close' },
      timeout: 15000,
    }, (res) => {
      let raw = '';
      let settled = false;
      const disconnect = (reason) => {
        if (settled) return;
        settled = true;
        try { res.socket.destroy(); } catch (_) {}
        resolve({ status: res.statusCode, raw, reason });
      };
      res.setEncoding('utf8');
      res.on('data', (c) => {
        raw += c;
        if (stopAt === 'done' && raw.includes('data: [DONE]')) disconnect('got-done');
        if (stopAt === 'partial' && raw.includes('"content":"你"') && !raw.includes('[DONE]')) disconnect('partial');
      });
      res.on('end', () => { if (!settled) { settled = true; resolve({ status: res.statusCode, raw, reason: 'stream-end' }); } });
    });
    req.on('error', () => { /* socket 被我们主动断开，忽略 */ });
    req.write(s);
    req.end();
  });
}

async function waitForChatLog(auth, minCount) {
  for (let i = 0; i < 60; i++) {
    const r = await request('GET', '/api/logs?limit=50', { headers: auth });
    if (r.status === 200) {
      const all = (r.json.entries || []).filter((e) => e.path === '/v1/chat/completions');
      if (all.length >= minCount) {
        return all.slice().sort((x, y) => Date.parse(x.t) - Date.parse(y.t));
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return [];
}

async function run() {
  const mock = new MockUpstream();
  const mockUrl = await mock.start(0);

  // 上游 SSE 分两阶段：先给正文 chunk，400ms 后再给 finish + [DONE]，再 300ms 后关连接。
  // 这样既能让客户端「读完 [DONE] 再断」，也能让客户端「只拿部分内容就断」。
  const chunk = (content, finishReason, usage) => `data: ${JSON.stringify({
    id: 'chunk', object: 'chat.completion.chunk', model: MODEL,
    choices: [{ index: 0, delta: { content }, finish_reason: finishReason || null }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
  mock.setHandler('/v1/chat/completions', (upReq, upRes, parsedBody) => {
    const noUsage = !!(parsedBody && Array.isArray(parsedBody.messages)
      && parsedBody.messages.some((m) => m && m.content === '无用量'));
    upRes.writeHead(200, { 'Content-Type': 'text/event-stream' });
    upRes.write(chunk('你'));
    upRes.write(chunk('好'));
    setTimeout(() => {
      try {
        if (!upRes.writableEnded) {
          upRes.write(chunk('', 'stop', noUsage ? undefined : { prompt_tokens: 66, completion_tokens: 17, total_tokens: 83 }));
          upRes.write('data: [DONE]\n\n');
          setTimeout(() => { try { if (!upRes.writableEnded) upRes.end(); } catch (_) {} }, 300);
        }
      } catch (_) {}
    }, 400);
  });

  const configJson = JSON.stringify({
    config_protocol_version: '1.1',
    models: { 'aiwork-router': { models: [{ id: MODEL, name: 'Qwen Max' }] } },
  }, null, 2);
  const stateDir = path.join(TMP, ACCOUNT_ID);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, '.env'), `AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-upstream-${ACCOUNT_ID}\n`);
  fs.writeFileSync(path.join(stateDir, 'config.json'), configJson);

  const dataDir = path.join(TMP, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'api-keys.json'), JSON.stringify({
    version: 1,
    keys: [{ id: 'key-selfcheck', token: KEY, name: 'selfcheck', account_policy: {}, created_at: new Date().toISOString(), revoked: false }],
  }, null, 2));

  const gwProc = cp.fork(path.join(__dirname, '..', 'src', 'api-bridge.js'), [], {
    env: {
      ...process.env,
      PORT: String(GW_PORT), BIND: '127.0.0.1',
      UPSTREAM: 'direct', UPSTREAM_FALLBACK: '0',
      ROUTER_BASE_URL: mockUrl,
      UPSTREAM_ACCOUNTS: JSON.stringify([{ id: ACCOUNT_ID, name: ACCOUNT_NAME, stateDir }]),
      GATEWAY_DATA_DIR: dataDir,
      STATE_PATH: path.join(dataDir, 'usage-state.json'),
      AGENTIX_STATE_DIR: path.join(TMP, 'nonexistent-default-state'),
      QUIET: '1', LOG_LEVEL: 'error',
      LOG_REQUESTS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let childLogs = '';
  gwProc.stdout.on('data', (d) => { childLogs += d; });
  gwProc.stderr.on('data', (d) => { childLogs += d; });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await request('GET', '/healthz')).status === 200) { ready = true; break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert(ready, `网桥未启动:\n${childLogs.slice(-2000)}`);

  try {
    const auth = { Authorization: `Bearer ${KEY}` };
    const body = { model: MODEL, messages: [{ role: 'user', content: '说两个字' }], stream: true };

    // A. 正常读完 [DONE] 后断开
    const normal = await streamThenDisconnect(body, auth, 'done');
    assert.strictEqual(normal.reason, 'got-done', `A 场景应读完 [DONE]，实际 ${normal.reason}: ${normal.raw.slice(0, 200)}`);
    let logs = await waitForChatLog(auth, 1);
    assert.strictEqual(logs.length, 1, `A 场景应恰好 1 条调用日志，实际 ${logs.length}`);
    const a = logs[logs.length - 1];
    const sa = `outcome=${a.outcome} status=${a.status} ms=${a.ms} error=${JSON.stringify(a.error)}`;
    console.log(`[client-abort A] 读完 [DONE] 后正常断开 → ${sa}`);
    assert.strictEqual(a.outcome, 'success', `A 误判：正常使用被记为 ${a.outcome}（${sa}）`);
    assert.strictEqual(a.status, 200, `A 状态码应为 200，实际 ${a.status}`);
    // 读完 [DONE] 即断开的客户端，上游已经给出的 usage 也必须落账，不能显示 —。
    assert.strictEqual(a.prompt_tokens, 66, `A 应记录输入 token，实际 ${a.prompt_tokens}`);
    assert.strictEqual(a.completion_tokens, 17, `A 应记录输出 token，实际 ${a.completion_tokens}`);
    assert.strictEqual(a.total_tokens, 83, `A 应记录总 token，实际 ${a.total_tokens}`);

    // B. 只收到部分内容就断开（真中断）
    const aborted = await streamThenDisconnect(body, auth, 'partial');
    assert.strictEqual(aborted.reason, 'partial', `B 场景应在拿到 [DONE] 前断开，实际 ${aborted.reason}: ${aborted.raw.slice(0, 200)}`);
    logs = await waitForChatLog(auth, 2);
    assert.strictEqual(logs.length, 2, `B 场景后应共 2 条调用日志，实际 ${logs.length}`);
    const b = logs[logs.length - 1];
    const sb = `outcome=${b.outcome} status=${b.status} ms=${b.ms}`;
    console.log(`[client-abort B] 只收部分内容就断开 → ${sb}`);
    assert.strictEqual(b.outcome, 'client_abort', `B 漏报：真实中断被记为 ${b.outcome}（${sb}）`);

    // C. 上游不返回 usage：token 保持空，不伪造 0
    const noUsage = await streamThenDisconnect(
      { model: MODEL, messages: [{ role: 'user', content: '无用量' }], stream: true }, auth, 'done');
    assert.strictEqual(noUsage.reason, 'got-done', `C 场景应读完 [DONE]，实际 ${noUsage.reason}`);
    logs = await waitForChatLog(auth, 3);
    assert.strictEqual(logs.length, 3, `C 场景后应共 3 条调用日志，实际 ${logs.length}`);
    const c = logs[logs.length - 1];
    console.log(`[client-abort C] 上游未返回 usage → outcome=${c.outcome} prompt=${c.prompt_tokens} total=${c.total_tokens}`);
    assert.strictEqual(c.outcome, 'success', `C 场景应为 success，实际 ${c.outcome}`);
    assert.strictEqual(c.prompt_tokens, null, '上游未返回 usage 时不得写 0');
    assert.strictEqual(c.total_tokens, null, '上游未返回 usage 时 total 也不得写 0');

    console.log('[client-abort] PASS：误报、漏报与缺失语义均正确');
  } finally {
    try { gwProc.kill('SIGTERM'); } catch (_) {}
    await mock.stop();
  }
}

run().then(() => process.exit(0)).catch((e) => {
  console.error('[client-abort] FAIL:', e.message);
  process.exit(1);
});
