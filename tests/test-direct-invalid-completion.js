'use strict';
const assert = require('node:assert/strict');
const { withGateway, chat } = require('./direct-fixture');

const usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };
const valid = message => JSON.stringify({ choices: [{ message }], usage });
const invalid = [
  '{"error":{"message":"private-detail"},"choices":[{"message":{"content":"ignore"}}]}',
  'invalid JSON private-detail', '{}', '{"choices":[]}', '{"choices":[null]}',
  '{"choices":[{}]}', '{"choices":[{"message":{"tool_calls":[null]}}]}',
  '{"choices":[{"message":{"role":"assistant","content":null}}]}',
  '{"choices":[{"message":{"role":"assistant","content":[]}}]}',
  '{"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[]}}]}',
];

async function main() {
  await withGateway(async ({ mock, post, calls, json }) => {
    let count = 0, errors = 0;
    for (const route of [chat, '/v1/responses', '/v1/messages']) {
      async function check(body, status) {
        mock.setHandler(chat, (_, res) => res.end(body));
        const reply = await post(route, { stream: false });
        assert.equal(calls().length, ++count);
        assert.equal(reply.status, status, route);
        const response = await reply.json();
        const log = (await json('/api/logs')).entries[0];
        assert.equal(log.path, route);
        if (status === 502) {
          errors++;
          assert(response.error);
          assert(!response.id);
          assert.doesNotMatch(JSON.stringify([response, log]), /private-detail/);
          assert.equal(log.outcome, 'upstream_error');
        } else {
          assert.equal(log.outcome, 'success');
          assert(!response.error);
        }
        const buckets = await json('/api/usage/buckets');
        assert.deepEqual([buckets.requests, buckets.errors, buckets.total_tokens], [count, errors, 8 * (count - errors)]);
        assert.equal((await json('/api/usage')).requests, count - errors);
      }
      for (const body of invalid) await check(body, 502);
      await check(valid({ role: 'assistant', content: '' }), 200);
      await check(valid({ role: 'assistant', tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'foo', arguments: '{}' } },
      ] }), 200);
      await check(valid({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }), 200);
      await check(valid({ role: 'assistant', function_call: { name: 'foo', arguments: '{}' } }), 200);
      await check(valid({ role: 'assistant', reasoning_content: 'thought' }), 200);
      await check(valid({ role: 'assistant', refusal: 'cannot comply' }), 200);
    }
    console.log('✓ HTTP 200 invalid error/JSON/choices vs valid completion variants across 3 protocols');
  }, { ENABLE_IN_MEMORY_CONTINUATION: '1' });
}
main().catch(err => { console.error(err); process.exitCode = 1; });
