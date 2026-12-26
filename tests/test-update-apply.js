'use strict';
/**
 * 回归测试：网关更新应用接口、执行器状态合并与离线降级（工单 03）。
 *
 * 真实网关进程 + 临时数据目录 + 本地模拟更新源；执行器由测试写入其独占状态文件模拟：
 *   - GET /api/update/status 合并执行器心跳在线状态、操作阶段、当前/上一版本与本次更新说明、在途请求数；
 *   - POST /api/update/apply 管理权限、必须带 {version, confirm:true}、目标为已准备的可更新版本、
 *     执行器在线、操作中 409；并发只写入一个原子请求文件，不直接操作容器；
 *   - 请求文件/状态持久化与幂等、失败后可重试、心跳过期/缺失/损坏降级离线；
 *   - 页面静态接线（手动升级命令、确认框、纯文本渲染）与可选 updater 编排/文档契约。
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
const { managedImagePrefixFor } = require('../src/update-shared');
const API_KEY = 'sk-update-apply-client';
const ADMIN_PASS = 'TestUpdateApplyPass123!';
const REPO = 'TestOwner/TestRepo';
const DELAY = (ms) => new Promise((r) => setTimeout(r, ms));
const managedPrevImage = (version, suffix = 'aaaa1111-base') => `${managedImagePrefixFor('aiwork')}v${version}-${suffix}`;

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

// ---- 最小 tar 生成（独立实现）----

function tarHeader(name, size, type) {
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
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  put('test', 265, 32);
  put('test', 297, 32);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function makeArchive(entries) {
  const parts = [];
  for (const ent of entries) {
    const type = ent.type || '0';
    const content = type === '0' ? Buffer.from(ent.content == null ? '' : ent.content, 'utf8') : Buffer.alloc(0);
    parts.push(tarHeader(ent.name, content.length, type));
    if (content.length) {
      parts.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(parts));
}

function sourceEntries(version, root = `AiWork2API-${version}`) {
  return [
    { name: `${root}/package.json`, content: JSON.stringify({ name: 'aiwork-gateway', version }, null, 2) },
    { name: `${root}/Dockerfile`, content: 'FROM node:22\nCOPY package.json /app/package.json\n' },
    { name: `${root}/src/api-bridge.js`, content: "'use strict';\n// fixture bridge\n" },
    { name: `${root}/scripts/check-syntax.js`, content: "'use strict';\n// fixture script\n" },
  ];
}

async function startMockSource() {
  const state = {
    releases: [],
    etag: '"apply-mock-1"',
    archives: new Map(),
    requests: [],
  };
  const server = http.createServer((req, res) => {
    const url = String(req.url || '').split('?')[0];
    state.requests.push({ path: url, headers: req.headers });
    if (url === `/repos/${REPO}/releases`) {
      if (state.etag && req.headers['if-none-match'] === state.etag) {
        res.writeHead(304, { ETag: state.etag });
        res.end();
        return;
      }
      const body = Buffer.from(JSON.stringify(state.releases), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length), ETag: state.etag });
      res.end(body);
      return;
    }
    const m = new RegExp(`^/${REPO}/archive/refs/tags/([^/]+)\\.tar\\.gz$`).exec(url);
    if (m) {
      const entry = state.archives.get(m[1]);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': String(entry.length) });
      res.end(entry);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    base: `http://127.0.0.1:${server.address().port}`,
    setRelease(version, notes) {
      state.etag = `"apply-${version}-${Date.now()}-${Math.random()}"`;
      state.releases = version ? [{
        tag_name: `v${version}`,
        draft: false,
        prerelease: false,
        body: notes || '',
        html_url: `https://github.com/${REPO}/releases/tag/v${version}`,
        published_at: '2026-12-20T08:00:00Z',
      }] : [];
    },
    setArchive(tag, body) { state.archives.set(tag, body); },
    stop() {
      try { server.closeAllConnections(); } catch (_) {}
      return new Promise((resolve) => server.close(resolve));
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
    UPDATE_CHECK_MIN_INTERVAL_MS: '0',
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
    base,
    child,
    logs: () => logs,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      try { child.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 3000).unref();
    }),
  };
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  const sleepCell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 40; i += 1) {
    try { fs.renameSync(tmp, filePath); return; } catch (err) {
      const code = err && err.code;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || i === 39) throw err;
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
}

function executorState(extra = {}) {
  return {
    schemaVersion: 1,
    heartbeatAt: new Date().toISOString(),
    pid: 12345,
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
  };
}

function writeExecutor(dataDir, extra = {}) {
  writeJsonAtomic(path.join(dataDir, 'update-executor.json'), executorState(extra));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function requestFilePath(dataDir) {
  return path.join(dataDir, 'update-request.json');
}

function assertNoCredentials(text, label) {
  for (const secret of [API_KEY, ADMIN_PASS, 'sk-test-secret']) {
    assert.ok(!text.includes(secret), `${label} 不得包含凭据片段`);
  }
}

function testDefaultsAndWiring() {
  console.log('[Test 0] 默认参数 / 页面与编排静态接线 / 文档契约...');
  const update = require('../src/update-service');
  assert.strictEqual(update.EXECUTOR_FILENAME, 'update-executor.json');
  assert.strictEqual(update.REQUEST_FILENAME, 'update-request.json');
  assert.strictEqual(update.DEFAULT_EXECUTOR_OFFLINE_MS, 30 * 1000, '执行器心跳 30 秒未更新视为离线');

  // 在途请求数来自既有运行时状态注入，不改动凭据
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-apply-unit-'));
  try {
    const svc = new update.UpdateService({
      dataDir: tmp,
      currentVersion: '1.3.0',
      isEnabled: () => true,
      getActiveRequests: () => 3,
      log: () => {},
    });
    assert.strictEqual(svc.getStatus().activeRequests, 3, '状态接口应透出当前在途请求数');
    assert.strictEqual(svc.getStatus().executor.online, false, '无执行器状态文件时离线');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 页面静态接线
  const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  for (const id of [
    'updExecutorState', 'updApplyBtn', 'updApplyMsg', 'updApplyError', 'updManualUpgrade',
    'updManualCmd', 'updCopyManualCmd', 'updWhatsNewWrap', 'updWhatsNewNotes',
    'applyConfirm', 'applyConfirmMeta', 'applyConfirmWarn', 'applyConfirmOk', 'applyConfirmCancel',
    'applyConfirmErr', 'applyConfirmClose',
    'updRollbackRow', 'updRollbackBtn', 'updRollbackMsg', 'updRollbackError',
    'rollbackConfirm', 'rollbackConfirmTitle', 'rollbackConfirmMeta', 'rollbackConfirmWarn',
    'rollbackConfirmOk', 'rollbackConfirmCancel', 'rollbackConfirmErr', 'rollbackConfirmClose',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `页面应包含更新应用/回退相关元素 #${id}`);
  }
  assert.ok(/\/api\/update\/apply/.test(html), '页面必须调用 POST /api/update/apply');
  assert.ok(/\/api\/update\/rollback/.test(html), '页面必须调用 POST /api/update/rollback');
  assert.ok(html.includes('回退到 v') && html.includes('回退到上一版本'), '页面应提供回退入口与确认框文案');
  assert.ok(/docker compose build --no-cache --pull && docker compose up -d/.test(html),
    '离线降级应给出手动升级命令（未启用 updater）');
  assert.ok(html.includes('docker compose --profile updater build --no-cache --pull && docker compose --profile updater up -d'),
    '离线降级应清晰给出已启用 updater 的手动升级命令（带 --profile updater）');
  assert.ok(html.includes('updManualCmdUpdater') && html.includes('updCopyManualCmdUpdater'),
    '页面应同时为已启用 updater 的升级命令提供展示与复制按钮');
  assert.ok(html.includes('未启用 updater') && html.includes('已启用 updater'),
    '手动升级说明应同时覆盖未启用与已启用 updater 两种情况');
  assert.ok(/\.executor\b[\s\S]{0,80}\.online/.test(html) || /executorOnline/.test(html),
    '页面应根据执行器在线状态决定应用入口');
  assert.ok(/getAttribute\('title'\)|title\s*=/.test(html));
  assert.ok(/textContent/.test(html), '更新说明与提示应使用 textContent 纯文本渲染');
  assert.ok(!/\.innerHTML\s*=/.test(html), '页面不得用 innerHTML 渲染状态或更新说明');
  assert.ok(/confirm/.test(html) && /activeRequests/.test(html), '确认框应展示在途请求数');
  assert.ok(/重启/.test(html) && /在途请求/.test(html), '确认框应提示重启与在途请求可能超时');
  assert.ok(html.includes('重试应用更新到'), '应用失败后应提供重试入口而非永久禁用');
  assert.ok(html.includes('已自动回滚'), '更新区应展示已自动回滚状态');
  assert.ok(html.includes('backupContainer'), '更新区应能展示需排障的备份容器标识');
  assert.ok(html.includes('重试下载'), '下载准备失败后应能重试下载');
  assert.ok(/备用|手动升级/.test(html), '离线降级仍保留手动升级说明');

  // 入口脚本与镜像：同一镜像以 updater 角色启动执行器
  const entrypoint = fs.readFileSync(path.join(ROOT, 'scripts', 'entrypoint.sh'), 'utf8');
  assert.ok(entrypoint.includes('update-executor.js'), 'entrypoint 应支持以 updater 角色启动执行器');
  assert.ok(entrypoint.includes('exec node /app/src/api-bridge.js'), '默认角色仍启动网关主进程');
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('COPY src/ /app/src/'), '镜像应包含执行器源码');
  assert.ok(dockerfile.includes('COPY package.json /app/package.json'), '镜像应包含版本信息');

  // Compose：可选 updater 服务复用同一镜像，只挂数据卷与 docker.sock，不监听端口；主网关不挂 socket
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  const lines = compose.split(/\r?\n/);
  const serviceBlocks = {};
  let current = null;
  for (const line of lines) {
    const m = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      serviceBlocks[current] = [];
      continue;
    }
    if (current && /^\S/.test(line) && !line.startsWith('#')) current = null;
    if (/^\s*#/.test(line)) continue;
    if (current) serviceBlocks[current].push(line);
  }
  const aiworkBlock = (serviceBlocks.aiwork || []).join('\n');
  const updaterBlock = (serviceBlocks.updater || []).join('\n');
  assert.ok(updaterBlock, 'compose 应新增可选 updater 服务');
  assert.ok(/profiles:\s*\[\s*["']?updater["']?\s*\]/.test(updaterBlock), 'updater 服务应通过 profile 显式启用');
  assert.ok(/image:\s*aiwork-gateway:latest/.test(updaterBlock), 'updater 复用同一个网关镜像');
  assert.ok(!/^\s*build:/m.test(updaterBlock), 'updater 不单独重复构建镜像');
  assert.ok(/gateway-data:\/data/.test(updaterBlock), 'updater 挂载网关数据卷');
  assert.ok(/\/var\/run\/docker\.sock:\/var\/run\/docker\.sock/.test(updaterBlock), 'updater 挂载 docker socket');
  assert.ok(/command:\s*\[\s*["']?updater["']?\s*\]/.test(updaterBlock), 'updater 以独立执行器入口启动');
  assert.ok(!/^\s*ports:/m.test(updaterBlock), 'updater 不得监听/发布网络端口');
  assert.ok(/healthcheck:\s*\n\s*disable:\s*true/.test(updaterBlock),
    'updater 不监听端口，compose 必须显式禁用镜像内置 healthcheck，避免真实部署被误判 unhealthy');
  assert.ok(!/docker\.sock/.test(aiworkBlock), '主网关服务不得挂载 docker socket');
  assert.ok(!/docker\.sock/.test(dockerfile), '镜像本身不得内置 docker socket 挂载');
  assert.ok(aiworkBlock.includes('gateway-data:/data'), '主网关仍只挂数据卷');
  // 多实例：主网关也必须拿到与执行器相同的 CONTAINER_NAME，否则受管镜像实例标识不一致，回退恒被拒绝
  assert.ok(/^\s*CONTAINER_NAME:\s*["']?\$\{CONTAINER_NAME:-aiwork\}["']?\s*$/m.test(aiworkBlock),
    '主网关服务 environment 必须注入 CONTAINER_NAME（与 updater 同口径），多实例才能识别自己的受管镜像');
  assert.ok(/^\s*CONTAINER_NAME:\s*["']?\$\{CONTAINER_NAME:-aiwork\}["']?\s*$/m.test(updaterBlock),
    'updater 服务 environment 必须注入 CONTAINER_NAME');

  // 文档小范围更新
  const configDoc = fs.readFileSync(path.join(ROOT, 'docs', 'configuration.md'), 'utf8');
  assert.ok(configDoc.includes('--profile updater'), '配置文档应说明启用可选 updater 服务');
  assert.ok(configDoc.includes('docker compose build --no-cache --pull && docker compose up -d'),
    '配置文档应给出手动升级命令');
  assert.ok(configDoc.includes('docker compose --profile updater build --no-cache --pull && docker compose --profile updater up -d'),
    '配置文档应给出已启用 updater 的手动升级命令（带 --profile updater）');
  const readmeDoc = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readmeDoc.includes('docker compose --profile updater build --no-cache --pull && docker compose --profile updater up -d'),
    'README 应给出手动升级时已启用 updater 的完整命令');
  assert.ok(configDoc.includes('UPDATE_DOCKER_ENDPOINT') || configDoc.includes('CONTAINER_NAME'),
    '配置文档应说明执行器配置项');
  assert.match(configDoc, /CONTAINER_NAME`[^\n]*受管镜像实例标识/,
    '配置文档应说明 CONTAINER_NAME 同时决定受管镜像的实例标识（网关与执行器同口径）');
  assert.ok(configDoc.includes('cp package.json "$PREFIX/package.json"'),
    'configuration.md 的裸机部署步骤必须复制根目录 package.json（否则版本回落 0.0.0）');
  console.log('  ✓ 默认值 / 页面元素与纯文本渲染 / entrypoint+compose 隔离（含 CONTAINER_NAME 注入）/ 文档');
}

async function setupStaged(gwBase, source, headers, version = '1.3.1', notes = '本次更新说明') {
  source.setRelease(version, notes);
  source.setArchive(`v${version}`, makeArchive(sourceEntries(version)));
  const checked = await request(gwBase, 'POST', '/api/update/check', {}, headers);
  assert.strictEqual(checked.status, 200, checked.raw);
  assert.strictEqual(checked.json.latestVersion, version);
  const dl = await request(gwBase, 'POST', '/api/update/download', { version }, headers);
  assert.strictEqual(dl.status, 200, dl.raw);
  assert.strictEqual(dl.json.staged.version, version);
}

async function testApplyApiAndStatusMerge() {
  console.log('[Test 1] 状态合并 / 应用接口权限与校验 / 并发单请求 / 操作进度合并 / 成功后新版本与持久化...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-apply-api-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  let gw;
  try {
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: source.base,
      UPDATE_SOURCE_DOWNLOAD_BASE: source.base,
      API_KEYS: `${API_KEY}:client`,
      ADMIN_PASSWORD: ADMIN_PASS,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_EXECUTOR_OFFLINE_MS: '60000',
      UPDATE_APPLY_PENDING_TIMEOUT_MS: '60000',
    });
    const login = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    assert.strictEqual(login.status, 200, login.raw);
    let adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
    const invHeaders = { Authorization: `Bearer ${API_KEY}` };

    // ---- 初始状态 ----
    const initial = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(initial.status, 200, initial.raw);
    assert.strictEqual(initial.headers['cache-control'], 'no-store');
    assert.strictEqual(initial.json.executor.online, false);
    assert.strictEqual(initial.json.executor.heartbeatAt, null);
    assert.strictEqual(initial.json.operation, null);
    assert.strictEqual(initial.json.previousVersion, null);
    assert.strictEqual(initial.json.whatsNew, null);
    assert.strictEqual(initial.json.activeRequests, 0);
    assert.strictEqual(typeof initial.json.activeRequests, 'number');

    // ---- 权限与方法 ----
    const anonApply = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true });
    assert([401, 403].includes(anonApply.status), `未授权应用应被拒绝，实际 ${anonApply.status}`);
    const invApply = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, invHeaders);
    assert.strictEqual(invApply.status, 403, `仅调用凭据（启用管理口令）应用更新应 403，实际 ${invApply.status}`);
    const getApply = await request(gw.base, 'GET', '/api/update/apply', null, adminHeaders);
    assert.strictEqual(getApply.status, 405, '应用接口只接受 POST');
    const badJson = await request(gw.base, 'POST', '/api/update/apply', null, adminHeaders, '{not json');
    assert.strictEqual(badJson.status, 400, badJson.raw);
    assert.strictEqual(badJson.json.ok, false);
    assert.strictEqual(badJson.json.error.code, 'invalid_body');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)), '未通过校验不得写请求文件');

    // ---- 确认标记校验 ----
    for (const body of [
      { version: '1.3.1' },
      { version: '1.3.1', confirm: false },
      { version: '1.3.1', confirm: 'true' },
      { version: '1.3.1', confirm: 1 },
      {},
    ]) {
      const r = await request(gw.base, 'POST', '/api/update/apply', body, adminHeaders);
      assert.strictEqual(r.status, 400, `缺少明确确认应 400：${JSON.stringify(body)} -> ${r.status} ${r.raw}`);
      assert.strictEqual(r.json.ok, false);
      assert.strictEqual(r.json.error.code, 'confirmation_required');
      assert.ok(r.json.error.message, '应返回可读原因');
    }
    // 版本格式非法
    for (const body of [
      { version: 'v1.3.1', confirm: true },
      { version: '../1.3.1', confirm: true },
      { version: '1.3', confirm: true },
      { version: 131, confirm: true },
      { confirm: true },
    ]) {
      const r = await request(gw.base, 'POST', '/api/update/apply', body, adminHeaders);
      assert.strictEqual(r.status, 400, `非法目标版本应 400：${JSON.stringify(body)} -> ${r.status} ${r.raw}`);
      assert.strictEqual(r.json.ok, false);
      assert.strictEqual(r.json.error.code, 'invalid_target_version');
    }
    assert.ok(!fs.existsSync(requestFilePath(dataDir)));

    // ---- 执行器离线 / 在线心跳 ----
    writeExecutor(dataDir, { operation: null });
    const onlineStatus = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(onlineStatus.json.executor.online, true, '新鲜心跳应判定执行器在线');
    assert.ok(Number.isFinite(Date.parse(onlineStatus.json.executor.heartbeatAt)));

    // 无可更新版本时应用：409
    const noUpdate = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(noUpdate.status, 409, noUpdate.raw);
    assert.strictEqual(noUpdate.json.error.code, 'no_update_available');

    // 只有可更新版本、尚未准备源码包：409 update_not_staged
    source.setRelease('1.3.1', 'v1.3.1 说明');
    source.setArchive('v1.3.1', makeArchive(sourceEntries('1.3.1')));
    const checked = await request(gw.base, 'POST', '/api/update/check', {}, adminHeaders);
    assert.strictEqual(checked.status, 200, checked.raw);
    assert.strictEqual(checked.json.updateAvailable, true);
    assert.strictEqual(checked.json.staged, null);
    const notStaged = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(notStaged.status, 409, notStaged.raw);
    assert.strictEqual(notStaged.json.error.code, 'update_not_staged');
    assert.ok(notStaged.json.error.message, '应返回可读原因');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)));
    assert.ok(source.state.requests.every((r) => !r.path.includes('archive')), '未准备源码包不应下载');

    // 手动下载准备完成
    const dl = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, adminHeaders);
    assert.strictEqual(dl.status, 200, dl.raw);
    assert.strictEqual(dl.json.staged.version, '1.3.1');

    // 目标不是当前可更新版本
    const wrongTarget = await request(gw.base, 'POST', '/api/update/apply', { version: '1.2.9', confirm: true }, adminHeaders);
    assert.strictEqual(wrongTarget.status, 400, wrongTarget.raw);
    assert.strictEqual(wrongTarget.json.error.code, 'invalid_target_version');

    // ---- 在线并发单请求（离线 409 executor_unavailable 见 Test 2）----
    const [a, b] = await Promise.all([
      request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders),
      request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders),
    ]);
    const okRes = a.status === 200 ? a : b;
    const conflictRes = a.status === 409 ? a : b;
    assert.strictEqual(okRes.status, 200, `并发应用应仅一个成功：A=${a.status} B=${b.status} ${a.raw} | ${b.raw}`);
    assert.strictEqual(conflictRes.status, 409, `另一个并发请求应 409：A=${a.status} B=${b.status}`);
    assert.strictEqual(conflictRes.json.ok, false);
    assert.strictEqual(conflictRes.json.error.code, 'operation_in_progress');
    assert.ok(conflictRes.json.error.message, '冲突应可读');
    assert.strictEqual(okRes.headers['cache-control'], 'no-store');

    // 响应与请求文件契约
    const reqObj = okRes.json.request;
    assert.ok(reqObj && typeof reqObj === 'object');
    assert.match(reqObj.id, /^req-[a-z0-9]+-[0-9a-f]{16}$/);
    assert.strictEqual(reqObj.action, 'apply');
    assert.strictEqual(reqObj.targetVersion, '1.3.1');
    assert.ok(Number.isFinite(Date.parse(reqObj.requestedAt)));
    assert.strictEqual(okRes.json.ok, true);
    assert.strictEqual(okRes.json.operation.status, 'running');
    assert.strictEqual(okRes.json.operation.phase, 'queued');
    assert.strictEqual(okRes.json.operation.id, reqObj.id);
    assert.strictEqual(okRes.json.operation.targetVersion, '1.3.1');
    assert.strictEqual(okRes.json.executor.online, true);
    assert.strictEqual(okRes.json.activeRequests, 0);

    assert.ok(fs.existsSync(requestFilePath(dataDir)), '应写入原子请求文件');
    const diskReq = readJson(requestFilePath(dataDir));
    assert.strictEqual(diskReq.schemaVersion, 1);
    assert.strictEqual(diskReq.id, reqObj.id);
    assert.strictEqual(diskReq.action, 'apply');
    assert.strictEqual(diskReq.targetVersion, '1.3.1');
    assert.strictEqual(diskReq.requestedAt, reqObj.requestedAt);
    const reqRaw = fs.readFileSync(requestFilePath(dataDir), 'utf8');
    assertNoCredentials(reqRaw, '请求文件');
    assertNoCredentials(okRes.raw, '应用响应');
    // 网关不覆盖执行器的状态文件；自己的状态文件记录 pendingRequest
    assert.ok(fs.existsSync(path.join(dataDir, 'update-executor.json')));
    const gwState = readJson(path.join(dataDir, 'update-state.json'));
    assert.strictEqual(gwState.pendingRequest.id, reqObj.id);
    assert.strictEqual(gwState.pendingRequest.targetVersion, '1.3.1');
    assertNoCredentials(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'), '网关状态文件');
    assert.ok(!fs.readdirSync(dataDir).some((f) => f.includes('.tmp')), '原子写后不应残留临时文件');

    // 进行中：重复应用与下载均冲突，状态展示 queued
    const queued = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(queued.json.operation.status, 'running');
    assert.strictEqual(queued.json.operation.phase, 'queued');
    assert.strictEqual(queued.json.operation.id, reqObj.id);
    const again = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(again.status, 409, again.raw);
    assert.strictEqual(again.json.error.code, 'operation_in_progress');
    const dlConflict = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, adminHeaders);
    assert.strictEqual(dlConflict.status, 409, dlConflict.raw);
    assert.strictEqual(dlConflict.json.error.code, 'operation_in_progress');
    assert.strictEqual(readJson(requestFilePath(dataDir)).id, reqObj.id, '冲突请求不得改写请求文件');

    // ---- 执行器接手中：状态合并显示阶段 ----
    const startedAt = new Date().toISOString();
    writeExecutor(dataDir, {
      operation: {
        id: reqObj.id, action: 'apply', targetVersion: '1.3.1', status: 'running', phase: 'building',
        message: '正在构建 v1.3.1 本地镜像', startedAt, finishedAt: null, rolledBack: false,
      },
    });
    const building = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(building.json.operation.id, reqObj.id);
    assert.strictEqual(building.json.operation.status, 'running');
    assert.strictEqual(building.json.operation.phase, 'building');
    assert.strictEqual(building.json.operation.message, '正在构建 v1.3.1 本地镜像');
    assert.strictEqual(building.json.currentVersion, '1.3.0', '尚未成功前仍显示旧版本');
    const applyDuringBuild = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(applyDuringBuild.status, 409, applyDuringBuild.raw);
    assert.strictEqual(applyDuringBuild.json.error.code, 'operation_in_progress');

    // ---- 执行器成功：合并当前/上一版本、本次更新说明与操作结果 ----
    const finishedAt = new Date().toISOString();
    writeExecutor(dataDir, {
      operation: {
        id: reqObj.id, action: 'apply', targetVersion: '1.3.1', status: 'succeeded', phase: 'done',
        message: '已更新到 v1.3.1', startedAt, finishedAt, rolledBack: false,
      },
      currentVersion: '1.3.1',
      currentImage: 'aiwork-gateway:update-v1.3.1-aaaa1111-xyz',
      currentImageId: 'sha256:newimage',
      previousVersion: '1.3.0',
      previousImage: managedPrevImage('1.3.0'),
      previousImageId: 'sha256:oldimage',
      whatsNew: { version: '1.3.1', notes: '本次更新说明\n- 修复 <b>XSS</b>', appliedAt: finishedAt },
      handledRequestIds: [reqObj.id],
    });
    // 成功应用后旧容器已被替换：模拟新容器里的网关进程（自带 v1.3.1）重启并自报运行版本
    await gw.stop();
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: source.base,
      UPDATE_SOURCE_DOWNLOAD_BASE: source.base,
      API_KEYS: `${API_KEY}:client`,
      ADMIN_PASSWORD: ADMIN_PASS,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_EXECUTOR_OFFLINE_MS: '60000',
      UPDATE_APPLY_PENDING_TIMEOUT_MS: '60000',
      GATEWAY_VERSION: '1.3.1',
    });
    const loginDone = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    adminHeaders = { Cookie: loginDone.headers['set-cookie'][0].split(';')[0] };
    const done = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(done.status, 200, done.raw);
    assert.strictEqual(done.json.currentVersion, '1.3.1', '成功后状态应反映新版本');
    assert.strictEqual(done.json.relation, 'up_to_date');
    assert.strictEqual(done.json.updateAvailable, false);
    assert.strictEqual(done.json.operation.status, 'succeeded');
    assert.strictEqual(done.json.operation.phase, 'done');
    assert.strictEqual(done.json.operation.rolledBack, false);
    assert.strictEqual(done.json.previousVersion, '1.3.0');
    assert.strictEqual(done.json.whatsNew.version, '1.3.1');
    assert.ok(done.json.whatsNew.notes.includes('本次更新说明'));
    assert.strictEqual(done.json.executor.online, true);
    assert.strictEqual(done.json.activeRequests, 0);
    assertNoCredentials(done.raw, '成功状态响应');
    // 已是最新后再次应用：拒绝且不改写请求文件
    const afterDone = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(afterDone.status, 409, afterDone.raw);
    assert.strictEqual(afterDone.json.error.code, 'no_update_available');
    assert.strictEqual(readJson(requestFilePath(dataDir)).id, reqObj.id);

    // ---- 网关重启后仍能读取执行器状态与操作结果 ----
    await gw.stop();
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: source.base,
      UPDATE_SOURCE_DOWNLOAD_BASE: source.base,
      API_KEYS: `${API_KEY}:client`,
      ADMIN_PASSWORD: ADMIN_PASS,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_EXECUTOR_OFFLINE_MS: '60000',
      UPDATE_APPLY_PENDING_TIMEOUT_MS: '60000',
      GATEWAY_VERSION: '1.3.1',
    });
    const login2 = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    const admin2 = { Cookie: login2.headers['set-cookie'][0].split(';')[0] };
    const afterRestart = await request(gw.base, 'GET', '/api/update/status', null, admin2);
    assert.strictEqual(afterRestart.status, 200, afterRestart.raw);
    assert.strictEqual(afterRestart.json.currentVersion, '1.3.1');
    assert.strictEqual(afterRestart.json.previousVersion, '1.3.0');
    assert.strictEqual(afterRestart.json.whatsNew.version, '1.3.1');
    assert.strictEqual(afterRestart.json.operation.status, 'succeeded');
    assert.strictEqual(afterRestart.json.operation.id, reqObj.id);
    assert.strictEqual(afterRestart.json.staged, null, '新版本已生效后旧待应用元数据应清理');
    assert.ok(fs.existsSync(requestFilePath(dataDir)), '重启不删除已有请求文件，由执行器幂等忽略');

    console.log('  ✓ 权限/确认/目标校验/离线/并发单请求/请求文件原子契约/进度合并/成功版本与说明/重启持久化');
  } finally {
    if (gw) await gw.stop();
    await source.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testOfflineStaleCorruptAndRetry() {
  console.log('[Test 2] 执行器缺失/损坏/心跳过期离线降级，失败后可重试...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-apply-offline-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  let gw;
  try {
    gw = await startGateway(dataDir, {
      UPDATE_SOURCE_API_BASE: source.base,
      UPDATE_SOURCE_DOWNLOAD_BASE: source.base,
      API_KEYS: `${API_KEY}:client`,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_EXECUTOR_OFFLINE_MS: '3000',
      UPDATE_APPLY_PENDING_TIMEOUT_MS: '60000',
    });
    const headers = { Authorization: `Bearer ${API_KEY}` };
    // 下载准备只操作数据卷，不要求执行器在线；准备完成后保持无执行器心跳以验证离线降级
    await setupStaged(gw.base, source, headers, '1.3.1', 'v1.3.1 说明');
    fs.rmSync(path.join(dataDir, 'update-executor.json'), { force: true });

    // 1) 执行器状态文件缺失 → 离线；apply 409 executor_unavailable
    let st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.json.executor.online, false);
    let ap = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, headers);
    assert.strictEqual(ap.status, 409, ap.raw);
    assert.strictEqual(ap.json.error.code, 'executor_unavailable');
    assert.ok(ap.json.error.message, '离线应给出可读原因');
    assert.strictEqual(ap.json.status.executor.online, false);
    assert.ok(!fs.existsSync(requestFilePath(dataDir)), '执行器离线时不得写请求文件');

    // 2) 状态文件损坏 → 降级离线，接口不崩溃
    fs.writeFileSync(path.join(dataDir, 'update-executor.json'), '{"heartbeatAt": broken', 'utf8');
    st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.status, 200, st.raw);
    assert.strictEqual(st.json.executor.online, false);
    assert.strictEqual(st.json.operation, null);
    ap = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, headers);
    assert.strictEqual(ap.status, 409);
    assert.strictEqual(ap.json.error.code, 'executor_unavailable');

    // 3) 新鲜心跳在线 → 过期后离线 → 刷新心跳恢复在线
    writeExecutor(dataDir, { operation: null });
    st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.json.executor.online, true, '新鲜心跳应判定在线（离线阈值已放大，避免慢机误判）');
    st = await waitFor(async () => {
      const r = await request(gw.base, 'GET', '/api/update/status', null, headers);
      return r.json && r.json.executor.online === false ? r.json : null;
    }, 9000, '超过离线阈值未刷新心跳判定离线');
    assert.strictEqual(st.executor.online, false);
    ap = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, headers);
    assert.strictEqual(ap.status, 409, ap.raw);
    assert.strictEqual(ap.json.error.code, 'executor_unavailable');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)));

    // 3b) 执行器离线时残留的 operation=running 不得被当作仍在进行：派生可读 interrupted 状态，
    //     应用/回退返回 executor_unavailable 而非 operation_in_progress；心跳恢复后以真实状态为准
    writeExecutor(dataDir, {
      heartbeatAt: '2020-01-01T00:00:00.000Z',
      previousVersion: '1.2.0',
      previousImage: managedPrevImage('1.2.0', 'aaaa1111-old'),
      previousImageId: 'sha256:oldimage',
      operation: {
        id: 'req-offline-running-0001', action: 'apply', targetVersion: '1.3.1', status: 'running',
        phase: 'building', message: '正在构建 v1.3.1 本地镜像',
        startedAt: '2020-01-01T00:00:00.000Z', finishedAt: null, rolledBack: false,
      },
    });
    st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.status, 200, st.raw);
    assert.strictEqual(st.json.executor.online, false);
    assert.ok(st.json.operation, '应返回派生操作状态');
    assert.strictEqual(st.json.operation.status, 'interrupted', '离线残留 running 应派生 interrupted，不得永久 running');
    assert.match(st.json.operation.message, /离线|中断/);
    assert.match(st.json.operation.message, /执行器/);
    assert.ok(!st.json.operation.message.includes('旧容器未受影响'));
    ap = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, headers);
    assert.strictEqual(ap.status, 409, ap.raw);
    assert.strictEqual(ap.json.error.code, 'executor_unavailable', '执行器离线时应返回 executor_unavailable 而非 operation_in_progress');
    assert.strictEqual(ap.json.status.operation.status, 'interrupted');
    const rbOffline = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, headers);
    assert.strictEqual(rbOffline.status, 409, rbOffline.raw);
    assert.strictEqual(rbOffline.json.error.code, 'executor_unavailable');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)), '离线中断状态不得写请求文件');

    // 执行器恢复新鲜心跳但操作仍为 running：以真实状态为准，重新视为进行中并拒绝冲突操作
    writeExecutor(dataDir, {
      previousVersion: '1.2.0',
      previousImage: managedPrevImage('1.2.0', 'aaaa1111-old'),
      previousImageId: 'sha256:oldimage',
      operation: {
        id: 'req-offline-running-0001', action: 'apply', targetVersion: '1.3.1', status: 'running',
        phase: 'building', message: '正在构建 v1.3.1 本地镜像',
        startedAt: new Date().toISOString(), finishedAt: null, rolledBack: false,
      },
    });
    st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.json.executor.online, true);
    assert.strictEqual(st.json.operation.status, 'running', '恢复心跳后应以执行器记录的真实状态为准');
    assert.strictEqual(st.json.operation.phase, 'building');
    ap = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, headers);
    assert.strictEqual(ap.status, 409, ap.raw);
    assert.strictEqual(ap.json.error.code, 'operation_in_progress');
    const dlStaleOnline = await request(gw.base, 'POST', '/api/update/download', { version: '1.3.1' }, headers);
    assert.strictEqual(dlStaleOnline.status, 409, dlStaleOnline.raw);
    assert.strictEqual(dlStaleOnline.json.error.code, 'operation_in_progress');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)));

    // 4) 在线后 apply 成功；执行器记录失败 → 状态可见失败与自动回滚；随后可重试生成新请求
    writeExecutor(dataDir, { operation: null });
    ap = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, headers);
    assert.strictEqual(ap.status, 200, ap.raw);
    const req1 = ap.json.request;
    const startedAt = new Date().toISOString();
    const finishedAt = new Date().toISOString();
    writeExecutor(dataDir, {
      operation: {
        id: req1.id, action: 'apply', targetVersion: '1.3.1', status: 'failed', phase: 'waiting_healthy',
        message: '新容器健康检查未通过（unhealthy）；已自动恢复旧容器', startedAt, finishedAt, rolledBack: true,
      },
    });
    st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.json.operation.status, 'failed');
    assert.strictEqual(st.json.operation.phase, 'waiting_healthy');
    assert.strictEqual(st.json.operation.rolledBack, true);
    assert.match(st.json.operation.message, /unhealthy/);
    assert.match(st.json.operation.message, /恢复/);
    assert.strictEqual(st.json.currentVersion, '1.3.0', '失败不得显示新版本');
    assert.strictEqual(st.json.updateAvailable, true, '失败后仍可重试');
    assert.strictEqual(st.json.staged.version, '1.3.1', '失败后保留已准备更新包信息');

    // 恢复旧容器也失败：状态透出备份容器标识与明确错误，仍允许重试
    writeExecutor(dataDir, {
      operation: {
        id: req1.id, action: 'apply', targetVersion: '1.3.1', status: 'failed', phase: 'waiting_healthy',
        message: '新容器未保持运行（状态：exited）；恢复旧容器失败：启动旧容器失败（HTTP 500）（备份容器 aiwork-update-backup-abc）',
        startedAt, finishedAt, rolledBack: false, backupContainer: 'aiwork-update-backup-abc',
      },
    });
    st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.json.operation.status, 'failed');
    assert.strictEqual(st.json.operation.rolledBack, false);
    assert.strictEqual(st.json.operation.backupContainer, 'aiwork-update-backup-abc',
      '状态接口应透出备份容器标识供排障');
    assert.match(st.json.operation.message, /恢复旧容器失败/);
    assert.match(st.json.operation.message, /aiwork-update-backup-abc/);
    assert.strictEqual(st.json.currentVersion, '1.3.0', '恢复失败不得伪报新版本或旧服务正常');
    assert.strictEqual(st.json.updateAvailable, true);
    assert.strictEqual(st.json.staged.version, '1.3.1');

    ap = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, headers);
    assert.strictEqual(ap.status, 200, `失败后应允许重试：${ap.raw}`);
    const req2 = ap.json.request;
    assert.notStrictEqual(req2.id, req1.id, '重试应生成新的请求 ID');
    assert.strictEqual(readJson(requestFilePath(dataDir)).id, req2.id, '请求文件应原子替换为新请求');
    st = await request(gw.base, 'GET', '/api/update/status', null, headers);
    assert.strictEqual(st.json.operation.status, 'running');
    assert.strictEqual(st.json.operation.phase, 'queued');
    assert.strictEqual(st.json.operation.id, req2.id);
    console.log('  ✓ 缺失/损坏/过期离线降级与可读 409 / 失败与自动回滚状态展示 / 失败后可重试');
  } finally {
    if (gw) await gw.stop();
    await source.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRollbackApi() {
  console.log('[Test 3] 回退接口：管理权限/确认与目标校验/无上一版本/离线/镜像缺失/并发与进行中冲突/原子请求/状态持久化与损坏恢复...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-rollback-api-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  let gw;
  const gwEnv = {
    UPDATE_SOURCE_API_BASE: source.base,
    UPDATE_SOURCE_DOWNLOAD_BASE: source.base,
    API_KEYS: `${API_KEY}:client`,
    ADMIN_PASSWORD: ADMIN_PASS,
    UPDATE_CHECK_ENABLED: '0',
    UPDATE_EXECUTOR_OFFLINE_MS: '60000',
    UPDATE_APPLY_PENDING_TIMEOUT_MS: '60000',
    // 模拟受管升级后网关进程运行 v1.3.1（新容器自带的构建版本）
    GATEWAY_VERSION: '1.3.1',
  };
  try {
    gw = await startGateway(dataDir, gwEnv);
    const login = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    assert.strictEqual(login.status, 200, login.raw);
    let adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
    const invHeaders = { Authorization: `Bearer ${API_KEY}` };

    // ---- 权限与方法 ----
    const anon = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true });
    assert([401, 403].includes(anon.status), `未授权回退应被拒绝，实际 ${anon.status}`);
    const inv = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, invHeaders);
    assert.strictEqual(inv.status, 403, `仅调用凭据回退应 403，实际 ${inv.status}`);
    const getRollback = await request(gw.base, 'GET', '/api/update/rollback', null, adminHeaders);
    assert.strictEqual(getRollback.status, 405, '回退接口只接受 POST');
    const badJson = await request(gw.base, 'POST', '/api/update/rollback', null, adminHeaders, '{not json');
    assert.strictEqual(badJson.status, 400, badJson.raw);
    assert.strictEqual(badJson.json.ok, false);
    assert.strictEqual(badJson.json.error.code, 'invalid_body');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)), '未通过校验不得写请求文件');

    // ---- 确认标记与目标格式 ----
    for (const body of [
      { version: '1.2.0' },
      { version: '1.2.0', confirm: false },
      { version: '1.2.0', confirm: 'true' },
      {},
    ]) {
      const r = await request(gw.base, 'POST', '/api/update/rollback', body, adminHeaders);
      assert.strictEqual(r.status, 400, `缺少明确确认应 400：${JSON.stringify(body)} -> ${r.status} ${r.raw}`);
      assert.strictEqual(r.json.error.code, 'confirmation_required');
      assert.ok(r.json.error.message);
    }
    for (const body of [
      { version: 'v1.2.0', confirm: true },
      { version: '../1.2.0', confirm: true },
      { version: '1.2', confirm: true },
      { version: 120, confirm: true },
      { confirm: true },
    ]) {
      const r = await request(gw.base, 'POST', '/api/update/rollback', body, adminHeaders);
      assert.strictEqual(r.status, 400, `非法目标版本应 400：${JSON.stringify(body)} -> ${r.status} ${r.raw}`);
      assert.strictEqual(r.json.error.code, 'invalid_target_version');
    }
    assert.ok(!fs.existsSync(requestFilePath(dataDir)));

    // ---- 执行器离线：即使记录有上一版本也不得写请求 ----
    writeExecutor(dataDir, {
      heartbeatAt: '2020-01-01T00:00:00.000Z',
      currentVersion: '1.3.1',
      previousVersion: '1.2.0',
      previousImage: managedPrevImage('1.2.0'),
      previousImageId: 'sha256:oldimage',
    });
    let st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.status, 200, st.raw);
    assert.strictEqual(st.json.executor.online, false);
    assert.strictEqual(st.json.previousVersion, '1.2.0', '状态应显示记录的上一版本');
    let rb = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(rb.status, 409, rb.raw);
    assert.strictEqual(rb.json.error.code, 'executor_unavailable');
    assert.ok(rb.json.error.message, '离线应给出可读原因');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)), '执行器离线时不得写请求文件');

    // ---- 执行器在线、无上一版本 ----
    writeExecutor(dataDir, {
      currentVersion: '1.3.1', currentImage: 'aiwork-gateway:update-v1.3.1-aaaa1111-xyz',
      currentImageId: 'sha256:newimage',
    });
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.json.executor.online, true);
    assert.strictEqual(st.json.previousVersion, null);
    assert.strictEqual(st.json.rollbackAvailable, false);
    rb = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(rb.status, 409, rb.raw);
    assert.strictEqual(rb.json.error.code, 'no_previous_version');
    assert.match(rb.json.error.message, /上一版本/);
    assert.strictEqual(rb.json.status.previousVersion, null);
    assert.ok(!fs.existsSync(requestFilePath(dataDir)));

    // ---- 在线、有上一版本：状态字段、目标不符、镜像元数据缺失 ----
    const execWithPrev = (extra = {}) => ({
      currentVersion: '1.3.1',
      currentImage: 'aiwork-gateway:update-v1.3.1-aaaa1111-xyz',
      currentImageId: 'sha256:newimage',
      previousVersion: '1.2.0',
      previousImage: managedPrevImage('1.2.0'),
      previousImageId: 'sha256:oldimage',
      whatsNew: { version: '1.3.1', notes: 'v1.3.1 本次更新说明', appliedAt: new Date().toISOString() },
      ...extra,
    });
    writeExecutor(dataDir, execWithPrev());
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.json.previousVersion, '1.2.0');
    assert.strictEqual(st.json.rollbackAvailable, true, '有上一版本与镜像信息时状态应标记可回退');
    assert.strictEqual(st.json.whatsNew.version, '1.3.1');
    assertNoCredentials(st.raw, '回退状态响应');

    rb = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.1', confirm: true }, adminHeaders);
    assert.strictEqual(rb.status, 409, rb.raw);
    assert.strictEqual(rb.json.error.code, 'rollback_target_mismatch');
    assert.match(rb.json.error.message, /v1\.2\.0/, '应告知只能回退到记录的上一版本');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)));

    writeExecutor(dataDir, execWithPrev({ previousImage: null, previousImageId: null }));
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.json.previousVersion, '1.2.0');
    assert.strictEqual(st.json.rollbackAvailable, false, '上一版本镜像信息缺失时不应标记可回退');
    rb = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(rb.status, 409, rb.raw);
    assert.strictEqual(rb.json.error.code, 'previous_image_missing');
    assert.match(rb.json.error.message, /镜像/);
    assert.ok(!fs.existsSync(requestFilePath(dataDir)), '镜像元数据缺失不得写请求文件');

    // 仅有可变 tag、缺少不可变镜像 ID 时同样不可回退（不得把可变 tag 当回退依据）
    writeExecutor(dataDir, execWithPrev({ previousImageId: null }));
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.json.previousVersion, '1.2.0');
    assert.strictEqual(st.json.rollbackAvailable, false, '缺少不可变镜像 ID 时不应标记可回退');
    rb = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(rb.status, 409, rb.raw);
    assert.strictEqual(rb.json.error.code, 'previous_image_missing');
    assert.ok(!fs.existsSync(requestFilePath(dataDir)), '缺少镜像 ID 不得写请求文件');

    // 可变 tag / 旧式标签 / 其他实例受管标签 / 非法镜像 ID：与执行器同口径拒绝，不标记可回退也不写请求
    const untrustedCases = [
      { label: '可变 tag latest', previousImage: 'aiwork-gateway:latest', previousImageId: 'sha256:oldimage' },
      { label: '旧式无实例标识标签', previousImage: 'aiwork-gateway:update-v1.3.1-aaaa1111-xyz', previousImageId: 'sha256:oldimage' },
      { label: '旧式 update-aiwork 标签', previousImage: 'aiwork-gateway:update-aiwork-v1.2.0-old', previousImageId: 'sha256:oldimage' },
      {
        label: '其他实例受管标签',
        previousImage: `${managedImagePrefixFor('other')}v1.2.0-aaaa1111-base`,
        previousImageId: 'sha256:oldimage',
      },
      { label: '非法镜像 ID', previousImage: managedPrevImage('1.2.0'), previousImageId: 'bad id!' },
    ];
    for (const uc of untrustedCases) {
      writeExecutor(dataDir, execWithPrev({
        previousImage: uc.previousImage,
        previousImageId: uc.previousImageId,
      }));
      st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
      assert.strictEqual(st.json.previousVersion, '1.2.0');
      assert.strictEqual(st.json.rollbackAvailable, false, `${uc.label}: 不合法上一版本镜像不得标记可回退`);
      rb = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
      assert.strictEqual(rb.status, 409, `${uc.label}: ${rb.raw}`);
      assert.strictEqual(rb.json.error.code, 'previous_image_untrusted', `${uc.label}: ${rb.raw}`);
      assert.match(rb.json.error.message, /受管|不属于|拒绝/, `${uc.label}: ${rb.json.error.message}`);
      assert.ok(!fs.existsSync(requestFilePath(dataDir)), `${uc.label}: 不得写请求文件`);
    }

    // ---- 执行器重启恢复后的失败回退：仍归类为回退并保留目标版本 ----
    writeExecutor(dataDir, execWithPrev({
      operation: {
        id: 'req-rb-recovered-0001', action: 'rollback', targetVersion: '1.2.0', status: 'failed',
        phase: 'interrupted', message: '检测到上次回退遗留的备份容器；已恢复回退前容器（备份 aiwork-update-backup-x）',
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
        rolledBack: true, backupContainer: 'aiwork-update-backup-x',
      },
    }));
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.status, 200, st.raw);
    assert.strictEqual(st.json.operation.action, 'rollback', '恢复失败的回退仍应归类为回退');
    assert.strictEqual(st.json.operation.targetVersion, '1.2.0', '恢复失败应保留原回退目标版本');
    assert.strictEqual(st.json.operation.status, 'failed');
    assert.strictEqual(st.json.operation.rolledBack, true);
    assert.match(st.json.operation.message, /回退/);
    assert.strictEqual(st.json.currentVersion, '1.3.1');
    assert.strictEqual(st.json.previousVersion, '1.2.0');

    // ---- 并发重复回退：仅一个成功写请求，另一个 409 operation_in_progress ----
    writeExecutor(dataDir, execWithPrev());
    const [ra, rb2] = await Promise.all([
      request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders),
      request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders),
    ]);
    const okRes = ra.status === 200 ? ra : rb2;
    const conflictRes = ra.status === 409 ? ra : rb2;
    assert.strictEqual(okRes.status, 200, `并发回退应仅一个成功：A=${ra.status} B=${rb2.status}`);
    assert.strictEqual(conflictRes.status, 409, `另一个并发回退应 409：A=${ra.status} B=${rb2.status}`);
    assert.strictEqual(conflictRes.json.error.code, 'operation_in_progress');
    assert.ok(conflictRes.json.error.message, '冲突应可读');
    assert.strictEqual(okRes.headers['cache-control'], 'no-store');

    const reqObj = okRes.json.request;
    assert.match(reqObj.id, /^req-[a-z0-9]+-[0-9a-f]{16}$/);
    assert.strictEqual(reqObj.action, 'rollback');
    assert.strictEqual(reqObj.targetVersion, '1.2.0');
    assert.ok(Number.isFinite(Date.parse(reqObj.requestedAt)));
    assert.strictEqual(okRes.json.ok, true);
    assert.strictEqual(okRes.json.operation.id, reqObj.id);
    assert.strictEqual(okRes.json.operation.action, 'rollback');
    assert.strictEqual(okRes.json.operation.targetVersion, '1.2.0');
    assert.strictEqual(okRes.json.operation.status, 'running');
    assert.strictEqual(okRes.json.operation.phase, 'queued');
    assert.strictEqual(okRes.json.previousVersion, '1.2.0');
    assert.strictEqual(okRes.json.whatsNew.version, '1.3.1');
    assert.strictEqual(okRes.json.executor.online, true);
    assertNoCredentials(okRes.raw, '回退响应');

    // 原子请求文件契约（action rollback + 目标版本 + 请求 ID）
    assert.ok(fs.existsSync(requestFilePath(dataDir)), '应写入原子回退请求文件');
    const diskReq = readJson(requestFilePath(dataDir));
    assert.strictEqual(diskReq.schemaVersion, 1);
    assert.strictEqual(diskReq.id, reqObj.id);
    assert.strictEqual(diskReq.action, 'rollback');
    assert.strictEqual(diskReq.targetVersion, '1.2.0');
    assert.strictEqual(diskReq.requestedAt, reqObj.requestedAt);
    assertNoCredentials(fs.readFileSync(requestFilePath(dataDir), 'utf8'), '回退请求文件');
    const gwState = readJson(path.join(dataDir, 'update-state.json'));
    assert.strictEqual(gwState.pendingRequest.id, reqObj.id);
    assert.strictEqual(gwState.pendingRequest.action, 'rollback');
    assert.strictEqual(gwState.pendingRequest.targetVersion, '1.2.0');
    assert.ok(!fs.readdirSync(dataDir).some((f) => f.includes('.tmp')), '原子写后不应残留临时文件');

    // 进行中：重复回退、应用、下载均 409 冲突且不改写请求文件
    const dup = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(dup.status, 409, dup.raw);
    assert.strictEqual(dup.json.error.code, 'operation_in_progress');
    const applyDuringRb = await request(gw.base, 'POST', '/api/update/apply', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(applyDuringRb.status, 409, applyDuringRb.raw);
    assert.strictEqual(applyDuringRb.json.error.code, 'operation_in_progress');
    const dlDuringRb = await request(gw.base, 'POST', '/api/update/download', { version: '1.2.0' }, adminHeaders);
    assert.strictEqual(dlDuringRb.status, 409, dlDuringRb.raw);
    assert.strictEqual(dlDuringRb.json.error.code, 'operation_in_progress');
    assert.strictEqual(readJson(requestFilePath(dataDir)).id, reqObj.id, '冲突请求不得覆盖已有请求文件');

    // ---- 网关重启：pendingRequest 的 rollback 动作应保留并继续展示进行中 ----
    await gw.stop();
    gw = await startGateway(dataDir, gwEnv);
    const login2 = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    adminHeaders = { Cookie: login2.headers['set-cookie'][0].split(';')[0] };
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.status, 200, st.raw);
    assert.ok(st.json.operation, '重启后应保留待执行回退请求状态');
    assert.strictEqual(st.json.operation.id, reqObj.id);
    assert.strictEqual(st.json.operation.action, 'rollback');
    assert.strictEqual(st.json.operation.targetVersion, '1.2.0');
    assert.strictEqual(st.json.operation.status, 'running');
    assert.strictEqual(st.json.operation.phase, 'queued');
    const dupAfterRestart = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(dupAfterRestart.status, 409, dupAfterRestart.raw);
    assert.strictEqual(dupAfterRestart.json.error.code, 'operation_in_progress');

    // ---- 执行器接手：阶段进度可见，冲突操作仍拒绝 ----
    const startedAt = new Date().toISOString();
    const execProgress = (opExtra = {}) => execWithPrev({
      operation: {
        id: reqObj.id, action: 'rollback', targetVersion: '1.2.0', status: 'running',
        phase: 'replacing', message: '正在优雅停止并替换网关容器',
        startedAt, finishedAt: null, rolledBack: false,
        ...opExtra,
      },
    });
    writeExecutor(dataDir, execProgress());
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.json.operation.id, reqObj.id);
    assert.strictEqual(st.json.operation.action, 'rollback');
    assert.strictEqual(st.json.operation.status, 'running');
    assert.strictEqual(st.json.operation.phase, 'replacing');
    assert.strictEqual(st.json.operation.message, '正在优雅停止并替换网关容器');
    assert.strictEqual(st.json.currentVersion, '1.3.1', '回退成功前仍显示当前版本');
    assert.strictEqual(st.json.previousVersion, '1.2.0');
    const rbDuring = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(rbDuring.status, 409, rbDuring.raw);
    assert.strictEqual(rbDuring.json.error.code, 'operation_in_progress');

    // ---- 回退成功：当前/上一版本互换、whatsNew 清空不展示旧说明 ----
    const finishedAt = new Date().toISOString();
    writeExecutor(dataDir, {
      currentVersion: '1.2.0',
      currentImage: 'aiwork-gateway:latest',
      currentImageId: 'sha256:oldimage',
      previousVersion: '1.3.1',
      previousImage: managedPrevImage('1.3.1', 'aabbccdd-xyz'),
      previousImageId: 'sha256:newimage',
      whatsNew: null,
      handledRequestIds: [reqObj.id],
      operation: {
        id: reqObj.id, action: 'rollback', targetVersion: '1.2.0', status: 'succeeded', phase: 'done',
        message: '已回退到 v1.2.0', startedAt, finishedAt, rolledBack: false, backupContainer: null,
      },
    });
    // 回退成功后容器同样被替换：用 v1.2.0 进程重启网关夹具模拟新容器自报版本
    await gw.stop();
    gw = await startGateway(dataDir, { ...gwEnv, GATEWAY_VERSION: '1.2.0' });
    const loginRb = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    adminHeaders = { Cookie: loginRb.headers['set-cookie'][0].split(';')[0] };
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.status, 200, st.raw);
    assert.strictEqual(st.json.currentVersion, '1.2.0', '回退成功后状态应反映上一版本');
    assert.strictEqual(st.json.previousVersion, '1.3.1', '回退成功后当前与上一版本互换');
    assert.strictEqual(st.json.rollbackAvailable, true, '互换后仍允许再切回');
    assert.strictEqual(st.json.operation.status, 'succeeded');
    assert.strictEqual(st.json.operation.action, 'rollback');
    assert.strictEqual(st.json.operation.phase, 'done');
    assert.strictEqual(st.json.operation.message, '已回退到 v1.2.0');
    assert.strictEqual(st.json.whatsNew, null, '回退后不得展示不合当前版本的本次更新说明');
    assertNoCredentials(st.raw, '回退成功状态响应');

    // 成功后重复提交旧目标：目标已不再是记录的上一版本 → 409 且不改写请求
    const oldAgain = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(oldAgain.status, 409, oldAgain.raw);
    assert.strictEqual(oldAgain.json.error.code, 'rollback_target_mismatch');
    assert.strictEqual(readJson(requestFilePath(dataDir)).id, reqObj.id, '拒绝的重复回退不得改写请求文件');

    // 允许再切回：新请求 ID + action rollback + 目标为互换后的上一版本
    const back = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(back.status, 200, back.raw);
    assert.strictEqual(back.json.request.action, 'rollback');
    assert.strictEqual(back.json.request.targetVersion, '1.3.1');
    assert.notStrictEqual(back.json.request.id, reqObj.id, '再次切回应生成新的请求 ID');
    assert.strictEqual(back.json.operation.action, 'rollback');
    assert.strictEqual(back.json.operation.targetVersion, '1.3.1');
    assert.strictEqual(back.json.operation.status, 'running');
    const diskReq2 = readJson(requestFilePath(dataDir));
    assert.strictEqual(diskReq2.id, back.json.request.id);
    assert.strictEqual(diskReq2.action, 'rollback');
    assert.strictEqual(diskReq2.targetVersion, '1.3.1');
    const applyDuringBack = await request(gw.base, 'POST', '/api/update/apply', { version: '1.3.1', confirm: true }, adminHeaders);
    assert.strictEqual(applyDuringBack.status, 409, applyDuringBack.raw);
    assert.strictEqual(applyDuringBack.json.error.code, 'operation_in_progress');

    // ---- 网关状态文件损坏恢复：仍可从执行器状态读取上一版本并接受回退 ----
    await gw.stop();
    fs.writeFileSync(path.join(dataDir, 'update-state.json'), '{broken gateway state', 'utf8');
    writeExecutor(dataDir, execWithPrev({ previousVersion: '1.2.0', previousImage: managedPrevImage('1.2.0') }));
    gw = await startGateway(dataDir, gwEnv);
    const login3 = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    adminHeaders = { Cookie: login3.headers['set-cookie'][0].split(';')[0] };
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.status, 200, st.raw);
    assert.strictEqual(st.json.checkedAt, null, '网关状态损坏按尚未检查降级');
    assert.strictEqual(st.json.previousVersion, '1.2.0');
    assert.strictEqual(st.json.rollbackAvailable, true);
    const afterCorrupt = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.2.0', confirm: true }, adminHeaders);
    assert.strictEqual(afterCorrupt.status, 200, `网关状态损坏时回退仍应可用：${afterCorrupt.raw}`);
    assert.strictEqual(afterCorrupt.json.request.action, 'rollback');
    assert.strictEqual(afterCorrupt.json.request.targetVersion, '1.2.0');
    assert.strictEqual(readJson(requestFilePath(dataDir)).id, afterCorrupt.json.request.id);
    console.log('  ✓ 权限/确认/格式/无上一版本/离线/目标不符/镜像缺失/并发冲突/回退请求原子契约/重启与损坏恢复/版本互换与清空本次更新');
  } finally {
    if (gw) await gw.stop();
    await source.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testStagedNotExposedWhenGatewayBecomesUpToDate() {
  console.log('[Test 4] 执行器已成功升级到新版本后：过期 staged 不再作为待应用暴露并清理元数据/文件...');
  const { UpdateService, UPDATES_DIRNAME, STAGED_FILENAME } = require('../src/update-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-staged-stale-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(path.join(dataDir, UPDATES_DIRNAME), { recursive: true });
  try {
    const now = new Date().toISOString();
    const stagedBuf = Buffer.alloc(321, 7);
    const stagedPath = path.join(dataDir, UPDATES_DIRNAME, STAGED_FILENAME);
    fs.writeFileSync(stagedPath, stagedBuf);
    writeJsonAtomic(path.join(dataDir, 'update-state.json'), {
      schemaVersion: 1,
      currentVersion: '1.3.0',
      etag: '"staged-stale-etag"',
      checkedAt: now,
      lastSuccessAt: now,
      latestVersion: '1.3.1',
      latestTag: 'v1.3.1',
      releaseNotes: 'v1.3.1 更新说明',
      releaseUrl: `https://github.com/${REPO}/releases/tag/v1.3.1`,
      publishedAt: null,
      checkError: null,
      staged: {
        version: '1.3.1',
        tag: 'v1.3.1',
        sha256: 'b'.repeat(64),
        bytes: stagedBuf.length,
        preparedAt: now,
      },
      download: { status: 'idle', version: '1.3.1', error: null, startedAt: now, finishedAt: now },
      operation: null,
      executor: { online: false, heartbeatAt: null },
      previousVersion: null,
      whatsNew: null,
      pendingRequest: null,
    });
    // 启动时执行器仍在线报告旧版本：可更新关系成立，_load 应保留已准备元数据
    writeExecutor(dataDir, { currentVersion: '1.3.0' });
    const svc = new UpdateService({
      dataDir,
      currentVersion: '1.3.0',
      isEnabled: () => false,
      log: () => {},
    });
    const before = svc.getStatus();
    assert.strictEqual(before.updateAvailable, true);
    assert.strictEqual(before.staged && before.staged.version, '1.3.1', '升级前应暴露已准备更新包');

    // 随后执行器落成功状态：容器已被替换，用 v1.3.1 进程重建服务实例（模拟新容器里的网关）
    writeExecutor(dataDir, {
      currentVersion: '1.3.1',
      previousVersion: '1.3.0',
      whatsNew: { version: '1.3.1', notes: 'v1.3.1 更新说明', appliedAt: now },
      operation: {
        id: 'req-staged-stale-0001', action: 'apply', targetVersion: '1.3.1', status: 'succeeded',
        phase: 'done', message: '已更新到 v1.3.1', startedAt: now, finishedAt: now,
        rolledBack: false, backupContainer: null,
      },
    });
    const svc2 = new UpdateService({
      dataDir,
      currentVersion: '1.3.1',
      isEnabled: () => false,
      log: () => {},
    });
    // 启动加载即清理不再匹配的 staged 元数据与源码包文件（新容器进程启动自净）
    assert.strictEqual(readJson(path.join(dataDir, 'update-state.json')).staged, null,
      '启动加载应清理不再匹配的 staged 元数据');
    assert.ok(!fs.existsSync(stagedPath), '启动加载应清理过期 staged 源码包文件');
    const st = svc2.getStatus();
    assert.strictEqual(st.currentVersion, '1.3.1');
    assert.strictEqual(st.relation, 'up_to_date');
    assert.strictEqual(st.updateAvailable, false);
    assert.strictEqual(st.staged, null, '已是最新版本时不得把过期 staged 暴露为待应用更新');
    // GET 纯读：连续两次 GET 之间持久化状态必须逐字节不变
    const diskBeforeRaw = fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8');
    svc2.getStatus();
    assert.strictEqual(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'), diskBeforeRaw,
      'GET 状态纯读不得改写持久化状态');
    // 非 GET 路径（下载接口校验入口）对已是最新版本返回无可用更新
    const cleaned = await svc2.download({ version: '1.3.1' });
    assert.strictEqual(cleaned.statusCode, 409, '已是最新后下载请求应返回无可用更新');
    assert.strictEqual(cleaned.error.code, 'no_update_available');
    assert.ok(!fs.existsSync(stagedPath), '过期 staged 源码包文件不得残留');
    const disk = readJson(path.join(dataDir, 'update-state.json'));
    assert.strictEqual(disk.staged, null, '持久化状态中的过期 staged 元数据应清理');
    assert.ok(fs.statSync(path.join(dataDir, 'update-state.json')).size < 8192, '清理后状态文件保持有界');
    console.log('  ✓ 升级完成后 GET 不再暴露待应用 staged 且保持纯读；非 GET 路径清理过期元数据与源码包文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testPendingCleanupAndOfflineDerivation() {
  console.log('[Test 5] pendingRequest 终态/已接手/超时清理不阻塞下载；真实过期心跳 + running 操作派生 interrupted；GET 纯读...');
  const { UpdateService, UPDATES_DIRNAME, STAGED_FILENAME } = require('../src/update-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-pending-'));
  const dataDir = path.join(dir, 'data');
  const updatesDir = path.join(dataDir, UPDATES_DIRNAME);
  fs.mkdirSync(updatesDir, { recursive: true });
  const statePath = path.join(dataDir, 'update-state.json');
  const stagedPath = path.join(updatesDir, STAGED_FILENAME);
  const stagedBuf = Buffer.alloc(113, 5);
  fs.writeFileSync(stagedPath, stagedBuf);
  const now = new Date().toISOString();
  const makeState = (pending = null) => ({
    schemaVersion: 1,
    currentVersion: '1.3.0',
    etag: '"pending-etag"',
    checkedAt: now,
    lastSuccessAt: now,
    latestVersion: '1.3.1',
    latestTag: 'v1.3.1',
    releaseNotes: 'v1.3.1 更新说明',
    releaseUrl: `https://github.com/${REPO}/releases/tag/v1.3.1`,
    publishedAt: null,
    checkError: null,
    staged: {
      version: '1.3.1',
      tag: 'v1.3.1',
      sha256: 'a'.repeat(64),
      bytes: stagedBuf.length,
      preparedAt: now,
    },
    download: { status: 'idle', version: '1.3.1', error: null, startedAt: now, finishedAt: now },
    operation: null,
    executor: { online: false, heartbeatAt: null },
    previousVersion: null,
    whatsNew: null,
    pendingRequest: pending,
  });
  const writeState = (pending) => writeJsonAtomic(statePath, makeState(pending));
  const writeExec = (extra = {}) => writeJsonAtomic(path.join(dataDir, 'update-executor.json'), {
    schemaVersion: 1,
    heartbeatAt: new Date().toISOString(),
    pid: 4321,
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
  });
  const makeService = () => new UpdateService({
    dataDir,
    currentVersion: '1.3.0',
    isEnabled: () => false,
    apiBase: 'http://127.0.0.1:1',
    downloadBase: 'http://127.0.0.1:1',
    log: () => {},
  });
  try {
    // 1) 提交应用请求 → pending 生效；执行器到达终态匹配 id 后非 GET 路径清理 pending，不阻塞下载校验
    writeState(null);
    writeExec({ operation: null });
    let svc = makeService();
    const ap = svc.apply({ version: '1.3.1', confirm: true });
    assert.strictEqual(ap.statusCode, 200, JSON.stringify(ap.body && ap.body.error));
    const reqId = ap.body.request.id;
    assert.strictEqual(readJson(statePath).pendingRequest.id, reqId);
    let st = svc.getStatus();
    assert.strictEqual(st.operation.status, 'running');
    assert.strictEqual(st.operation.phase, 'queued');

    writeJsonAtomic(path.join(dataDir, 'update-request.json'), {
      schemaVersion: 1, id: reqId, action: 'apply', targetVersion: '1.3.1', requestedAt: now,
    });
    const failedAt = new Date().toISOString();
    writeExec({
      operation: {
        id: reqId, action: 'apply', targetVersion: '1.3.1', status: 'failed', phase: 'building',
        message: '构建失败；旧容器未受影响，可重试', startedAt: now, finishedAt: failedAt, rolledBack: false,
      },
      handledRequestIds: [reqId],
    });
    st = svc.getStatus();
    assert.strictEqual(st.operation.status, 'failed');
    assert.strictEqual(st.operation.id, reqId);
    assert.strictEqual(readJson(statePath).pendingRequest.id, reqId, 'GET 纯读不得改写持久化 pendingRequest');

    // 非 GET 路径（下载接口校验）清理已匹配终态的 pending；wrong version 返回 400 而非被残留 queued 阻塞成 409
    const wrongDl = await svc.download({ version: '1.2.0' });
    assert.strictEqual(wrongDl.statusCode, 400, `终态后下载校验不得被残留 pending 阻塞：${JSON.stringify(wrongDl.error)}`);
    assert.strictEqual(wrongDl.error.code, 'invalid_target_version');
    const diskAfterClean = readJson(statePath);
    assert.strictEqual(diskAfterClean.pendingRequest, null, '终态匹配后应清理持久化 pendingRequest');

    // 即使执行器随后清空操作记录，GET 状态也不得再合成 queued/interrupted
    writeExec({ operation: null, handledRequestIds: [] });
    st = svc.getStatus();
    assert.strictEqual(st.operation, null, 'pending 清理后执行器无操作时不得伪造 queued/interrupted');

    // 2) 执行器 handledRequestIds 已命中 id、但 operation 已清空：GET 纯读忽略 pending，非 GET 清理持久化
    const stalePending = { id: 'req-handled-old-0001', action: 'apply', targetVersion: '1.3.1', requestedAt: new Date().toISOString() };
    writeState(stalePending);
    writeJsonAtomic(path.join(dataDir, 'update-request.json'), {
      schemaVersion: 1, id: stalePending.id, action: 'apply', targetVersion: '1.3.1', requestedAt: stalePending.requestedAt,
    });
    writeExec({ operation: null, handledRequestIds: [stalePending.id] });
    svc = makeService();
    assert.strictEqual(readJson(statePath).pendingRequest, null, '_load 应清理执行器已处理/已接手的 pending');
    st = svc.getStatus();
    assert.strictEqual(st.operation, null, '执行器已处理过的请求不得再由 pending 合成 queued');
    const wrongDl2 = await svc.download({ version: '1.2.0' });
    assert.strictEqual(wrongDl2.statusCode, 400);
    assert.strictEqual(wrongDl2.error.code, 'invalid_target_version');

    // 3) 超过兜底超时的 pending：GET 不再展示 queued，非 GET 清理；按请求 id 清理匹配的请求文件
    const oldPending = { id: 'req-expired-old-0002', action: 'apply', targetVersion: '1.3.1', requestedAt: '2020-01-01T00:00:00.000Z' };
    writeState(oldPending);
    writeJsonAtomic(path.join(dataDir, 'update-request.json'), {
      schemaVersion: 1, id: oldPending.id, action: 'apply', targetVersion: '1.3.1', requestedAt: oldPending.requestedAt,
    });
    writeExec({ operation: null });
    svc = makeService();
    assert.strictEqual(readJson(statePath).pendingRequest, null, '_load 应清理已超时的 pending');
    assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')),
      '超时 pending 清理时应按请求 id 删除对应的 update-request.json，防止执行器迟到执行');
    st = svc.getStatus();
    assert.strictEqual(st.operation, null, '超时 pending 不得继续阻塞/展示为 queued');
    const wrongDl3 = await svc.download({ version: '1.2.0' });
    assert.strictEqual(wrongDl3.statusCode, 400);
    assert.strictEqual(wrongDl3.error.code, 'invalid_target_version');

    // 3b) 超时 pending 但请求文件已被新请求替换：只丢 pending，不误删新请求文件
    const newReqId = 'req-new-after-timeout-0003';
    writeState(oldPending);
    writeJsonAtomic(path.join(dataDir, 'update-request.json'), {
      schemaVersion: 1, id: newReqId, action: 'apply', targetVersion: '1.3.1', requestedAt: now,
    });
    writeExec({ operation: null });
    svc = makeService();
    assert.strictEqual(readJson(statePath).pendingRequest, null, '_load 应清理已超时的 pending');
    const preservedReq = readJson(path.join(dataDir, 'update-request.json'));
    assert.strictEqual(preservedReq.id, newReqId, '超时 pending 清理不得误删已被新请求替换的请求文件');
    assert.ok(fs.existsSync(path.join(dataDir, 'update-request.json')));

    // 3c) GET 纯读不得删除超时请求文件；非 GET 路径才按 id 清理
    writeState(null);
    writeJsonAtomic(path.join(dataDir, 'update-request.json'), {
      schemaVersion: 1, id: oldPending.id, action: 'apply', targetVersion: '1.3.1', requestedAt: oldPending.requestedAt,
    });
    writeExec({ operation: null });
    svc = makeService();
    svc.state.pendingRequest = { ...oldPending };
    st = svc.getStatus();
    assert.strictEqual(st.operation, null, '超时 pending 不得展示为 queued');
    assert.ok(fs.existsSync(path.join(dataDir, 'update-request.json')), 'GET 纯读不得删除超时请求文件');
    assert.strictEqual(readJson(statePath).pendingRequest, null, 'GET 纯读不得改写持久化状态');
    const wrongDl4 = await svc.download({ version: '1.2.0' });
    assert.strictEqual(wrongDl4.error.code, 'invalid_target_version');
    assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')), '非 GET 路径按 id 清理超时请求文件');

    // 4) 真实过期 heartbeat + running 操作（无 pending）：由 _offlineAwareOperation 派生 interrupted；恢复心跳恢复真实状态
    writeState(null);
    writeExec({ operation: null });
    fs.rmSync(path.join(dataDir, 'update-request.json'), { force: true });
    const runningOp = {
      id: 'req-stale-heartbeat-0003', action: 'apply', targetVersion: '1.3.1', status: 'running',
      phase: 'building', message: '正在构建 v1.3.1 本地镜像', startedAt: now, finishedAt: null, rolledBack: false,
    };
    writeExec({ heartbeatAt: '2020-01-01T00:00:00.000Z', operation: runningOp });
    svc = makeService();
    st = svc.getStatus();
    assert.strictEqual(st.executor.online, false);
    assert.strictEqual(st.operation.status, 'interrupted', '过期心跳下残留 running 操作应派生 interrupted');
    assert.strictEqual(st.operation.id, runningOp.id);
    assert.strictEqual(st.operation.phase, 'building');
    assert.match(st.operation.message, /执行器已离线/);
    assert.match(st.operation.message, /中断/);
    assert.match(st.operation.message, /最后阶段：building/);
    assert.strictEqual(readJson(statePath).pendingRequest, null);
    assert.strictEqual(readJson(path.join(dataDir, 'update-executor.json')).operation.status, 'running', 'GET 不得改写执行器状态');

    writeExec({ heartbeatAt: new Date().toISOString(), operation: runningOp });
    st = svc.getStatus();
    assert.strictEqual(st.executor.online, true);
    assert.strictEqual(st.operation.status, 'running', '恢复新鲜心跳后以执行器真实状态为准');
    assert.strictEqual(st.operation.phase, 'building');
    console.log('  ✓ 终态/已接手/超时 pending 均被清理且 GET 纯读；真实过期心跳 + running 操作派生 interrupted 并在心跳恢复后还原');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testNonDefaultContainerNameRollback() {
  console.log('[Test 6] 非 aiwork 容器名（CONTAINER_NAME=aiwork-2）：网关按真实容器名派生受管镜像标识，状态可回退且接口接受回退...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-container-name-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  let gw;
  try {
    gw = await startGateway(dataDir, {
      CONTAINER_NAME: 'aiwork-2',
      UPDATE_SOURCE_API_BASE: source.base,
      UPDATE_SOURCE_DOWNLOAD_BASE: source.base,
      API_KEYS: `${API_KEY}:client`,
      ADMIN_PASSWORD: ADMIN_PASS,
      UPDATE_CHECK_ENABLED: '0',
      UPDATE_EXECUTOR_OFFLINE_MS: '60000',
      UPDATE_APPLY_PENDING_TIMEOUT_MS: '60000',
      // 模拟受管升级后网关进程运行 v1.3.1
      GATEWAY_VERSION: '1.3.1',
    });
    const login = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    assert.strictEqual(login.status, 200, login.raw);
    const adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };

    const instancePrefix = `${managedImagePrefixFor('aiwork-2')}`;
    const previousImage = `${instancePrefix}v1.3.0-aaaa1111-base`;
    const currentImage = `${instancePrefix}v1.3.1-aaaa1111-cur`;
    assert.ok(!previousImage.startsWith(managedImagePrefixFor('aiwork')),
      'aiwork-2 的受管镜像标签不应属于默认 aiwork 实例');
    writeExecutor(dataDir, {
      containerName: 'aiwork-2',
      heartbeatAt: new Date().toISOString(),
      currentVersion: '1.3.1',
      currentImage,
      currentImageId: 'sha256:newimage',
      previousVersion: '1.3.0',
      previousImage,
      previousImageId: 'sha256:oldimage',
      whatsNew: { version: '1.3.1', notes: 'v1.3.1 本次更新说明', appliedAt: new Date().toISOString() },
    });

    let st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.status, 200, st.raw);
    assert.strictEqual(st.json.currentVersion, '1.3.1');
    assert.strictEqual(st.json.previousVersion, '1.3.0');
    assert.strictEqual(st.json.rollbackAvailable, true,
      'CONTAINER_NAME=aiwork-2 时，属于该实例的上一版本受管镜像必须标记为可回退（不得按默认 aiwork 判定）');

    const rb = await request(gw.base, 'POST', '/api/update/rollback', { version: '1.3.0', confirm: true }, adminHeaders);
    assert.strictEqual(rb.status, 200, `非默认实例回退接口应接受：${rb.raw}`);
    assert.strictEqual(rb.json.ok, true);
    assert.strictEqual(rb.json.request.action, 'rollback');
    assert.strictEqual(rb.json.request.targetVersion, '1.3.0');
    const reqFile = readJson(requestFilePath(dataDir));
    assert.strictEqual(reqFile.action, 'rollback');
    assert.strictEqual(reqFile.targetVersion, '1.3.0');

    // 默认 aiwork 实例的受管标签仍不得被 aiwork-2 网关当作自家回退依据
    writeExecutor(dataDir, {
      containerName: 'aiwork-2',
      heartbeatAt: new Date().toISOString(),
      currentVersion: '1.3.1',
      currentImage,
      currentImageId: 'sha256:newimage',
      previousVersion: '1.3.0',
      previousImage: managedPrevImage('1.3.0'),
      previousImageId: 'sha256:oldimage',
    });
    st = await request(gw.base, 'GET', '/api/update/status', null, adminHeaders);
    assert.strictEqual(st.json.rollbackAvailable, false, '其他实例（aiwork）的受管标签不得被视为 aiwork-2 可回退镜像');
    console.log('  ✓ 非默认容器名按自身实例标识识别可回退镜像，状态与回退接口均接受；他实例标签仍拒绝');
  } finally {
    if (gw) await gw.stop();
    await source.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  testDefaultsAndWiring();
  await testApplyApiAndStatusMerge();
  await testOfflineStaleCorruptAndRetry();
  await testRollbackApi();
  await testStagedNotExposedWhenGatewayBecomesUpToDate();
  await testPendingCleanupAndOfflineDerivation();
  await testNonDefaultContainerNameRollback();
  console.log('✓ [All Passed] 更新应用与回退控制面：权限/校验/并发/状态合并/离线降级/回退上一版本/过期 staged 清理/pending 清理与离线派生/非默认容器名回退');
}

main().catch((err) => {
  console.error('测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
