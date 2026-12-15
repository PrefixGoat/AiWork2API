'use strict';
const assert = require('node:assert/strict');
const { createSseDecoder } = require('../src/sse-decoder');
const { withGateway, chat } = require('./direct-fixture');

const content = '你好😃';
const params = { path: '文件\\目录"🙂' };
const blocks = [
  { choices: [{ delta: { content } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_test', function: {
    name: 'read', arguments: JSON.stringify(params),
  } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
].map(event => 'data: ' + JSON.stringify(event)).concat('data: [DONE]');

async function main() {
  await withGateway(async ({ mock, post, json, calls }) => {
    let count = 0;
    for (const eol of ['\n', '\r\n', '\r']) {
      const data = Buffer.from(blocks.join(eol + eol) + eol + eol);
      // 两次网络写入可能合并，直接向解码器逐一投喂每个切点。
      for (let i = 0; i <= data.length; i++) {
        const events = [];
        const decoder = createSseDecoder(block => events.push(block));
        decoder.write(data.subarray(0, i));
        decoder.write(data.subarray(i));
        assert.deepEqual(events, blocks, '终帧不应等待 EOF，切点 ' + i);
        decoder.end();
        assert.deepEqual(events, blocks);
      }
      mock.setHandler(chat, (_, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const cut = data.indexOf('你') + 1;
        const cutTool = data.indexOf('🙂') + 2;
        res.write(data.subarray(0, cut));
        setTimeout(() => res.write(data.subarray(cut, cutTool)), 15);
        // 故意不关上游连接，网关必须在终帧即收尾。
        setTimeout(() => res.write(data.subarray(cutTool)), 30);
      });
      for (const route of [chat, '/v1/responses', '/v1/messages']) {
        const text = await (await post(route)).text();
        assert.equal(calls().length, ++count);
        const events = text.split('\n').filter(v => v.startsWith('data: '))
          .map(v => v.slice(6)).map(v => v === '[DONE]' ? { type: v } : JSON.parse(v));
        const output = events.find(e => e.choices?.[0].delta.content || e.type === 'response.output_text.delta' || e.delta?.text);
        assert.equal(output?.choices?.[0].delta.content || output?.delta?.text || output?.delta, content, text);
        const tool = events.find(e => e.choices?.[0].delta.tool_calls ||
          e.type === 'response.function_call_arguments.delta' || e.delta?.partial_json);
        assert(tool, text);
        assert.deepEqual(JSON.parse(tool.choices?.[0].delta.tool_calls[0].function.arguments ||
          tool.delta?.partial_json || tool.delta), params);
        assert.equal(events.filter(e => ['[DONE]', 'response.completed', 'message_stop'].includes(e.type)).length, 1);
        assert(!events.some(e => e.error || e.type === 'response.failed'), text);
        const totals = await json('/api/usage/buckets');
        assert.deepEqual([totals.requests, totals.errors, totals.total_tokens], [count, 0, count * 8]);
      }
    }
    console.log('✓ SSE 字节切点、三协议、工具参数、终帧与账本');
  });
}
main().catch(err => { console.error(err); process.exitCode = 1; });
