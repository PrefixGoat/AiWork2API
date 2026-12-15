'use strict';
// 路由层与协议适配层共用的错误码常量（中立模块，避免核心调度反向依赖适配层）。
const ALL_ACCOUNTS_COOLING_DOWN = 'all_accounts_cooling_down';

module.exports = { ALL_ACCOUNTS_COOLING_DOWN };
