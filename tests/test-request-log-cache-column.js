'use strict';
/**
 * 回归：请求日志的缓存列与列说明（ADR-0025 / ADR-0026 的展示口径）。
 * 只断言页面静态结构，不依赖运行中的网关。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');

// 表头：token 之后是「缓存」，列数 13
assert(html.includes('<th>token</th><th>缓存</th>'), '请求日志表头应在 token 后包含「缓存」列');
assert(html.includes('<td colspan="13" class="note">加载中'), '请求日志空态列数应为 13');

// 列定义：缓存列显示「命中/输入」，缺失时 — 并说明来源
assert(html.includes("label: '缓存'"), '缺少缓存列定义');
assert(html.includes('命中/输入'), '缓存列缺少「命中/输入」说明');
assert(html.includes("e.cached_tokens + '/' + e.prompt_tokens"), '缓存列未按 命中/输入 渲染');
assert(html.includes("'上游未返回 usage'"), '缺失数据缺少来源说明');

// token 列：总量（输入/输出）说明
assert(html.includes('总量（输入/输出）'), 'token 列缺少「总量（输入/输出）」说明');

// 未知值统一显示 —
assert(html.includes("known ? e.cached_tokens + '/' + e.prompt_tokens : '—'"), '缓存未知值应显示 —');

console.log('✓ [All Passed] 请求日志缓存列与列说明');
