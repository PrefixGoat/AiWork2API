'use strict';
// Run explicitly with Node and Docker Desktop/Linux. No personal state or network.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const id = 'gateway-test-' + randomUUID();
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
const docker = (args, options = {}) => execFileSync('docker', args, {
  encoding: 'utf8', cwd: root, timeout: 120000, ...options,
});

// Executed inside the isolated container, through the normal gateway entrypoint.
async function probe(mode) {
  const assert = require('node:assert/strict');
  const http = require('node:http');
  const sleep = require('node:timers/promises').setTimeout;
  const base = 'http://127.0.0.1:8080';
  async function call(route, body, status = 200, key = 'sk-container-a', method = body ? 'POST' : 'GET') {
    const r = await fetch(base + route, { method, headers: {
      Authorization: 'Bearer ' + key, 'Content-Type': 'application/json',
    }, body: body && JSON.stringify(body) });
    const result = await r.json();
    assert.equal(r.status, status, route + ' ' + JSON.stringify(result.error || {}));
    return result;
  }
  for (let i = 0; i < 80; i++) {
    if (await fetch(base + '/healthz').then(r => r.ok, () => false)) break;
    await sleep(100);
  }
  const status = await call('/status');
  if (mode === 'empty') {
    assert.equal(status.unready_reason, 'router_key_missing');
    return;
  }
  assert.equal(status.ready, true);
  assert.ok((await call('/v1/models')).data.some(m => m.id === 'fixture'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ model: 'fixture',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(18990, '127.0.0.1', resolve));
  try {
    const route = '/v1/responses';
    const create = async () => (await call(route, { model: 'fixture', input: 'test', store: true })).id;
    const read = (rid, code = 200, key) => call(route + '/' + rid, null, code, key);
    if (mode === 'cache-off' || mode === 'defaults') {
      const messages = [{ role: 'user', content: 'test' }];
      for (const [url, body] of [['/v1/chat/completions', { messages }],
        [route, { input: 'test' }], ['/v1/messages', { messages, max_tokens: 8 }]]) {
        await call(url, { ...body, model: 'fixture' });
        const generated = requests.at(-1).prompt_cache_key;
        if (mode === 'defaults') assert.match(generated, /^awg-/);
        else assert.equal(generated, undefined);
        await call(url, { ...body, model: 'fixture', prompt_cache_key: 'sample' });
        const supplied = requests.at(-1).prompt_cache_key;
        if (mode === 'defaults') assert.match(supplied, /^sample[|].+$/);
        else assert.equal(supplied, 'sample');
      }
    } else if (mode === 'aliases') {
      await call(route, { input: 'test', model: 'short' });
      assert.equal(requests.at(-1).model, 'fixture');
      const result = await call('/api/admin/aliases/short', null, 200, 'sk-container-a', 'DELETE');
      assert.equal(result.deleted, true);
    } else if (mode === 'cleared') {
      assert.deepEqual((await call('/api/admin/aliases')).aliases, {});
      await call(route, { input: 'test', model: 'short' }, 404);
      assert.equal(requests.length, 0);
    } else if (mode === 'capacity') {
      const a = await create(), b = await create(), c = await create();
      await read(a, 404);
      await read(b);
      await read(c);
      await read(c, 404, 'sk-container-b');
    } else if (mode === 'ttl') {
      const rid = await create();
      await read(rid);
      await sleep(2200);
      await read(rid, 404);
    } else if (mode === 'disabled') {
      await read(await create(), 400);
    }
  } finally {
    server.close();
  }
}

function run(mode, config = {}) {
  const env = { ...process.env, PROMPT_CACHE_KEY_INJECT: '', MODEL_ALIASES: '', ...config, UPSTREAM: 'direct', CONTAINER_PORT: '8080',
    AGENTIX_HOST_STATE_DIR: state.replaceAll('\\', '/'), UPSTREAM_ACCOUNTS: '',
    ROUTER_BASE_URL: 'http://127.0.0.1:18990', API_KEYS: 'sk-container-a:a,sk-container-b:b',
    ALLOW_IPS: '', CONTAINER_NAME: id };
  const service = JSON.parse(docker(['compose', '--env-file', '.env.example', '-f', 'docker-compose.yml',
    'config', '--format', 'json'], { env })).services.aiwork;
  const vars = Object.entries(service.environment).flatMap(([k, v]) => ['-e', k + '=' + v]);
  const cid = docker(['run', '-d', '--network', 'none', '--mount',
    'type=bind,source=' + state + ',target=/accounts/default,readonly', ...vars, id]).trim();
  try {
    docker(['exec', cid, 'sh', '-c', '! command -v aiworkcn']);
    const check = mode => docker(['exec', '-i', cid, 'node', '-'], { input:
      '(' + probe.toString() + ')(' + JSON.stringify(mode) + ').catch(e=>{console.error(e);process.exit(1)})' });
    check(mode);
    if (mode === 'aliases') {
      docker(['restart', cid]);
      check('cleared');
    }
    console.log('PASS', mode);
  } finally {
    docker(['rm', '-f', cid]);
  }
}

try {
  docker(['build', '-t', id, '.'], { stdio: 'inherit' });
  run('empty');
  fs.writeFileSync(path.join(state, '.env'), 'AGENTIX_CONFIG_MODELS_AIWORK_ROUTER_API_KEY=sk-fixture\n');
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({
    models: { 'aiwork-router': { models: [{ id: 'fixture', name: 'Fixture' }] } },
  }));
  run('cache-off', { PROMPT_CACHE_KEY_INJECT: '0' });
  run('defaults');
  run('aliases', { MODEL_ALIASES: 'short=fixture' });
  run('capacity', { MAX_RESPONSE_HISTORY: '2' });
  run('ttl', { RESPONSE_HISTORY_TTL_SECONDS: '2' });
  run('disabled', { ENABLE_IN_MEMORY_CONTINUATION: '0' });
} finally {
  fs.rmSync(state, { recursive: true, force: true });
  try { docker(['image', 'rm', id]); } catch {}
}
