'use strict';
/**
 * 回归测试：版本注入、update_check_enabled 运行时配置与更新面板静态接线。
 *
 * 覆盖工单 01 的以下验收：
 *   - 当前版本来自 package.json（1.3.0），镜像构建会把 package.json 带进容器；
 *   - 版本解析/比较与正式 Release tag 校验；
 *   - update_check_enabled 默认 true，可经环境变量改初始默认值；
 *   - GET/PUT /api/settings 白名单读写该键，只提交该键时保留其他配置；
 *   - 持久化到 gateway-config.json，重启后仍一致；
 *   - 仅管理权限可改（未授权 / 只有调用凭据无管理口令会话均被拒绝）；
 *   - 设置页有「软件更新」区块、仪表盘徽标入口，并接通更新接口。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ADMIN_PASS = 'TestUpdatePass123!';
const API_KEY = 'sk-update-client';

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

function baseEnv(extra = {}) {
  return {
    ...process.env,
    PORT: '0',
    BIND: '127.0.0.1',
    QUIET: '1',
    LOG_LEVEL: 'error',
    REQUEST_LOG_ARCHIVE: '0',
    UPSTREAM: 'direct',
    // 不访问真实 GitHub：测试里把更新源指向立刻失败的本机地址并拖长自动检查延迟
    UPDATE_SOURCE_API_BASE: 'http://127.0.0.1:1',
    UPDATE_SOURCE_DOWNLOAD_BASE: 'http://127.0.0.1:1',
    UPDATE_CHECK_STARTUP_DELAY_MS: '3600000',
    UPDATE_CHECK_INTERVAL_MS: '3600000',
    ...extra,
  };
}

async function startGateway(dataDir, envExtra = {}) {
  const port = await freePort();
  const env = baseEnv({
    GATEWAY_DATA_DIR: dataDir,
    STATE_PATH: path.join(dataDir, 'usage-state.json'),
    AGENTIX_STATE_DIR: path.join(dataDir, 'missing-state'),
    PORT: String(port),
    ...envExtra,
  });
  let logs = '';
  const child = cp.fork(path.join(ROOT, 'src', 'api-bridge.js'), [], {
    env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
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
    await new Promise((r) => setTimeout(r, 100));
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

function checkVersionModule() {
  console.log('[Test 1] 版本来源、镜像注入与语义化版本工具...');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = require('../src/version');
  assert.strictEqual(version.isValidVersion(pkg.version), true, `package.json 版本号应为合法语义化版本：${pkg.version}`);
  assert.ok(version.compareSemver(pkg.version, '1.3.0') >= 0, `版本号不得低于软件更新交付基线 1.3.0：${pkg.version}`);

  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert(/COPY\s+package\.json\s+\/app\/package\.json/.test(dockerfile),
    'Dockerfile 必须把 package.json 复制到 /app/package.json，镜像内才能读到版本');

  assert.strictEqual(version.CURRENT_VERSION, pkg.version, '当前版本应来自 package.json');
  assert.strictEqual(version.readPackageVersion(), pkg.version);

  const norm = version.normalizeReleaseTag;
  for (const tag of ['v1.3.0', 'v0.0.1', 'v10.20.30', 'v1.2.1']) {
    assert.ok(norm(tag), `合法正式版 tag 应被接受：${tag}`);
  }
  for (const tag of ['1.3.0', 'v1.3', 'v1.3.0-beta', 'v1.3.0+build', 'v01.3.0', 'v1.03.0',
    'release-v1.3.0', '', null, undefined, 'v1.3.0 ', 'v1.3.0\n', 123]) {
    assert.strictEqual(norm(tag), null, `非法 tag 应被拒绝：${JSON.stringify(tag)}`);
  }
  assert.strictEqual(norm('v1.3.0'), '1.3.0');
  assert.strictEqual(norm('v0.12.305'), '0.12.305');

  const cmp = version.compareSemver;
  assert.strictEqual(cmp('1.3.0', '1.3.0'), 0);
  assert.ok(cmp('1.3.1', '1.3.0') > 0);
  assert.ok(cmp('1.10.0', '1.9.9') > 0);
  assert.ok(cmp('2.0.0', '1.99.99') > 0);
  assert.ok(cmp('1.2.9', '1.3.0') < 0);
  assert.strictEqual(cmp('not-semver', '1.3.0'), null);

  const valid = version.isValidVersion;
  for (const ok of ['1.3.0', '0.0.1', '10.20.30']) {
    assert.strictEqual(valid(ok), true, `合法版本应被接受：${ok}`);
  }
  for (const bad of ['v1.3.0', '1.3', '1.3.0-beta', '01.3.0', '', null, undefined, 130, {}]) {
    assert.strictEqual(valid(bad), false, `非法版本应被拒绝：${JSON.stringify(bad)}`);
  }
  // 版本/tag 长度与各段位数上限：拒绝超长数字段与整体超长字符串
  assert.strictEqual(valid('1.2.1000000000'), false, '超过 9 位的版本段应被拒绝');
  assert.strictEqual(valid('1000000000.2.3'), false);
  assert.strictEqual(valid('1.2.3' + '.4'), false);
  assert.strictEqual(valid('1.2.3' + '0'.repeat(40)), false, '超长版本字符串应被拒绝');
  assert.strictEqual(valid('1.2.3.4'), false);
  assert.strictEqual(norm('v1.2.1000000000'), null, '超长数字 tag 应被拒绝');
  assert.strictEqual(norm('v1.2.3' + '0'.repeat(40)), null, '超长 tag 应被拒绝');
  assert.ok(version.MAX_VERSION_LENGTH <= 32 && version.MAX_RELEASE_TAG_LENGTH <= 33);
  console.log(`  ✓ 版本 ${pkg.version} / Dockerfile 注入 / tag 与比较规则 / 统一严格校验 / 长度上限`);
}

function checkUiWiring() {
  console.log('[Test 2] 设置页「软件更新」区块与仪表盘徽标静态接线...');
  const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  const start = html.indexOf('<section class="view" data-view="settings">');
  assert(start >= 0, '设置视图必须存在');
  const end = html.indexOf('</section>', start);
  const section = html.slice(start, end);
  assert(section.includes('<h3>软件更新</h3>'), '设置页应有「软件更新」区块');
  assert(/id="updAutoCheck"/.test(section), '应有「自动检查更新」开关');
  assert(/id="updCheckNow"/.test(section), '应有「立即检查」按钮');
  assert(section.includes('当前版本'), '更新区应展示当前版本');
  assert(section.includes('最新版本'), '更新区应展示最新版本');

  // 立即保存开关：直接 PUT /api/settings { update_check_enabled }，不依赖整页保存
  assert(/update_check_enabled/.test(html), '页面脚本必须读写 update_check_enabled');
  assert(/\/api\/update\/status/.test(html), '页面必须读取 /api/update/status');
  assert(/\/api\/update\/check/.test(html), '页面必须能触发 /api/update/check');
  assert(/id="dashUpdateBadge"/.test(html), '仪表盘头部应有可点击的更新状态徽标');
  assert(!/\.innerHTML\s*=/.test(html), '页面不得用 innerHTML 拼接状态或更新说明');
  console.log('  ✓ 设置区块 / 徽标 / 接口接线存在，且无 innerHTML 赋值');
}

async function checkSettingsApiAndPersistence() {
  console.log('[Test 3] update_check_enabled 读写、权限、持久化与重启一致...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-config-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  let gw;
  try {
    gw = await startGateway(dataDir, { ADMIN_PASSWORD: ADMIN_PASS, API_KEYS: `${API_KEY}:client` });
    const base = gw.base;

    // 未授权读取/写入被拒绝
    const anon = await request(base, 'GET', '/api/settings');
    assert([401, 403].includes(anon.status), `未授权读取设置应被拒绝，实际 ${anon.status}`);
    const anonPut = await request(base, 'PUT', '/api/settings', { update_check_enabled: false });
    assert([401, 403].includes(anonPut.status), `未授权写入设置应被拒绝，实际 ${anonPut.status}`);

    // 只有调用凭据、没有管理口令会话：不能改
    const invHeaders = { Authorization: `Bearer ${API_KEY}` };
    const invGet = await request(base, 'GET', '/api/settings', null, invHeaders);
    assert.strictEqual(invGet.status, 403, `仅调用凭据读取设置应 403，实际 ${invGet.status}`);
    const invPut = await request(base, 'PUT', '/api/settings', { update_check_enabled: false }, invHeaders);
    assert.strictEqual(invPut.status, 403, `仅调用凭据修改设置应 403，实际 ${invPut.status}`);

    // 管理口令登录后允许读取
    const login = await request(base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    assert.strictEqual(login.status, 200, login.raw);
    const adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
    const initial = await request(base, 'GET', '/api/settings', null, adminHeaders);
    assert.strictEqual(initial.status, 200, initial.raw);
    assert.strictEqual(initial.json.settings.update_check_enabled, true, '默认应开启自动检查更新');

    // 先写一项其他设置，再只提交 update_check_enabled：其余配置必须保留
    const other = await request(base, 'PUT', '/api/settings', { max_concurrency_per_account: 4 }, adminHeaders);
    assert.strictEqual(other.status, 200, other.raw);
    const off = await request(base, 'PUT', '/api/settings', { update_check_enabled: false }, adminHeaders);
    assert.strictEqual(off.status, 200, off.raw);
    assert.strictEqual(off.json.settings.update_check_enabled, false);
    assert.strictEqual(off.json.settings.max_concurrency_per_account, 4, '只提交开关时不得清掉其他配置');

    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'gateway-config.json'), 'utf8'));
    assert.strictEqual(cfg.update_check_enabled, false, '开关必须落盘到 gateway-config.json');
    assert.strictEqual(cfg.max_concurrency_per_account, 4);

    // 类型错误整页拒绝且不改已有值
    const bad = await request(base, 'PUT', '/api/settings', { update_check_enabled: 'no' }, adminHeaders);
    assert.strictEqual(bad.status, 400, `非布尔值必须 400，实际 ${bad.status}`);
    assert.strictEqual((await request(base, 'GET', '/api/settings', null, adminHeaders)).json.settings.update_check_enabled, false);

    // 重启后仍然一致
    await gw.stop();
    gw = await startGateway(dataDir, { ADMIN_PASSWORD: ADMIN_PASS, API_KEYS: `${API_KEY}:client` });
    const login2 = await request(gw.base, 'POST', '/api/admin/login', { password: ADMIN_PASS });
    const admin2 = { Cookie: login2.headers['set-cookie'][0].split(';')[0] };
    const afterRestart = await request(gw.base, 'GET', '/api/settings', null, admin2);
    assert.strictEqual(afterRestart.json.settings.update_check_enabled, false, '重启后开关应保持关闭');
    assert.strictEqual(afterRestart.json.settings.max_concurrency_per_account, 4, '重启后其他设置保持不变');
    console.log('  ✓ 默认 true / 权限拒绝 / 单键保存保留其他配置 / 落盘 / 重启一致');
  } finally {
    if (gw) await gw.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function checkEnvInitialDefault() {
  console.log('[Test 4] UPDATE_CHECK_ENABLED 环境变量作为初始默认值...');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-update-env-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  let gw;
  try {
    gw = await startGateway(dataDir, {
      API_KEYS: `${API_KEY}:client`, UPDATE_CHECK_ENABLED: '0',
    });
    // 未启用管理口令：管理权限随调用凭据授予
    const res = await request(gw.base, 'GET', '/api/settings', null, { Authorization: `Bearer ${API_KEY}` });
    assert.strictEqual(res.status, 200, res.raw);
    assert.strictEqual(res.json.settings.update_check_enabled, false,
      'UPDATE_CHECK_ENABLED=0 应把初始默认值设为 false');
    console.log('  ✓ 环境变量初始默认值生效');
  } finally {
    if (gw) await gw.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  checkVersionModule();
  checkUiWiring();
  await checkSettingsApiAndPersistence();
  await checkEnvInitialDefault();
  console.log('✓ [All Passed] 版本注入 / update_check_enabled 配置 / 软件更新区块静态接线');
}

main().catch((err) => {
  console.error('测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
