'use strict';
const assert = require('node:assert/strict');
const { withGateway, chat } = require('./direct-fixture');

withGateway(async ({ mock, post, json }) => {
  let totalWrite = 0;
  for (const stream of [false, true]) {
    for (const [fields, expected] of [
      [{ prompt_cache_write_tokens: 20 }, 20],
      [{ cache_creation_input_tokens: 20 }, 20],
      [{ prompt_cache_write_tokens: 20, cache_creation_input_tokens: 99 }, 20],
      [{ prompt_cache_write_tokens: 0, cache_creation_input_tokens: 99 }, 0],
      [{ unknown_vendor_cache: 100 }, null],
      [{}, null],
    ]) {
      const usage = { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40, ...fields };
      mock.setHandler(chat, (_, res) => {
        if (stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
          res.write('data: ' + JSON.stringify({ usage, choices: [] }) + '\n\n');
          return res.end('data: [DONE]\n\n');
        }
        res.end(JSON.stringify({ usage, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
      });
      const response = await post('/v1/messages', { stream });
      assert.equal(response.status, 200);
      const final = stream ? (await response.text()).split('\n')
        .filter(s => s.startsWith('data: ')).map(s => JSON.parse(s.slice(6)))
        .find(e => e.type === 'message_delta') : await response.json();
      assert.deepEqual(final.usage, {
        input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40,
        cache_creation_input_tokens: expected ?? 0,
      });
      totalWrite += expected ?? 0;
      const buckets = await json('/api/usage/buckets?hours=2');
      assert.equal(buckets.cache_write, totalWrite);
      assert.equal(buckets.cache_hit_rate, 0.4);
      assert.equal((await json('/api/logs')).entries[0].cached_write_tokens, expected);
    }
  }
  console.log('✓ Messages 流式及非流式缓存写字段与账本及日志一致');
}).catch(err => { console.error(err); process.exitCode = 1; });
