'use strict';
/**
 * 回归测试：「本次更新」说明的状态字段与降级（工单 06）。
 *
 * 只验证更新状态对外可观察的结果：
 *   - 状态接口返回当前版本对应、由执行器成功更新时记录的 Release 说明；
 *   - 说明版本与当前版本不一致、说明缺失/为空/损坏、执行器状态文件损坏或缺失时返回 null；
 *   - 超长说明按上限截断，HTML/脚本字符原样保留供前端按纯文本渲染；
 *   - 网关状态文件中的说明字段同样经过校验，损坏时不影响接口。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { UpdateService, MAX_RELEASE_NOTES_BYTES } = require('../src/update-service');

function makeDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-whats-new-'));
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  const sleepCell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 40; i += 1) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      const code = err && err.code;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || i === 39) throw err;
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
}

function executorState(extra = {}) {
  return {
    schemaVersion: 1,
    heartbeatAt: new Date().toISOString(),
    pid: 4321,
    containerName: 'aiwork',
    operation: null,
    currentVersion: null,
    currentImage: null,
    currentImageId: null,
    previousVersion: null,
    previousImage: null,
    previousImageId: null,
    whatsNew: null,
    handledRequestIds: [],
    ...extra,
  };
}

function writeExecutor(dataDir, extra = {}) {
  writeJsonAtomic(path.join(dataDir, 'update-executor.json'), executorState(extra));
}

function writeGatewayState(dataDir, extra = {}) {
  writeJsonAtomic(path.join(dataDir, 'update-state.json'), {
    etag: null,
    checkedAt: null,
    lastSuccessAt: null,
    latestVersion: null,
    latestTag: null,
    releaseNotes: null,
    releaseUrl: null,
    publishedAt: null,
    checkError: null,
    staged: null,
    download: { status: 'idle', version: null, error: null, startedAt: null, finishedAt: null },
    operation: null,
    executor: { online: false, heartbeatAt: null },
    previousVersion: null,
    whatsNew: null,
    pendingRequest: null,
    ...extra,
  });
}

function makeService(dataDir, currentVersion = '1.3.0') {
  return new UpdateService({
    dataDir,
    currentVersion,
    isEnabled: () => true,
    getActiveRequests: () => 0,
    log: () => {},
  });
}

function testCurrentVersionExecutiveNotes() {
  console.log('[Test 1] 执行器记录的当前版本说明原样返回（含 HTML/脚本字符）...');
  const dir = makeDataDir();
  try {
    const notes = '本次更新 v1.3.1\n- 新增 <b>粗体</b> 与 <img src=x onerror="window.__xss=1">\n- <script>window.__xss=2</script>';
    const appliedAt = '2026-12-20T10:00:00.000Z';
    writeExecutor(dir, {
      currentVersion: '1.3.1',
      previousVersion: '1.3.0',
      whatsNew: { version: '1.3.1', notes, appliedAt },
    });
    const svc = makeService(dir, '1.3.1');
    const st = svc.getStatus();
    assert.strictEqual(st.currentVersion, '1.3.1');
    assert.ok(st.whatsNew, '当前版本有执行器记录的说明时应返回 whatsNew');
    assert.strictEqual(st.whatsNew.version, '1.3.1');
    assert.strictEqual(st.whatsNew.notes, notes, '说明应按原文返回，不得转义或删改');
    assert.strictEqual(st.whatsNew.appliedAt, appliedAt);
    console.log('  ✓ 当前版本匹配的说明原样返回');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testMismatchAndMissingNotes() {
  console.log('[Test 2] 版本不匹配 / 说明缺失或损坏时降级为 null...');
  const dir = makeDataDir();
  try {
    // 说明版本落后于当前版本：不得当作「本次更新」说明
    writeExecutor(dir, {
      currentVersion: '1.3.1',
      whatsNew: { version: '1.3.0', notes: '旧版本的历史说明', appliedAt: '2026-12-19T10:00:00Z' },
    });
    let svc = makeService(dir, '1.3.1');
    assert.strictEqual(svc.getStatus().whatsNew, null, '说明版本与当前版本不一致时不返回');

    // 当前版本已前进，执行器只有旧版本说明
    writeExecutor(dir, {
      currentVersion: '1.3.2',
      whatsNew: { version: '1.3.1', notes: '上一版本的说明', appliedAt: '2026-12-19T10:00:00Z' },
    });
    svc = makeService(dir, '1.3.2');
    assert.strictEqual(svc.getStatus().whatsNew, null, '旧版本说明不得匹配新当前版本');

    // 说明缺失 / 空 / 非字符串 / 结构损坏
    const brokenCases = [
      ['whatsNew 为 null', null],
      ['notes 缺失', { version: '1.3.1', appliedAt: '2026-12-20T10:00:00Z' }],
      ['notes 为空字符串', { version: '1.3.1', notes: '' }],
      ['notes 仅空白', { version: '1.3.1', notes: '  \n\t ' }],
      ['notes 非字符串', { version: '1.3.1', notes: 123 }],
      ['whatsNew 为字符串', '本次更新'],
      ['whatsNew 为数组', [{ version: '1.3.1', notes: 'x' }]],
      ['版本号非法', { version: 'v1.3.1', notes: 'x' }],
    ];
    for (const [label, whatsNew] of brokenCases) {
      writeExecutor(dir, { currentVersion: '1.3.1', whatsNew });
      const s = makeService(dir, '1.3.1');
      const st = s.getStatus();
      assert.strictEqual(st.whatsNew, null, `${label} 时应降级为 null`);
      assert.strictEqual(st.currentVersion, '1.3.1', `${label} 不应影响当前版本显示`);
    }
    console.log('  ✓ 版本不匹配 / 空说明 / 损坏结构均静默降级');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testCorruptFilesAndStateFileFallback() {
  console.log('[Test 3] 执行器状态损坏 / 缺失与网关状态文件说明校验...');
  const dir = makeDataDir();
  try {
    // 执行器状态文件损坏：接口不抛出，whatsNew 为 null，当前版本回退到网关版本
    fs.writeFileSync(path.join(dir, 'update-executor.json'), '{"heartbeatAt": broken', 'utf8');
    let svc = makeService(dir, '1.3.1');
    let st = svc.getStatus();
    assert.strictEqual(st.currentVersion, '1.3.1');
    assert.strictEqual(st.whatsNew, null, '执行器状态损坏时不返回说明');

    // 执行器文件缺失：同样不报错
    fs.rmSync(path.join(dir, 'update-executor.json'));
    svc = makeService(dir, '1.3.1');
    st = svc.getStatus();
    assert.strictEqual(st.whatsNew, null, '执行器状态缺失时不返回说明');

    // 网关状态文件记录当前版本说明（保守回退字段），只在版本匹配时返回
    writeGatewayState(dir, {
      currentVersion: '1.3.1',
      whatsNew: { version: '1.3.1', notes: '状态文件里的本次更新 <script>x</script>', appliedAt: '2026-12-20T10:00:00Z' },
    });
    svc = makeService(dir, '1.3.1');
    st = svc.getStatus();
    assert.ok(st.whatsNew, '状态文件版本匹配的说明可作为回退');
    assert.strictEqual(st.whatsNew.notes, '状态文件里的本次更新 <script>x</script>');

    // 状态文件里的说明版本不匹配或损坏时忽略
    writeGatewayState(dir, {
      currentVersion: '1.3.1',
      whatsNew: { version: '1.3.0', notes: '不该展示的旧说明' },
    });
    svc = makeService(dir, '1.3.1');
    assert.strictEqual(svc.getStatus().whatsNew, null, '状态文件说明版本不匹配时忽略');

    writeGatewayState(dir, { currentVersion: '1.3.1', whatsNew: { version: '1.3.1', notes: { evil: true } } });
    svc = makeService(dir, '1.3.1');
    assert.strictEqual(svc.getStatus().whatsNew, null, '状态文件说明字段损坏时忽略');

    // 网关状态文件整体损坏：按尚未检查处理，不抛错
    fs.writeFileSync(path.join(dir, 'update-state.json'), '{not-json', 'utf8');
    svc = makeService(dir, '1.3.1');
    st = svc.getStatus();
    assert.strictEqual(st.whatsNew, null);
    assert.strictEqual(st.checkedAt, null);
    console.log('  ✓ 执行器/状态文件缺失或损坏时静默降级且不抛错');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testNotesBounded() {
  console.log('[Test 4] 超长本次更新说明按上限截断...');
  const dir = makeDataDir();
  try {
    const longNotes = `本次更新开始\n${'说明内容 '.repeat(2000)}`;
    assert.ok(Buffer.byteLength(longNotes, 'utf8') > MAX_RELEASE_NOTES_BYTES);
    writeExecutor(dir, {
      currentVersion: '1.3.1',
      whatsNew: { version: '1.3.1', notes: longNotes, appliedAt: '2026-12-20T10:00:00Z' },
    });
    const svc = makeService(dir, '1.3.1');
    const st = svc.getStatus();
    assert.ok(st.whatsNew && typeof st.whatsNew.notes === 'string');
    assert.ok(Buffer.byteLength(st.whatsNew.notes, 'utf8') <= MAX_RELEASE_NOTES_BYTES,
      '说明长度不得超过上限');
    assert.ok(st.whatsNew.notes.startsWith('本次更新开始'), '截断应保留开头内容');
    assert.ok(st.whatsNew.notes.includes('已截断'), '截断后应带固定标记');
    console.log('  ✓ 说明按字节上限有界截断');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testRollbackNeverShowsStaleWhatsNew() {
  console.log('[Test 5] 回退成功后保守清空「本次更新」：即使网关状态有匹配版本的旧说明也不展示...');
  const dir = makeDataDir();
  try {
    const now = '2026-12-20T10:00:00.000Z';
    writeGatewayState(dir, {
      currentVersion: '1.3.0',
      whatsNew: { version: '1.3.0', notes: '上一轮升级留下的说明', appliedAt: now },
    });
    writeExecutor(dir, {
      currentVersion: '1.3.0',
      previousVersion: '1.3.1',
      whatsNew: null,
      operation: {
        id: 'req-rollback-success-01', action: 'rollback', targetVersion: '1.3.0', status: 'succeeded',
        phase: 'done', message: '已回退到 v1.3.0', startedAt: now, finishedAt: now,
        rolledBack: false, backupContainer: null,
      },
    });
    let svc = makeService(dir, '1.3.0');
    let st = svc.getStatus();
    assert.strictEqual(st.currentVersion, '1.3.0');
    assert.strictEqual(st.previousVersion, '1.3.1');
    assert.strictEqual(st.whatsNew, null, '回退成功后不得回退到网关状态的旧说明');

    // 回退后再次正常升级成功：执行器记录新版本与说明时正常展示
    const notes = '本次更新 v1.3.2\n- 修复问题';
    writeExecutor(dir, {
      currentVersion: '1.3.2',
      previousVersion: '1.3.0',
      whatsNew: { version: '1.3.2', notes, appliedAt: now },
      operation: {
        id: 'req-apply-after-rb-02', action: 'apply', targetVersion: '1.3.2', status: 'succeeded',
        phase: 'done', message: '已更新到 v1.3.2', startedAt: now, finishedAt: now,
        rolledBack: false, backupContainer: null,
      },
    });
    svc = makeService(dir, '1.3.2');
    st = svc.getStatus();
    assert.strictEqual(st.currentVersion, '1.3.2');
    assert.ok(st.whatsNew && st.whatsNew.version === '1.3.2');
    assert.strictEqual(st.whatsNew.notes, notes);

    // 回退进行中/失败仍保持保守：不展示旧版本说明
    writeExecutor(dir, {
      currentVersion: '1.3.2',
      previousVersion: '1.3.0',
      whatsNew: null,
      operation: {
        id: 'req-rollback-failed-03', action: 'rollback', targetVersion: '1.3.0', status: 'failed',
        phase: 'waiting_healthy', message: '回退到 v1.3.0 失败：健康检查未通过；已恢复回退前容器',
        startedAt: now, finishedAt: now, rolledBack: true, backupContainer: null,
      },
    });
    svc = makeService(dir, '1.3.2');
    st = svc.getStatus();
    assert.strictEqual(st.currentVersion, '1.3.2');
    assert.strictEqual(st.whatsNew, null, '回退失败后不得凭空恢复旧说明');
    console.log('  ✓ 回退成功/失败保守清空说明，再次升级后按新版本记录展示');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  testCurrentVersionExecutiveNotes();
  testMismatchAndMissingNotes();
  testCorruptFilesAndStateFileFallback();
  testNotesBounded();
  testRollbackNeverShowsStaleWhatsNew();
  console.log('✓ [All Passed] 本次更新说明状态字段与降级');
}

try {
  main();
} catch (err) {
  console.error('测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
}
