'use strict';
const assert = require('node:assert/strict');
const { withGateway, chat } = require('./direct-fixture');

const delta = d => 'data: ' + JSON.stringify({ choices: [{ delta: d }] }) + '\n\n';
const content = delta({ content: 'partial' });
const bad = 'data: {"error":{"message":"upstream failed"}}\n\n';
const done = 'data: [DONE]\n\n';
const headers = { 'Content-Type': 'text/event-stream' };
const routes = [chat, '/v1/responses', '/v1/messages'];

async function failure(mode, route, opts = {}, env = {}) {
  await withGateway(async ({ mock, post, calls, json }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      switch (mode) {
        case 'cut': return res.end(content);
        case 'reset':
          res.write(content);
          setTimeout(() => res.destroy(), 20);
          return;
        case 'mid': return res.end(content + bad + done);
        case 'split':
          res.write(content + bad);
          setTimeout(() => res.end(done), 20);
          return;
        case 'reasoning': return res.end(delta({ reasoning_content: 'thinking' }) + bad + done);
        case 'tool': return res.end(delta({ tool_calls: [{ function: { name: 'fn', arguments: '{}' } }] }) +
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' + bad + done);
        case 'early': return res.end(bad + done);
      }
    });
    const text = await (await post(route, opts)).text();
    assert.equal(calls().length, 1, mode);
    const totals = await json('/api/usage/buckets');
    assert.deepEqual([totals.requests, totals.errors], [1, 1], mode);
    assert.equal((await json('/api/usage')).requests, 0);
    const log = (await json('/api/logs')).entries.find(e => e.path === route);
    assert.equal(log.outcome, 'stream_error');
    assert.doesNotMatch(text, /\[DONE\]|response\.completed|message_stop|"finish_reason":"stop"/);
    const pattern = route === chat ? /^data: \{"error":/gm :
      route === '/v1/messages' ? /^event: error$/gm : /^event: response\.failed$/gm;
    assert.equal(text.match(pattern)?.length, 1, text);
    const accounts = (await json('/api/admin/accounts')).accounts;
    assert.equal(accounts.filter(a => a.usage.errors === 1).length, 1);
    assert(accounts.every(a => a.active_requests === 0));
    if (mode === 'reasoning') assert.match(text, /thinking/);
    if (mode === 'tool') assert.match(text, /"name":"fn"/);
    if (mode === 'cut') {
      assert.match(text, /partial/);
      assert.equal((text.match(/partial/g) || []).length, 1, '已交付内容只能出现一次');
    }
  }, env);
}

async function main() {
  for (const route of routes) {
    for (const mode of ['cut', 'reset', 'mid', 'split']) await failure(mode, route);
  }
  await failure('reasoning', chat, {}, { REASONING: 'on' });
  await failure('tool', chat);
  await failure('early', chat, {}, { MAX_ACCOUNT_ATTEMPTS: '1' });
  await failure('early', chat, { reconstructible: false });
  await failure('early', chat, { opaque_account_state: true });
  await withGateway(async ({ mock, post, calls, json }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      if (calls().length === 1) res.end(delta({ role: 'assistant' }) + bad + delta({ content: 'late' }) + done);
      else res.end(delta({ content: 'replacement' }) + done);
    });
    const text = await (await post(chat)).text();
    assert.match(text, /replacement/);
    assert.doesNotMatch(text, /late|upstream failed/);
    assert.doesNotMatch(text, /"role":"assistant"/, '旧账号未交付的 role 元信息帧不得泄漏');
    assert.equal(text.match(/\[DONE\]/g)?.length, 1);
    assert.equal(calls().length, 2);
    const totals = await json('/api/usage/buckets');
    assert.deepEqual([totals.requests, totals.errors], [2, 1]);
    assert.deepEqual(totals.by_account.map(a => [a.account, a.requests, a.errors]).sort(),
      [['a', 1, 1], ['b', 1, 0]]);
    const logs = (await json('/api/logs')).entries.filter(e => e.path === chat);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].outcome, 'success');
    assert.match(await (await post(chat)).text(), /replacement/);
  }, { MAX_CONCURRENCY_PER_KEY: '1', MAX_CONCURRENCY_PER_ACCOUNT: '1' });
  await withGateway(async ({ mock, post, calls, json }) => {
    let first = true;
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      if (first) { first = false; res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'); }
      else res.end(delta({ content: 'replacement' }) + done);
    });
    const text = await (await post(chat)).text();
    assert.equal(calls().length, 1, '已交付 finish_reason 终帧后不得换号重放');
    assert.match(text, /"finish_reason":"stop"/);
    assert.doesNotMatch(text, /replacement|\[DONE\]/);
    assert.match(text, /stream interrupted/, '缺少真实终帧时仍应报告中断错误');
    const logs = (await json('/api/logs')).entries;
    assert.equal(logs.length, 1, '同一请求只应有一条最终日志');
    assert.equal(logs[0].outcome, 'stream_error');
    assert.equal(logs[0].path, chat);
    const totals = await json('/api/usage/buckets');
    assert.deepEqual([totals.requests, totals.errors], [1, 1]);
    assert.equal((await json('/api/usage')).requests, 0);
  });
  await withGateway(async ({ mock, post, calls }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      if (calls().length === 1) res.end('data: {"choices":[{"delta":{"content":"orphan');
      else res.end(delta({ content: 'replacement' }) + done);
    });
    const text = await (await post(chat)).text();
    assert.equal(calls().length, 2, '未交付的截断帧应触发换号');
    assert.match(text, /replacement/);
    assert.doesNotMatch(text, /orphan/);
    for (const line of text.split('\n').filter(l => l.startsWith('data: '))) {
      const payload = line.slice(6);
      if (payload !== '[DONE]') assert.doesNotThrow(() => JSON.parse(payload), line);
    }
  });
  await withGateway(async ({ mock, post, calls }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      if (calls().length === 1) res.end('data: null\n\n');
      else res.end(delta({ content: 'replacement' }) + done);
    });
    const text = await (await post(chat)).text();
    assert.equal(calls().length, 2, 'JSON null 非法帧应触发换号而不是崩溃');
    assert.match(text, /replacement/);
    assert.doesNotMatch(text, /data: null/);
  });
  await withGateway(async ({ mock, post, calls, json }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      const deep = '['.repeat(6000) + ']'.repeat(6000);
      res.end('data: {"model":' + deep + ',"choices":[{"delta":{"content":"ok"}}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":' + deep + ',"completion_tokens":2,"total_tokens":4}}\n\n' + done);
    });
    const text = await (await post(chat)).text();
    assert.match(text, /ok/);
    assert.match(text, /\[DONE\]/);
    const buckets = await json('/api/usage/buckets');
    assert.equal(buckets.total_tokens, 4, '深嵌套 usage 字段应被安全过滤，其余 token 正常入账');
  });
  await withGateway(async ({ mock, post, calls }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      const deep = '['.repeat(6000) + ']'.repeat(6000);
      res.end('data: {"error":{"message":"deep error","nested":' + deep + '}}\n\n');
    });
    const text = await (await post(chat)).text();
    assert.equal(calls().length, 1);
    assert.match(text, /stream_interrupted/, '深嵌套错误帧应返回兜底错误而不是挂起');
    assert.match(text, /deep error/);
  }, { MAX_ACCOUNT_ATTEMPTS: '1' });
  // 下思考模型常见的 content:null + reasoning 空帧在 REASONING=off 下必须直接跳过，
  // 不能把空 content:'' 当成元信息帧堆到 1MB 上限导致合法长思考被误判流中断。
  await withGateway(async ({ mock, post, calls, json }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      let body = '';
      for (let i = 0; i < 12000; i++) {
        body += 'data: {"choices":[{"delta":{"content":null,"reasoning_content":"思考片段"}}]}\n\n';
      }
      body += delta({ content: 'final answer' }) + done;
      res.end(body);
    });
    const text = await (await post(chat)).text();
    assert.equal(calls().length, 1);
    assert.match(text, /final answer/);
    assert.doesNotMatch(text, /metadata buffer|stream_interrupted/);
    assert.match(text, /\[DONE\]/);
    const totals = await json('/api/usage/buckets');
    assert.deepEqual([totals.requests, totals.errors], [1, 0]);
  });
  // 上游正文前反复发送只带 role 的元信息帧时，不能因缓冲超限中断正常流。
  await withGateway(async ({ mock, post, calls, json }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, headers);
      let body = '';
      for (let i = 0; i < 16000; i++) {
        body += 'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n';
      }
      body += delta({ content: 'final answer' }) + done;
      res.end(body);
    });
    const text = await (await post(chat)).text();
    assert.equal(calls().length, 1, '元信息超限不得触发失败换号');
    assert.match(text, /final answer/);
    assert.doesNotMatch(text, /metadata buffer|stream_interrupted/);
    assert.match(text, /\[DONE\]/);
    const totals = await json('/api/usage/buckets');
    assert.deepEqual([totals.requests, totals.errors], [1, 0]);
  });
  console.log('✓ cut/reset/mid/split (3 protocols), reasoning/tool delivery, finish boundary, truncated/null/deep frame, no migration, failover');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
