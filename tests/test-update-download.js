'use strict';
/**
 * 回归测试：源码包自动/手动准备、校验、清理与状态（工单 02）。
 *
 * 真实网关进程 + 本地模拟 GitHub Releases 与源码包下载服务（不访问真实 GitHub）：
 *   - 自动检查开启时发现可更新版本自动下载并校验，记录版本 / SHA-256 / 大小 / 时间；
 *   - 手动 POST /api/update/download 的权限、目标版本校验、无更新/并发分支；
 *   - 源码包校验失败（版本不一致、缺构建文件、损坏、路径穿越/符号链接、超限、超时）可读报错、
 *     保留上次检查结果并可重试；
 *   - 只保留最新一份已准备源码包，新版本替换旧包；准备过程不重启/修改运行中网关；
 *   - 状态原子持久化、损坏恢复与重启保留；状态接口 no-store 且不含凭据。
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const API_KEY = 'sk-update-download-client';
const ADMIN_PASS = 'TestUpdateDownloadPass123!';
const REPO = 'TestOwner/TestRepo';
const DELAY = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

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

function request(base, method, urlPath, body = null, headers = {}, rawBody = null) {
  return new Promise((resolve, reject) => {
    const payload = rawBody != null
      ? rawBody
      : (body == null ? null : JSON.stringify(body));
    const req = http.request(new URL(urlPath, base), {
      method,
      headers: {
        ...(payload != null ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        } : {}),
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
    if (payload != null) req.write(payload);
    req.end();
  });
}

// ---- 最小 ustar 归档生成（测试侧独立实现，不依赖被测解析器）----

function tarHeader(name, size, type, linkname = '') {
  const header = Buffer.alloc(512, 0);
  const put = (text, offset, max) => {
    const b = Buffer.from(text, 'utf8');
    b.copy(header, offset, 0, Math.min(b.length, max));
  };
  const octal = (n, width) => n.toString(8).padStart(width - 1, '0') + '\0';
  put(name, 0, 100);
  put(octal(type === '5' ? 0o755 : 0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(0, 12), 136, 12);
  // 校验和字段先填 8 个空格，再对整个块求和
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  put(linkname, 157, 100);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  put('test', 265, 32);
  put('test', 297, 32);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function makeTar(entries) {
  const parts = [];
  for (const ent of entries) {
    const type = ent.type || '0';
    const content = type === '0' ? Buffer.from(ent.content == null ? '' : ent.content, 'utf8') : Buffer.alloc(0);
    parts.push(tarHeader(ent.name, content.length, type, ent.linkname || ''));
    if (content.length > 0) {
      parts.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

function makeArchive(entries) {
  return zlib.gzipSync(makeTar(entries));
}

function defaultEntries(version, root = `AiWork2API-${version}`) {
  return [
    { name: `${root}/package.json`, content: JSON.stringify({ name: 'aiwork-gateway', version }, null, 2) },
    { name: `${root}/Dockerfile`, content: 'FROM node:22\nCOPY package.json /app/package.json\n' },
    { name: `${root}/src/api-bridge.js`, content: "'use strict';\n// fixture bridge\n" },
    { name: `${root}/scripts/check-syntax.js`, content: "'use strict';\n// fixture script\n" },
  ];
}

// ---- 本地模拟更新源：Releases 列表 + 源码包下载（含重定向）----

function createMockSource() {
  const state = {
    releases: [],
    etag: '"mock-releases-1"',
    checkFailStatus: 200,
    archives: new Map(),
    archiveRequests: [],
    codeloadRequests: [],
    allRequests: [],
    openResponses: new Set(),
    timers: new Set(),
  };

  function serveArchive(tag, res, allowRedirect) {
    const entry = state.archives.get(tag);
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'archive not found' }));
      return;
    }
    if (allowRedirect && entry.redirect) {
      res.writeHead(302, { Location: `/codeload/${tag}.tar.gz` });
      res.end();
      return;
    }
    const respond = () => {
      if (res.destroyed || res.writableEnded) return;
      if (entry.status && entry.status !== 200) {
        res.writeHead(entry.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'simulated archive failure' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(entry.body.length),
      });
      res.end(entry.body);
    };
    if (entry.hold) {
      // 事件门控：由测试显式放行，避免依赖固定毫秒延迟造成的慢机假失败
      const proceed = () => { if (!res.destroyed && !res.writableEnded) respond(); };
      entry.hold.then(proceed, proceed);
      return;
    }
    if (entry.delayMs > 0) {
      const timer = setTimeout(() => {
        state.timers.delete(timer);
        respond();
      }, entry.delayMs);
      state.timers.add(timer);
      res.on('close', () => {
        clearTimeout(timer);
        state.timers.delete(timer);
      });
      return;
    }
    respond();
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    state.openResponses.add(res);
    res.on('close', () => state.openResponses.delete(res));
    const url = String(req.url || '').split('?')[0];
    state.allRequests.push({ path: url, headers: req.headers });

    if (url === `/repos/${REPO}/releases`) {
      if (state.checkFailStatus !== 200) {
        res.writeHead(state.checkFailStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'simulated check failure' }));
        return;
      }
      if (state.etag && req.headers['if-none-match'] === state.etag) {
        res.writeHead(304, { ETag: state.etag });
        res.end();
        return;
      }
      const body = Buffer.from(JSON.stringify(state.releases), 'utf8');
      const headers = { 'Content-Type': 'application/json', 'Content-Length': String(body.length) };
      if (state.etag) headers.ETag = state.etag;
      res.writeHead(200, headers);
      res.end(body);
      return;
    }

    const archiveMatch = new RegExp(`^/${REPO}/archive/refs/tags/([^/]+)\\.tar\\.gz$`).exec(url);
    if (archiveMatch) {
      state.archiveRequests.push({ path: url, headers: req.headers });
      serveArchive(archiveMatch[1], res, true);
      return;
    }
    const codeloadMatch = /^\/codeload\/([^/]+)\.tar\.gz$/.exec(url);
    if (codeloadMatch) {
      state.codeloadRequests.push({ path: url, headers: req.headers });
      serveArchive(codeloadMatch[1], res, false);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  });

  return {
    state,
    setReleases(version, notes) {
      state.etag = `"etag-${version}-${Date.now()}-${Math.random().toString(16).slice(2)}"`;
      state.releases = version ? [{
        tag_name: `v${version}`,
        draft: false,
        prerelease: false,
        body: notes || '',
        html_url: `https://github.com/${REPO}/releases/tag/v${version}`,
        published_at: '2026-12-20T08:00:00Z',
      }] : [];
    },
    setArchive(tag, body, opts = {}) {
      state.archives.set(tag, {
        body: Buffer.isBuffer(body) ? body : Buffer.from(body),
        ...opts,
      });
    },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      this.base = `http://127.0.0.1:${server.address().port}`;
      return this.base;
    },
    async stop() {
      for (const timer of state.timers) clearTimeout(timer);
      state.timers.clear();
      for (const res of state.openResponses) { try { res.destroy(); } catch (_) {} }
      try { server.closeAllConnections(); } catch (_) {}
      await new Promise((resolve) => server.close(resolve));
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
    UPDATE_SOURCE_DOWNLOAD_BASE: 'http://127.0.0.1:1',
    UPDATE_CHECK_STARTUP_DELAY_MS: '3600000',
    UPDATE_CHECK_INTERVAL_MS: '3600000',
    UPDATE_CHECK_MIN_INTERVAL_MS: '100',
    UPDATE_CHECK_TIMEOUT_MS: '2000',
    UPDATE_DOWNLOAD_TIMEOUT_MS: '3000',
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

/** 写入新鲜执行器心跳（用于需要在线执行器的应用/回退场景；下载准备不依赖它）。 */
function writeExecutorHeartbeat(dataDir, extra = {}) {
  const target = path.join(dataDir, 'update-executor.json');
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify({
    schemaVersion: 1,
    heartbeatAt: new Date().toISOString(),
    pid: process.pid,
    containerName: 'aiwork',
    operation: null,
    currentVersion: null,
    currentImage: null,
    currentImageId: null,
    previousVersion: null,
    previousImage: null,
    previousImageId: null,
    whatsNew: null,
    handledRequestIds: [],
    ...extra,
  }, null, 2), 'utf8');
  for (let i = 0; i < 40; i += 1) {
    try { fs.renameSync(tmp, target); return; } catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err && err.code) || i === 39) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function updatesDir(dataDir) {
  return path.join(dataDir, 'updates');
}

function stagedPath(dataDir) {
  return path.join(updatesDir(dataDir), 'staged-source.tar.gz');
}

function listUpdatesDir(dataDir) {
  try {
    return fs.readdirSync(updatesDir(dataDir)).sort();
  } catch (_) {
    return [];
  }
}

function checkDefaults() {
  console.log('[Test 0] 源码包准备默认参数符合 ADR-0027 安全边界...');
  const update = require('../src/update-service');
  assert.strictEqual(update.DEFAULT_DOWNLOAD_BASE, 'https://github.com');
  assert.strictEqual(update.STAGED_FILENAME, 'staged-source.tar.gz');
  assert.strictEqual(update.UPDATES_DIRNAME, 'updates');
  assert.ok(update.DEFAULT_MAX_ARCHIVE_BYTES >= 1024 * 1024, '下载包大小上限不应过小');
  assert.ok(update.DEFAULT_MAX_UNPACKED_BYTES >= update.DEFAULT_MAX_ARCHIVE_BYTES, '解压上限不应小于下载上限');
  assert.ok(update.DEFAULT_DOWNLOAD_TIMEOUT_MS >= 1000, '下载应有明确超时');
  console.log('  ✓ 下载源 / 目录与文件名 / 大小上限 / 超时');
}

async function testAutoDownloadAndPersistence() {
  console.log('[Test 1] 自动检查开启 → 自动下载校验 / 元数据 / 重定向 / 持久化重启...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-auto-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = createMockSource();
  let gw;
  try {
    const baseUrl = await mock.start();
    const archive = makeArchive(defaultEntries('1.3.1'));
    const notes = '自动准备的新版本说明\n- 修复 <b>HTML</b> 展示问题';
    mock.setReleases('1.3.1', notes);
    mock.setArchive('v1.3.1', archive, { redirect: true });

    const headers = { Authorization: `Bearer ${API_KEY}` };
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_STARTUP_DELAY_MS: '80',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
    });

    // 启动后自动检查发现 v1.3.1，随后自动下载并校验源码包
    let status;
    try {
      status = await waitFor(async () => {
        const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
        const j = r.json;
        return j && j.staged && j.staged.version === '1.3.1' ? j : null;
      }, 6000, '自动检查后自动下载准备');
    } catch (err) {
      const dbg = await request(gw.base, 'GET', '/api/update/status', null, headers).catch(() => null);
      throw new Error(`${err.message}\nstatus=${dbg && dbg.raw}\nlogs=${gw.logs().slice(-1500)}`);
    }

    assert.strictEqual(status.currentVersion, '1.3.0');
    assert.strictEqual(status.latestVersion, '1.3.1');
    assert.strictEqual(status.updateAvailable, true);
    assert.strictEqual(status.relation, 'update_available');
    assert.strictEqual(status.releaseNotes, notes, '自动下载不得改动更新说明');
    assert.strictEqual(status.checkError, null);
    assert.strictEqual(status.download.status, 'idle', '准备完成后不应停留在下载中或失败');
    assert.strictEqual(status.download.error, null);
    assert.strictEqual(status.staged.version, '1.3.1');
    assert.strictEqual(status.staged.tag, 'v1.3.1');
    assert.strictEqual(status.staged.sha256, sha256(archive), '应记录源码包 SHA-256');
    assert.strictEqual(status.staged.bytes, archive.length, '应记录源码包大小');
    assert.ok(Number.isFinite(Date.parse(status.staged.preparedAt)), '应记录准备时间');

    // 下载请求只访问本地模拟源、不带任何凭据/Cookie，并跟随重定向
    assert.strictEqual(mock.state.archiveRequests.length, 1, '自动准备应只下载一次源码包');
    const dlReq = mock.state.archiveRequests[0];
    assert.strictEqual(dlReq.path, `/${REPO}/archive/refs/tags/v1.3.1.tar.gz`);
    assert.strictEqual(dlReq.headers.authorization, undefined, '下载请求不得携带凭据');
    assert.strictEqual(dlReq.headers.cookie, undefined, '下载请求不得携带 Cookie');
    assert.strictEqual(dlReq.headers['user-agent'], 'aiwork-gateway-update',
      '下载请求只使用静态 User-Agent，不得携带本机版本或机器信息');
    assert.ok(!dlReq.headers['user-agent'].includes('1.3.0'), 'User-Agent 不得包含当前版本号');
    assert.strictEqual(mock.state.codeloadRequests.length, 1, '应跟随 302 重定向到源码包地址');
    assert.strictEqual(mock.state.codeloadRequests[0].headers.authorization, undefined);
    assert.strictEqual(mock.state.codeloadRequests[0].headers['user-agent'], 'aiwork-gateway-update',
      '跟随重定向下载源码包时也必须保持静态 User-Agent');

    // 数据卷只保存最新一份已准备源码包，内容与校验值一致
    assert.ok(fs.existsSync(stagedPath(dataDir)), '已准备源码包应落在数据卷 updates 目录');
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), archive);
    assert.deepStrictEqual(listUpdatesDir(dataDir), ['staged-source.tar.gz'], '不应残留临时文件');

    const disk = readState(dataDir);
    assert.strictEqual(disk.staged.version, '1.3.1');
    assert.strictEqual(disk.staged.sha256, sha256(archive));
    assert.strictEqual(disk.staged.bytes, archive.length);
    assert.ok(!JSON.stringify(disk).includes(API_KEY), '状态文件不得包含调用凭据');

    // GET 状态：no-store，不触发新的检查或下载，不泄露凭据
    const before = { archive: mock.state.archiveRequests.length, all: mock.state.allRequests.length };
    const again = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(again.status, 200, again.raw);
    assert.strictEqual(again.headers['cache-control'], 'no-store');
    assert.strictEqual(again.json.staged.version, '1.3.1');
    assert.strictEqual(mock.state.archiveRequests.length, before.archive);
    assert.strictEqual(mock.state.allRequests.length, before.all, 'GET 状态不得访问更新源');
    assert.ok(!again.raw.includes(API_KEY), '状态响应不得包含调用凭据');

    // 重启后保留已准备状态，不重复下载
    await gw.stop();
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_STARTUP_DELAY_MS: '3600000',
      UPDATE_CHECK_INTERVAL_MS: '3600000',
    });
    const afterRestart = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(afterRestart.status, 200, afterRestart.raw);
    assert.strictEqual(afterRestart.json.staged.version, '1.3.1');
    assert.strictEqual(afterRestart.json.staged.sha256, sha256(archive));
    assert.strictEqual(afterRestart.json.updateAvailable, true);
    assert.strictEqual(afterRestart.json.releaseNotes, notes);
    assert.strictEqual(mock.state.archiveRequests.length, 1, '重启后不得重新下载已准备源码包');
    console.log('  ✓ 自动下载校验 / 元数据与落盘 / 重定向 / 重启保留');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testManualDownloadPermissionsAndIdempotence() {
  console.log('[Test 2] 手动 POST /api/update/download：权限 / 目标校验 / 幂等 / 无更新分支...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-manual-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = createMockSource();
  let gw;
  try {
    const baseUrl = await mock.start();
    const archive = makeArchive(defaultEntries('1.3.1'));
    mock.setReleases('1.3.1', '手动下载的更新说明');
    mock.setArchive('v1.3.1', archive);

    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      ADMIN_PASSWORD: ADMIN_PASS,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_CHECK_STARTUP_DELAY_MS: '50',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
    });

    // 自动检查关闭：启动后不访问更新源
    await DELAY(250);
    assert.strictEqual(mock.state.allRequests.length, 0, '关闭自动检查启动后不得请求更新源');

    // 鉴权：未授权、仅调用凭据（已启用管理口令）都不能下载
    const anonDl = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' });
    assert([401, 403].includes(anonDl.status), `未授权下载应被拒绝，实际 ${anonDl.status}`);
    const invDl = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, { Authorization: `Bearer ${API_KEY}` });
    assert.strictEqual(invDl.status, 403, `仅调用凭据触发下载应 403，实际 ${invDl.status}`);
    const invGet = await request(gw.base, 'GET', '/api/update/download', null, { Authorization: `Bearer ${API_KEY}` });
    assert.strictEqual(invGet.status, 403, `仅调用凭据读取下载接口应 403，实际 ${invGet.status}`);

    const login = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    assert.strictEqual(login.status, 200, login.raw);
    const adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };

    const wrongMethod = await request(gw.base, 'GET', '/api/update/download', null, adminHeaders);
    assert.strictEqual(wrongMethod.status, 405, '下载接口只接受 POST');

    // 尚无更新时可读拒绝
    const noUpdateYet = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, adminHeaders);
    assert.strictEqual(noUpdateYet.status, 409, noUpdateYet.raw);
    assert.strictEqual(noUpdateYet.json.ok, false);
    assert.strictEqual(noUpdateYet.json.error.code, 'no_update_available');

    // 手动检查发现新版本；开关关闭时不自动下载
    const checked = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(checked.status, 200, checked.raw);
    assert.strictEqual(checked.json.updateAvailable, true);
    assert.strictEqual(checked.json.latestVersion, '1.3.1');
    assert.strictEqual(checked.json.staged, null);
    await DELAY(150);
    assert.strictEqual(mock.state.archiveRequests.length, 0, '关闭自动检查时手动检查不得自动下载');

    // 目标必须为当前可更新版本，且请求体必须是合法 JSON
    const badTargets = [];
    for (const badBody of [{}, { version: '1.3.0' }, { version: 'v1.3.1' }, { version: '9.9.9' }, { version: 131 }]) {
      const bad = await request(gw.base, 'POST', '/api/update/download', badBody, adminHeaders);
      badTargets.push(bad);
    }

    // 非法目标 / 非法 JSON 均 400 且不触发下载（此时执行器未启用/离线）
    for (let i = 0; i < badTargets.length; i += 1) {
      const bad = badTargets[i];
      assert.strictEqual(bad.status, 400, `非法目标应 400：index ${i} -> ${bad.status} ${bad.raw}`);
      assert.strictEqual(bad.json.ok, false);
      assert.strictEqual(bad.json.error.code, 'invalid_target_version');
      assert.ok(bad.json.error.message, '应返回可读原因');
    }
    const badJson = await request(gw.base, 'POST', '/api/update/download', null, adminHeaders, '{not json');
    assert.strictEqual(badJson.status, 400, badJson.raw);
    assert.strictEqual(mock.state.archiveRequests.length, 0, '校验拒绝不应触发下载请求');

    // 执行器未启用/离线时手动下载仍可用：下载准备只操作数据卷，不依赖执行器在线
    const offlineDl = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, adminHeaders);
    assert.strictEqual(offlineDl.status, 200, `执行器离线时手动下载仍应成功：${offlineDl.raw}`);
    assert.strictEqual(offlineDl.headers['cache-control'], 'no-store');
    assert.strictEqual(offlineDl.json.ok, true);
    assert.strictEqual(offlineDl.json.executor.online, false, '此时执行器应仍为离线');
    assert.strictEqual(offlineDl.json.staged.version, '1.3.1');
    assert.strictEqual(offlineDl.json.staged.sha256, sha256(archive));
    assert.strictEqual(offlineDl.json.download.status, 'idle');
    assert.strictEqual(offlineDl.json.download.error, null);
    assert.strictEqual(mock.state.archiveRequests.length, 1, '离线下载应正常访问下载源一次');
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), archive);

    // 执行器离线只降级应用/回退：即使更新包已准备，apply 仍返回 409 executor_unavailable
    const offlineApply = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(offlineApply.status, 409, offlineApply.raw);
    assert.strictEqual(offlineApply.json.ok, false);
    assert.strictEqual(offlineApply.json.error.code, 'executor_unavailable');
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'update-request.json')), false, '离线应用不得写请求文件');

    // 执行器在线后再次手动下载同一版本：已准备按幂等成功处理（新增一个在线心跳也不改变）
    writeExecutorHeartbeat(dataDir);
    const dl = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, adminHeaders);
    assert.strictEqual(dl.status, 200, dl.raw);
    assert.strictEqual(dl.headers['cache-control'], 'no-store');
    assert.strictEqual(dl.json.ok, true);
    assert.strictEqual(dl.json.staged.version, '1.3.1');
    assert.strictEqual(dl.json.staged.sha256, sha256(archive));
    assert.strictEqual(dl.json.download.status, 'idle');
    assert.strictEqual(dl.json.download.error, null);
    assert.strictEqual(mock.state.archiveRequests.length, 1, '已准备版本不应重复下载');
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), archive);

    const status = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(status.headers['cache-control'], 'no-store');
    assert.strictEqual(status.json.staged.version, '1.3.1');
    assert.strictEqual(status.json.releaseNotes, '手动下载的更新说明');

    // 已准备同一版本：重复下载按幂等成功处理，不重复请求更新源
    const again = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, adminHeaders);
    assert.strictEqual(again.status, 200, again.raw);
    assert.strictEqual(again.json.staged.sha256, sha256(archive));
    assert.strictEqual(mock.state.archiveRequests.length, 1, '已准备版本不应重复下载');

    // 远端不再是可更新版本：旧包被清理，下载请求返回无更新
    mock.setReleases('1.3.0', 'same as current');
    const upToDate = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(upToDate.json.relation, 'up_to_date');
    assert.strictEqual(upToDate.json.updateAvailable, false);
    assert.strictEqual(upToDate.json.staged, null, '不再可更新时应清掉旧已准备元数据');
    assert.strictEqual(fs.existsSync(stagedPath(dataDir)), false, '旧版本源码包应被清理');
    const noUpdate = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.0' }, adminHeaders);
    assert.strictEqual(noUpdate.status, 409, noUpdate.raw);
    assert.strictEqual(noUpdate.json.error.code, 'no_update_available');
    assert.strictEqual(mock.state.archiveRequests.length, 1);
    console.log('  ✓ 权限拒绝 / 方法限制 / 目标校验 / 手动下载幂等 / 无更新与旧包清理');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testValidationFailuresAndRetry() {
  console.log('[Test 3] 校验失败可读原因 / 保留检查结果 / 重试 / 新版本替换旧包...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-validate-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = createMockSource();
  let gw;
  try {
    const baseUrl = await mock.start();
    mock.setReleases('1.3.2', 'v1.3.2 更新说明');
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_CHECK_STARTUP_DELAY_MS: '50',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
      UPDATE_DOWNLOAD_TIMEOUT_MS: '450',
    });
    writeExecutorHeartbeat(dataDir);
    const headers = { Authorization: `Bearer ${API_KEY}` };

    const checked = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(checked.status, 200, checked.raw);
    assert.strictEqual(checked.json.latestVersion, '1.3.2');
    const baseline = {
      checkedAt: checked.json.checkedAt,
      lastSuccessAt: checked.json.lastSuccessAt,
      releaseNotes: checked.json.releaseNotes,
      latestVersion: checked.json.latestVersion,
    };

    const expectCheckPreserved = async (label) => {
      const st = await request(gw.base, 'GET', '/api/update/status', null, headers);
      assert.strictEqual(st.status, 200, st.raw);
      assert.strictEqual(st.json.latestVersion, baseline.latestVersion, `${label} 不得清掉最新版本`);
      assert.strictEqual(st.json.releaseNotes, baseline.releaseNotes, `${label} 不得清掉更新说明`);
      assert.strictEqual(st.json.updateAvailable, true, `${label} 不得清掉可更新状态`);
      assert.strictEqual(st.json.relation, 'update_available');
      assert.strictEqual(st.json.checkError, null, `${label} 不得伪造检查失败`);
      assert.strictEqual(st.json.lastSuccessAt, baseline.lastSuccessAt);
      return st.json;
    };

    const expectFailed = async (result, statusCode, code, msgPattern, label) => {
      assert.strictEqual(result.status, statusCode, `${label}: 期望 HTTP ${statusCode}，实际 ${result.status} ${result.raw}`);
      assert.strictEqual(result.json.ok, false, `${label}: 失败响应应 ok:false`);
      assert.strictEqual(result.json.error.code, code, `${label}: 错误码不符 ${result.raw}`);
      assert.ok(msgPattern.test(result.json.error.message), `${label}: 原因应可读 (${result.json.error.message})`);
      const st = await expectCheckPreserved(label);
      assert.strictEqual(st.staged, null, `${label}: 校验失败不得进入待应用状态`);
      assert.strictEqual(st.download.status, 'failed', `${label}: 失败状态应可重试`);
      assert.strictEqual(st.download.error.code, code);
      assert.strictEqual(st.download.version, baseline.latestVersion);
      assert.ok(st.download.error.message, `${label}: 状态里也应保留原因`);
      assert.strictEqual(fs.existsSync(stagedPath(dataDir)), false, `${label}: 不应落盘源码包`);
      assert.deepStrictEqual(listUpdatesDir(dataDir), [], `${label}: 临时文件应清理干净`);
    };

    // a. 包内 package.json 版本与目标 tag 不一致
    mock.setArchive('v1.3.2', makeArchive(defaultEntries('9.9.9')));
    const mismatch = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.2' }, headers);
    await expectFailed(mismatch, 422, 'version_mismatch', /9\.9\.9.*1\.3\.2|1\.3\.2.*9\.9\.9/, '版本不一致');

    // 重试成功：清除失败记录并落盘
    const good132 = makeArchive(defaultEntries('1.3.2'));
    mock.setArchive('v1.3.2', good132);
    const retry = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.2' }, headers);
    assert.strictEqual(retry.status, 200, retry.raw);
    assert.strictEqual(retry.json.staged.version, '1.3.2');
    assert.strictEqual(retry.json.staged.sha256, sha256(good132));
    assert.strictEqual(retry.json.staged.bytes, good132.length);
    assert.strictEqual(retry.json.download.status, 'idle');
    assert.strictEqual(retry.json.download.error, null);
    assert.deepStrictEqual(listUpdatesDir(dataDir), ['staged-source.tar.gz']);
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), good132);

    // 新版本发布：替换旧包，旧包被清理
    mock.setReleases('1.3.3', 'v1.3.3 更新说明');
    const checked2 = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(checked2.json.latestVersion, '1.3.3');
    assert.strictEqual(checked2.json.releaseNotes, 'v1.3.3 更新说明');
    assert.strictEqual(checked2.json.staged, null, '新版本发现后旧版本不应继续显示为已准备');
    assert.deepStrictEqual(listUpdatesDir(dataDir), [], '旧版本源码包应被清理');
    baseline.checkedAt = checked2.json.checkedAt;
    baseline.lastSuccessAt = checked2.json.lastSuccessAt;
    baseline.releaseNotes = checked2.json.releaseNotes;
    baseline.latestVersion = checked2.json.latestVersion;

    // b. 缺少 scripts 目录
    mock.setArchive('v1.3.3', makeArchive(defaultEntries('1.3.3').filter((e) => !e.name.includes('/scripts/'))));
    await expectFailed(
      await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers),
      422, 'incomplete_archive', /scripts/, '缺少 scripts 目录');

    // c. 缺少 Dockerfile
    mock.setArchive('v1.3.3', makeArchive(defaultEntries('1.3.3').filter((e) => !e.name.endsWith('/Dockerfile'))));
    await expectFailed(
      await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers),
      422, 'incomplete_archive', /Dockerfile/, '缺少 Dockerfile');

    // d. 包损坏（不是 gzip/tar）
    mock.setArchive('v1.3.3', Buffer.from('this is definitely not a gzip archive'));
    await expectFailed(
      await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers),
      422, 'archive_invalid', /归档|压缩/, '损坏源码包');

    // e. 路径穿越
    mock.setArchive('v1.3.3', makeArchive([
      ...defaultEntries('1.3.3'),
      { name: 'AiWork2API-1.3.3/../evil.txt', content: 'oops' },
    ]));
    await expectFailed(
      await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers),
      422, 'unsafe_archive', /\.\.|不安全|路径/, '路径穿越');
    assert.strictEqual(fs.existsSync(path.join(dir, 'evil.txt')), false, '不得向目录外写文件');
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'evil.txt')), false);

    // e2. Windows 尾随空格/点别名穿越（下载链路同样拒绝且不落盘）
    mock.setArchive('v1.3.3', makeArchive([
      ...defaultEntries('1.3.3'),
      { name: 'AiWork2API-1.3.3/.. /.. /evil.txt', content: 'oops' },
    ]));
    await expectFailed(
      await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers),
      422, 'unsafe_archive', /不安全|路径|空格|别名/, 'Windows 路径别名');
    assert.deepStrictEqual(listUpdatesDir(dataDir), [], '拒绝后不应残留下载文件');

    // f. 符号链接
    mock.setArchive('v1.3.3', makeArchive([
      ...defaultEntries('1.3.3'),
      { name: 'AiWork2API-1.3.3/src/link', type: '2', linkname: '/etc/passwd' },
    ]));
    await expectFailed(
      await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers),
      422, 'unsafe_archive', /链接|符号|不安全/, '符号链接');

    // g. 更新源返回 HTTP 错误
    mock.setArchive('v1.3.3', Buffer.from('ignored'), { status: 500 });
    await expectFailed(
      await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers),
      502, 'http_error', /HTTP 500/, 'HTTP 500');

    // h. 下载超时
    const good133 = makeArchive(defaultEntries('1.3.3'));
    mock.setArchive('v1.3.3', good133, { delayMs: 1200 });
    const t0 = Date.now();
    const timedOut = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers);
    const elapsed = Date.now() - t0;
    await expectFailed(timedOut, 504, 'download_timeout', /超时/, '下载超时');
    assert.ok(elapsed >= 300 && elapsed < 2500, `超时应按配置触发（实际 ${elapsed}ms）`);

    // 失败后仍可重试并成功
    mock.setArchive('v1.3.3', good133);
    const final = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.3' }, headers);
    assert.strictEqual(final.status, 200, final.raw);
    assert.strictEqual(final.json.staged.version, '1.3.3');
    assert.strictEqual(final.json.staged.sha256, sha256(good133));
    assert.strictEqual(final.json.staged.bytes, good133.length);
    assert.strictEqual(final.json.download.status, 'idle');
    assert.strictEqual(final.json.download.error, null);
    assert.ok(Number.isFinite(Date.parse(final.json.staged.preparedAt)));
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), good133);
    assert.deepStrictEqual(listUpdatesDir(dataDir), ['staged-source.tar.gz'], '只保留最新一份源码包');

    const disk = readState(dataDir);
    assert.strictEqual(disk.staged.version, '1.3.3');
    assert.strictEqual(disk.staged.sha256, sha256(good133));
    assert.strictEqual(disk.latestVersion, '1.3.3');
    assert.strictEqual(disk.releaseNotes, 'v1.3.3 更新说明');
    console.log('  ✓ 版本不符 / 缺文件 / 损坏 / 路径穿越 / 符号链接 / HTTP 错误 / 超时 / 重试与旧包清理');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testConcurrencyAndAutoReplacement() {
  console.log('[Test 4] 并发下载 409 / 自动替换旧包 / 运行中网关不被改动...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-conc-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = createMockSource();
  let gw;
  try {
    const baseUrl = await mock.start();
    const archive131 = makeArchive(defaultEntries('1.3.1'));
    const archive132 = makeArchive(defaultEntries('1.3.2'));
    mock.setReleases('1.3.1', 'v1.3.1 说明');
    mock.setArchive('v1.3.1', archive131, { delayMs: 350 });
    mock.setArchive('v1.3.2', archive132);

    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_CHECK_STARTUP_DELAY_MS: '40',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
    });
    writeExecutorHeartbeat(dataDir);
    const headers = { Authorization: `Bearer ${API_KEY}` };
    const checked = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(checked.json.latestVersion, '1.3.1');

    // 第一个下载在途时，状态显示下载中；第二个并发请求返回 409 且只下载一次
    const firstPromise = request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, headers);
    await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      return r.json && r.json.download && r.json.download.status === 'downloading'
        ? r.json : null;
    }, 3000, '状态显示下载中');
    const during = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(during.json.download.version, '1.3.1');
    assert.strictEqual(during.json.staged, null);
    assert.strictEqual(during.json.download.startedAt != null, true);

    const conflict = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, headers);
    assert.strictEqual(conflict.status, 409, conflict.raw);
    assert.strictEqual(conflict.json.ok, false);
    assert.strictEqual(conflict.json.error.code, 'download_in_progress');
    assert.ok(conflict.json.error.message, '应返回可读的并发提示');
    assert.strictEqual(conflict.json.status.download.status, 'downloading');
    assert.strictEqual(mock.state.archiveRequests.length, 1, '并发请求不得发起第二次下载');

    const first = await firstPromise;
    assert.strictEqual(first.status, 200, first.raw);
    assert.strictEqual(first.json.staged.version, '1.3.1');
    assert.deepStrictEqual(listUpdatesDir(dataDir), ['staged-source.tar.gz']);

    // 打开自动检查开关：自动发现 v1.3.2 并下载替换旧包；运行中网关进程不被改动
    const pidBefore = gw.child.pid;
    mock.setReleases('1.3.2', 'v1.3.2 说明');
    const enabled = await request(gw.base, 'PUT', '/api/settings', { update_check_enabled: true }, headers);
    assert.strictEqual(enabled.status, 200, enabled.raw);
    const replaced = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      const j = r.json;
      return j && j.staged && j.staged.version === '1.3.2' ? j : null;
    }, 6000, '自动检查后替换为新版本源码包');
    assert.strictEqual(replaced.latestVersion, '1.3.2');
    assert.strictEqual(replaced.releaseNotes, 'v1.3.2 说明');
    assert.strictEqual(replaced.staged.sha256, sha256(archive132));
    assert.strictEqual(replaced.staged.bytes, archive132.length);
    assert.strictEqual(replaced.download.status, 'idle');
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), archive132);
    assert.deepStrictEqual(listUpdatesDir(dataDir), ['staged-source.tar.gz'], '旧包应被新包替换且无残留');
    assert.strictEqual(mock.state.archiveRequests.length, 2);
    assert.strictEqual(gw.child.pid, pidBefore, '准备源码包不得重启或替换运行中的网关进程');
    const health = await request(gw.base, 'GET', '/healthz');
    assert.strictEqual(health.status, 200, '准备源码包后运行中网关仍正常服务');
    console.log('  ✓ 下载中状态 / 并发 409 / 自动替换旧包 / 进程未重启');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testLimitsAndCorruptStateRecovery() {
  console.log('[Test 5] 下载/解压大小上限 / 损坏状态恢复 / 中断下载可重试...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-limits-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // 损坏的状态文件不应阻塞启动，也不应让接口崩溃
  fs.writeFileSync(path.join(dataDir, 'update-state.json'), '{"etag": broken', 'utf8');
  const mock = createMockSource();
  let gw;
  try {
    const baseUrl = await mock.start();
    mock.setReleases('1.3.4', 'v1.3.4 说明');
    const valid = makeArchive(defaultEntries('1.3.4'));
    assert.ok(valid.length < 8192, '测试用合法源码包应小于下载上限');
    mock.setArchive('v1.3.4', valid);

    const envCommon = {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_CHECK_STARTUP_DELAY_MS: '50',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
      UPDATE_DOWNLOAD_MAX_BYTES: '8192',
      UPDATE_ARCHIVE_MAX_UNPACKED_BYTES: '10240',
      UPDATE_DOWNLOAD_TIMEOUT_MS: '2500',
    };
    gw = await startGateway(dataDir, envCommon);
    writeExecutorHeartbeat(dataDir);
    const headers = { Authorization: `Bearer ${API_KEY}` };

    const initial = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(initial.status, 200, initial.raw);
    assert.strictEqual(initial.json.relation, 'unchecked', '损坏状态按尚未检查处理');
    assert.strictEqual(initial.json.staged, null);
    assert.strictEqual(initial.json.download.status, 'idle');

    const checked = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(checked.status, 200, checked.raw);
    assert.strictEqual(checked.json.latestVersion, '1.3.4');
    assert.doesNotThrow(() => readState(dataDir), '下一次保存应原子替换损坏的状态文件');
    assert.strictEqual(readState(dataDir).latestVersion, '1.3.4', '损坏文件应被下一次保存原子替换');

    // 下载大小超限（服务端返回 9000 字节 > 8192）
    mock.setArchive('v1.3.4', Buffer.alloc(9000, 0x41));
    const tooBig = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.4' }, headers);
    assert.strictEqual(tooBig.status, 422, tooBig.raw);
    assert.strictEqual(tooBig.json.error.code, 'archive_too_large');
    assert.ok(/上限/.test(tooBig.json.error.message), tooBig.json.error.message);
    assert.strictEqual(tooBig.json.status.staged, null);
    assert.strictEqual(tooBig.json.status.download.status, 'failed');
    assert.strictEqual(tooBig.json.status.latestVersion, '1.3.4');
    assert.deepStrictEqual(listUpdatesDir(dataDir), [], '超限下载应清理临时文件');

    // 解压后大小超限（压缩包很小但解压超过 10240 字节）
    const bomb = makeArchive([
      ...defaultEntries('1.3.4'),
      { name: 'AiWork2API-1.3.4/src/blob.js', content: 'A'.repeat(20000) },
    ]);
    assert.ok(bomb.length < 8192, '测试用解压超限包含下载大小应在上限内');
    mock.setArchive('v1.3.4', bomb);
    const unpackedTooBig = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.4' }, headers);
    assert.strictEqual(unpackedTooBig.status, 422, unpackedTooBig.raw);
    assert.strictEqual(unpackedTooBig.json.error.code, 'archive_too_large');
    assert.ok(/解压|上限/.test(unpackedTooBig.json.error.message), unpackedTooBig.json.error.message);
    assert.strictEqual(unpackedTooBig.json.status.staged, null);
    assert.deepStrictEqual(listUpdatesDir(dataDir), [], '解压超限应清理临时文件');

    // 正常重试成功
    mock.setArchive('v1.3.4', valid);
    const ok = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.4' }, headers);
    assert.strictEqual(ok.status, 200, ok.raw);
    assert.strictEqual(ok.json.staged.version, '1.3.4');
    assert.strictEqual(ok.json.staged.sha256, sha256(valid));
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), valid);
    assert.deepStrictEqual(listUpdatesDir(dataDir), ['staged-source.tar.gz']);

    // 模拟上次进程在下载中崩溃：重启后状态降级为失败可重试，不永久卡在下载中
    const stateNow = readState(dataDir);
    const crashed = {
      ...stateNow,
      staged: null,
      download: {
        status: 'downloading',
        version: '1.3.4',
        error: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    };
    const tmpState = path.join(dataDir, 'update-state.json.tmp-test');
    fs.writeFileSync(tmpState, JSON.stringify(crashed, null, 2), 'utf8');
    fs.renameSync(tmpState, path.join(dataDir, 'update-state.json'));
    await gw.stop();
    gw = await startGateway(dataDir, envCommon);
    writeExecutorHeartbeat(dataDir);
    const recovered = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(recovered.status, 200, recovered.raw);
    assert.strictEqual(recovered.json.latestVersion, '1.3.4');
    assert.strictEqual(recovered.json.updateAvailable, true);
    assert.strictEqual(recovered.json.staged, null);
    assert.strictEqual(recovered.json.download.status, 'failed', '中断的下载不得永远显示下载中');
    assert.ok(recovered.json.download.error && /中断/.test(recovered.json.download.error.message),
      `应说明下载被中断：${JSON.stringify(recovered.json.download)}`);
    assert.strictEqual(recovered.json.download.error.code, 'interrupted');
    const retried = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.4' }, headers);
    assert.strictEqual(retried.status, 200, retried.raw);
    assert.strictEqual(retried.json.staged.version, '1.3.4');
    assert.strictEqual(retried.json.download.status, 'idle');
    console.log('  ✓ 下载/解压上限 / 损坏状态恢复 / 崩溃恢复不卡下载中且可重试');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testAutoDownloadFailureNoStormAndManualRetry() {
  console.log('[Test 6] 自动下载校验失败：状态记录失败原因、同版本不自动重复风暴、手动重试成功...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-autofail-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = createMockSource();
  let gw;
  try {
    const baseUrl = await mock.start();
    mock.setReleases('1.3.5', 'v1.3.5 自动准备失败说明');
    // 自动下载到版本不符的包：校验失败，不得标记为已准备
    mock.setArchive('v1.3.5', makeArchive(defaultEntries('9.9.9')));
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_STARTUP_DELAY_MS: '50',
      UPDATE_CHECK_INTERVAL_MS: '3600000',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
    });
    const headers = { Authorization: `Bearer ${API_KEY}` };

    const failedStatus = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      const j = r.json;
      return j && j.latestVersion === '1.3.5' && j.download && j.download.status === 'failed' ? j : null;
    }, 6000, '自动下载失败进入 failed 状态');
    assert.strictEqual(failedStatus.updateAvailable, true);
    assert.strictEqual(failedStatus.staged, null, '校验失败不得进入待应用状态');
    assert.strictEqual(failedStatus.download.version, '1.3.5');
    assert.strictEqual(failedStatus.download.error.code, 'version_mismatch');
    assert.ok(failedStatus.download.error.message, '应保留失败原因');
    assert.strictEqual(mock.state.archiveRequests.length, 1, '自动下载失败只尝试一次');

    // 同版本不自动重复风暴：反复检查（含 304 与开关重新保存触发 onConfigChanged）不再自动重下
    for (let i = 0; i < 2; i += 1) {
      const chk = await request(gw.base, 'POST', '/api/update/check', {}, headers);
      assert.strictEqual(chk.status, 200, chk.raw);
      assert.strictEqual(chk.json.latestVersion, '1.3.5');
    }
    await request(gw.base, 'PUT', '/api/settings', { update_check_enabled: true }, headers);
    await DELAY(350);
    assert.strictEqual(mock.state.archiveRequests.length, 1, '同版本自动失败后不得自动重试风暴');
    const stillFailed = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(stillFailed.json.download.status, 'failed');
    assert.strictEqual(stillFailed.json.download.error.code, 'version_mismatch');

    // 手动重试可成功并清除失败记录
    mock.setArchive('v1.3.5', makeArchive(defaultEntries('1.3.5')));
    const retry = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.5' }, headers);
    assert.strictEqual(retry.status, 200, retry.raw);
    assert.strictEqual(retry.json.staged.version, '1.3.5');
    assert.strictEqual(retry.json.download.status, 'idle');
    assert.strictEqual(retry.json.download.error, null);
    assert.strictEqual(mock.state.archiveRequests.length, 2, '手动重试应重新下载一次');
    console.log('  ✓ 自动失败状态可读 / 同版本不重复自动下载 / 手动重试成功');
  } finally {
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testInFlightVersionSwitchTargetChangedAndAutoPrepare() {
  console.log('[Test 7] 下载在途时最新版本切换：原请求 409 target_changed，收尾后自动补准备新版本...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-switch-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = createMockSource();
  let gw;
  let releaseFirst = null;
  try {
    const baseUrl = await mock.start();
    const archive136 = makeArchive(defaultEntries('1.3.6'));
    const archive137 = makeArchive(defaultEntries('1.3.7'));
    mock.setReleases('1.3.6', 'v1.3.6 说明');
    let resolveHold;
    const hold = new Promise((resolve) => { resolveHold = resolve; });
    releaseFirst = resolveHold;
    mock.setArchive('v1.3.6', archive136, { hold });
    mock.setArchive('v1.3.7', archive137);
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: baseUrl,
      UPDATE_SOURCE_DOWNLOAD_BASE: baseUrl,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_CHECK_STARTUP_DELAY_MS: '3600000',
      UPDATE_CHECK_MIN_INTERVAL_MS: '0',
      UPDATE_DOWNLOAD_TIMEOUT_MS: '10000',
    });
    const headers = { Authorization: `Bearer ${API_KEY}` };

    const checked = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(checked.json.latestVersion, '1.3.6');
    const firstPromise = request(gw.base, 'POST', '/api/update/download', { version: '1.3.6' }, headers);
    await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      return r.json && r.json.download && r.json.download.status === 'downloading'
        && r.json.download.version === '1.3.6' ? r.json : null;
    }, 4000, 'v1.3.6 下载在途');

    // 打开自动检查开关（在途下载不受影响；后续收尾时若仍有新版本应自动补准备）
    const enabled = await request(gw.base, 'PUT', '/api/settings', { update_check_enabled: true }, headers);
    assert.strictEqual(enabled.status, 200, enabled.raw);
    assert.strictEqual(enabled.json.settings.update_check_enabled, true);
    assert.strictEqual(mock.state.archiveRequests.length, 1, '打开开关不得并发重下在途版本');

    // 下载在途时远端发布 v1.3.7，手动检查发现新版本（此时 v1 下载仍未完成）
    mock.setReleases('1.3.7', 'v1.3.7 说明');
    const switched = await request(gw.base, 'POST', '/api/update/check', {}, headers);
    assert.strictEqual(switched.status, 200, switched.raw);
    assert.strictEqual(switched.json.latestVersion, '1.3.7');
    assert.strictEqual(switched.json.staged, null);
    assert.strictEqual(mock.state.archiveRequests.length, 1, 'v1 下载在途时不应并发再下一份');

    // 放行 v1 下载：目标已切换，响应体必须是 409 target_changed
    releaseFirst();
    releaseFirst = null;
    const first = await firstPromise;
    assert.strictEqual(first.status, 409, first.raw);
    assert.strictEqual(first.json.ok, false);
    assert.strictEqual(first.json.error.code, 'target_changed');
    assert.ok(/版本|变化|丢弃/.test(first.json.error.message || ''), first.json.error.message);
    assert.strictEqual(first.json.status.download.status, 'failed');
    assert.strictEqual(first.json.status.download.version, '1.3.6');
    assert.strictEqual(first.json.status.download.error.code, 'target_changed');
    assert.strictEqual(first.json.status.staged, null);
    assert.strictEqual(first.json.status.latestVersion, '1.3.7');

    // 下载收尾后自动补触发新目标 v1.3.7 的准备（无需再次手动点击）
    const ready = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      const j = r.json;
      return j && j.staged && j.staged.version === '1.3.7' && j.download.status === 'idle' ? j : null;
    }, 8000, '收尾后自动准备 v1.3.7');
    assert.strictEqual(ready.latestVersion, '1.3.7');
    assert.strictEqual(ready.staged.sha256, sha256(archive137));
    assert.deepStrictEqual(fs.readFileSync(stagedPath(dataDir)), archive137, '最终落盘应为新版本源码包');
    assert.strictEqual(mock.state.archiveRequests.length, 2, '应各下载一次 v1.3.6 与新目标 v1.3.7');
    assert.ok(mock.state.archiveRequests.some((r) => r.path.endsWith('/v1.3.6.tar.gz')));
    assert.ok(mock.state.archiveRequests.some((r) => r.path.endsWith('/v1.3.7.tar.gz')));
    console.log('  ✓ 在途切换 409 target_changed 响应体 / 旧结果丢弃 / 收尾后自动准备新版本');
  } finally {
    if (releaseFirst) releaseFirst();
    if (gw) await gw.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function checkUiWiring() {
  console.log('[Test 0b] 设置页下载状态/按钮与发现新版本弹窗静态接线...');
  const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  for (const id of [
    'updDownloadBtn', 'updDownloadError', 'updDownloadMsg', 'updShowNotice',
    'updateModal', 'updateModalTitle', 'updateModalNotes', 'updateModalPrimary', 'updateModalLater', 'updateModalClose',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `页面应包含更新准备相关元素 #${id}`);
  }
  assert.ok(/\/api\/update\/download/.test(html), '页面必须调用 POST /api/update/download');
  assert.ok(/aw_update_notified_v/.test(html), '发现新版本弹窗应按浏览器本地记录去重');
  assert.ok(/updateModalNotes.*textContent|updateModalNotes'\)/.test(html), '弹窗说明应使用 textContent 纯文本渲染');
  assert.ok(!/\.innerHTML\s*=/.test(html), '页面不得用 innerHTML 拼接状态或更新说明');
  assert.ok(!/updateModalPrimary.*应用更新[^']*'[\s\S]{0,200}disabled\s*=\s*false/.test(html), '不应启用未实现的应用动作');
  assert.ok(!/dataset\.action\s*=\s*['"]prepare['"]/.test(html), '发现新版本弹窗不得直接提供下载/准备动作');
  assert.ok(!/primary\.textContent\s*=\s*['"]下载中/.test(html), '发现新版本弹窗不得显示直接下载状态');
  assert.ok(!/primary\.textContent\s*=.*重试应用更新到/.test(html), '发现新版本弹窗不得提供失败重试动作（重试留在设置更新区）');
  console.log('  ✓ 下载按钮/错误区/弹窗元素与纯文本渲染接线存在；弹窗仅查看或应用');
}

async function testArchivePathAliasEntries() {
  console.log('[Test 3b] Windows 尾随点/空格与保留设备名等路径别名条目拒绝且不写出目标目录...');
  const { validateSourceArchive, extractSourceArchive } = require('../src/update-archive');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-alias-'));
  try {
    const root = 'AiWork2API-1.3.4';
    const base = defaultEntries('1.3.4', root);
    const aliases = [
      `${root}/.. /.. /evil.txt`,
      `${root}/.. /evil.txt`,
      `${root}/foo./evil.txt`,
      `${root}/foo /evil.txt`,
      `${root}/CON/evil.txt`,
      `${root}/src/aux.txt`,
      `${root}/scripts/LPT1.log`,
      `${root}/src/evil.txt:ads`,
      `${root}/nul`,
    ];
    const okArchive = makeArchive(base);
    assert.ok((await validateSourceArchive(okArchive, '1.3.4')).ok, '正常归档仍应通过校验');
    for (let i = 0; i < aliases.length; i += 1) {
      const name = aliases[i];
      const archive = makeArchive([...base, { name, content: 'evil' }]);
      const checked = await validateSourceArchive(archive, '1.3.4');
      assert.strictEqual(checked.ok, false, `Windows 别名条目应被拒绝：${name}`);
      assert.strictEqual(checked.error.code, 'unsafe_archive', `拒绝错误码应为 unsafe_archive：${name}`);
      const dest = path.join(dir, `dest-${i}`);
      const extracted = await extractSourceArchive(archive, dest, '1.3.4');
      assert.strictEqual(extracted.ok, false, `解包应拒绝别名条目：${name}`);
      assert.ok(!fs.existsSync(dest) || fs.readdirSync(dest).length === 0,
        `拒绝后不得写出目标目录：${name}`);
    }
    const dest = path.join(dir, 'dest-ok');
    const extractedOk = await extractSourceArchive(okArchive, dest, '1.3.4');
    assert.strictEqual(extractedOk.ok, true);
    assert.ok(fs.existsSync(path.join(dest, 'package.json')));
    console.log('  ✓ 尾随点/空格、设备名（含扩展名）、NTFS 冒号别名条目均被拒绝且不落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  checkDefaults();
  checkUiWiring();
  await testAutoDownloadAndPersistence();
  await testManualDownloadPermissionsAndIdempotence();
  await testValidationFailuresAndRetry();
  await testArchivePathAliasEntries();
  await testConcurrencyAndAutoReplacement();
  await testLimitsAndCorruptStateRecovery();
  await testAutoDownloadFailureNoStormAndManualRetry();
  await testInFlightVersionSwitchTargetChangedAndAutoPrepare();
  console.log('✓ [All Passed] 源码包准备：自动/手动下载、校验、重试、清理与持久化');
}

main().catch((err) => {
  console.error('测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
