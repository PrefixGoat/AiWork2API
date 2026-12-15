'use strict';
// 全冷却/模型冷却回归用的独立网关子进程入口，与 direct-fixture 同形。
const { server } = require('../src/api-bridge');
server.listen(0, '127.0.0.1', () => {
  if (process.send) process.send(server.address().port);
});
