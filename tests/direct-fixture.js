'use strict';
// 直连回归：独立进程 + 临时账号 + 真 HTTP，两端端口均由系统分配。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { MockUpstream } = require('./mock-upstream');

const chat = '/v1/chat/completions';
const model = 'qwen3.8-max';
const key = 'sk-isolated-direct-test';
if (require.main === module) {
  const { server } = require('../src/api-bridge');
  server.listen(0, '127.0.0.1', () => process.send(server.address().port));
}

async function withGateway(run, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-test-'));
  const mock = new MockUpstream({ quiet: true });
  let child;
  try {
    const upstream = await mock.start(0);
    const accounts = ['a', 'b'].map(id => {
      const stateDir = path.join(dir, id);
      fs.mkdirSync(stateDir);
      fs.writeFileSync(path.join(stateDir, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-test-' + id);
      fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({
        models: { 'aiwork-router': { models: [{ id: model }, { id: 'deepseek-flash' }] } },
      }));
      return { id, name: id, stateDir };
    });
    child = fork(__filename, [], { env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir,
      GATEWAY_DATA_DIR: dir, AGENTIX_STATE_DIR: path.join(dir, 'missing'),
      STATE_PATH: path.join(dir, 'usage-state.json'), UPSTREAM_ACCOUNTS: JSON.stringify(accounts),
      ROUTER_BASE_URL: upstream, AIWORK_BILLING_BASE_URL: upstream,
      API_KEYS: key, BIND: '127.0.0.1', QUIET: '1', LOG_LEVEL: 'error',
      REQUEST_LOG_ARCHIVE: '0', LOG_REQUESTS: '1', UPSTREAM: 'direct', ...env,
    } });
    const [port] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
    const request = (route, body) => fetch('http://127.0.0.1:' + port + route, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    const json = async route => {
      const res = await request(route);
      assert.equal(res.status, 200, route);
      return res.json();
    };
    const post = (route, opts = {}) => request(route, {
      model, stream: true,
      ...(route === '/v1/responses' ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }], max_tokens: 50 }),
      ...opts,
    });
    const rawRequest = (route, bodyText) => fetch('http://127.0.0.1:' + port + route, {
      method: 'POST', body: bodyText,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    await run({ mock, post, json, request, rawRequest, calls: () => mock.getRecordedRequests(chat) });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    mock.server?.closeAllConnections();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
module.exports = { withGateway, chat };
