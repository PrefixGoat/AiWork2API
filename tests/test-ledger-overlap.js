'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UsageRecorder } = require('../src/usage-ledger');
const fsp = fs.promises;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-race-'));

async function check(mode) {
  const filePath = path.join(root, mode + '.json');
  const add = totalTokens => ledger.add(Date.now(), { ok: true, totalTokens });
  const observed = () => {
    const { requests, total_tokens } = new UsageRecorder({ filePath }).totals();
    return [requests, total_tokens];
  };
  let finish;
  const settled = new Promise(resolve => { finish = resolve; });
  const ledger = new UsageRecorder({ filePath, debounceMs: 20, log: () => finish() });
  const original = { writeFile: fsp.writeFile, rename: fsp.rename, unlink: fsp.unlink };
  const guard = setTimeout(() => { throw Error('ledger I/O timeout: ' + mode); }, 5000);
  try {
    if (mode === 'error') {
      add(10);
      ledger.flush();
      fsp.writeFile = async () => { throw Error('test write failure'); };
      add(20);
    } else {
      // 屏障在首份快照已交给文件系统之后。第二笔到达但下一轮防抖还没触发。
      let first = true;
      fsp.writeFile = async (...args) => {
        await original.writeFile(...args);
        if (!first || mode === 'renaming') return;
        first = false;
        add(20);
        if (mode === 'busy') for (let i = 0; i < 10; i++) add(1);
        if (mode === 'close') ledger.close();
      };
      fsp.rename = async (...args) => {
        if (mode === 'renaming') {
          const [from, to] = args;
          const stale = fs.existsSync(from) ? fs.readFileSync(from, 'utf8') : null;
          add(20);
          ledger.close();
          // 模拟 Windows 上已发起的旧 rename 晚于同步快照落定，把目标文件覆盖回旧值。
          if (stale) fs.writeFileSync(to, stale);
          finish();
          return;
        }
        try { await original.rename(...args); }
        finally { finish(); }
      };
      fsp.unlink = async (...args) => {
        try { await original.unlink(...args); }
        finally { finish(); }
      };
      add(10);
    }
    await settled;
    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'error') assert.deepEqual(observed(), [1, 10]);
    Object.assign(fsp, original);
    if (mode === 'pending' || mode === 'busy') {
      const expected = mode === 'busy' ? [12, 40] : [2, 30];
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && JSON.stringify(observed()) !== JSON.stringify(expected)) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.deepEqual(observed(), expected, mode + ' 过期快照后应重新异步落盘');
    }
    if (mode === 'close' || mode === 'renaming') {
      assert.deepEqual(observed(), [2, 30], mode + ' 在最终 close 前文件就必须是最新快照');
    }
    ledger.close();
    assert.deepEqual(observed(), mode === 'busy' ? [12, 40] : [2, 30], mode);
  } finally {
    clearTimeout(guard);
    Object.assign(fsp, original);
  }
}

async function checkDrain() {
  const filePath = path.join(root, 'drain.json');
  const original = { writeFile: fsp.writeFile, rename: fsp.rename, unlink: fsp.unlink };
  let releaseWrite;
  let markStarted;
  const gate = new Promise(resolve => { releaseWrite = resolve; });
  const started = new Promise(resolve => { markStarted = resolve; });
  let first = true;
  const ledger = new UsageRecorder({ filePath, debounceMs: 20 });
  const observed = () => {
    const { requests, total_tokens } = new UsageRecorder({ filePath }).totals();
    return [requests, total_tokens];
  };
  fsp.writeFile = async (...args) => {
    if (first) {
      first = false;
      markStarted();
      await gate;
    }
    return original.writeFile(...args);
  };
  const guard = setTimeout(() => { throw Error('ledger I/O timeout: drain'); }, 5000);
  try {
    ledger.add(Date.now(), { ok: true, totalTokens: 10 });
    await started;
    ledger.add(Date.now(), { ok: true, totalTokens: 20 });
    const draining = ledger.drain();
    ledger.add(Date.now(), { ok: true, totalTokens: 30 });
    releaseWrite();
    await draining;
    assert.deepEqual(observed(), [3, 60], 'drain 后应把在途写盘与收尾期新增记录同步落盘');
    ledger.add(Date.now(), { ok: true, totalTokens: 40 });
    ledger.close();
    assert.deepEqual(observed(), [4, 100], 'closed 后新增记录只标脏，close 同步补写');
  } finally {
    clearTimeout(guard);
    Object.assign(fsp, original);
  }
}

(async () => {
  try {
    for (const mode of ['pending', 'busy', 'close', 'error', 'renaming']) {
      await check(mode);
      console.log('PASS', mode);
    }
    await checkDrain();
    console.log('PASS drain');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
