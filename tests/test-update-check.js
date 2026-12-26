'use strict';
/**
 * 回归测试：公开仓更新检查（工单 01）。
 *
 * 真实网关进程 + 本地模拟 GitHub Releases 服务（不访问真实 GitHub、不触发真实镜像/容器操作）：
 *   - GET /api/update/status、POST /api/update/check 的管理权限、方法与 no-store；
 *   - 正式版筛选（忽略 draft / prerelease / 非法 tag）与语义化版本比较；
 *   - ETag 条件请求与 304 复用上次结果；
 *   - 手动检查 30 秒节流（测试用 UPDATE_CHECK_MIN_INTERVAL_MS 缩短）与并发不重复请求；
 *   - 失败（HTTP 错误 / 限流 / 非法响应 / 超限 / 超时）只在状态里记录并保留上次成功结果；
 *   - 更新说明超长按 16 KiB 有界截断；状态文件原子落盘、损坏可启动、重启后保留；
 *   - 启动后首次 + 周期自动检查；关闭开关立即停自动检查，手动检查仍可用。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const API_KEY = 'sk-update-check-client';
const ADMIN_PASS = 'TestUpdateCheckPass123!';
const REPO = 'TestOwner/TestRepo';
const DELAY = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs = 6000, label = 'condition') {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await DELAY(25);
  }
  throw new Error(`等待超时：${label}${lastErr ? '（' + lastErr.message + '）' : ''}`);
}

function request(base, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(new URL(urlPath, base), {
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
      timeout: 10000,
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, json, raw });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function startMockReleases() {
  const state = {
    mode: 'releases',
    releases: [],
    etag: '"etag-1"',
    statusCode: 200,
    raw: '',
    releaseDelayMs: 0,
    requests: [],
    openResponses: new Set(),
  };
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    state.requests.push({ url: req.url, headers: req.headers });
    if (state.mode === 'hang') {
      state.openResponses.add(res);
      res.on('close', () => state.openResponses.delete(res));
      return;
    }
    if (state.mode === 'status') {
      res.writeHead(state.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'simulated upstream error' }));
      return;
    }
    if (state.mode === 'raw') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(state.raw);
      return;
    }
    if (state.mode === 'big') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[' + ' '.repeat(1024 * 1024 + 4096) + ']');
      return;
    }
    const respondReleases = () => {
      if (res.destroyed || res.writableEnded) return;
      if (state.etag && req.headers['if-none-match'] === state.etag) {
        res.writeHead(304, { ETag: state.etag });
        res.end();
        return;
      }
      const headers = { 'Content-Type': 'application/json' };
      if (state.etag) headers.ETag = state.etag;
      res.writeHead(200, headers);
      res.end(JSON.stringify(state.releases));
    };
    if (state.releaseDelayMs > 0) {
      const timer = setTimeout(() => {
        state.openResponses.delete(res);
        respondReleases();
      }, state.releaseDelayMs);
      state.openResponses.add(res);
      res.on('close', () => { clearTimeout(timer); state.openResponses.delete(res); });
      return;
    }
    respondReleases();
  });
  return {
    state,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      this.base = `http://127.0.0.1:${server.address().port}`;
      return this.base;
    },
    async stop() {
      for (const res of state.openResponses) { try { res.destroy(); } catch (_) {} }
      try { server.closeAllConnections(); } catch (_) {}
      await new Promise((resolve) => server.close(resolve));
    },
    setReleases(releases, etag = state.etag) {
      state.mode = 'releases';
      state.releases = releases;
      state.etag = etag;
    },
  };
}

function baseEnv(extra = {}) {
  // 剔除宿主机可能污染版本口径（GATEWAY_VERSION）与容器名判定（CONTAINER_NAME）的环境变量
  const { GATEWAY_VERSION: _hostGv, CONTAINER_NAME: _hostCn, ...hostEnv } = process.env;
  return {
    ...hostEnv,
    GATEWAY_VERSION: '1.3.0',
    BIND: '127.0.0.1',
    QUIET: '1',
    LOG_LEVEL: 'error',
    REQUEST_LOG_ARCHIVE: '0',
    UPSTREAM: 'direct',
    UPDATE_SOURCE_REPO: REPO,
    // 测试不访问真实 GitHub：源码包下载也指向必然立即失败的本机地址
    UPDATE_SOURCE_DOWNLOAD_BASE: 'http://127.0.0.1:1',
    UPDATE_DOWNLOAD_TIMEOUT_MS: '500',
    UPDATE_CHECK_STARTUP_DELAY_MS: '3600000',
    UPDATE_CHECK_INTERVAL_MS: '3600000',
    UPDATE_CHECK_MIN_INTERVAL_MS: '100',
    UPDATE_CHECK_TIMEOUT_MS: '2000',
    ...extra,
  };
}

async function startGateway(dataDir, envExtra = {}) {
  const port = await freePort();
  let logs = '';
  const child = cp.fork(path.join(ROOT, 'src', 'api-bridge.js'), [], {
    env: baseEnv({
      GATEWAY_DATA_DIR: dataDir,
      STATE_PATH: path.join(dataDir, 'usage-state.json'),
      AGENTIX_STATE_DIR: path.join(dataDir, 'missing-state'),
      PORT: String(port),
      ...envExtra,
    }),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) break;
    try {
      if ((await request(base, 'GET', '/healthz')).status === 200) { ready = true; break; }
    } catch (_) {}
    await DELAY(100);
  }
  if (!ready) {
    try { child.kill('SIGKILL'); } catch (_) {}
    throw new Error(`网关未能启动：\n${logs.slice(-2000)}`);
  }
  return {
    base, child, logs: () => logs,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 3000).unref();
    }),
  };
}

function readState(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'));
}

async function testManualCheckContractAndFailures() {
  console.log('[Test 1] 接口契约 / 正式版筛选 / ETag 304 / 节流 / 失败保留 / 持久化 / 重启...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-check-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = startMockReleases();
  let gw;
  try {
    const baseUrl = await mock.start();
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      ADMIN_PASSWORD: ADMIN_PASS,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_MIN_INTERVAL_MS: '120',
    });

    // ---- 权限与缓存头 ----
    const anonStatus = await request(gw.base, 'GET', '/api/update/status');
    assert([401, 403].includes(anonStatus.status), `未授权读取更新状态应被拒绝，实际 ${anonStatus.status}`);
    const anonCheck = await request(gw.base, 'POST', '/api/update/check');
    assert([401, 403].includes(anonCheck.status), `未授权触发检查应被拒绝，实际 ${anonCheck.status}`);

    const invHeaders = { Authorization: `Bearer ${API_KEY}` };
    const invStatus = await request(gw.base, 'GET', '/api/update/status', null, invHeaders);
    assert.strictEqual(invStatus.status, 403, `仅调用凭据（已启用管理口令）读取更新状态应 403，实际 ${invStatus.status}`);
    const invCheck = await request(gw.base, 'POST', '/api/update/check', null, invHeaders);
    assert.strictEqual(invCheck.status, 403, `仅调用凭据触发检查应 403，实际 ${invCheck.status}`);

    const login = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    assert.strictEqual(login.status, 200, login.raw);
    const adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };

    // ---- 初始状态 ----
    const initial = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(initial.status, 200, initial.raw);
    assert.strictEqual(initial.headers['cache-control'], 'no-store', '状态响应必须 no-store');
    assert.strictEqual(initial.json.currentVersion, '1.3.0');
    assert.strictEqual(initial.json.updateCheckEnabled, true);
    assert.strictEqual(initial.json.relation, 'unchecked');
    assert.strictEqual(initial.json.latestVersion, null);
    assert.strictEqual(initial.json.updateAvailable, false);
    assert.strictEqual(initial.json.checkedAt, null);
    assert.strictEqual(initial.json.checkError, null);
    assert.strictEqual(mock.state.requests.length, 0, 'GET 状态不得触发外部检查');

    // ---- 方法限制 ----
    const badMethod = await request(gw.base, 'POST', '/api/update/status', {}, adminHeaders);
    assert.strictEqual(badMethod.status, 405, '状态接口只接受 GET');
    const badCheckMethod = await request(gw.base, 'GET', '/api/update/check', null, adminHeaders);
    assert.strictEqual(badCheckMethod.status, 405, '检查接口只接受 POST');

    // ---- 正式版筛选 + 版本比较：忽略 draft / prerelease / 非 v 语义化 tag，取最大正式版 ----
    const notes = '本次更新：\n- 修复 **检查** 问题\n- 说明中的 <img src=x onerror=alert(1)> 必须按纯文本展示';
    mock.setReleases([
      { tag_name: 'v1.4.0', draft: true, body: 'draft 不应被选中' },
      { tag_name: 'v1.9.0', prerelease: true, body: 'prerelease 不应被选中' },
      { tag_name: 'v1.10.0-rc.1', body: 'rc 不应被选中' },
      { tag_name: 'release-2.0.0', body: '非法 tag 不应被选中' },
      { tag_name: 'v1.2.1', body: '旧版本', html_url: 'https://github.com/TestOwner/TestRepo/releases/tag/v1.2.1' },
      {
        tag_name: 'v1.3.1', body: notes,
        html_url: 'https://github.com/TestOwner/TestRepo/releases/tag/v1.3.1',
        published_at: '2026-12-19T10:00:00Z',
      },
      { tag_name: 'v1.3.0', body: '同版本' },
    ], '"etag-a"');

    const first = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(first.status, 200, first.raw);
    assert.strictEqual(first.headers['cache-control'], 'no-store');
    assert.strictEqual(first.json.latestVersion, '1.3.1', '应按语义版本取最大的正式版');
    assert.strictEqual(first.json.latestTag, 'v1.3.1');
    assert.strictEqual(first.json.updateAvailable, true);
    assert.strictEqual(first.json.relation, 'update_available');
    assert.strictEqual(first.json.releaseNotes, notes);
    assert.strictEqual(first.json.releaseUrl, 'https://github.com/TestOwner/TestRepo/releases/tag/v1.3.1');
    assert.strictEqual(first.json.publishedAt, '2026-12-19T10:00:00.000Z');
    assert.strictEqual(first.json.checkError, null);
    assert.strictEqual(first.json.checking, false, 'POST 响应里的 checking 必须为 false（不得残留进行中）');
    assert.ok(first.json.checkedAt && first.json.lastSuccessAt, '应记录检查时间');
    assert.strictEqual(first.json.checkedAt, first.json.lastSuccessAt);

    assert.strictEqual(mock.state.requests.length, 1, '一次手动检查应只发一次请求');
    const r1 = mock.state.requests[0];
    assert.strictEqual(r1.url, `/repos/${REPO}/releases`, '只请求公开 Releases 列表接口');
    assert.strictEqual(r1.headers.authorization, undefined, '检查请求不得携带凭据');
    assert.strictEqual(r1.headers.cookie, undefined, '检查请求不得携带 Cookie');
    assert.strictEqual(r1.headers['user-agent'], 'aiwork-gateway-update',
      '检查请求只使用静态 User-Agent，不得携带本机版本或机器信息');
    assert.ok(!r1.headers['user-agent'].includes('1.3.0'), 'User-Agent 不得包含当前版本号');
    assert(/application\/vnd\.github\+json/.test(r1.headers.accept || ''), '应使用 GitHub JSON Accept 头');
    assert.strictEqual(r1.headers['if-none-match'], undefined, '首次检查不带 If-None-Match');

    const disk = readState(dataDir);
    assert.strictEqual(disk.latestVersion, '1.3.1');
    assert.strictEqual(disk.etag, '"etag-a"');
    assert.strictEqual(disk.releaseNotes, notes);
    assert.strictEqual(disk.checkError, null);

    // 更新控制台轮询不进入请求日志（只记录 /v1/*）
    const logs = await request(gw.base, 'GET', '/api/logs', null, adminHeaders);
    assert.strictEqual(logs.status, 200, logs.raw);
    assert.strictEqual(logs.json.entries.length, 0, '更新状态轮询不应写入代理请求日志');

    // ---- 30 秒节流：窗口内复用上次结果，不再请求外部 ----
    const throttled = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(throttled.status, 200, throttled.raw);
    assert.strictEqual(throttled.json.latestVersion, '1.3.1');
    assert.strictEqual(mock.state.requests.length, 1, '节流窗口内再次手动检查不得访问更新源');

    // ---- ETag 条件请求与 304 复用上次结果 ----
    await DELAY(160);
    mock.setReleases([], '"etag-a"'); // releases 内容无关：带 If-None-Match 时只回 304
    const after304 = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(after304.status, 200, after304.raw);
    assert.strictEqual(mock.state.requests.length, 2);
    assert.strictEqual(mock.state.requests[1].headers['if-none-match'], '"etag-a"', '第二次检查应带 ETag 条件头');
    assert.strictEqual(after304.json.latestVersion, '1.3.1', '304 应沿用缓存结果');
    assert.strictEqual(after304.json.releaseNotes, notes);
    assert.strictEqual(after304.json.relation, 'update_available');
    assert.strictEqual(after304.json.checkError, null);
    assert.ok(Date.parse(after304.json.checkedAt) >= Date.parse(first.json.checkedAt));

    // ---- 相等 / 本地更高 / 无正式版 ----
    await DELAY(160);
    mock.setReleases([{ tag_name: 'v1.3.0', body: 'same' }], '"etag-b"');
    const upToDate = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(upToDate.json.relation, 'up_to_date');
    assert.strictEqual(upToDate.json.latestVersion, '1.3.0');
    assert.strictEqual(upToDate.json.updateAvailable, false);

    await DELAY(160);
    mock.setReleases([{ tag_name: 'v1.2.1', body: 'older' }], '"etag-c"');
    const currentNewer = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(currentNewer.json.relation, 'current_newer', '本地版本更高时应显示当前版本较新');
    assert.strictEqual(currentNewer.json.latestVersion, '1.2.1');
    assert.strictEqual(currentNewer.json.updateAvailable, false, '不得提示降级');

    await DELAY(160);
    mock.setReleases([
      { tag_name: 'v1.5.0', draft: true, body: 'x' },
      { tag_name: 'v1.6.0', prerelease: true, body: 'x' },
      { tag_name: 'v1.7.0-beta', body: 'x' },
      { tag_name: 'bad-tag', body: 'x' },
    ], '"etag-d"');
    const noRelease = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(noRelease.json.relation, 'no_release');
    assert.strictEqual(noRelease.json.latestVersion, null);
    assert.strictEqual(noRelease.json.updateAvailable, false);
    assert.strictEqual(noRelease.json.releaseNotes, null);

    // ---- 更新说明超长时有界截断 ----
    await DELAY(160);
    const hugeBody = '开头' + 'A'.repeat(20000) + '尾巴';
    mock.setReleases([{ tag_name: 'v1.3.1', body: hugeBody }], '"etag-e"');
    const huge = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(huge.json.latestVersion, '1.3.1');
    assert.ok(Buffer.byteLength(huge.json.releaseNotes, 'utf8') <= 16 * 1024,
      '更新说明应按 16 KiB 上限截断');
    assert.ok(huge.json.releaseNotes.startsWith('开头'), '截断应保留开头内容');
    assert.ok(huge.json.releaseNotes.endsWith('（已截断）'), '截断应带可读标记');
    assert.ok(!huge.json.releaseNotes.includes('尾巴'), '超长尾部不应保留');
    assert.ok(Buffer.byteLength(readState(dataDir).releaseNotes, 'utf8') <= 16 * 1024,
      '落盘的状态文件也同样有界');

    // ---- 失败只在状态里记录原因并保留上次成功结果 ----
    const lastSuccessStatus = huge.json;
    await DELAY(160);
    mock.state.mode = 'status';
    mock.state.statusCode = 500;
    const httpFail = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(httpFail.status, 200, `检查失败仍应返回 200 状态：${httpFail.raw}`);
    assert.strictEqual(httpFail.json.checkError.code, 'http_error');
    assert.ok(httpFail.json.checkError.message.includes('HTTP 500'), httpFail.json.checkError.message);
    assert.ok(httpFail.json.checkError.at, '失败应记录时间');
    assert.strictEqual(httpFail.json.latestVersion, '1.3.1', '失败不得清掉上次成功版本');
    assert.strictEqual(httpFail.json.updateAvailable, true);
    assert.strictEqual(httpFail.json.releaseNotes, lastSuccessStatus.releaseNotes, '失败不得清掉上次成功说明');
    assert.strictEqual(httpFail.json.lastSuccessAt, lastSuccessStatus.lastSuccessAt, '上次成功时间不变');
    assert.notStrictEqual(httpFail.json.checkedAt, lastSuccessStatus.checkedAt, '上次检查时间应更新为失败时间');
    assert.ok(readState(dataDir).checkError, '失败原因应持久化');

    await DELAY(160);
    mock.state.mode = 'status';
    mock.state.statusCode = 403;
    const rateLimited = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(rateLimited.json.checkError.code, 'rate_limited');
    assert.ok(rateLimited.json.checkError.message.includes('403'), rateLimited.json.checkError.message);
    assert.strictEqual(rateLimited.json.latestVersion, '1.3.1', '限流失败后仍保留上次成功结果');

    await DELAY(160);
    mock.setReleases([{ tag_name: 'v1.3.2', body: '修复若干问题' }], '"etag-f"');
    const recovered = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(recovered.json.checkError, null, '成功检查后应清除错误');
    assert.strictEqual(recovered.json.latestVersion, '1.3.2');
    assert.strictEqual(recovered.json.relation, 'update_available');
    assert.strictEqual(recovered.json.releaseNotes, '修复若干问题');

    // ---- 重启后保留上次结果（GET 不触发检查） ----
    const beforeRestart = recovered.json;
    const reqCountBefore = mock.state.requests.length;
    await gw.stop();
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      ADMIN_PASSWORD: ADMIN_PASS,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_MIN_INTERVAL_MS: '120',
    });
    const login2 = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    const admin2 = { Cookie: login2.headers['set-cookie'][0].split(';')[0] };
    const afterRestart = await request(gw.base, 'GET', '/api/update/status', null, admin2);
    assert.strictEqual(afterRestart.status, 200, afterRestart.raw);
    assert.strictEqual(afterRestart.json.latestVersion, '1.3.2');
    assert.strictEqual(afterRestart.json.releaseNotes, '修复若干问题');
    assert.strictEqual(afterRestart.json.relation, 'update_available');
    assert.strictEqual(afterRestart.json.checkedAt, beforeRestart.checkedAt);
    assert.strictEqual(afterRestart.json.lastSuccessAt, beforeRestart.lastSuccessAt);
    assert.strictEqual(mock.state.requests.length, reqCountBefore, 'GET 状态在重启后也不得触发检查');
    console.log('  ✓ 权限/方法/正式版筛选/ETag 304/节流/截断/失败保留/重启持久化');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testFailureBranches() {
  console.log('[Test 2] 异常响应：非法 JSON / 非数组 / 超过 1 MiB / 超时...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-fail-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = startMockReleases();
  let gw;
  try {
    const baseUrl = await mock.start();
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
      UPDATE_CHECK_TIMEOUT_MS: '500',
    });
    const headers = { Authorization: `Bearer ${API_KEY}` };

    mock.state.mode = 'raw';
    mock.state.raw = '{not valid json';
    const badJson = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(badJson.status, 200, badJson.raw);
    assert.strictEqual(badJson.json.checkError.code, 'invalid_response');
    assert.ok(badJson.json.checkError.message.includes('JSON'), badJson.json.checkError.message);
    assert.strictEqual(badJson.json.latestVersion, null);

    mock.state.mode = 'raw';
    mock.state.raw = JSON.stringify({ message: 'not an array' });
    const notArray = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(notArray.json.checkError.code, 'invalid_response');
    assert.strictEqual(notArray.json.latestVersion, null);

    mock.state.mode = 'big';
    const tooBig = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(tooBig.json.checkError.code, 'response_too_large', JSON.stringify(tooBig.json.checkError));
    assert.ok(tooBig.json.checkError.message.includes('1 MiB'), tooBig.json.checkError.message);

    mock.state.mode = 'hang';
    const t0 = Date.now();
    const timedOut = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    const elapsed = Date.now() - t0;
    assert.strictEqual(timedOut.status, 200, timedOut.raw);
    assert.strictEqual(timedOut.json.checkError.code, 'timeout', JSON.stringify(timedOut.json.checkError));
    assert.ok(timedOut.json.checkError.message.includes('超时'), timedOut.json.checkError.message);
    assert.ok(elapsed >= 350 && elapsed < 3000, `超时应在配置时长附近触发（实际 ${elapsed}ms）`);
    assert.ok(readState(dataDir).checkError, '超时失败应写入状态文件');
    console.log('  ✓ 非法 JSON / 非数组 / 超过 1 MiB / 超时均记录可读原因且不崩溃');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testScheduleAndToggle() {
  console.log('[Test 3] 损坏状态可启动 / 启动后首次+周期自动检查 / 开关即时开关自动检查 / 手动仍可用...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-sched-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'update-state.json'), '{"etag": broken', 'utf8');
  const mock = startMockReleases();
  let gw;
  try {
    const baseUrl = await mock.start();
    mock.setReleases([{ tag_name: 'v1.3.1', body: '周期检查发现的新版本' }], '"sched-etag"');
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_STARTUP_DELAY_MS: '100',
      UPDATE_CHECK_INTERVAL_MS: '250',
      UPDATE_CHECK_MIN_INTERVAL_MS: '20',
      UPDATE_CHECK_TIMEOUT_MS: '1000',
    });
    const headers = { Authorization: `Bearer ${API_KEY}` };

    // 损坏的状态文件不应阻塞启动；状态接口按自身读取结果返回 200
    const status = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(status.status, 200, status.raw);

    // 启动后首次自动检查
    await waitFor(() => mock.state.requests.length >= 1, 4000, '启动后首次自动检查');
    const got = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      return r.json && r.json.latestVersion === '1.3.1' ? r.json : null;
    }, 3000, '自动检查结果写入状态');
    assert.strictEqual(got.updateCheckEnabled, true);
    assert.strictEqual(got.updateAvailable, true);
    const healed = readState(dataDir);
    assert.strictEqual(healed.latestVersion, '1.3.1', '损坏状态文件应被下一次保存原子替换');

    // 周期自动检查（间隔缩短为 250ms）
    await waitFor(() => mock.state.requests.length >= 2, 3000, '周期自动检查');
    const seenFirst = mock.state.requests[0];
    const seenSecond = mock.state.requests[1];
    assert.strictEqual(seenSecond.headers['if-none-match'], '"sched-etag"', '周期检查应复用 ETag 条件请求');

    // 关闭开关：立即停止自动检查（不再访问更新源），状态与手动入口保留
    const off = await request(gw.base, 'PUT', '/api/settings', { update_check_enabled: false }, headers);
    assert.strictEqual(off.status, 200, off.raw);
    assert.strictEqual(off.json.settings.update_check_enabled, false);
    await DELAY(100); // 给可能已在途的那一次自动检查收尾
    const countAfterOff = mock.state.requests.length;
    await DELAY(750); // > 2 个自动检查周期
    assert.strictEqual(mock.state.requests.length, countAfterOff,
      '关闭自动检查后不得再发起定时检查请求');
    const statusOff = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(statusOff.json.updateCheckEnabled, false);
    assert.strictEqual(statusOff.json.updateAvailable, true, '关闭开关不得抹掉已发现的新版本状态');

    // 关闭自动检查后，手动检查仍可用
    const manual = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(manual.status, 200, manual.raw);
    assert.strictEqual(mock.state.requests.length, countAfterOff + 1, '手动检查应始终可用');
    assert.strictEqual(manual.json.latestVersion, '1.3.1');
    assert.strictEqual(manual.json.checkError, null, '304 复用上次结果应视为成功');

    // 重新打开开关：自动检查恢复调度
    const on = await request(gw.base, 'PUT', '/api/settings', { update_check_enabled: true }, headers);
    assert.strictEqual(on.status, 200, on.raw);
    const countBeforeOn = mock.state.requests.length;
    await waitFor(() => mock.state.requests.length > countBeforeOn, 3000, '重新打开开关后恢复自动检查');
    assert.ok(seenFirst.url.includes(`/repos/${REPO}/releases`));
    console.log('  ✓ 损坏状态恢复 / 首次+周期自动检查 / 关闭立即静默 / 手动仍可用 / 重新打开恢复');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testCheckingStatus() {
  console.log('[Test 4] 检查中状态：自动/手动检查进行中 status.checking=true，结束后恢复 false，不静默...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-checking-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = startMockReleases();
  let gw;
  try {
    const baseUrl = await mock.start();
    mock.setReleases([{ tag_name: 'v1.3.1', body: '检查中状态测试' }], '"checking-etag"');
    mock.state.releaseDelayMs = 450;
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: 'http://127.0.0.1:1',
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_STARTUP_DELAY_MS: '80',
      UPDATE_CHECK_INTERVAL_MS: '3600000',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
      UPDATE_CHECK_TIMEOUT_MS: '3000',
    });
    const headers = { Authorization: `Bearer ${API_KEY}` };

    // 启动后的自动检查：检查进行中（响应被延迟）应暴露 checking=true
    const autoChecking = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      return r.status === 200 && r.json && r.json.checking === true ? r : null;
    }, 3000, '自动检查进行中 checking=true');
    assert.strictEqual(autoChecking.headers['cache-control'], 'no-store');
    const autoDone = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      return r.json && r.json.latestVersion === '1.3.1' && r.json.checking === false ? r.json : null;
    }, 4000, '自动检查完成后 checking=false');
    assert.strictEqual(autoDone.checkError, null);

    // 手动检查：进行中同样应暴露 checking=true，完成后恢复 false
    mock.state.releaseDelayMs = 450;
    const pending = request(gw.base, 'POST', '/api/update/check', {}, headers);
    const manualChecking = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      return r.status === 200 && r.json && r.json.checking === true ? r.json : null;
    }, 2000, '手动检查进行中 checking=true');
    assert.strictEqual(manualChecking.checking, true);
    const manualDone = await pending;
    assert.strictEqual(manualDone.status, 200, manualDone.raw);
    assert.strictEqual(manualDone.json.latestVersion, '1.3.1');
    const afterManual = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(afterManual.json.checking, false, '检查完成后不得一直显示检查中');
    console.log('  ✓ 自动/手动检查期间 checking=true，完成后 false 且保留结果');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testConcurrentCheckSingleFlight() {
  console.log('[Test 5] POST /api/update/check 并发单飞：上游仅 1 次请求，所有响应 checking=false 且为最终快照...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-check-sf-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = startMockReleases();
  let gw;
  try {
    const baseUrl = await mock.start();
    mock.setReleases([{ tag_name: 'v1.3.1', body: '并发单飞说明' }], '"sf-etag"');
    mock.state.releaseDelayMs = 450;
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
      UPDATE_CHECK_TIMEOUT_MS: '3000',
    });
    const headers = { Authorization: `Bearer ${API_KEY}` };

    const [r1, r2, r3] = await Promise.all([
      request(gw.base, 'POST', '/api/update/check', {}, headers),
      request(gw.base, 'POST', '/api/update/check', {}, headers),
      request(gw.base, 'POST', '/api/update/check', {}, headers),
    ]);
    for (const r of [r1, r2, r3]) {
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(r.json.ok, true);
      assert.strictEqual(r.json.checking, false, `并发检查响应 checking 应为 false：${r.raw}`);
      assert.strictEqual(r.json.latestVersion, '1.3.1');
      assert.strictEqual(r.json.updateAvailable, true);
      assert.strictEqual(r.json.checkError, null);
      assert.ok(r.json.checkedAt, '应携带完成后的检查时间');
    }
    assert.strictEqual(mock.state.requests.length, 1, '并发手动检查应共享同一在途请求，上游只请求一次');
    assert.strictEqual(mock.state.requests[0].headers.authorization, undefined);
    assert.strictEqual(r1.json.checkedAt, r2.json.checkedAt, '并发响应应得到同一份最终快照');
    assert.strictEqual(r2.json.checkedAt, r3.json.checkedAt);

    const after = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(after.json.checking, false);
    assert.strictEqual(after.json.latestVersion, '1.3.1');
    console.log('  ✓ 三路并发仅 1 次上游请求且响应 checking=false');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function checkDefaults() {
  console.log('[Test 0] 更新检查默认参数符合 ADR-0027...');
  const update = require('../src/update-service');
  assert.strictEqual(update.DEFAULT_API_BASE, 'https://api.github.com');
  assert.strictEqual(update.DEFAULT_REPO, 'PrefixGoat/AiWork2API');
  assert.strictEqual(update.DEFAULT_INTERVAL_MS, 6 * 60 * 60 * 1000, '默认每 6 小时检查一次');
  assert.strictEqual(update.DEFAULT_MIN_INTERVAL_MS, 30 * 1000, '手动检查默认 30 秒节流');
  assert.strictEqual(update.DEFAULT_TIMEOUT_MS, 15 * 1000, '单次检查默认 15 秒超时');
  assert.strictEqual(update.MAX_RESPONSE_BYTES, 1024 * 1024, '响应默认上限 1 MiB');
  assert.strictEqual(update.MAX_RELEASE_NOTES_BYTES, 16 * 1024, '更新说明默认截断 16 KiB');
  console.log('  ✓ 默认 API/仓库/6h/30s/15s/1MiB/16KiB');
}

async function testVersionEtagLengthLimits() {
  console.log('[Test 6] 版本/tag/ETag 长度上限：超长远端 tag 不被采纳，状态读取与持久化丢弃超限字段...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-len-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = startMockReleases();
  let gw;
  try {
    const baseUrl = await mock.start();
    const startOpts = {
      UPDATE_SOURCE_API_BASE: baseUrl,
      ADMIN_PASSWORD: ADMIN_PASS,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
    };
    gw = await startGateway(dataDir, startOpts);
    const login = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };

    mock.setReleases([
      { tag_name: `v1.${'9'.repeat(40)}.0`, body: '超长数字段' },
      { tag_name: `v1.3.${'1'.repeat(40)}`, body: '超长数字段 2' },
      { tag_name: `v1.3.1${'0'.repeat(80)}`, body: '超长 tag' },
    ], `"etag-${'x'.repeat(400)}"`);
    const rejected = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(rejected.status, 200, rejected.raw);
    assert.strictEqual(rejected.json.latestVersion, null, '超长 tag 不得被采纳为最新版本');
    assert.strictEqual(rejected.json.latestTag, null);
    assert.strictEqual(rejected.json.updateAvailable, false);
    let disk = readState(dataDir);
    assert.strictEqual(disk.latestVersion, null);
    assert.strictEqual(disk.latestTag, null);
    assert.strictEqual(disk.etag, null, '超长 ETag 不得写入状态');
    assert.strictEqual(mock.state.requests[0].headers['if-none-match'], undefined);

    mock.setReleases([{ tag_name: 'v1.3.1', body: '正常说明' }], `"valid-${'y'.repeat(400)}"`);
    const accepted = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(accepted.json.latestVersion, '1.3.1');
    assert.strictEqual(accepted.json.latestTag, 'v1.3.1');
    disk = readState(dataDir);
    assert.strictEqual(disk.etag, null, '超长 ETag 不得持久化');
    assert.strictEqual(mock.state.requests[1].headers['if-none-match'], undefined);
    assert.ok(Buffer.byteLength(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8')) < 4096);

    await gw.stop();
    const badVersion = `1.${'9'.repeat(80)}.0`;
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dataDir, 'update-state.json'), JSON.stringify({
      schemaVersion: 1,
      currentVersion: '1.3.0',
      etag: 'e'.repeat(400),
      checkedAt: now,
      lastSuccessAt: now,
      latestVersion: badVersion,
      latestTag: `v${'9'.repeat(120)}.0.0`,
      releaseNotes: '超长版本占位',
      releaseUrl: 'https://example.com/releases',
      publishedAt: now,
      staged: { version: badVersion, tag: `v${badVersion}`, sha256: '0'.repeat(64), bytes: 123, preparedAt: now },
      download: { status: 'idle', version: badVersion, startedAt: null, finishedAt: null },
      pendingRequest: { id: 'req-bad-version-0001', action: 'apply', targetVersion: badVersion, requestedAt: now },
      whatsNew: { version: badVersion, notes: '不应展示', appliedAt: now },
    }), 'utf8');
    gw = await startGateway(dataDir, startOpts);
    const login2 = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    const headers2 = { Cookie: login2.headers['set-cookie'][0].split(';')[0] };
    const healed = await request(gw.base, 'GET', '/api/update/status', null, headers2);
    assert.strictEqual(healed.status, 200, healed.raw);
    assert.strictEqual(healed.json.latestVersion, null, '超长 latestVersion 读取时应丢弃');
    assert.strictEqual(healed.json.latestTag, null);
    assert.strictEqual(healed.json.staged, null);
    assert.strictEqual(healed.json.whatsNew, null);
    assert.strictEqual(healed.json.currentVersion, '1.3.0');

    mock.setReleases([{ tag_name: 'v1.3.2', body: '清洗后的说明' }], '"etag-ok"');
    const after = await request(gw.base, 'POST', '/api/update/check', {}, headers2);
    assert.strictEqual(after.json.latestVersion, '1.3.2');
    const diskText = fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8');
    const cleaned = JSON.parse(diskText);
    assert.strictEqual(cleaned.latestVersion, '1.3.2');
    assert.strictEqual(cleaned.latestTag, 'v1.3.2');
    assert.strictEqual(cleaned.etag, '"etag-ok"');
    assert.ok(Buffer.byteLength(diskText) < 4096, '清洗后状态文件保持有界');
    console.log('  ✓ 超长版本/tag/ETag 拒绝或丢弃，状态读取与落盘均有界');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  checkDefaults();
  await testManualCheckContractAndFailures();
  await testFailureBranches();
  await testScheduleAndToggle();
  await testCheckingStatus();
  await testConcurrentCheckSingleFlight();
  await testVersionEtagLengthLimits();
  console.log('✓ [All Passed] 公开仓更新检查：权限/比较/ETag/节流/失败分支/调度/持久化/检查中');
}

main().catch((err) => {
  console.error('测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
