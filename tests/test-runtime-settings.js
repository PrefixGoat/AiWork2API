'use strict';
/**
 * 回归测试：运行时配置（设置页的数据源）。
 *
 * 约束（ADR 0013）：
 *   - 配置存 GATEWAY_DATA_DIR/gateway-config.json，env 只作初始默认值。
 *   - 页面可通过 GET/PUT /api/settings 读写，写完立即生效，不需要重启。
 *   - 白名单键 + 范围校验：越界值必须拒绝并给出可读错误，不能写进文件。
 *   - 未知键忽略，不报错也不落盘。
 *
 * 断言：
 *   1) 未写过配置时返回 10 项默认值；
 *   2) PUT 合法值后 GET 立即反映，且文件已落盘；
 *   3) 越界/类型错误返回 400 且不改变已有值；
 *   4) 未知键被忽略；
 *   5) 未授权访问被拒绝；
 *   6) 首选模型：候选 = 模型表（含上游目录）∪ 账号声明，按账号池声明划分
 *      supported/unsupported；冷启动靠 ensureCatalog 拉齐目录；不支持模型 400
 *      model_unsupported；受支持模型 POST 回读保存后的 current/currentSupported/source；
 *      空体/非法 JSON 400 invalid_body，非对象或缺字符串 model 400 invalid_shape，
 *      均不清空已有值；非 ready 账号的声明仍算支持；上游目录下架模型在对账刷新后
 *      回收、被声明保留的行退回声明基线（撤掉真实倍率）；有启用账号但无声明时全部
 *      候选不支持，零启用账号时不判定、不拒绝写入；目录缓存过期后的重载撤回真实倍率
 *      但保留目录行。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const os = require('os');
const cp = require('child_process');

const TMP_DIR = path.join(os.tmpdir(), `aiwork-runtime-settings-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
process.on('exit', () => {
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
});

const ADMIN_PASS = 'TestSettingsPass123!';
const API_KEY = 'sk-settings-client';
// 显式剔除宿主可能带的变量，避免断言被运行环境污染。
const CLEAN_ENV_KEYS = [
  'FALLBACK_MODEL', 'ANTHROPIC_FALLBACK_MODEL', 'UPSTREAM_ACCOUNTS', 'AIWORK_ACCOUNTS',
  'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY', 'RATE_LIMIT_PER_MIN', 'ALLOW_IPS', 'MODEL_ALIASES', 'UPSTREAM',
  'MODEL_CATALOG_TTL_MS',
];

// persistState 有 ~100ms 防抖，落盘断言需要短轮询。
async function waitFor(fn, timeoutMs = 1500) {
  const start = Date.now();
  for (;;) {
    try { const v = fn(); if (v) return v; } catch (_) {}
    if (Date.now() - start > timeoutMs) return null;
    await new Promise((r) => setTimeout(r, 30));
  }
}

// 取一个空闲回环端口（listen(0)），避免固定端口区间与其它测试文件/并发 runner 撞车。
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// 等子进程退出（SIGTERM 后最多等 1.5s 再强杀），避免端口未释放/文件清理抢跑。
async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode != null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} resolve(); }, 1500);
    timer.unref();
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { proc.kill('SIGTERM'); } catch (_) { resolve(); }
  });
}

// 启动一个最小网关子进程（用于不同账号形态的场景），返回请求助手与管理员 Cookie。
async function bootMiniGateway({ dataDir, agentixDir, routerBase, extraEnv = {} }) {
  const port = await getFreePort();
  const env = { ...process.env };
  for (const k of CLEAN_ENV_KEYS) delete env[k];
  Object.assign(env, {
    PORT: String(port), BIND: '127.0.0.1',
    ADMIN_PASSWORD: ADMIN_PASS, API_KEYS: `${API_KEY}:test`,
    GATEWAY_DATA_DIR: dataDir,
    STATE_PATH: path.join(dataDir, 'usage-state.json'),
    AGENTIX_STATE_DIR: agentixDir,
    ROUTER_BASE_URL: routerBase,
    QUIET: '1', LOG_LEVEL: 'error',
  }, extraEnv);
  const proc = cp.fork(path.join(__dirname, '..', 'src', 'api-bridge.js'), [], {
    env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d; });
  proc.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  function req(method, urlPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const r = http.request(new URL(urlPath, base), { method, headers, timeout: 10000 }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(d); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, json: j, text: d });
        });
      });
      r.on('error', reject);
      r.on('timeout', () => r.destroy(new Error('request timeout')));
      if (body !== null && body !== undefined) {
        r.setHeader('Content-Type', 'application/json');
        r.write(typeof body === 'string' ? body : JSON.stringify(body));
      }
      r.end();
    });
  }
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await req('GET', '/healthz')).status === 200) { ready = true; break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) { proc.kill('SIGTERM'); throw new Error('辅助网关未就绪：' + logs.slice(-800)); }
  const login = await req('POST', '/api/admin/login', { password: ADMIN_PASS });
  const adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
  return { proc, req, adminHeaders };
}

async function run() {
  const dataDir = path.join(TMP_DIR, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // 模型声明来自 agentix 状态目录的 config.json（与设置存储 gateway-config.json 是两个文件）。
  // default 账号声明 deepseek-flash / glm-5.4 且就绪（.env 含 router key）；动态账号 acc-b
  // 没有 .env（credentials_missing）但声明 ling-3.1-flash；本地 mock 的上游目录多报一个
  // 账号未声明的 kimi-k3，用来验证 unsupported 与 options 的并集口径。
  const agentixDir = path.join(TMP_DIR, 'agentix-state');
  fs.mkdirSync(agentixDir, { recursive: true });
  fs.writeFileSync(path.join(agentixDir, 'config.json'), JSON.stringify({
    models: { 'aiwork-router': { models: [
      { id: 'deepseek-flash', name: 'DeepSeek Flash' },
      { id: 'glm-5.4' },
    ] } },
  }), 'utf8');
  fs.writeFileSync(path.join(agentixDir, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
  const accBDir = path.join(dataDir, 'accounts', 'acc-b');
  fs.mkdirSync(accBDir, { recursive: true });
  fs.writeFileSync(path.join(accBDir, 'config.json'), JSON.stringify({
    models: { 'aiwork-router': { models: [{ id: 'ling-3.1-flash', name: 'Ling 3.1 Flash' }] } },
  }), 'utf8');
  // 上游目录：catalogFail=true 时一律 503（让启动阶段的目录拉取失败，制造冷启动），
  // 置 false 后返回当前 catalogModels（后续可改小以验证下架对账）。
  let catalogFail = true;
  let catalogCalls = 0;
  let catalogModels = [
    { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
    { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
    { id: 'kimi-k3', name: 'Kimi K3' },
  ];
  const routerSrv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      catalogCalls += 1;
      if (catalogFail) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: catalogModels }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  routerSrv.on('error', () => {});
  await new Promise((resolve) => routerSrv.listen(0, '127.0.0.1', resolve));
  const routerBase = `http://127.0.0.1:${routerSrv.address().port}`;
  const port = await getFreePort();

  const childEnv = { ...process.env };
  for (const k of CLEAN_ENV_KEYS) delete childEnv[k];
  Object.assign(childEnv, {
    PORT: String(port), BIND: '127.0.0.1',
    ADMIN_PASSWORD: ADMIN_PASS, API_KEYS: `${API_KEY}:test`,
    GATEWAY_DATA_DIR: dataDir,
    STATE_PATH: path.join(dataDir, 'usage-state.json'),
    AGENTIX_STATE_DIR: agentixDir,
    ROUTER_BASE_URL: routerBase,
    QUIET: '1', LOG_LEVEL: 'error',
  });

  let childLogs = '';
  const gwProc = cp.fork(path.join(__dirname, '..', 'src', 'api-bridge.js'), [], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  gwProc.stdout.on('data', (d) => { childLogs += d; });
  gwProc.stderr.on('data', (d) => { childLogs += d; });

  const base = `http://127.0.0.1:${port}`;
  function request(method, urlPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(new URL(urlPath, base), { method, headers, timeout: 10000 }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(d); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, json: j, text: d });
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('request timeout')));
      if (body !== null && body !== undefined) {
        req.setHeader('Content-Type', 'application/json');
        req.write(typeof body === 'string' ? body : JSON.stringify(body));
      }
      req.end();
    });
  }

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await request('GET', '/healthz')).status === 200) { ready = true; break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert(ready, `网桥未能在预期时间内启动。日志:\n${childLogs.slice(-1500)}`);

  try {
    const login = await request('POST', '/api/admin/login', { password: ADMIN_PASS });
    assert.strictEqual(login.status, 200, login.text);
    const adminHeaders = { Cookie: login.headers['set-cookie'][0].split(';')[0] };

    // ---- 5. 未授权 ----
    const anon = await request('GET', '/api/settings');
    assert([401, 403].includes(anon.status), `未授权读取设置应被拒绝，实际 ${anon.status}`);

    // ---- 1. 默认值 ----
    const initial = await request('GET', '/api/settings', null, adminHeaders);
    assert.strictEqual(initial.status, 200, initial.text);
    const s = initial.json.settings;
    assert(s, '响应必须包含 settings');
    assert.strictEqual(s.max_concurrency_per_account, 10, '默认单账号最大在途');
    assert.strictEqual(s.session_binding_ttl_sec, 3600, '默认粘性 TTL');
    assert.strictEqual(s.session_binding_enabled, true, '默认开启粘性路由');
    assert.strictEqual(s.short_request_timeout_sec, 120, '默认短请求超时');
    assert.strictEqual(s.first_byte_timeout_sec, 120, '默认首字节超时');
    assert.strictEqual(s.stream_idle_timeout_sec, 300, '默认流空闲超时');
    assert.strictEqual(s.outbound_user_agent, 'aiwork-gateway/1.0', '默认出站 UA');
    assert.strictEqual(s.request_log_retention_days, 14, '默认请求日志保留天数');
    assert.strictEqual(s.request_log_max_mb, 200, '默认请求日志容量上限');
    assert.strictEqual(s.request_log_capture_source, true, '默认记录来源 IP 与浏览器标识');

    // ---- 2. 合法写入 + 立即生效 ----
    const put = await request('PUT', '/api/settings', {
      max_concurrency_per_account: 3,
      session_binding_ttl_sec: 1800,
      session_binding_enabled: false,
      short_request_timeout_sec: 45,
      first_byte_timeout_sec: 30,
      stream_idle_timeout_sec: 240,
      outbound_user_agent: 'aiwork-test/2.0',
      request_log_retention_days: 7,
      request_log_max_mb: 50,
      request_log_capture_source: false,
    }, adminHeaders);
    assert.strictEqual(put.status, 200, put.text);

    const after = await request('GET', '/api/settings', null, adminHeaders);
    const s2 = after.json.settings;
    assert.strictEqual(s2.max_concurrency_per_account, 3);
    assert.strictEqual(s2.session_binding_ttl_sec, 1800);
    assert.strictEqual(s2.session_binding_enabled, false);
    assert.strictEqual(s2.short_request_timeout_sec, 45);
    assert.strictEqual(s2.first_byte_timeout_sec, 30);
    assert.strictEqual(s2.stream_idle_timeout_sec, 240);
    assert.strictEqual(s2.outbound_user_agent, 'aiwork-test/2.0');
    assert.strictEqual(s2.request_log_retention_days, 7);
    assert.strictEqual(s2.request_log_max_mb, 50);
    assert.strictEqual(s2.request_log_capture_source, false);

    const cfgPath = path.join(dataDir, 'gateway-config.json');
    assert(fs.existsSync(cfgPath), '配置必须落盘到 gateway-config.json');
    const onDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.strictEqual(onDisk.max_concurrency_per_account, 3, '落盘内容必须是新值');
    assert.strictEqual(onDisk.outbound_user_agent, 'aiwork-test/2.0');

    // ---- 3. 越界/类型错误被拒绝，且不改变已有值 ----
    const bad = await request('PUT', '/api/settings', {
      max_concurrency_per_account: 0, short_request_timeout_sec: -1, request_log_retention_days: 0,
    }, adminHeaders);
    assert.strictEqual(bad.status, 400, `越界值必须 400，实际 ${bad.status} ${bad.text}`);
    assert(bad.json && bad.json.error, '400 必须带可读错误');
    const afterBad = await request('GET', '/api/settings', null, adminHeaders);
    assert.strictEqual(afterBad.json.settings.max_concurrency_per_account, 3, '非法写入不能改动已有值');
    assert.strictEqual(afterBad.json.settings.short_request_timeout_sec, 45, '非法写入不能改动已有值');
    assert.strictEqual(afterBad.json.settings.request_log_retention_days, 7, '非法写入不能改动已有值');

    const badType = await request('PUT', '/api/settings', {
      session_binding_enabled: 'yes-please',
    }, adminHeaders);
    assert.strictEqual(badType.status, 400, '布尔字段收到字符串必须 400');

    // ---- 4. 未知键忽略，但要回报；一个已知键都没有则拒绝 ----
    const unknown = await request('PUT', '/api/settings', {
      max_concurrency_per_account: 5, not_a_real_key: 'x',
    }, adminHeaders);
    assert.strictEqual(unknown.status, 200, unknown.text);
    assert.deepStrictEqual(unknown.json.ignored, ['not_a_real_key'], '未知键应回报而非静默丢弃');
    const afterUnknown = await request('GET', '/api/settings', null, adminHeaders);
    assert.strictEqual(afterUnknown.json.settings.max_concurrency_per_account, 5);
    assert.strictEqual(afterUnknown.json.settings.not_a_real_key, undefined, '未知键不能出现在结果里');
    assert(!fs.readFileSync(cfgPath, 'utf8').includes('not_a_real_key'), '未知键不能落盘');

    // ADR-0014 §5 否掉了 { sessions: {...} } 包裹层：不能 200 却一个字段都不写。
    const nested = await request('PUT', '/api/settings', {
      sessions: { max_concurrency_per_account: 2 },
    }, adminHeaders);
    assert.strictEqual(nested.status, 400, `嵌套包裹层必须 400，实际 ${nested.status} ${nested.text}`);
    const afterNested = await request('GET', '/api/settings', null, adminHeaders);
    assert.strictEqual(afterNested.json.settings.max_concurrency_per_account, 5, '被拒绝的写入不能改动已有值');

    // ---- 6. 首选模型 ----
    // 冷启动：先确认启动阶段 refreshReal 的目录拉取已经吃过 503（否则时序竞速下
    // 启动拿到 200 时目录早已合并，删掉 ensureCatalog 断言也会假通过），再放开目录，
    // 让首个 fallback GET 自己经 ensureCatalog 拉齐 kimi-k3。
    await waitFor(() => catalogCalls >= 1, 2000);
    assert(catalogCalls >= 1, '启动阶段 refreshReal 应已拉过一次目录（被 503 拒绝）');
    const callsBeforeFallback = catalogCalls;
    catalogFail = false;
    const fb = await request('GET', '/api/fallback', null, adminHeaders);
    assert.strictEqual(fb.status, 200, fb.text);
    assert(catalogCalls > callsBeforeFallback, '首个 fallback GET 必须触发 ensureCatalog 重新拉取目录');
    assert.deepStrictEqual([...fb.json.options].sort(),
      ['deepseek-flash', 'glm-5.4', 'kimi-k3', 'ling-3.1-flash'],
      'options 应为模型表（含上游目录 kimi-k3）与账号声明的并集（含非 ready 的 ling-3.1-flash）');
    assert.deepStrictEqual(fb.json.unsupported, ['kimi-k3'], '只有账号池未声明的上游模型应标注不支持');
    assert.deepStrictEqual([...fb.json.supported].sort(),
      ['deepseek-flash', 'glm-5.4', 'ling-3.1-flash'], 'supported 为账号池声明的候选');
    assert.strictEqual(fb.json.current, 'deepseek-flash');
    assert.strictEqual(fb.json.currentSupported, true, '当前默认模型受支持');
    assert.strictEqual(fb.json.source, 'auto');

    // 不支持模型：400 model_unsupported，统一对象形状，且不改状态
    const fbUnsup = await request('POST', '/api/fallback', { model: 'kimi-k3' }, adminHeaders);
    assert.strictEqual(fbUnsup.status, 400, `不支持模型必须 400，实际 ${fbUnsup.status}`);
    assert.strictEqual(fbUnsup.json.error.code, 'model_unsupported');
    assert(fbUnsup.json.error.message.includes('不支持'), `错误必须注明不支持，实际：${fbUnsup.json.error.message}`);
    assert.deepStrictEqual(fbUnsup.json.unsupported, ['kimi-k3'], '400 响应必须带上 unsupported 清单');
    assert.deepStrictEqual([...fbUnsup.json.options].sort(), [...fb.json.options].sort(), '400 响应带上完整候选');
    assert.strictEqual((await request('GET', '/api/fallback', null, adminHeaders)).json.current, 'deepseek-flash',
      '被拒绝的写入不能改动首选模型');

    // 非 ready 账号（acc-b）独有的声明也能设置：声明即支持，不依赖目录合并
    const fbUnion = await request('POST', '/api/fallback', { model: 'ling-3.1-flash' }, adminHeaders);
    assert.strictEqual(fbUnion.status, 200, fbUnion.text);
    assert.strictEqual(fbUnion.json.current, 'ling-3.1-flash', 'POST 响应必须回读保存后的 current');
    assert.strictEqual(fbUnion.json.currentSupported, true, '非 ready 账号的声明仍算受支持');
    assert.strictEqual(fbUnion.json.source, 'ui', 'POST 响应必须回读保存后的 source');

    // 未知模型：统一对象形状 + unknown_model
    const fbUnknown = await request('POST', '/api/fallback', { model: 'no-such-model' }, adminHeaders);
    assert.strictEqual(fbUnknown.status, 400, '未知模型必须 400');
    assert.strictEqual(fbUnknown.json.error.code, 'unknown_model');
    assert(fbUnknown.json.error.message.includes('未知模型'), '未知模型错误信息保持原有口径');

    // 非 GET/POST 方法：405 且不得改动已有首选模型
    const fbPut = await request('PUT', '/api/fallback', { model: '' }, adminHeaders);
    assert.strictEqual(fbPut.status, 405, 'PUT 必须返回 405');
    assert.strictEqual(fbPut.json.error.code, 'method_not_allowed');
    const fbAfterPut = await request('GET', '/api/fallback', null, adminHeaders);
    assert.strictEqual(fbAfterPut.json.current, 'ling-3.1-flash', '405 请求不得清空首选模型');

    // 受支持模型：200 且响应回读保存后的 current/source（不能是保存前快照）
    const fbSet = await request('POST', '/api/fallback', { model: 'glm-5.4' }, adminHeaders);
    assert.strictEqual(fbSet.status, 200, fbSet.text);
    assert.strictEqual(fbSet.json.current, 'glm-5.4', 'POST 响应必须回读保存后的 current');
    assert.strictEqual(fbSet.json.source, 'ui', 'POST 响应必须回读保存后的 source');
    const fbAfter = await request('GET', '/api/fallback', null, adminHeaders);
    assert.strictEqual(fbAfter.json.current, 'glm-5.4');
    assert.strictEqual(fbAfter.json.source, 'ui');
    const persisted = await waitFor(() => {
      const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage-state.json'), 'utf8'));
      return st.fallbackModel === 'glm-5.4' ? st : null;
    });
    assert(persisted, '首选模型必须落盘到 usage-state.json');

    // 非法 / 空 / 形状不符请求体：400 且不得误清空已有首选模型（当前是 ui/glm-5.4）
    const fbBad = await request('POST', '/api/fallback', '{bad', adminHeaders);
    assert.strictEqual(fbBad.status, 400);
    assert.strictEqual(fbBad.json.error.code, 'invalid_body', '非法 JSON 与 settings/update 同码 invalid_body');
    for (const raw of ['', '   ']) {
      const r = await request('POST', '/api/fallback', raw, adminHeaders);
      assert.strictEqual(r.status, 400, `空请求体 ${JSON.stringify(raw)} 必须 400，实际 ${r.status}`);
      assert.strictEqual(r.json.error.code, 'invalid_body');
    }
    for (const raw of ['null', '[]', '"x"', '1']) {
      const r = await request('POST', '/api/fallback', raw, adminHeaders);
      assert.strictEqual(r.status, 400, `非对象请求体 ${raw} 必须 400，实际 ${r.status}`);
      assert.strictEqual(r.json.error.code, 'invalid_shape');
    }
    for (const obj of [{}, { foo: 1 }, { model: null }, { model: ['glm-5.4'] }, { modelName: 'glm-5.4' }, { model: '   ' }]) {
      const r = await request('POST', '/api/fallback', obj, adminHeaders);
      assert.strictEqual(r.status, 400, `形状不符 ${JSON.stringify(obj)} 必须 400，实际 ${r.status}`);
      assert.strictEqual(r.json.error.code, 'invalid_shape', `形状不符 ${JSON.stringify(obj)} 应为 invalid_shape`);
    }
    const fbStill = await request('GET', '/api/fallback', null, adminHeaders);
    assert.strictEqual(fbStill.json.current, 'glm-5.4', '非法请求不能清空已有首选模型');
    assert.strictEqual(fbStill.json.source, 'ui');

    // 清空：从非 auto 状态清回 auto（避免旧快照假阳性）
    const fbClear = await request('POST', '/api/fallback', { model: '' }, adminHeaders);
    assert.strictEqual(fbClear.status, 200, '清空（自动）始终允许');
    assert.strictEqual(fbClear.json.source, 'auto', '清空后响应应回读 auto');
    assert.strictEqual((await request('GET', '/api/fallback', null, adminHeaders)).json.source, 'auto');

    // 账号失去 ready（删 .env → credentials_missing）不影响「账号支持」判定。
    // 顺序要点：必须先打 /api/fallback——由 refreshModelsIfConfigChanged 自己消费
    // reloadIfChanged 触发 MODEL_INFO 重建（覆盖「目录行随重载保留」分支）；
    // 若先查 /api/admin/accounts，它会把账号重载提前消费掉，重建分支就空过了。
    fs.rmSync(path.join(agentixDir, '.env'), { force: true });
    const fbNotReady = await request('GET', '/api/fallback', null, adminHeaders);
    assert.strictEqual(fbNotReady.status, 200, fbNotReady.text);
    assert.deepStrictEqual(fbNotReady.json.unsupported, ['kimi-k3'],
      '非 ready 账号的声明仍算支持，不得把全部候选标成不支持');
    const accs = await request('GET', '/api/admin/accounts', null, adminHeaders);
    assert.strictEqual(accs.status, 200, accs.text);
    const defAcc = accs.json.accounts.find((a) => a.id === 'default');
    assert(defAcc && defAcc.status === 'credentials_missing',
      `删 .env 后 default 账号应为 credentials_missing，实际 ${defAcc && defAcc.status}`);
    const fbSetNotReady = await request('POST', '/api/fallback', { model: 'glm-5.4' }, adminHeaders);
    assert.strictEqual(fbSetNotReady.status, 200, '账号暂不可用不应阻止设置其声明的模型');
    assert.strictEqual(fbSetNotReady.json.current, 'glm-5.4');

    // 上游目录下架 kimi-k3：先正常预热一次目录（让 REAL/目录都进入 TTL 新鲜态，
    // 后面不带 force 会命中缓存、只有 ?force=1 才真正重拉），再改小目录强制对账。
    fs.writeFileSync(path.join(agentixDir, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
    const warm = await request('GET', '/api/models', null, adminHeaders);
    assert.strictEqual(warm.status, 200, warm.text);
    const fbWarm = await request('GET', '/api/fallback', null, adminHeaders);
    assert(fbWarm.json.options.includes('kimi-k3'), '预热后候选仍含 kimi-k3');
    catalogModels = [
      { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
      { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
    ];
    const forced = await request('GET', '/api/models?force=1', null, adminHeaders);
    assert.strictEqual(forced.status, 200, forced.text);
    const fbAfterReconcile = await request('GET', '/api/fallback', null, adminHeaders);
    assert.strictEqual(fbAfterReconcile.status, 200, fbAfterReconcile.text);
    assert.deepStrictEqual([...fbAfterReconcile.json.options].sort(),
      ['deepseek-flash', 'glm-5.4', 'ling-3.1-flash'], '下架的目录模型应在对账刷新后被回收');
    assert.deepStrictEqual(fbAfterReconcile.json.unsupported, [], '下架后没有不受支持的候选');
    // 再下架被账号声明的 glm-5.4：账号仍声明 → 行保留但退回声明基线（撤掉目录真实倍率），
    // 不能继续把过期倍率当「上游真实计费倍率」展示。
    const forcedRow = forced.json.data.find((m) => m.id === 'glm-5.4');
    assert(forcedRow && forcedRow.ratioReal === true, '下架前 glm-5.4 应带上游真实倍率');
    catalogModels = [{ id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' }];
    const forced2 = await request('GET', '/api/models?force=1', null, adminHeaders);
    assert.strictEqual(forced2.status, 200, forced2.text);
    const glmRow = forced2.json.data.find((m) => m.id === 'glm-5.4');
    assert(glmRow, '声明中的 glm-5.4 仍应在模型列表里');
    assert(!glmRow.ratioReal, `下架后 glm-5.4 不得再标真实倍率，实际 ratioReal=${glmRow.ratioReal}`);
    assert.strictEqual(glmRow.multiplier, 1, '下架后倍率回到声明基线');
    const fbAfterSecond = await request('GET', '/api/fallback', null, adminHeaders);
    assert.deepStrictEqual([...fbAfterSecond.json.options].sort(),
      ['deepseek-flash', 'glm-5.4', 'ling-3.1-flash'], '已声明的下架模型仍保留在候选（仍支持）');
    assert.deepStrictEqual(fbAfterSecond.json.unsupported, []);

    // 上游返回 200 但 data 为空数组：按异常处理，绝不对账清空已有目录候选与倍率
    catalogModels = [
      { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
      { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
      { id: 'kimi-k3', name: 'Kimi K3' },
    ];
    const rewarm = await request('GET', '/api/models?force=1', null, adminHeaders);
    assert.strictEqual(rewarm.status, 200, rewarm.text);
    catalogModels = [];
    const emptyRes = await request('GET', '/api/models?force=1', null, adminHeaders);
    assert.strictEqual(emptyRes.status, 200, emptyRes.text);
    const fbAfterEmpty = await request('GET', '/api/fallback', null, adminHeaders);
    assert(fbAfterEmpty.json.options.includes('kimi-k3'), '空清单不得按空目录对账清空未声明目录候选');
    const dashAfterEmpty = await request('GET', '/api/dashboard', null, adminHeaders);
    assert.strictEqual(dashAfterEmpty.status, 200, dashAfterEmpty.text);
    const dsAfterEmpty = dashAfterEmpty.json.models.find((m) => m.id === 'deepseek-flash');
    assert(dsAfterEmpty && dsAfterEmpty.ratio_real === true, '空清单不得清掉已有真实倍率');

    // provider/ 前缀的目录条目：按账号声明的裸 ID 匹配支持；下架后按声明基线回落
    catalogModels = [
      { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
      { id: 'zhipu/glm-5.4', name: 'GLM 5.4', ratio: '2x' },
    ];
    const forcedPrefix = await request('GET', '/api/models?force=1', null, adminHeaders);
    assert.strictEqual(forcedPrefix.status, 200, forcedPrefix.text);
    const fbPrefix = await request('GET', '/api/fallback', null, adminHeaders);
    assert(fbPrefix.json.supported.includes('zhipu/glm-5.4'),
      'provider/ 前缀条目应按声明裸 ID 匹配为受支持');
    assert(!fbPrefix.json.unsupported.includes('zhipu/glm-5.4'));
    catalogModels = [{ id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' }];
    const forcedPrefixGone = await request('GET', '/api/models?force=1', null, adminHeaders);
    assert.strictEqual(forcedPrefixGone.status, 200, forcedPrefixGone.text);
    const dashPrefix = await request('GET', '/api/dashboard', null, adminHeaders);
    assert.strictEqual(dashPrefix.status, 200, dashPrefix.text);
    const prefRow = dashPrefix.json.models.find((m) => m.id === 'zhipu/glm-5.4');
    assert(prefRow, '前缀目录条目下架后按声明基线保留');
    assert.strictEqual(prefRow.ratio_real, false, '下架后前缀条目不得保留真实倍率');
    assert.strictEqual(prefRow.multiplier, 1);
    assert.strictEqual(prefRow.ratio, '');

    // 恢复目录供后续场景使用（no-decl / zero-accounts 期望目录含两个模型）
    catalogModels = [
      { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
      { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
    ];

    // ---- 7. 有启用账号但没有任何模型声明 → 全部候选视为不支持（严格分支） ----
    {
      const root = path.join(TMP_DIR, 'no-decl');
      const dataDir2 = path.join(root, 'data');
      const stateDir2 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir2, { recursive: true });
      fs.mkdirSync(stateDir2, { recursive: true }); // 目录存在但空：生成启用的 default 账号，无 config.json
      const gw2 = await bootMiniGateway({
        dataDir: dataDir2, agentixDir: stateDir2, routerBase,
        extraEnv: { AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY: 'sk-test-router' },
      });
      try {
        const st = await gw2.req('GET', '/api/fallback', null, gw2.adminHeaders);
        assert.strictEqual(st.status, 200, st.text);
        assert.deepStrictEqual([...st.json.options].sort(), ['deepseek-flash', 'glm-5.4'],
          '候选来自上游目录（账号没有任何声明）');
        assert.deepStrictEqual(st.json.supported, [], '有启用账号但无声明 → 没有受支持候选');
        assert.deepStrictEqual([...st.json.unsupported].sort(), ['deepseek-flash', 'glm-5.4'],
          '有启用账号但无声明时全部候选标注不支持');
        assert.strictEqual(st.json.currentSupported, false, '当前模型不被任何声明支持');
        const set = await gw2.req('POST', '/api/fallback', { model: 'glm-5.4' }, gw2.adminHeaders);
        assert.strictEqual(set.status, 400, '无声明部署拒绝写入不支持模型');
        assert.strictEqual(set.json.error.code, 'model_unsupported');
      } finally { await stopChild(gw2.proc); }
    }

    // ---- 8. 完全没有启用账号（未挂载账号）→ 不判定支持与否，不拒绝写入 ----
    {
      const root = path.join(TMP_DIR, 'zero-accounts');
      const dataDir3 = path.join(root, 'data');
      fs.mkdirSync(dataDir3, { recursive: true });
      const gw3 = await bootMiniGateway({
        dataDir: dataDir3, agentixDir: path.join(root, 'not-mounted'), routerBase,
        extraEnv: { AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY: 'sk-test-router' },
      });
      try {
        const st = await gw3.req('GET', '/api/fallback', null, gw3.adminHeaders);
        assert.strictEqual(st.status, 200, st.text);
        assert.deepStrictEqual([...st.json.options].sort(), ['deepseek-flash', 'glm-5.4'],
          '零账号部署候选仍来自上游目录');
        assert.deepStrictEqual(st.json.unsupported, [], '零账号部署不判定支持与否');
        assert.strictEqual(st.json.currentSupported, null, '零账号部署 currentSupported 为 null');
        assert.strictEqual(st.json.current, 'deepseek-flash', '零账号部署不判定支持，自动值沿用原优先级');
        assert.deepStrictEqual([...st.json.supported].sort(), [...st.json.options].sort(),
          '不判定时 supported 等于 options 全集');
        const set = await gw3.req('POST', '/api/fallback', { model: 'glm-5.4' }, gw3.adminHeaders);
        assert.strictEqual(set.status, 200, '零账号部署不阻止设置（首选模型仅展示用途）');
        assert.strictEqual(set.json.current, 'glm-5.4');
      } finally { await stopChild(gw3.proc); }
    }

    // ---- 9. 目录缓存新鲜/过期/失败退避窗口：倍率语义与目录行保留 ----
    {
      const root = path.join(TMP_DIR, 'ttl');
      const dataDir4 = path.join(root, 'data');
      const stateDir4 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir4, { recursive: true });
      fs.mkdirSync(stateDir4, { recursive: true });
      const cfg4 = path.join(stateDir4, 'config.json');
      fs.writeFileSync(cfg4, JSON.stringify({
        models: { 'aiwork-router': { models: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
          { id: 'baseline-model', name: 'Baseline', ratio: '0.5x', multiplier: 0.5, costTag: '低成本' },
        ] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir4, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      // 目录额外含 provider/ 前缀条目：过期重载时按声明基线回落（验证跨前缀基线查找）
      catalogModels = [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
        { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
        { id: 'vendor/baseline-model', name: 'Vendor Baseline', ratio: '2x' },
      ];
      const gw4 = await bootMiniGateway({
        dataDir: dataDir4, agentixDir: stateDir4, routerBase,
        extraEnv: { MODEL_CATALOG_TTL_MS: '6000' },
      });
      try {
        // 9.1 预热：声明模型 deepseek-flash 与目录独有的 glm-5.4 都带上游真实倍率
        const m1 = await gw4.req('GET', '/api/models', null, gw4.adminHeaders);
        assert.strictEqual(m1.status, 200, m1.text);
        const row1 = m1.json.data.find((m) => m.id === 'deepseek-flash');
        assert(row1 && row1.ratioReal === true, '预热后 deepseek-flash 应带真实倍率');
        const dash1 = await gw4.req('GET', '/api/dashboard', null, gw4.adminHeaders);
        assert.strictEqual(dash1.status, 200, dash1.text);
        const glm1 = dash1.json.models.find((m) => m.id === 'glm-5.4');
        assert(glm1 && glm1.ratio_real === true, '预热后目录模型 glm-5.4 应带真实倍率');
        const vend1 = dash1.json.models.find((m) => m.id === 'vendor/baseline-model');
        assert(vend1 && vend1.ratio_real === true, '预热后前缀目录条目应带真实倍率');
        // 9.2 目录仍在 TTL 内时改配置触发重载：目录倍率与目录行必须保留（正向保留分支）
        fs.writeFileSync(cfg4, JSON.stringify({
          models: { 'aiwork-router': { models: [
            { id: 'deepseek-flash', name: 'DeepSeek Flash' },
            { id: 'baseline-model', name: 'Baseline', ratio: '0.5x', multiplier: 0.5, costTag: '低成本' },
            { id: 'extra-model', name: 'Extra' },
          ] } },
        }), 'utf8');
        const callsBeforeFresh = catalogCalls;
        const fbFresh = await gw4.req('GET', '/api/fallback', null, gw4.adminHeaders);
        assert.strictEqual(fbFresh.status, 200, fbFresh.text);
        assert(fbFresh.json.options.includes('extra-model'), '重载后配置新增的声明模型进入候选');
        assert(fbFresh.json.options.includes('glm-5.4'), '目录新鲜时重载保留目录来源行');
        const dashFresh = await gw4.req('GET', '/api/dashboard', null, gw4.adminHeaders);
        assert.strictEqual(dashFresh.status, 200, dashFresh.text);
        assert.strictEqual(catalogCalls, callsBeforeFresh,
          '目录 TTL 内读取应命中缓存不重拉（倍率来自重载保留而非新拉取）');
        const dsFresh = dashFresh.json.models.find((m) => m.id === 'deepseek-flash');
        const glmFresh = dashFresh.json.models.find((m) => m.id === 'glm-5.4');
        assert(dsFresh && dsFresh.ratio_real === true, '目录新鲜时重载保留声明模型的真实倍率');
        assert(glmFresh && glmFresh.ratio_real === true, '目录新鲜时重载保留目录模型的真实倍率');
        const vendFresh = dashFresh.json.models.find((m) => m.id === 'vendor/baseline-model');
        assert(vendFresh && vendFresh.ratio_real === true, '目录新鲜时重载保留前缀目录行的真实倍率');
        // 9.3 目录仍在 TTL 内时强制拉取失败 → 进入失败退避窗口（数据仍新鲜，倍率保持）；
        // 随后 TTL 过期：退避窗口内刷新器命中缓存不重拉，但读路径也必须撤回过期真实倍率。
        catalogFail = true;
        const callsBeforeForceFail = catalogCalls;
        const dashForceFail = await gw4.req('GET', '/api/dashboard?force=1', null, gw4.adminHeaders);
        assert.strictEqual(dashForceFail.status, 200, dashForceFail.text);
        assert.strictEqual(catalogCalls, callsBeforeForceFail + 1, 'force 刷新应触发一次目录拉取（失败进入退避）');
        const dsForceFail = dashForceFail.json.models.find((m) => m.id === 'deepseek-flash');
        assert(dsForceFail && dsForceFail.ratio_real === true, '目录仍在 TTL 内时数据仍新鲜，倍率保持');
        await new Promise((r) => setTimeout(r, 6200));
        const callsBeforeExpired = catalogCalls;
        const dashExpired = await gw4.req('GET', '/api/dashboard', null, gw4.adminHeaders);
        assert.strictEqual(dashExpired.status, 200, dashExpired.text);
        assert.strictEqual(catalogCalls, callsBeforeExpired, '失败退避窗口内 dashboard 不得重复拉取目录');
        const dsExpired = dashExpired.json.models.find((m) => m.id === 'deepseek-flash');
        const glmExpired = dashExpired.json.models.find((m) => m.id === 'glm-5.4');
        assert(dsExpired && dsExpired.ratio_real === false,
          `TTL 过期后在失败退避窗口内命中缓存也必须撤回过期真实倍率，实际 ratio_real=${dsExpired && dsExpired.ratio_real}`);
        assert(glmExpired && glmExpired.ratio_real === false, '过期后目录行也应撤回真实倍率');
        assert.strictEqual(dsExpired.multiplier, 1);
        assert.strictEqual(dsExpired.ratio, '');
        const vendExpired = dashExpired.json.models.find((m) => m.id === 'vendor/baseline-model');
        assert(vendExpired && vendExpired.ratio_real === false, '过期后前缀目录行撤回真实倍率');
        assert.strictEqual(vendExpired.multiplier, 0.5, '过期失效应按声明基线回落（含 provider/ 前缀匹配）');
        assert.strictEqual(vendExpired.ratio, '0.5x');
        assert.strictEqual(vendExpired.cost_tag, '低成本');
        // 9.4 退避窗口内再改配置触发重载：目录行仍保留（收敛交给目录对账），倍率维持剥离
        fs.writeFileSync(cfg4, JSON.stringify({
          models: { 'aiwork-router': { models: [
            { id: 'deepseek-flash', name: 'DeepSeek Flash' },
            { id: 'baseline-model', name: 'Baseline', ratio: '0.5x', multiplier: 0.5, costTag: '低成本' },
            { id: 'extra-model', name: 'Extra' },
            { id: 'extra-model-2', name: 'Extra 2' },
          ] } },
        }), 'utf8');
        const callsBeforeReload = catalogCalls;
        const fbTtl = await gw4.req('GET', '/api/fallback', null, gw4.adminHeaders);
        assert.strictEqual(fbTtl.status, 200, fbTtl.text);
        assert.strictEqual(catalogCalls, callsBeforeReload, '失败退避窗口内 fallback 不得重复拉取目录');
        assert(fbTtl.json.options.includes('glm-5.4'), '目录来源行跨重载保留（上游故障期间也不丢不支持模型）');
        assert(fbTtl.json.unsupported.includes('glm-5.4'), 'glm-5.4 仍标注不支持');
        const dashTtl = await gw4.req('GET', '/api/dashboard', null, gw4.adminHeaders);
        assert.strictEqual(dashTtl.status, 200, dashTtl.text);
        assert.strictEqual(catalogCalls, callsBeforeReload, '失败退避窗口内 dashboard 不得重复拉取目录');
        const dsTtl = dashTtl.json.models.find((m) => m.id === 'deepseek-flash');
        assert(dsTtl && dsTtl.ratio_real === false,
          `过期重载不得继续声称真实倍率（失败退避窗口不算新鲜），实际 ratio_real=${dsTtl && dsTtl.ratio_real}`);
        assert.strictEqual(dsTtl.ratio, '');
        assert.strictEqual(dsTtl.multiplier, 1);
        assert.strictEqual(dsTtl.cost_tag, '');
        const glmTtl = dashTtl.json.models.find((m) => m.id === 'glm-5.4');
        assert(glmTtl && glmTtl.ratio_real === false, '过期重载后目录行撤回真实倍率');
        assert.strictEqual(glmTtl.ratio, '');
        assert.strictEqual(glmTtl.multiplier, 1);
        assert.strictEqual(glmTtl.cost_tag, '');
        const vendTtl = dashTtl.json.models.find((m) => m.id === 'vendor/baseline-model');
        assert(vendTtl && vendTtl.ratio_real === false, '过期重载后前缀目录行撤回真实倍率');
        assert.strictEqual(vendTtl.multiplier, 0.5, '过期重载分支必须按声明基线回落（不是硬编码 1）');
        assert.strictEqual(vendTtl.ratio, '0.5x');
        assert.strictEqual(vendTtl.cost_tag, '低成本');
      } finally {
        catalogFail = false;
        catalogModels = [
          { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
          { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
        ];
        await stopChild(gw4.proc);
      }
    }

    // ---- 10. 自动首选模型优先账号池声明支持的模型（目录独有的 deepseek-flash 不作默认值） ----
    {
      const root = path.join(TMP_DIR, 'auto-supported');
      const dataDir5 = path.join(root, 'data');
      const stateDir5 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir5, { recursive: true });
      fs.mkdirSync(stateDir5, { recursive: true });
      fs.writeFileSync(path.join(stateDir5, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [{ id: 'glm-5.4', name: 'GLM 5.4' }] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir5, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      const gw5 = await bootMiniGateway({ dataDir: dataDir5, agentixDir: stateDir5, routerBase });
      try {
        const st = await gw5.req('GET', '/api/fallback', null, gw5.adminHeaders);
        assert.strictEqual(st.status, 200, st.text);
        assert.deepStrictEqual(st.json.supported, ['glm-5.4'], '只有账号声明模型受支持');
        assert.deepStrictEqual(st.json.unsupported, ['deepseek-flash'], '目录独有的 deepseek-flash 标注不支持');
        assert.strictEqual(st.json.current, 'glm-5.4', '自动首选模型必须优先账号池声明支持的模型');
        assert.strictEqual(st.json.currentSupported, true, '自动首选模型不应默认落在不支持模型上');
      } finally { await stopChild(gw5.proc); }
    }

    // ---- 11. 非 ready 账号独有的声明模型：自动首选仍优先受支持模型（候选 = 模型表 ∪ 声明） ----
    {
      const root = path.join(TMP_DIR, 'auto-declared');
      const dataDir6 = path.join(root, 'data');
      const stateDir6 = path.join(root, 'agentix');
      const accDir6 = path.join(root, 'acc-declared');
      fs.mkdirSync(dataDir6, { recursive: true });
      fs.mkdirSync(stateDir6, { recursive: true });
      fs.mkdirSync(accDir6, { recursive: true });
      // 只提供 router key（目录可拉取）；config.json 无声明。设置 UPSTREAM_ACCOUNTS 后不会创建 default 账号。
      fs.writeFileSync(path.join(stateDir6, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      // 挂载账号 acc-declared 无 .env（credentials_missing，非 ready），但声明 ling-3.1-flash 与 vendor/rev-model
      fs.writeFileSync(path.join(accDir6, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [
          { id: 'ling-3.1-flash', name: 'Ling 3.1 Flash' },
          { id: 'vendor/rev-model', name: 'Rev Model' },
        ] } },
      }), 'utf8');
      const gw6 = await bootMiniGateway({
        dataDir: dataDir6, agentixDir: stateDir6, routerBase,
        extraEnv: { UPSTREAM_ACCOUNTS: `acc-declared=${accDir6}` },
      });
      try {
        const st = await gw6.req('GET', '/api/fallback', null, gw6.adminHeaders);
        assert.strictEqual(st.status, 200, st.text);
        assert.deepStrictEqual(st.json.supported, ['ling-3.1-flash', 'vendor/rev-model'],
          '非 ready 账号的声明仍受支持');
        assert(st.json.options.includes('deepseek-flash'), '目录模型也应出现在候选');
        assert(st.json.unsupported.includes('deepseek-flash'), '目录独有模型标注不支持');
        assert.strictEqual(st.json.current, 'ling-3.1-flash',
          '自动首选必须优先非 ready 账号声明支持的模型（候选含模型表 ∪ 声明）');
        assert.strictEqual(st.json.currentSupported, true);

        // 反向前缀：声明是 vendor/rev-model，目录候选是裸 rev-model，两者都应判定受支持
        catalogModels = [...catalogModels, { id: 'rev-model', name: 'Rev Bare', ratio: '1x' }];
        const forceCat = await gw6.req('GET', '/api/models?force=1', null, gw6.adminHeaders);
        assert.strictEqual(forceCat.status, 200, forceCat.text);
        const st2 = await gw6.req('GET', '/api/fallback', null, gw6.adminHeaders);
        assert(st2.json.options.includes('rev-model'), '强制刷新后 rev-model 应进入候选');
        assert(st2.json.supported.includes('rev-model'), '声明带前缀时候选裸 ID 也应判定受支持');
        assert(!st2.json.unsupported.includes('rev-model'), '裸 ID 不得被误标不支持');
        const setBare = await gw6.req('POST', '/api/fallback', { model: 'rev-model' }, gw6.adminHeaders);
        assert.strictEqual(setBare.status, 200, '反向前缀命中的模型应可保存');
        assert.strictEqual(setBare.json.current, 'rev-model');
      } finally {
        catalogModels = [
          { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
          { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
        ];
        await stopChild(gw6.proc);
      }
    }

    // ---- 12. 上游仍列出模型但停止提供倍率：退回账号声明基线（不是硬编码 1） ----
    {
      const root = path.join(TMP_DIR, 'ratio-baseline');
      const dataDir7 = path.join(root, 'data');
      const stateDir7 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir7, { recursive: true });
      fs.mkdirSync(stateDir7, { recursive: true });
      fs.writeFileSync(path.join(stateDir7, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
          { id: 'glm-5.4', name: 'GLM 5.4', ratio: '0.5x', multiplier: 0.5, costTag: '低成本' },
          { id: 'free-model', name: 'Free Model', ratio: '0x', multiplier: 0, costTag: '免费' },
          { id: 'ratio-only-model', name: 'Ratio Only', ratio: '0.8x' },
          { id: 'ratio-tag-model', name: 'Ratio Tag', ratio: '0.2x', costTag: '特价' },
          { id: 'local-only-model', name: 'Local Only', ratio: '0.4x' },
          { id: 'bad-mult-model', name: 'Bad Mult', ratio: '2x', multiplier: '' },
        ] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir7, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      catalogModels = [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
        { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
        { id: 'free-model', name: 'Free Model', ratio: '3x' },
        { id: 'ratio-only-model', name: 'Ratio Only', ratio: '2x' },
        { id: 'ratio-tag-model', name: 'Ratio Tag', ratio: '2x' },
      ];
      let gw7 = null;
      try {
        gw7 = await bootMiniGateway({ dataDir: dataDir7, agentixDir: stateDir7, routerBase });
        const d1 = await gw7.req('GET', '/api/dashboard', null, gw7.adminHeaders);
        assert.strictEqual(d1.status, 200, d1.text);
        const g1 = d1.json.models.find((m) => m.id === 'glm-5.4');
        assert(g1 && g1.ratio_real === true && g1.multiplier === 2, '预热应使用上游真实倍率');
        // 目录不包含的本地声明模型：首次加载即按声明归一化（ratio 解析倍率并推导标签）
        const loc1 = d1.json.models.find((m) => m.id === 'local-only-model');
        assert(loc1 && loc1.ratio_real === false, '本地声明模型不标真实倍率');
        assert.strictEqual(loc1.multiplier, 0.4, '首次加载应按声明 ratio 解析倍率');
        assert.strictEqual(loc1.ratio, '0.4x');
        assert.strictEqual(loc1.cost_tag, '中成本');
        // 畸形空串 multiplier 视为缺失，回退 ratio 解析（不能 Number('') 当成 0 倍率）
        const bm1 = d1.json.models.find((m) => m.id === 'bad-mult-model');
        assert(bm1 && bm1.ratio_real === false);
        assert.strictEqual(bm1.multiplier, 2, "空串 multiplier 应视为缺失并回退 ratio 解析");
        assert.strictEqual(bm1.ratio, '2x');
        assert.strictEqual(bm1.cost_tag, '高成本');
        // 上游仍列出模型但本次不给 ratio（也无 tags）：退回声明基线（含 0 倍率与自定标签）
        catalogModels = [
          { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
          { id: 'glm-5.4', name: 'GLM 5.4' },
          { id: 'free-model', name: 'Free Model' },
          { id: 'ratio-only-model', name: 'Ratio Only' },
          { id: 'ratio-tag-model', name: 'Ratio Tag' },
          { id: 'new-model', name: 'New Model' },
        ];
        const d2 = await gw7.req('GET', '/api/dashboard?force=1', null, gw7.adminHeaders);
        assert.strictEqual(d2.status, 200, d2.text);
        const g2 = d2.json.models.find((m) => m.id === 'glm-5.4');
        assert(g2 && g2.ratio_real === false, '上游停止提供倍率后不得继续标真实倍率');
        assert.strictEqual(g2.multiplier, 0.5, '应退回账号声明基线倍率而不是硬编码 1');
        assert.strictEqual(g2.ratio, '0.5x', '应退回账号声明基线 ratio');
        assert.strictEqual(g2.cost_tag, '低成本', '应保留声明基线 costTag，不被推导覆盖');
        const f2 = d2.json.models.find((m) => m.id === 'free-model');
        assert(f2 && f2.ratio_real === false, '停止提供倍率后不标真实倍率');
        assert.strictEqual(f2.multiplier, 0, '倍率 0 的声明基线必须保留（不能用 || 1）');
        assert.strictEqual(f2.ratio, '0x');
        assert.strictEqual(f2.cost_tag, '免费');
        // 新建且未声明、上游也不给倍率的目录行：默认倍率 1/空 ratio（不能保持 undefined）
        const n2 = d2.json.models.find((m) => m.id === 'new-model');
        assert(n2 && n2.ratio_real === false, '未声明新目录行不标真实倍率');
        assert.strictEqual(n2.multiplier, 1, '未声明新目录行默认倍率应为 1');
        assert.strictEqual(n2.ratio, '');
        assert.strictEqual(n2.cost_tag, '');
        // 仅声明 ratio、未填 multiplier/costTag：按 ratio 解析倍率并推导标签，且与失效路径口径一致
        const r2 = d2.json.models.find((m) => m.id === 'ratio-only-model');
        assert(r2 && r2.ratio_real === false, 'ratio-only 模型停止提供倍率后不标真实倍率');
        assert.strictEqual(r2.multiplier, 0.8, '仅声明 ratio 时应按 ratio 解析倍率 0.8');
        assert.strictEqual(r2.ratio, '0.8x');
        assert.strictEqual(r2.cost_tag, '中成本', '未填 costTag 时按倍率推导，各路径口径一致');
        // 声明同时写了 ratio 与 costTag 但没写 multiplier：倍率仍须从 ratio 解析，标签不被覆盖
        const rt2 = d2.json.models.find((m) => m.id === 'ratio-tag-model');
        assert(rt2 && rt2.ratio_real === false, 'ratio-tag 模型停止提供倍率后不标真实倍率');
        assert.strictEqual(rt2.multiplier, 0.2, '有 costTag 时也必须从 ratio 解析倍率');
        assert.strictEqual(rt2.ratio, '0.2x');
        assert.strictEqual(rt2.cost_tag, '特价', '声明自带 costTag 时不被推导覆盖');
        // 目录刷新后本地声明模型仍保持归一化基线
        const loc2 = d2.json.models.find((m) => m.id === 'local-only-model');
        assert(loc2 && loc2.ratio_real === false);
        assert.strictEqual(loc2.multiplier, 0.4);
        assert.strictEqual(loc2.ratio, '0.4x');
        assert.strictEqual(loc2.cost_tag, '中成本');
      } finally {
        catalogModels = [
          { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
          { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
        ];
        if (gw7) await stopChild(gw7.proc);
      }
    }

    // ---- 13. 旧目录请求先失败、账单等待期间新成功落地：旧失败不得覆盖新成功状态 ----
    {
      let slowHits = 0;
      let firstModelFailed = false;
      const pendingBilling = [];
      let billingReleased = 0;
      const slowRouter = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
          slowHits += 1;
          if (slowHits === 1) {
            // 旧请求立即 503（refreshReal 进入账单等待）
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end('{}');
            firstModelFailed = true;
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [
            { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
            { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
          ] }));
          return;
        }
        if (req.url.startsWith('/v1/dashboard/billing/')) {
          // 账单响应挂起，由测试在新目录成功落地后显式放行（无定时器竞争）
          pendingBilling.push(res);
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      const releaseBilling = () => {
        while (pendingBilling.length) {
          const res = pendingBilling.shift();
          billingReleased += 1;
          try { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); } catch (_) {}
        }
      };
      slowRouter.on('error', () => {});
      await new Promise((resolve) => slowRouter.listen(0, '127.0.0.1', resolve));
      const slowBase = `http://127.0.0.1:${slowRouter.address().port}`;
      const root = path.join(TMP_DIR, 'superseded');
      const dataDir8 = path.join(root, 'data');
      const stateDir8 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir8, { recursive: true });
      fs.mkdirSync(stateDir8, { recursive: true });
      fs.writeFileSync(path.join(stateDir8, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir8, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      let gw8 = null;
      try {
        gw8 = await bootMiniGateway({ dataDir: dataDir8, agentixDir: stateDir8, routerBase: slowBase });
        // 等启动的目录请求返回 503 并进入账单等待（两个账单请求挂起）
        await waitFor(() => firstModelFailed && pendingBilling.length >= 2, 3000);
        assert(firstModelFailed && pendingBilling.length >= 2,
          '启动目录请求应立即 503 并进入挂起的账单等待');
        // 旧 refreshReal 仍挂起：并发 dashboard force 让新目录请求成功落地
        const dash = await gw8.req('GET', '/api/dashboard?force=1', null, gw8.adminHeaders);
        assert.strictEqual(dash.status, 200, dash.text);
        const ds = dash.json.models.find((m) => m.id === 'deepseek-flash');
        assert(ds && ds.ratio_real === true, '新目录请求成功并落地真实倍率');
        assert.strictEqual(slowHits, 2, '目录请求应恰好为启动与 force 各一次');
        // 放行旧 refreshReal 的账单响应，让它做出「旧失败」结论
        releaseBilling();
        assert.strictEqual(billingReleased, 2);
        // 轮询 /status（不触发 refreshReal）直到旧 refreshReal 完成写入
        let statusJson = null;
        for (let i = 0; i < 60; i++) {
          const r = await gw8.req('GET', '/status', null, gw8.adminHeaders);
          if (r.status === 200 && r.json && r.json.real_data && r.json.real_data.fetchedAt > 0) {
            statusJson = r.json;
            break;
          }
          await new Promise((r2) => setTimeout(r2, 100));
        }
        assert(statusJson, 'refreshReal 应在超时内完成');
        assert.strictEqual(statusJson.real_data.ok, true,
          `旧目录 503 不得覆盖已落地的成功状态，实际 real_data=${JSON.stringify(statusJson.real_data)}`);
        assert.strictEqual(statusJson.real_data.error, null);
        // 旧失败结算后新成功写入的真实倍率仍在
        const dashAfter = await gw8.req('GET', '/api/dashboard', null, gw8.adminHeaders);
        assert.strictEqual(dashAfter.status, 200, dashAfter.text);
        const dsAfter = dashAfter.json.models.find((m) => m.id === 'deepseek-flash');
        assert(dsAfter && dsAfter.ratio_real === true, '旧失败不得抹掉新成功写入的真实倍率');
      } finally {
        releaseBilling();
        if (gw8) await stopChild(gw8.proc);
        slowRouter.close();
        if (slowRouter.unref) slowRouter.unref();
      }
    }

    // ---- 14. 目录拉取失败（账单正常）：如实记录、失败退避不风暴、/api/models real 反映目录失败、force 可恢复 ----
    {
      let failModels = true;
      let modelCalls = 0;
      const failRouter = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
          modelCalls += 1;
          if (failModels) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end('{}');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' }] }));
          return;
        }
        if (req.url.startsWith('/v1/dashboard/billing/usage')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', total_usage: 7 }));
          return;
        }
        if (req.url.startsWith('/v1/dashboard/billing/subscription')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ hard_limit_usd: 50 }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      failRouter.on('error', () => {});
      await new Promise((resolve) => failRouter.listen(0, '127.0.0.1', resolve));
      const failBase = `http://127.0.0.1:${failRouter.address().port}`;
      const root = path.join(TMP_DIR, 'real-fail');
      const dataDir9 = path.join(root, 'data');
      const stateDir9 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir9, { recursive: true });
      fs.mkdirSync(stateDir9, { recursive: true });
      fs.writeFileSync(path.join(stateDir9, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir9, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      let gw9 = null;
      try {
        gw9 = await bootMiniGateway({ dataDir: dataDir9, agentixDir: stateDir9, routerBase: failBase });
        let statusJson = null;
        for (let i = 0; i < 60; i++) {
          const r = await gw9.req('GET', '/status', null, gw9.adminHeaders);
          if (r.status === 200 && r.json && r.json.real_data && r.json.real_data.fetchedAt > 0) {
            statusJson = r.json;
            break;
          }
          await new Promise((r2) => setTimeout(r2, 100));
        }
        assert(statusJson, 'refreshReal 应在超时内完成（失败路径）');
        assert.strictEqual(statusJson.real_data.ok, false, '无新成功取代时目录 503 必须体现为 real_data.ok=false');
        assert(/503/.test(statusJson.real_data.error || ''), `失败原因应记录 503，实际 ${statusJson.real_data.error}`);
        assert.strictEqual(statusJson.real_data.models_ok, false, '目录失败时 models_ok=false');
        assert(/503/.test(statusJson.real_data.models_error || ''), 'models_error 应记录目录 503');
        assert.strictEqual(statusJson.real_data.billing_ok, true, '账单成功时 billing_ok=true');
        assert.strictEqual(statusJson.real_data.billing_error, null);

        // 目录失败也进入退避：非 force 的 /api/models 不重刷上游，且 real 反映目录失败
        const callsBefore = modelCalls;
        const modelsFail = await gw9.req('GET', '/api/models', null, gw9.adminHeaders);
        assert.strictEqual(modelsFail.status, 200, modelsFail.text);
        assert.strictEqual(modelCalls, callsBefore, '目录失败退避窗口内非 force 请求不得重刷上游');
        assert.strictEqual(modelsFail.json.real.ok, false, '目录失败时 /api/models real.ok=false');
        assert(/503/.test(modelsFail.json.real.error || ''), '目录失败时 /api/models real.error 应记录 503');

        // 恢复后 force 刷新成功：ok 回到 true、error 清空
        failModels = false;
        const modelsRecover = await gw9.req('GET', '/api/models?force=1', null, gw9.adminHeaders);
        assert.strictEqual(modelsRecover.status, 200, modelsRecover.text);
        assert.strictEqual(modelsRecover.json.real.ok, true, '目录恢复后 /api/models real.ok=true');
        assert.strictEqual(modelsRecover.json.real.error, null);
        const sRecover = await gw9.req('GET', '/status', null, gw9.adminHeaders);
        assert.strictEqual(sRecover.json.real_data.ok, true, '目录恢复后 real_data.ok=true');
        assert.strictEqual(sRecover.json.real_data.error, null);
        assert.strictEqual(sRecover.json.real_data.models_ok, true);
      } finally {
        if (gw9) await stopChild(gw9.proc);
        failRouter.close();
        if (failRouter.unref) failRouter.unref();
      }
    }

    // ---- 15. 目录已被新成功取代但账单异常：账单失败仍须如实记录（不得被 superseded 吞掉） ----
    {
      let bHits = 0;
      let firstFailed = false;
      const heldBilling = [];
      const bRouter = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
          bHits += 1;
          if (bHits === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end('{}');
            firstFailed = true;
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [
            { id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' },
            { id: 'glm-5.4', name: 'GLM 5.4', ratio: '2x' },
          ] }));
          return;
        }
        if (req.url.startsWith('/v1/dashboard/billing/')) {
          heldBilling.push(res);
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      const releaseBadBilling = () => {
        while (heldBilling.length) {
          const res = heldBilling.shift();
          try {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('not-json');
          } catch (_) {}
        }
      };
      bRouter.on('error', () => {});
      await new Promise((resolve) => bRouter.listen(0, '127.0.0.1', resolve));
      const bBase = `http://127.0.0.1:${bRouter.address().port}`;
      const root = path.join(TMP_DIR, 'billing-fail');
      const dataDir10 = path.join(root, 'data');
      const stateDir10 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir10, { recursive: true });
      fs.mkdirSync(stateDir10, { recursive: true });
      fs.writeFileSync(path.join(stateDir10, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir10, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      let gw10 = null;
      try {
        gw10 = await bootMiniGateway({ dataDir: dataDir10, agentixDir: stateDir10, routerBase: bBase });
        await waitFor(() => firstFailed && heldBilling.length >= 2, 3000);
        assert(firstFailed && heldBilling.length >= 2, '启动目录 503 后应挂起两个账单请求');
        const dash = await gw10.req('GET', '/api/dashboard?force=1', null, gw10.adminHeaders);
        assert.strictEqual(dash.status, 200, dash.text);
        const ds = dash.json.models.find((m) => m.id === 'deepseek-flash');
        assert(ds && ds.ratio_real === true, '新目录成功落地');
        releaseBadBilling();
        let statusJson = null;
        for (let i = 0; i < 60; i++) {
          const r = await gw10.req('GET', '/status', null, gw10.adminHeaders);
          if (r.status === 200 && r.json && r.json.real_data && r.json.real_data.fetchedAt > 0) {
            statusJson = r.json;
            break;
          }
          await new Promise((r2) => setTimeout(r2, 100));
        }
        assert(statusJson, '账单异常应写入 REAL 状态');
        assert.strictEqual(statusJson.real_data.ok, false,
          '账单异常必须如实记录为 real_data.ok=false（目录 superseded 不得吞掉账单失败）');
        assert(/账单接口/.test(statusJson.real_data.error || '') && /JSON/.test(statusJson.real_data.error || ''),
          `账单异常应标明端点与原因，实际 ${statusJson.real_data.error}`);
        const dashAfter = await gw10.req('GET', '/api/dashboard', null, gw10.adminHeaders);
        const dsAfter = dashAfter.json.models.find((m) => m.id === 'deepseek-flash');
        assert(dsAfter && dsAfter.ratio_real === true, '账单异常不得抹掉新目录成功写入的倍率');
      } finally {
        releaseBadBilling();
        if (gw10) await stopChild(gw10.proc);
        bRouter.close();
        if (bRouter.unref) bRouter.unref();
      }
    }

    // ---- 16. FALLBACK_MODEL 为空白串时回落到 ANTHROPIC_FALLBACK_MODEL，current 与 source 一致 ----
    {
      const root = path.join(TMP_DIR, 'env-fallback');
      const dataDir11 = path.join(root, 'data');
      const stateDir11 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir11, { recursive: true });
      fs.mkdirSync(stateDir11, { recursive: true });
      fs.writeFileSync(path.join(stateDir11, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir11, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      let gw11 = null;
      try {
        gw11 = await bootMiniGateway({
          dataDir: dataDir11, agentixDir: stateDir11, routerBase,
          extraEnv: { FALLBACK_MODEL: '   ', ANTHROPIC_FALLBACK_MODEL: 'glm-5.4' },
        });
        const st = await gw11.req('GET', '/api/fallback', null, gw11.adminHeaders);
        assert.strictEqual(st.status, 200, st.text);
        assert.strictEqual(st.json.current, 'glm-5.4',
          'FALLBACK_MODEL 为纯空白时应回落到 ANTHROPIC_FALLBACK_MODEL');
        assert.strictEqual(st.json.source, 'env:ANTHROPIC_FALLBACK_MODEL',
          'source 必须与实际生效的变量一致');
        const s = await gw11.req('GET', '/status', null, gw11.adminHeaders);
        assert.strictEqual(s.json.capabilities.fallback_model, 'glm-5.4');
        assert.strictEqual(s.json.capabilities.fallback_source, 'env:ANTHROPIC_FALLBACK_MODEL');
      } finally {
        if (gw11) await stopChild(gw11.proc);
      }
    }

    // ---- 17. 账单接口 HTTP 非 2xx：如实记录、端点可区分、失败退避不风暴、/api/models 不误报 ----
    {
      let failMode = 'usage'; // 'usage' | 'subscription' | null
      const hits = { models: 0, usage: 0, sub: 0 };
      const billingRouter = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
          hits.models += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', ratio: '1x' }] }));
          return;
        }
        if (req.url.startsWith('/v1/dashboard/billing/usage')) {
          hits.usage += 1;
          if (failMode === 'usage') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end('{}');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', total_usage: 12.5 }));
          return;
        }
        if (req.url.startsWith('/v1/dashboard/billing/subscription')) {
          hits.sub += 1;
          if (failMode === 'subscription') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end('{}');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ hard_limit_usd: 100 }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      billingRouter.on('error', () => {});
      await new Promise((resolve) => billingRouter.listen(0, '127.0.0.1', resolve));
      const fb = `http://127.0.0.1:${billingRouter.address().port}`;
      const root = path.join(TMP_DIR, 'billing-http-fail');
      const dataDir12 = path.join(root, 'data');
      const stateDir12 = path.join(root, 'agentix');
      fs.mkdirSync(dataDir12, { recursive: true });
      fs.mkdirSync(stateDir12, { recursive: true });
      fs.writeFileSync(path.join(stateDir12, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] } },
      }), 'utf8');
      fs.writeFileSync(path.join(stateDir12, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-router\n', 'utf8');
      let gw12 = null;
      const readStatus = async (predicate) => {
        for (let i = 0; i < 60; i++) {
          const r = await gw12.req('GET', '/status', null, gw12.adminHeaders);
          if (r.status === 200 && r.json && r.json.real_data && predicate(r.json.real_data)) return r.json;
          await new Promise((r2) => setTimeout(r2, 100));
        }
        return null;
      };
      try {
        gw12 = await bootMiniGateway({ dataDir: dataDir12, agentixDir: stateDir12, routerBase: fb });
        const s1 = await readStatus((rd) => rd.fetchedAt > 0);
        assert(s1, 'refreshReal 应在超时内完成');
        assert.strictEqual(s1.real_data.ok, false, 'usage 500 不得被当作成功');
        assert(/usage/.test(s1.real_data.error) && /HTTP 500/.test(s1.real_data.error),
          `错误应标明 usage 端点与 HTTP 500，实际 ${s1.real_data.error}`);

        // 失败退避：非 force 的 /api/models 不得重复打上游；其 real 只反映目录侧（不误报倍率读取失败）
        const before = { ...hits };
        const modelsNoForce = await gw12.req('GET', '/api/models', null, gw12.adminHeaders);
        assert.strictEqual(modelsNoForce.status, 200, modelsNoForce.text);
        assert.strictEqual(modelsNoForce.json.real.ok, true,
          '账单失败不得让 /api/models 误报真实倍率读取失败');
        assert.strictEqual(modelsNoForce.json.real.error, null);
        assert.deepStrictEqual(hits, before, '失败退避窗口内非 force 请求不得重刷上游');
        const usageNoForce = await gw12.req('GET', '/api/usage', null, gw12.adminHeaders);
        assert.strictEqual(usageNoForce.status, 200, usageNoForce.text);
        assert.deepStrictEqual(hits, before, '失败退避窗口内 /api/usage 也不得重刷上游');
        assert.strictEqual(usageNoForce.json.real.ok, false, '/api/usage real.ok 反映账单失败');
        assert(/usage/.test(usageNoForce.json.real.error || ''), '账单失败错误带 usage 端点');
        assert.strictEqual(usageNoForce.json.real.billing_ok, false);
        assert.strictEqual(usageNoForce.json.real.billing_error, usageNoForce.json.real.error);

        // 仅 subscription 500（usage 正常）也必须判失败并指明端点
        failMode = 'subscription';
        const forced2 = await gw12.req('GET', '/api/models?force=1', null, gw12.adminHeaders);
        assert.strictEqual(forced2.status, 200, forced2.text);
        assert.strictEqual(forced2.json.real.ok, true, '目录成功时 /api/models real 仍 ok');
        const s2 = await readStatus((rd) => rd.fetchedAt > s1.real_data.fetchedAt);
        assert(s2, 'force 刷新应写入新状态');
        assert.strictEqual(s2.real_data.ok, false, 'subscription 500 不得被当作成功');
        assert(/subscription/.test(s2.real_data.error) && /HTTP 500/.test(s2.real_data.error),
          `错误应标明 subscription 端点与 HTTP 500，实际 ${s2.real_data.error}`);

        // 账单恢复：force 刷新后 ok=true、error 清空，并恢复正常 TTL 缓存
        failMode = null;
        const forced3 = await gw12.req('GET', '/api/models?force=1', null, gw12.adminHeaders);
        assert.strictEqual(forced3.status, 200, forced3.text);
        const s3 = await readStatus((rd) => rd.fetchedAt > s2.real_data.fetchedAt);
        assert(s3, '恢复刷新应写入新状态');
        assert.strictEqual(s3.real_data.ok, true, '账单恢复后 ok 应回到 true');
        assert.strictEqual(s3.real_data.error, null);
        assert.strictEqual(forced3.json.real.ok, true);
        const hitsAfterRecover = { ...hits };
        const modelsCached = await gw12.req('GET', '/api/models', null, gw12.adminHeaders);
        assert.strictEqual(modelsCached.json.real.ok, true);
        assert.deepStrictEqual(hits, hitsAfterRecover, '成功后 TTL 内应命中缓存不重刷上游');
      } finally {
        if (gw12) await stopChild(gw12.proc);
        billingRouter.close();
        if (billingRouter.unref) billingRouter.unref();
      }
    }

    console.log('✓ [All Passed] 运行时配置：默认值 / 热写入 / 越界拒绝 / 未知键回报 / 嵌套包裹层拒绝 / 首选模型声明口径与不支持标注');
  } finally {
    await stopChild(gwProc);
    routerSrv.close();
    if (routerSrv.unref) routerSrv.unref();
  }
}

run().catch((err) => {
  console.error('测试失败:', err.message);
  process.exit(1);
});
