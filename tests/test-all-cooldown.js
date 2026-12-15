'use strict';
// R10：全冷却 503/Retry-After、模型级与账号级叠加、权限反例及既有分类回归。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { MockUpstream } = require('./mock-upstream');
const { SessionRouter } = require('../src/session-router');

const CHAT = '/v1/chat/completions';
const RESPONSES = '/v1/responses';
const MESSAGES = '/v1/messages';
const QWEN = 'qwen3.8-max';
const FLASH = 'deepseek-flash';

const KEYS = {
  all: { name: 'all', token: 'sk-key-all', policy: {} },
  a: { name: 'a', token: 'sk-key-a', policy: { mode: 'explicit', accounts: ['alpha'] } },
  ab: { name: 'ab', token: 'sk-key-ab', policy: { mode: 'explicit', accounts: ['alpha', 'beta'] } },
  none: { name: 'none', token: 'sk-key-none', policy: { mode: 'explicit', accounts: [] } },
};

function reply(res, model) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    id: 'chatcmpl-cooldown', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }));
}

function routeBody(route, model, options = {}) {
  const base = { model, stream: false, ...options };
  if (route === RESPONSES) return { ...base, input: 'hello' };
  if (route === MESSAGES) return { ...base, messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 };
  return { ...base, messages: [{ role: 'user', content: 'hello' }] };
}

function assertRetryAround(res, expected, label, tolerance = 2) {
  const got = Number(res.headers.get('retry-after'));
  assert.ok(Number.isInteger(got) && got >= expected - tolerance && got <= expected,
    `${label}: Retry-After 应约为 ${expected}s（相差不超过 ${tolerance}s），实际 ${got}`);
}

async function withCluster({ accounts, keys = [KEYS.all, KEYS.a], env = {} }, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'all-cooldown-'));
  const mock = new MockUpstream({ quiet: true });
  let child = null;
  try {
    for (const acc of accounts) {
      const dir = path.join(root, 'state', acc.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.env'), `AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-${acc.id}\n`);
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
        config_protocol_version: '1.1',
        models: { 'aiwork-router': { models: acc.models.map(id => ({ id, name: id })) } },
      }));
      fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ name: acc.id, enabled: true, user_id: 'fixture' }));
    }
    fs.writeFileSync(path.join(root, 'api-keys.json'), JSON.stringify({
      version: 1,
      keys: keys.map(k => ({
        id: 'key-' + k.name, name: k.name, token: k.token, account_policy: k.policy,
        revoked: false, created_at: '2026-01-01T00:00:00Z',
      })),
    }));
    const upstream = await mock.start(0);
    child = fork(path.join(__dirname, 'cooldown-fixture.js'), [], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root,
        GATEWAY_DATA_DIR: root, AGENTIX_STATE_DIR: path.join(root, 'absent'),
        STATE_PATH: path.join(root, 'usage-state.json'),
        UPSTREAM_ACCOUNTS: JSON.stringify(accounts.map(acc => ({
          id: acc.id, name: acc.id, stateDir: path.join(root, 'state', acc.id),
        }))),
        ROUTER_BASE_URL: upstream, AIWORK_BILLING_BASE_URL: upstream,
        DTCODER_EXTERNAL_AUTH_BASE_URL: upstream,
        BIND: '127.0.0.1', UPSTREAM: 'direct', QUIET: '1', LOG_LEVEL: 'error',
        REQUEST_LOG_ARCHIVE: '0', LOG_REQUESTS: '1', ...env,
      },
    });
    const [port] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
    const base = `http://127.0.0.1:${port}`;
    const request = async (method, route, token, body, headers = {}) => {
      const res = await fetch(base + route, {
        method,
        headers: {
          Authorization: 'Bearer ' + token,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      return { status: res.status, headers: res.headers, text, json };
    };
    await run({ mock, request, calls: () => mock.getRecordedRequests(CHAT) });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    mock.server?.closeAllConnections();
    await mock.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function fakePool(accounts) {
  return {
    getReadyAccounts: () => accounts.filter(a => a.ready !== false),
    listAccounts: () => accounts,
    reloadIfChanged: () => [],
  };
}
function acc(id, models, extra = {}) {
  return { id, paused: false, ready: true, supportsModel: m => models.includes(m), ...extra };
}

async function testRouterBoundaries() {
  const pool = fakePool([acc('a', [QWEN]), acc('b', [QWEN]), acc('gamma', [QWEN])]);
  const scopeAB = { ids: ['a', 'b'], unrestricted: false };

  // 模型级冷却晚于账号级：逐账号取较晚者，再取合格账号最早者，无权更早账号不参与也不外泄
  let router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 15000);
  router.setCooldown('a', 40000, QWEN);
  router.setCooldown('b', 25000);
  router.setCooldown('gamma', 5000);
  let route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: pool, allowedAccounts: scopeAB });
  assert.equal(route.ok, false);
  assert.equal(route.status, 503);
  assert.equal(route.code, 'all_accounts_cooling_down');
  assert.equal(route.retryAfterSec, 25);
  assert.doesNotMatch(JSON.stringify(route), /gamma/);

  // 账号级冷却晚于模型级
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 45000);
  router.setCooldown('a', 20000, QWEN);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.code, 'all_accounts_cooling_down');
  assert.equal(route.retryAfterSec, 45);

  // 到期恢复
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 10000);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.retryAfterSec, 10);

  // 剩余秒数必须向上取整：9s 冷却过 1.6s 后剩 7.4s 应为 8，round/floor 都会得到 7
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 9000);
  router.fastForward(1600);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.code, 'all_accounts_cooling_down');
  assert.equal(route.retryAfterSec, 8);

  // 模型级冷却在账号级清除/账号重载时应一并清除，管理端查询也要反映模型级冷却
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 60000, QWEN);
  assert.equal(router.isCooledDown('a'), true, '账号列表应反映模型级冷却');
  assert.ok(router.getCooldownRemaining('a') > 0);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.code, 'all_accounts_cooling_down');
  router.clearCooldown('a');
  assert.equal(router.isCooledDown('a'), false);
  assert.equal(router.isCooledDown('a', QWEN), false);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.ok, true, '清除后应立即恢复可用');

  // 账号重载路径同样应清除该账号模型级冷却，且不影响其他账号的冷却
  const reloadA = acc('a', [QWEN]);
  const reloadB = acc('b', [QWEN]);
  let pendingReload = [reloadA];
  const reloadPool = {
    getReadyAccounts: () => [reloadA, reloadB],
    listAccounts: () => [reloadA, reloadB],
    reloadIfChanged: () => { const out = pendingReload; pendingReload = []; return out; },
  };
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 60000, QWEN);
  router.setCooldown('b', 60000, QWEN);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: reloadPool, allowedAccounts: null });
  assert.equal(route.ok, true, '账号重载后应清除该账号的模型级冷却');
  assert.equal(route.account.id, 'a');
  assert.equal(router.isCooledDown('b', QWEN), true, '其他账号的模型级冷却不应被误清');
  router.fastForward(10000);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.ok, true);

  // 不可计算的截止时间省略 Retry-After
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', Infinity);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.code, 'all_accounts_cooling_down');
  assert.equal(Object.hasOwn(route, 'retryAfterSec'), false);

  // 未知模型、无权限保持 404，不因冷却改成 503
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 30000);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: 'unknown-model', accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.status, 404);
  assert.equal(route.code, 'no_account_supports_model');
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: pool, allowedAccounts: { ids: [], unrestricted: false } });
  assert.equal(route.status, 404);
  assert.equal(route.code, 'no_account_supports_model');

  // 全暂停（即使同时冷却）保持全暂停
  const pausedPool = fakePool([acc('a', [QWEN], { paused: true })]);
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('a', 30000);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: pausedPool, allowedAccounts: null });
  assert.equal(route.status, 503);
  assert.equal(route.code, 'all_accounts_paused');

  // 一个暂停 + 另一个未暂停但冷却：按冷却返回并保留 Retry-After，不被全暂停掩盖
  router = new SessionRouter({ maxAccountAttempts: 1 });
  router.setCooldown('b', 12000);
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN,
    accountPool: fakePool([acc('a', [QWEN], { paused: true }), acc('b', [QWEN])]), allowedAccounts: null });
  assert.equal(route.status, 503);
  assert.equal(route.code, 'all_accounts_cooling_down');
  assert.equal(route.retryAfterSec, 12);

  // 暂停账号有效旧绑定继续复用
  router = new SessionRouter({ maxAccountAttempts: 1 });
  const pausable = acc('a', [QWEN]);
  const pPool = fakePool([pausable]);
  assert.equal(router.routeSession({ keyId: 'k', rawSessionId: 'sticky', targetModel: QWEN, accountPool: pPool, allowedAccounts: null }).reusedBinding, false);
  pausable.paused = true;
  route = router.routeSession({ keyId: 'k', rawSessionId: 'sticky', targetModel: QWEN, accountPool: pPool, allowedAccounts: null });
  assert.equal(route.ok, true);
  assert.equal(route.reusedBinding, true);

  // 禁用账号不进入候选，保持 no_available_accounts
  router = new SessionRouter({ maxAccountAttempts: 1 });
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN], { ready: false })]), allowedAccounts: null });
  assert.equal(route.status, 503);
  assert.equal(route.code, 'no_available_accounts');

  // 全忙保持 all_accounts_busy
  router = new SessionRouter({ maxAccountAttempts: 1, maxConcurrency: 1 });
  router.acquireAccount('a');
  route = router.routeSession({ keyId: 'k', rawSessionId: 's', targetModel: QWEN, accountPool: fakePool([acc('a', [QWEN])]), allowedAccounts: null });
  assert.equal(route.status, 503);
  assert.equal(route.code, 'all_accounts_busy');
}

async function testSingleAccountCooldown() {
  await withCluster({ accounts: [{ id: 'alpha', models: [QWEN, FLASH] }] }, async ({ mock, request, calls }) => {
    mock.setHandler(CHAT, (req, res, body) => reply(res, body.model));
    const send = (route, options = {}, token = KEYS.a.token) =>
      request('POST', route, token, routeBody(route, QWEN, options));

    assert.equal((await send(CHAT, { stream: false })).status, 200);
    assert.equal(calls().length, 1);
    const before = (await request('GET', '/api/usage/buckets', KEYS.all.token)).json;
    const cool = await request('POST', '/api/admin/accounts/alpha/cooldown', KEYS.all.token, { duration_sec: 30 });
    assert.equal(cool.status, 200);

    for (const route of [CHAT, RESPONSES, MESSAGES]) {
      const res = await send(route, { stream: false });
      assert.equal(res.status, 503, route);
      assert.equal(res.json.error.code, 'all_accounts_cooling_down', route);
      assert.match(res.json.error.message, /冷却/, route);
      assertRetryAround(res, 30, route);
      assert.doesNotMatch(res.text, /sk-test-alpha|sk-key-a|state[\\/]alpha/);
      assert.equal(calls().length, 1, route + ' 不得出站');
      const log = (await request('GET', '/api/logs', KEYS.all.token)).json.entries
        .find(entry => entry.path === route);
      assert.equal(log.outcome, 'client_error', route);
      assert.match(log.error || '', /冷却/, route);
    }

    const chatStream = await send(CHAT, { stream: true });
    assert.equal(chatStream.status, 503);
    assertRetryAround(chatStream, 30, CHAT + ' stream');
    assert.equal(chatStream.json.error.code, 'all_accounts_cooling_down');

    const msgStream = await send(MESSAGES, { stream: true });
    assert.equal(msgStream.status, 503);
    assertRetryAround(msgStream, 30, MESSAGES + ' stream');
    assert.equal(msgStream.json.error.code, 'all_accounts_cooling_down');
    assert.match(msgStream.json.error.message, /冷却/);

    const respStream = await send(RESPONSES, { stream: true });
    assert.equal(respStream.status, 503);
    assertRetryAround(respStream, 30, RESPONSES + ' stream');
    assert.equal(respStream.json.error.code, 'all_accounts_cooling_down');
    assert.match(respStream.json.error.message, /冷却/);
    assert.equal(calls().length, 1);

    const after = (await request('GET', '/api/usage/buckets', KEYS.all.token)).json;
    assert.deepEqual([after.requests, after.errors, after.total_tokens],
      [before.requests, before.errors, before.total_tokens]);

    await request('POST', '/api/admin/debug/time', KEYS.all.token, { advance_sec: 30 });
    assert.equal((await send(CHAT, { stream: false })).status, 200);
    assert.equal(calls().length, 2);
  });
}

async function testModelCooldownAndOverlap() {
  await withCluster({ accounts: [{ id: 'alpha', models: [QWEN, FLASH] }] }, async ({ mock, request, calls }) => {
    let firstQwen = true;
    mock.setHandler(CHAT, (req, res, body) => {
      if (body.model === QWEN && firstQwen) {
        firstQwen = false;
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '20' });
        res.end(JSON.stringify({ error: { message: 'model qwen3.8-max temporarily rate limited' } }));
        return;
      }
      reply(res, body.model);
    });
    const send = model => request('POST', CHAT, KEYS.a.token, {
      model, stream: false, messages: [{ role: 'user', content: 'hi' }],
    });

    let res = await send(QWEN);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '20');
    assert.equal(calls().length, 1);
    res = await send(QWEN);
    assert.equal(res.status, 503);
    assert.equal(res.json.error.code, 'all_accounts_cooling_down');
    assertRetryAround(res, 20, 'model cooldown');
    assert.equal(calls().length, 1);
    assert.equal((await send(FLASH)).status, 200, '模型级冷却不应影响其他模型');
    assert.equal(calls().length, 2);

    await request('POST', '/api/admin/accounts/alpha/cooldown', KEYS.all.token, { duration_sec: 60 });
    res = await send(QWEN);
    assert.equal(res.status, 503);
    assertRetryAround(res, 60, '账号级与模型级叠加取较晚截止时间', 3);

    await request('POST', '/api/admin/debug/time', KEYS.all.token, { advance_sec: 55 });
    res = await send(QWEN);
    assert.equal(res.status, 503);
    const remaining = Number(res.headers.get('retry-after'));
    assert.ok(remaining >= 1 && remaining <= 8, `剩余冷却应在数秒内，实际 ${remaining}`);

    await request('POST', '/api/admin/debug/time', KEYS.all.token, { advance_sec: 6 });
    assert.equal((await send(QWEN)).status, 200);
  });
}

async function testTwoAccountsScope() {
  await withCluster({
    accounts: [
      { id: 'alpha', models: [QWEN] },
      { id: 'beta', models: [QWEN] },
      { id: 'gamma', models: [QWEN] },
    ],
    keys: [KEYS.all, KEYS.ab, KEYS.none],
  }, async ({ mock, request, calls }) => {
    mock.setHandler(CHAT, (req, res, body) => reply(res, body.model));
    for (const [id, sec] of [['alpha', 60], ['beta', 40], ['gamma', 5]]) {
      assert.equal((await request('POST', `/api/admin/accounts/${id}/cooldown`, KEYS.all.token, { duration_sec: sec })).status, 200);
    }
    const req = token => request('POST', CHAT, token, routeBody(CHAT, QWEN, { stream: false }));
    let res = await req(KEYS.ab.token);
    assert.equal(res.status, 503);
    assert.equal(res.json.error.code, 'all_accounts_cooling_down');
    assertRetryAround(res, 40, '取授权账号中最早恢复时间，忽略无权账号的 5 秒', 3);
    assert.doesNotMatch(res.text, /gamma/);
    assert.equal(calls().length, 0);

    res = await req(KEYS.none.token);
    assert.equal(res.status, 403, '无账号权限保持既有拒绝且不暴露冷却信息');
    assert.equal(res.json.error.code, 'no_accounts_permitted');
    assert.equal(res.headers.get('retry-after'), null);
    assert.doesNotMatch(res.text, /冷却/);

    res = await request('POST', CHAT, KEYS.all.token, routeBody(CHAT, 'no-such-model', { stream: false }));
    assert.equal(res.status, 404, '未知模型保持原语义');
    assert.equal(res.headers.get('retry-after'), null);

    await request('POST', '/api/admin/debug/time', KEYS.all.token, { advance_sec: 40 });
    res = await req(KEYS.ab.token);
    assert.equal(res.status, 200);
    assert.equal(calls().length, 1);
    assert.equal(calls()[0].headers.authorization, 'Bearer sk-test-beta');
  });
}

async function testAllBusy() {
  await withCluster({
    accounts: [{ id: 'alpha', models: [QWEN] }, { id: 'beta', models: [QWEN] }],
    keys: [KEYS.all],
    env: { MAX_CONCURRENCY_PER_ACCOUNT: '1' },
  }, async ({ mock, request }) => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let held = 0;
    mock.setHandler(CHAT, async (req, res, body) => {
      if (body.messages[0].content === 'hold') {
        held += 1;
        await gate;
      }
      reply(res, body.model);
    });
    const post = content => request('POST', CHAT, KEYS.all.token, {
      model: QWEN, stream: false, messages: [{ role: 'user', content }],
    });
    const first = post('hold');
    const second = post('hold');
    try {
      const deadline = Date.now() + 5000;
      while (held < 2) {
        assert.ok(Date.now() < deadline, '两笔挂起请求未在预期时间内到达上游');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const busy = await post('third');
      assert.equal(busy.status, 503);
      assert.equal(busy.json.error.code, 'all_accounts_busy');
      assert.equal(busy.headers.get('retry-after'), null);
    } finally {
      release();
    }
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200);
  });
}

(async () => {
  await testRouterBoundaries();
  console.log('✓ 路由边界：冷却叠加/最早恢复/权限与暂停/禁用/全忙分类');
  await testSingleAccountCooldown();
  console.log('✓ 单账号冷却：三协议与流式 503、Retry-After、日志与账本增量、到期恢复');
  await testModelCooldownAndOverlap();
  console.log('✓ 模型级冷却：其他模型不受影响、叠加取较晚者、剩余秒数向上取整');
  await testTwoAccountsScope();
  console.log('✓ 多账号与权限：不同冷却取最早、无权更早账号不参与、未知模型/无权限保持 404');
  await testAllBusy();
  console.log('✓ 全忙回归：all_accounts_busy 无 Retry-After');
})().catch(err => { console.error(err); process.exitCode = 1; });
