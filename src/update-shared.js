'use strict';
/**
 * 软件更新公共模块（src/update-shared.js）—— 网关更新服务与独立更新执行器共用
 *
 * 只放两端共享、且不持有进程状态的基础件：更新源默认值、严格校验正则、
 * 环境变量时长解析、ISO 时间归一、Windows 友好的原子写/重命名、
 * 执行器状态与操作/本次更新字段清洗，以及操作记录构造 helper。
 * 不引入网关业务模块，避免循环依赖；两个进程都可独立启动。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isValidVersion } = require('./version');

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_DOWNLOAD_BASE = 'https://github.com';
const DEFAULT_REPO = 'PrefixGoat/AiWork2API';
const DEFAULT_CONTAINER_NAME = 'aiwork';
const IMAGE_REPO = 'aiwork-gateway';
const INSTANCE_HASH_LENGTH = 10;
const INSTANCE_PREFIX_MAX_LENGTH = 24;
const MAX_REDIRECTS = 5;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

/**
 * 实例标识由容器名派生：容器名 SHA-256 定长 hash 在前 + 可读前缀（仅用于辨识）。
 * hash-first 固定长度保证 `aiwork` 与 `aiwork-<hash>-2` 这类可构造的更长容器名
 * 也得到互不包含的受管镜像前缀，避免跨实例 startsWith 碰撞。
 */
function sanitizeInstanceId(containerName) {
  const raw = String(containerName == null ? '' : containerName).trim() || DEFAULT_CONTAINER_NAME;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, INSTANCE_HASH_LENGTH);
  let clean = raw.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[.-]+/, '');
  if (!clean) clean = 'gateway';
  clean = clean.slice(0, INSTANCE_PREFIX_MAX_LENGTH).replace(/[-.]+$/, '') || 'gateway';
  return `${hash}-${clean}`;
}

/** 本实例受管镜像的标签前缀（hash-first 定长实例标识 + 结尾连字符，前缀之间互不包含）。 */
function managedImagePrefixFor(containerName) {
  return `${IMAGE_REPO}:update-${sanitizeInstanceId(containerName)}-`;
}

/** 标签是否属于指定实例的受管镜像前缀（网关与执行器同口径校验回退镜像）。 */
function isManagedImageRef(ref, containerName) {
  return typeof ref === 'string' && ref.startsWith(managedImagePrefixFor(containerName));
}

/** 不可变镜像 ID 基础格式校验（sha256:... 或测试/引擎返回的本地镜像 ID）。 */
function isValidImageId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{2,299}$/.test(value.trim());
}


const EXECUTOR_FILENAME = 'update-executor.json';
const REQUEST_FILENAME = 'update-request.json';
const GATEWAY_STATE_FILENAME = 'update-state.json';
const DEFAULT_EXECUTOR_OFFLINE_MS = 30 * 1000;
const DEFAULT_APPLY_PENDING_TIMEOUT_MS = 10 * 60 * 1000;
// 执行器状态文件的读取上限（执行器自读与网关侧读同口径，避免状态增大后一边可读一边视作缺失）
const MAX_EXECUTOR_STATE_BYTES = 256 * 1024;
// 网关状态文件（update-state.json）的读取上限
const MAX_GATEWAY_STATE_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_RELEASE_NOTES_BYTES = 16 * 1024;
const MAX_ETAG_LENGTH = 200;
const TRUNCATED_MARKER = '\n…（已截断）';

/** 读取非负/正整数环境变量；缺失、空白或非法值回落默认值。 */
function readIntEnv(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (allowZero ? n < 0 : n <= 0) return fallback;
  return n;
}

/** 合法时间字符串统一成 ISO；非法或缺失返回 null。 */
function toIsoOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  try { return new Date(ms).toISOString(); } catch (_) { return null; }
}

/** 按 UTF-8 字节截断，不切断多字节字符；截断时追加固定标记且总长不超过上限。 */
function truncateReleaseNotes(text, maxBytes = MAX_RELEASE_NOTES_BYTES) {
  const value = typeof text === 'string' ? text : String(text == null ? '' : text);
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const markerBytes = Buffer.byteLength(TRUNCATED_MARKER, 'utf8');
  const budget = Math.max(0, maxBytes - markerBytes);
  let body = Buffer.from(value, 'utf8').subarray(0, budget).toString('utf8');
  // 截断点落在多字节字符中间时，解码尾部会产生 U+FFFD；去掉残缺字符再拼标记。
  while (body.endsWith('\uFFFD')) body = body.slice(0, -1);
  return body + TRUNCATED_MARKER;
}

function renameWithRetrySync(from, to) {
  // Windows 上目标文件被其他进程短暂读取时 rename 可能返回 EPERM/EBUSY，短暂重试
  const sleepCell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 60; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = err && err.code;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || i === 59) throw err;
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
}

/** 临时文件 + 原子替换写 JSON；失败清理临时文件后向上抛出。 */
function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    renameWithRetrySync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw err;
  }
}

/**
 * 清理进程崩溃遗留的原子写临时文件（按目标文件名前缀匹配）。
 * 各进程只清扫自己独占写入的文件名，互不影响其他写入者的在途临时文件。
 */
function cleanStaleAtomicTmp(filePath) {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.tmp.`;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    try { fs.rmSync(path.join(dir, name), { force: true }); } catch (_) {}
  }
}

/** 读取有界 JSON 文件；缺失、损坏、超限或非对象时返回 null，不抛出。 */
function readJsonFileBounded(filePath, maxBytes = Infinity) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return null;
  }
}

/** ETag 清洗：仅接受有界、无控制字符的非空字符串，否则丢弃（不写入状态/不回显）。 */
function sanitizeEtag(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ETAG_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeImageRef(value) {
  return typeof value === 'string' && value.trim() && value.length <= 300 ? value.trim() : null;
}

/** 规范化已记录的「本次更新」说明；版本必须合法，说明按上限截断。 */
function sanitizeWhatsNew(raw, { allowEmptyNotes = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = isValidVersion(raw.version) ? raw.version : null;
  if (!version) return null;
  const notes = typeof raw.notes === 'string' ? truncateReleaseNotes(raw.notes) : '';
  if (!allowEmptyNotes && !notes.trim()) return null;
  return { version, notes, appliedAt: toIsoOrNull(raw.appliedAt) };
}

/** 规范化请求文件 / 执行器状态中的最近操作记录。 */
function sanitizeOperation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !REQUEST_ID_RE.test(raw.id)) return null;
  return buildOperationRecord({
    id: raw.id,
    action: raw.action === 'rollback' ? 'rollback' : 'apply',
    targetVersion: isValidVersion(raw.targetVersion) ? raw.targetVersion : null,
    status: ['running', 'succeeded', 'failed'].includes(raw.status) ? raw.status : 'failed',
    phase: typeof raw.phase === 'string' && raw.phase.trim() ? raw.phase.trim().slice(0, 64) : 'unknown',
    message: typeof raw.message === 'string' ? raw.message.slice(0, 500) : '',
    startedAt: toIsoOrNull(raw.startedAt),
    finishedAt: toIsoOrNull(raw.finishedAt),
    rolledBack: raw.rolledBack === true,
    backupContainer: typeof raw.backupContainer === 'string' && raw.backupContainer.trim()
      ? raw.backupContainer.trim().slice(0, 128)
      : null,
  });
}

/** 统一构造操作状态对象，避免调用方散落重复字段块。 */
function buildOperationRecord({
  id,
  action = 'apply',
  targetVersion = null,
  status = 'running',
  phase = 'validating',
  message = '',
  startedAt = null,
  finishedAt = null,
  rolledBack = false,
  backupContainer = null,
} = {}) {
  return {
    id: id || null,
    action: action === 'rollback' ? 'rollback' : 'apply',
    targetVersion: isValidVersion(targetVersion) ? targetVersion : null,
    status,
    phase,
    message,
    startedAt: toIsoOrNull(startedAt),
    finishedAt: toIsoOrNull(finishedAt),
    rolledBack: rolledBack === true,
    backupContainer,
  };
}

function emptyExecutorState() {
  return {
    schemaVersion: 1,
    heartbeatAt: null,
    pid: null,
    containerName: null,
    operation: null,
    currentVersion: null,
    currentImage: null,
    currentImageId: null,
    previousVersion: null,
    previousImage: null,
    previousImageId: null,
    whatsNew: null,
    handledRequestIds: [],
    pendingImageCleanup: [],
  };
}

function sanitizePendingImageCleanup(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const tag = typeof item.tag === 'string' ? item.tag.trim() : '';
    if (!tag || tag.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(tag)) continue;
    const imageId = typeof item.imageId === 'string' && isValidImageId(item.imageId.trim()) ? item.imageId.trim() : null;
    out.push({ tag, imageId, createdAt: toIsoOrNull(item.createdAt) });
  }
  return out.slice(-10);
}

/** 把执行器状态文件内容收敛为有界、类型正确的结构；损坏或缺失按初始状态。 */
function sanitizeExecutorState(raw) {
  const state = emptyExecutorState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
  state.heartbeatAt = toIsoOrNull(raw.heartbeatAt);
  state.pid = Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
  state.containerName = typeof raw.containerName === 'string' ? raw.containerName.slice(0, 128) : null;
  state.operation = sanitizeOperation(raw.operation);
  if (isValidVersion(raw.currentVersion)) state.currentVersion = raw.currentVersion;
  if (isValidVersion(raw.previousVersion)) state.previousVersion = raw.previousVersion;
  state.currentImage = sanitizeImageRef(raw.currentImage);
  state.currentImageId = sanitizeImageRef(raw.currentImageId);
  state.previousImage = sanitizeImageRef(raw.previousImage);
  state.previousImageId = sanitizeImageRef(raw.previousImageId);
  if (raw.whatsNew && typeof raw.whatsNew === 'object' && !Array.isArray(raw.whatsNew)
    && isValidVersion(raw.whatsNew.version)) {
    state.whatsNew = sanitizeWhatsNew(raw.whatsNew, { allowEmptyNotes: true });
  }
  if (Array.isArray(raw.handledRequestIds)) {
    state.handledRequestIds = raw.handledRequestIds
      .filter((id) => typeof id === 'string' && REQUEST_ID_RE.test(id))
      .slice(-50);
  }
  state.pendingImageCleanup = sanitizePendingImageCleanup(raw.pendingImageCleanup);
  return state;
}

module.exports = {
  DEFAULT_API_BASE,
  DEFAULT_DOWNLOAD_BASE,
  DEFAULT_REPO,
  DEFAULT_CONTAINER_NAME,
  IMAGE_REPO,
  MAX_REDIRECTS,
  REPO_RE,
  REQUEST_ID_RE,
  EXECUTOR_FILENAME,
  REQUEST_FILENAME,
  GATEWAY_STATE_FILENAME,
  DEFAULT_EXECUTOR_OFFLINE_MS,
  DEFAULT_APPLY_PENDING_TIMEOUT_MS,
  MAX_EXECUTOR_STATE_BYTES,
  MAX_GATEWAY_STATE_BYTES,
  MAX_RESPONSE_BYTES,
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_UNPACKED_BYTES,
  MAX_RELEASE_NOTES_BYTES,
  MAX_ETAG_LENGTH,
  TRUNCATED_MARKER,
  readIntEnv,
  sanitizeInstanceId,
  managedImagePrefixFor,
  isManagedImageRef,
  isValidImageId,
  toIsoOrNull,
  truncateReleaseNotes,
  cleanStaleAtomicTmp,
  renameWithRetrySync,
  atomicWriteJson,
  readJsonFileBounded,
  sanitizeEtag,
  sanitizeImageRef,
  sanitizeWhatsNew,
  sanitizeOperation,
  buildOperationRecord,
  emptyExecutorState,
  sanitizeExecutorState,
};
