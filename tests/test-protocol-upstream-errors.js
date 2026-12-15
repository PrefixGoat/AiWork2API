'use strict';
// 回归：/v1/messages 与 /v1/responses 的上游非 200 响应透传（429+Retry-After / 500 非 JSON 体）。
const assert = require('node:assert/strict');
const { withGateway, chat } = require('./direct-fixture');
const { parseStreamErrorFrame, sanitizeUsage } = require('../src/adapter-common');

const handler429 = (req, res) => {
  res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '20' });
  res.end(JSON.stringify({ error: { message: 'rate limited', code: 'rate_limited' } }));
};
const handler500Text = (req, res) => {
  res.writeHead(500, { 'Content-Type': 'text/plain' });
  res.end('boom private');
};
const deep = '['.repeat(6000) + ']'.repeat(6000);
const handlerDeep500 = (req, res) => {
  res.writeHead(500, { 'Content-Type': 'application/json' });
  res.end('{"error":{"type":"server_error","message":' + deep + '}}');
};

function sseEvents(text) {
  return text.split('\n').filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}

async function scenario(route, stream, handler, verify) {
  await withGateway(async ({ mock, post, calls }) => {
    mock.setHandler(chat, handler);
    const reply = await post(route, { stream });
    const text = await reply.text();
    assert.equal(calls().length, 2, `${route} stream=${stream} 应尝试两个账号后返回最终错误`);
    verify(reply, text);
  });
}

async function main() {
  const deepValue = JSON.parse(deep);
  assert.deepEqual(parseStreamErrorFrame({ message: deepValue, code: deepValue }),
    { message: 'stream interrupted', code: 'stream_interrupted' });
  assert.deepEqual(parseStreamErrorFrame({ message: 'upstream failed', code: 'rate_limited' }),
    { message: 'upstream failed', code: 'rate_limited' });
  assert.deepEqual(sanitizeUsage({
    prompt_tokens: '9'.repeat(400),
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 3 },
  }), {
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 3 },
  }, '超长数字字符串不得变成 Infinity，且 reasoning/cached 明细应保留');

  await withGateway(async ({ mock, post }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8,' +
        '"completion_tokens_details":{"reasoning_tokens":2}}}\n\ndata: [DONE]\n\n');
    });
    const text = await (await post('/v1/responses', { stream: true })).text();
    assert.match(text, /"reasoning_tokens":2/, 'Responses 流式应保留思考 token 明细');
  });
  await withGateway(async ({ mock, post }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"},"logprobs":{"content":[{"token":"ok","logprob":-0.1}]}}]}\n\n' +
        'data: [DONE]\n\n');
    });
    const text = await (await post('/v1/chat/completions', { stream: true })).text();
    assert.match(text, /"logprobs":\{"content":\[\{"token":"ok","logprob":-0\.1\}\]\}/, 'Chat 流式应保留 logprobs 对象');
  });

  await scenario('/v1/messages', false, handler429, (reply, text) => {
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.get('retry-after'), '20');
    const body = JSON.parse(text);
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'rate_limit_error');
    assert.equal(body.error.code, 'rate_limited');
    assert.match(body.error.message, /限流/);
  });
  await scenario('/v1/messages', true, handler429, (reply, text) => {
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.get('retry-after'), '20');
    const body = JSON.parse(text);
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'rate_limit_error');
    assert.equal(body.error.code, 'rate_limited');
    assert.match(body.error.message, /限流/);
  });
  await scenario('/v1/messages', false, handler500Text, (reply, text) => {
    assert.equal(reply.status, 500);
    assert.equal(reply.headers.get('retry-after'), null);
    const body = JSON.parse(text);
    assert.equal(body.error.code, 'upstream_500');
    assert.match(body.error.message, /上游异常（500）/);
  });
  await scenario('/v1/messages', true, handler500Text, (reply, text) => {
    assert.equal(reply.status, 500);
    assert.equal(reply.headers.get('retry-after'), null);
    const body = JSON.parse(text);
    assert.equal(body.error.code, 'upstream_500');
    assert.match(body.error.message, /上游异常（500）/);
  });

  await scenario('/v1/responses', false, handler429, (reply, text) => {
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.get('retry-after'), '20');
    const body = JSON.parse(text);
    assert.equal(body.error.message, 'rate limited');
    assert.equal(body.error.code, 'rate_limited');
  });
  await scenario('/v1/responses', true, handler429, (reply, text) => {
    assert.equal(reply.status, 200);
    const events = sseEvents(text);
    const failed = events.find((event) => event.type === 'response.failed');
    assert.ok(failed, '流式上游失败应以 response.failed 表达');
    assert.equal(failed.response.error.code, 'rate_limited');
    assert.equal(failed.response.error.message, 'rate limited');
  });
  await scenario('/v1/responses', false, handler500Text, (reply, text) => {
    assert.equal(reply.status, 500);
    assert.equal(reply.headers.get('retry-after'), null);
    const body = JSON.parse(text);
    assert.equal(body.error.type, 'upstream_error');
    assert.equal(body.error.code, 'upstream_500');
    assert.equal(body.error.message, 'boom private');
  });
  await scenario('/v1/responses', true, handler500Text, (reply, text) => {
    assert.equal(reply.status, 200);
    const events = sseEvents(text);
    const failed = events.find((event) => event.type === 'response.failed');
    assert.ok(failed, '流式上游失败应以 response.failed 表达');
    assert.equal(failed.response.error.code, 'upstream_500');
    assert.equal(failed.response.error.message, '上游返回 500');
  });

  // 首账号 200 空断流/仅 role 元信息帧后换号，新账号 429：
  // 仍未交付内容时元信息帧应被丢弃，并保留真实状态码与 Retry-After。
  const roleFrame = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n';
  for (const route of [chat, '/v1/messages']) {
    for (const prefix of ['', roleFrame]) {
      await withGateway(async ({ mock, post, calls }) => {
        mock.setHandler(chat, (_, res) => {
          if (calls().length === 1) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end(prefix);
            return;
          }
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '20' });
          res.end(JSON.stringify({ error: { message: 'rate limited', code: 'rate_limited' } }));
        });
        const reply = await post(route, { stream: true });
        const text = await reply.text();
        assert.equal(calls().length, 2, `${route} prefix=${!!prefix}`);
        assert.equal(reply.status, 429, `${route} prefix=${!!prefix}`);
        assert.equal(reply.headers.get('retry-after'), '20', `${route} prefix=${!!prefix}`);
        assert.match(text, /rate_limited/, `${route} prefix=${!!prefix}`);
        assert.doesNotMatch(text, /"role":"assistant"/, '旧账号未交付的元信息帧不得泄漏到最终响应');
      });
    }
  }

  // 深嵌套上游错误字段不能拖垮日志/适配器或让响应挂起。
  for (const route of [chat, '/v1/messages', '/v1/responses']) {
    await withGateway(async ({ mock, post, calls }) => {
      mock.setHandler(chat, handlerDeep500);
      const reply = await post(route, { stream: false });
      const text = await reply.text();
      assert.equal(calls().length, 2, route);
      assert.equal(reply.status, 500, route);
      if (route === '/v1/messages') {
        const body = JSON.parse(text);
        assert.equal(body.type, 'error');
        assert.equal(body.error.code, 'upstream_500');
        assert.match(body.error.message, /上游异常（500）/);
      } else if (route === '/v1/responses') {
        const body = JSON.parse(text);
        assert.equal(body.error.type, 'server_error');
        assert.ok(!text.includes('serialization_failed'));
      } else {
        assert.match(text, /server_error/);
        assert.ok(!text.includes('serialization_failed'));
      }
    });
  }

  // Chat 入口的对象/messages 数组校验：畸形 JSON 类型应 400 而不是 500/404。
  await withGateway(async ({ rawRequest }) => {
    for (const rawBody of [
      'null',
      '[]',
      '"text"',
      '{"model":"qwen3.8-max","messages":{}}',
      '{"model":"qwen3.8-max","messages":123}',
    ]) {
      const reply = await rawRequest(chat, rawBody);
      assert.equal(reply.status, 400, rawBody);
      const body = await reply.json();
      assert.match(body.error.code, /^(bad_json|bad_request)$/, rawBody);
    }
  });
  // 入站深嵌套 JSON 应返回 400 而不是让异步处理拒绝拖垮进程。
  for (const route of [chat, '/v1/messages', '/v1/responses']) {
    await withGateway(async ({ rawRequest, request }) => {
      const body = route === '/v1/responses'
        ? '{"model":"qwen3.8-max","stream":false,"input":' + deep + '}'
        : route === '/v1/messages'
          ? '{"model":"qwen3.8-max","stream":false,"max_tokens":16,"messages":[{"role":"user","content":' + deep + '}]}'
          : '{"model":"qwen3.8-max","stream":false,"messages":[{"role":"user","content":' + deep + '}]}';
      const reply = await rawRequest(route, body);
      const text = await reply.text();
      assert.equal(reply.status, 400, route);
      assert.match(text, /嵌套层级过深/, route);
      assert.equal((await request('/healthz')).status, 200, `${route} 后网关仍应存活`);
    });
  }

  // 非流式响应 usage 同样需要净化，不能把超长数字字符串转成 Infinity/null。
  await withGateway(async ({ mock, post }) => {
    mock.setHandler(chat, (_, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: '9'.repeat(400), completion_tokens: 2, total_tokens: 4,
          completion_tokens_details: { reasoning_tokens: 1 },
        },
      }));
    });
    for (const route of ['/v1/messages', '/v1/responses']) {
      const reply = await post(route, { stream: false });
      assert.equal(reply.status, 200, route);
      const body = await reply.json();
      assert.equal(body.usage.input_tokens, 0, `${route} 非法 prompt_tokens 应被忽略`);
      assert.equal(body.usage.output_tokens, 2, route);
      assert.ok(Number.isFinite(body.usage.total_tokens === undefined ? 0 : body.usage.total_tokens), route);
    }
  });
  // count_tokens 与主入口同样的入站防护：深嵌套 JSON 应 400。
  await withGateway(async ({ rawRequest }) => {
    const reply = await rawRequest('/v1/messages/count_tokens',
      '{"model":"qwen3.8-max","max_tokens":16,"messages":[{"role":"user","content":' + deep + '}]}');
    const body = await reply.json();
    assert.equal(reply.status, 400);
    assert.equal(body.error.code, 'bad_request');
  });

  console.log('✓ messages/responses 上游 429+Retry-After、500 非 JSON/深嵌套错误与入站深嵌套校验');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
