'use strict';
const assert = require('node:assert/strict');
const { withGateway, chat } = require('./direct-fixture');

withGateway(async ({ mock, post, json, calls }) => {
  const sample = async (usage, logged, expected) => {
    mock.setHandler(chat, (_, res) => res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: usage && { completion_tokens: 3, ...usage },
    })));
    const reply = await post(chat, { stream: false });
    assert.equal(reply.status, 200);
    await reply.json();
    const { entries } = await json('/api/logs');
    assert.equal(entries[0].cached_tokens, logged);
    const q = await json('/api/usage/buckets?hours=2');
    assert.equal(q.requests, calls().length);
    for (const row of [q, ...q.by_model, ...q.by_key, ...q.by_account]) {
      assert.deepEqual([row.prompt_tokens, row.cache_hit, row.cache_miss, row.cache_write, row.cache_hit_rate], expected);
    }
    for (const [idx, field] of ['prompt_tokens', 'cache_hit', 'cache_miss', 'cache_write'].entries()) {
      assert.equal(q.series.reduce((s, row) => s + row[field], 0), expected[idx]);
    }
  };
  await sample({ prompt_tokens: 80 }, null, [80, 0, 0, 0, null]);
  await sample({ prompt_tokens: 80, prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 70 },
    0, [160, 0, 80, 0, 0]);
  await sample({ prompt_tokens: 100, prompt_cache_hit_tokens: 40, prompt_cache_write_tokens: 20 },
    40, [260, 40, 140, 20, 0.222222]);
  await sample(undefined, null, [260, 40, 140, 20, 0.222222]);
  console.log('✓ 读命中缺失与实测零分开，账本分组、日志、趋势一致');
}).catch(err => { console.error(err); process.exitCode = 1; });
