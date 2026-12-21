'use strict';
/**
 * 软件更新检查与源码包准备服务（src/update-service.js）—— ADR-0027「决定 2/3/4/6」
 *
 * 只负责：
 *   - 向公开仓的 GitHub Releases 列表发匿名条件 GET（ETag），筛选正式版并比较版本；
 *   - 启动后延迟首次检查 + 每 6 小时自动检查（受 update_check_enabled 控制）；
 *   - 手动检查共用 30 秒节流与同一份在途请求，失败不重试风暴；
 *   - 自动检查开启且发现可更新版本时（或手动 POST /api/update/download）下载官方源码包，
 *     校验大小/归档/版本/构建必需文件，按 SHA-256 记录并原子落盘到 <DATA_DIR>/updates/；
 *     下载准备只操作数据卷文件，不要求更新执行器在线；
 *   - 只保留最新一份已准备源码包；准备过程只写数据卷文件，不修改运行中的网关；
 *   - 把检查结果与准备状态有界地原子写入 <DATA_DIR>/update-state.json（缺失/损坏按初始状态）；
 *   - 应用/回退请求校验后原子写入 <DATA_DIR>/update-request.json（action=apply|rollback）：
 *     回退仅接受执行器记录的上一版本与其保留镜像，冲突/离线/无上一版本返回明确 4xx/409。
 *
 * 本模块不操作容器，也不记录任何本机凭据或请求正文。
 * 所有时长与更新源地址都可用环境变量覆盖，仅用于测试或镜像场景：
 *   UPDATE_SOURCE_API_BASE、UPDATE_SOURCE_DOWNLOAD_BASE、UPDATE_SOURCE_REPO、
 *   UPDATE_CHECK_INTERVAL_MS、UPDATE_CHECK_STARTUP_DELAY_MS、
 *   UPDATE_CHECK_MIN_INTERVAL_MS、UPDATE_CHECK_TIMEOUT_MS、
 *   UPDATE_DOWNLOAD_TIMEOUT_MS、UPDATE_DOWNLOAD_MAX_BYTES、
 *   UPDATE_ARCHIVE_MAX_UNPACKED_BYTES。
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { compareSemver, normalizeReleaseTag, isValidVersion } = require('./version');
const { validateSourceArchive, formatBytes } = require('./update-archive');
const {
  DEFAULT_API_BASE,
  DEFAULT_DOWNLOAD_BASE,
  DEFAULT_REPO,
  DEFAULT_CONTAINER_NAME,
  MAX_REDIRECTS,
  REPO_RE,
  REQUEST_ID_RE,
  EXECUTOR_FILENAME,
  REQUEST_FILENAME,
  GATEWAY_STATE_FILENAME,
  MAX_GATEWAY_STATE_BYTES,
  DEFAULT_EXECUTOR_OFFLINE_MS,
  DEFAULT_APPLY_PENDING_TIMEOUT_MS,
  MAX_EXECUTOR_STATE_BYTES,
  MAX_RESPONSE_BYTES,
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_UNPACKED_BYTES,
  MAX_RELEASE_NOTES_BYTES,
  isManagedImageRef,
  isValidImageId,
  sanitizeEtag,
  readIntEnv,
  toIsoOrNull,
  truncateReleaseNotes,
  atomicWriteJson,
  readJsonFileBounded,
  cleanStaleAtomicTmp,
  sanitizeWhatsNew,
  sanitizeOperation,
  buildOperationRecord,
  sanitizeExecutorState,
} = require('./update-shared');

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;       // 6 小时
const DEFAULT_STARTUP_DELAY_MS = 5000;                // 启动后稍等再查，避免与启动抢资源
const DEFAULT_MIN_INTERVAL_MS = 30 * 1000;            // 手动检查 30 秒节流
const DEFAULT_TIMEOUT_MS = 15 * 1000;                 // 单次检查 15 秒超时
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60 * 1000;        // 单次源码包下载 60 秒超时
// 网关状态文件名契约统一来自 update-shared
const STATE_FILENAME = GATEWAY_STATE_FILENAME;
const UPDATES_DIRNAME = 'updates';
const STAGED_FILENAME = 'staged-source.tar.gz';
// 与执行器同风格的静态 User-Agent：不包含当前版本或任何本机信息（ADR-0027「决定 2」）
const UPDATE_USER_AGENT = 'aiwork-gateway-update';

/** 更新源（检查/下载及其重定向）仅允许 https 任意主机或 http 仅本机回环，与执行器自取官方包口径一致。 */
function isAllowedSourceUrl(url) {
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = String(url.hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/** 只有版本与当前运行版本一致的说明才能作为「本次更新」展示。 */
function currentWhatsNew(candidate, currentVersion) {
  if (!candidate || typeof currentVersion !== 'string') return null;
  if (candidate.version !== currentVersion) return null;
  return { ...candidate };
}

function emptyDownload() {
  return { status: 'idle', version: null, error: null, startedAt: null, finishedAt: null };
}

function emptyState() {
  return {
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
    download: emptyDownload(),
    whatsNew: null,
    pendingRequest: null,
  };
}

/** 把磁盘上的状态收敛成有界、类型正确的结构；损坏或缺失返回空白状态。 */
function sanitizeState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;

  state.etag = sanitizeEtag(raw.etag);
  state.checkedAt = toIsoOrNull(raw.checkedAt);
  state.lastSuccessAt = toIsoOrNull(raw.lastSuccessAt);

  if (isValidVersion(raw.latestVersion)) {
    state.latestVersion = raw.latestVersion;
    const tag = normalizeReleaseTag(raw.latestTag);
    state.latestTag = tag === raw.latestVersion ? raw.latestTag : `v${raw.latestVersion}`;
    state.releaseNotes = typeof raw.releaseNotes === 'string'
      ? truncateReleaseNotes(raw.releaseNotes)
      : null;
    state.releaseUrl = typeof raw.releaseUrl === 'string'
      && /^https?:\/\//i.test(raw.releaseUrl) && raw.releaseUrl.length <= 2048
      ? raw.releaseUrl
      : null;
    state.publishedAt = toIsoOrNull(raw.publishedAt);
  }

  if (raw.checkError && typeof raw.checkError === 'object' && !Array.isArray(raw.checkError)) {
    const message = typeof raw.checkError.message === 'string'
      ? raw.checkError.message.slice(0, 500)
      : '';
    const code = typeof raw.checkError.code === 'string' ? raw.checkError.code.slice(0, 64) : 'unknown';
    const at = toIsoOrNull(raw.checkError.at) || state.checkedAt;
    if (message) state.checkError = { code, message, at };
  }

  // 已准备源码包元数据：任一字段不合法都按未准备处理
  if (raw.staged && typeof raw.staged === 'object' && !Array.isArray(raw.staged)) {
    const s = raw.staged;
    const version = isValidVersion(s.version) ? s.version : null;
    const tag = typeof s.tag === 'string' ? s.tag : (version ? `v${version}` : null);
    const sha256 = typeof s.sha256 === 'string' && /^[0-9a-f]{64}$/.test(s.sha256) ? s.sha256 : null;
    const bytes = Number.isInteger(s.bytes) && s.bytes > 0 && s.bytes <= 1024 * 1024 * 1024 ? s.bytes : null;
    const preparedAt = toIsoOrNull(s.preparedAt);
    if (version && tag === `v${version}` && sha256 && bytes && preparedAt) {
      state.staged = { version, tag, sha256, bytes, preparedAt };
    }
  }

  // 网关记录的待执行应用/回退请求（幂等展示用；真实执行状态由执行器独立状态文件提供）
  if (raw.pendingRequest && typeof raw.pendingRequest === 'object' && !Array.isArray(raw.pendingRequest)) {
    const p = raw.pendingRequest;
    const id = typeof p.id === 'string' && REQUEST_ID_RE.test(p.id) ? p.id : null;
    const targetVersion = isValidVersion(p.targetVersion) ? p.targetVersion : null;
    const requestedAt = toIsoOrNull(p.requestedAt);
    if (id && targetVersion && requestedAt && (p.action === 'apply' || p.action === 'rollback')) {
      state.pendingRequest = { id, action: p.action, targetVersion, requestedAt };
    }
  }

  // 「本次更新」说明：缺失、为空或字段损坏时按无记录处理
  state.whatsNew = sanitizeWhatsNew(raw.whatsNew);

  // 下载准备状态：崩溃/重启后不可能仍在下载中，降级为失败可重试
  if (raw.download && typeof raw.download === 'object' && !Array.isArray(raw.download)) {
    const d = raw.download;
    const status = ['idle', 'downloading', 'failed'].includes(d.status) ? d.status : 'idle';
    const version = isValidVersion(d.version) ? d.version : null;
    const startedAt = toIsoOrNull(d.startedAt);
    const finishedAt = toIsoOrNull(d.finishedAt);
    let error = null;
    if (d.error && typeof d.error === 'object' && !Array.isArray(d.error)) {
      const message = typeof d.error.message === 'string' ? d.error.message.slice(0, 500) : '';
      const code = typeof d.error.code === 'string' ? d.error.code.slice(0, 64) : 'unknown';
      const at = toIsoOrNull(d.error.at) || finishedAt || startedAt;
      if (message) error = { code, message, at };
    }
    if (status === 'downloading') {
      state.download = {
        status: 'failed',
        version,
        error: {
          code: 'interrupted',
          message: '上次下载准备被中断，可重试',
          at: startedAt || new Date().toISOString(),
        },
        startedAt,
        finishedAt: null,
      };
    } else if (status === 'failed') {
      state.download = {
        status: 'failed',
        version,
        error: error || { code: 'unknown', message: '上次下载准备失败，可重试', at: finishedAt || startedAt || null },
        startedAt,
        finishedAt,
      };
    } else {
      state.download = { status: 'idle', version, error: null, startedAt, finishedAt };
    }
  }
  return state;
}

function pickLatestRelease(releases) {
  let best = null;
  for (const rel of releases) {
    if (!rel || typeof rel !== 'object' || Array.isArray(rel)) continue;
    if (rel.draft === true || rel.prerelease === true) continue;
    const version = normalizeReleaseTag(rel.tag_name);
    if (!version) continue;
    if (!best || compareSemver(version, best.version) > 0) {
      best = { version, tag: rel.tag_name, release: rel };
    }
  }
  return best;
}

function relationOf(currentVersion, state) {
  if (state.latestVersion) {
    const cmp = compareSemver(currentVersion, state.latestVersion);
    if (cmp == null) return 'unknown';
    if (cmp > 0) return 'current_newer';
    if (cmp === 0) return 'up_to_date';
    return 'update_available';
  }
  if (state.lastSuccessAt) return 'no_release';
  return 'unchecked';
}

class UpdateService {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.statePath = path.join(this.dataDir || '.', STATE_FILENAME);
    this.containerName = String(options.containerName || process.env.CONTAINER_NAME || DEFAULT_CONTAINER_NAME).trim()
      || DEFAULT_CONTAINER_NAME;
    this.currentVersion = options.currentVersion;
    this.isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => true;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.intervalMs = options.intervalMs || readIntEnv('UPDATE_CHECK_INTERVAL_MS', DEFAULT_INTERVAL_MS);
    this.startupDelayMs = options.startupDelayMs != null
      ? options.startupDelayMs
      : readIntEnv('UPDATE_CHECK_STARTUP_DELAY_MS', DEFAULT_STARTUP_DELAY_MS, { allowZero: true });
    this.minIntervalMs = options.minIntervalMs != null
      ? options.minIntervalMs
      : readIntEnv('UPDATE_CHECK_MIN_INTERVAL_MS', DEFAULT_MIN_INTERVAL_MS, { allowZero: true });
    this.timeoutMs = options.timeoutMs || readIntEnv('UPDATE_CHECK_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
    this.downloadTimeoutMs = options.downloadTimeoutMs
      || readIntEnv('UPDATE_DOWNLOAD_TIMEOUT_MS', DEFAULT_DOWNLOAD_TIMEOUT_MS);
    this.maxArchiveBytes = options.maxArchiveBytes
      || readIntEnv('UPDATE_DOWNLOAD_MAX_BYTES', DEFAULT_MAX_ARCHIVE_BYTES);
    this.maxUnpackedBytes = options.maxUnpackedBytes
      || readIntEnv('UPDATE_ARCHIVE_MAX_UNPACKED_BYTES', DEFAULT_MAX_UNPACKED_BYTES);
    this.apiBase = String(options.apiBase || process.env.UPDATE_SOURCE_API_BASE || DEFAULT_API_BASE).trim();
    this.downloadBase = String(options.downloadBase || process.env.UPDATE_SOURCE_DOWNLOAD_BASE || DEFAULT_DOWNLOAD_BASE).trim();
    this.repo = String(options.repo || process.env.UPDATE_SOURCE_REPO || DEFAULT_REPO).trim();

    this.updatesDir = path.join(this.dataDir || '.', UPDATES_DIRNAME);
    this.stagedPath = path.join(this.updatesDir, STAGED_FILENAME);
    this.executorPath = path.join(this.dataDir || '.', EXECUTOR_FILENAME);
    this.requestPath = path.join(this.dataDir || '.', REQUEST_FILENAME);
    this.executorOfflineMs = options.executorOfflineMs != null
      ? options.executorOfflineMs
      : readIntEnv('UPDATE_EXECUTOR_OFFLINE_MS', DEFAULT_EXECUTOR_OFFLINE_MS, { allowZero: true });
    this.applyPendingTimeoutMs = options.applyPendingTimeoutMs != null
      ? options.applyPendingTimeoutMs
      : readIntEnv('UPDATE_APPLY_PENDING_TIMEOUT_MS', DEFAULT_APPLY_PENDING_TIMEOUT_MS, { allowZero: true });
    this.getActiveRequests = typeof options.getActiveRequests === 'function'
      ? options.getActiveRequests
      : () => 0;

    this.state = emptyState();
    this._lastAttemptAt = 0;
    this._inflight = null;
    this._downloadInflight = null;
    this._timer = null;
    this._started = false;
    this._load();
  }

  _load() {
    // 状态文件缺失或损坏时按「尚未检查」处理，不阻塞启动；下一次保存会原子替换它
    cleanStaleAtomicTmp(this.statePath);
    const raw = readJsonFileBounded(this.statePath, MAX_GATEWAY_STATE_BYTES);
    this.state = raw == null ? emptyState() : sanitizeState(raw);
    if (this.state.checkedAt) {
      const ms = Date.parse(this.state.checkedAt);
      if (Number.isFinite(ms)) this._lastAttemptAt = ms;
    }
    const stagedChanged = this._reconcileStagedOnLoad();
    let pendingChanged = false;
    try {
      pendingChanged = this._reconcilePendingRequest(this._readExecutorState(), Date.now(), { persist: false });
    } catch (_) {}
    if (stagedChanged || pendingChanged) this._persist();
    try { this._cleanStaleUpdateFiles(!!this.state.staged); } catch (_) {}
  }

  /** 启动时已准备元数据必须仍对应可更新版本且磁盘文件大小一致，否则按未准备处理。 */
  _reconcileStagedOnLoad() {
    const staged = this.state.staged;
    let changed = false;
    if (staged) {
      let ok = false;
      try {
        const st = fs.statSync(this.stagedPath);
        ok = st.isFile() && st.size === staged.bytes;
      } catch (_) {
        ok = false;
      }
      if (!ok || this.state.latestVersion !== staged.version
        || relationOf(this._currentVersionForComparison(), this.state) !== 'update_available') {
        this.state.staged = null;
        changed = true;
      }
    }
    if (this.state.download && this.state.download.status === 'failed') {
      // 失败记录只对当前目标版本有意义
      if (this.state.latestVersion && this.state.download.version
        && this.state.download.version !== this.state.latestVersion) {
        this.state.download = emptyDownload();
        changed = true;
      }
    }
    return changed;
  }

  _persist() {
    try {
      atomicWriteJson(this.statePath, {
        schemaVersion: 1,
        currentVersion: this.currentVersion,
        ...this.state,
      });
    } catch (err) {
      this._logSafe('update state persist failed (%s)', (err && err.code) || 'error');
    }
  }

  _logSafe(...args) {
    try { this.log(...args); } catch (_) {}
  }

  /**
   * 读取执行器独占写入的状态/心跳文件（update-executor.json）并按心跳新鲜度判断在线。
   * 文件缺失、损坏或字段异常时降级为「离线/无记录」，绝不抛出影响网关接口。
   */
  _readExecutorState(nowMs = Date.now()) {
    const empty = {
      online: false,
      heartbeatAt: null,
      operation: null,
      currentVersion: null,
      previousVersion: null,
      currentImage: null,
      currentImageId: null,
      previousImage: null,
      previousImageId: null,
      whatsNew: null,
      handledRequestIds: [],
    };
    const raw = readJsonFileBounded(this.executorPath, MAX_EXECUTOR_STATE_BYTES);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
    const parsed = sanitizeExecutorState(raw);
    if (parsed.heartbeatAt) {
      const age = nowMs - Date.parse(parsed.heartbeatAt);
      // 允许 5 秒内时钟偏差；心跳过期即视为离线
      empty.online = age >= -5000 && age <= this.executorOfflineMs;
      empty.heartbeatAt = parsed.heartbeatAt;
    }
    empty.operation = parsed.operation ? sanitizeOperation(parsed.operation) : null;
    empty.currentVersion = parsed.currentVersion;
    empty.previousVersion = parsed.previousVersion;
    empty.currentImage = parsed.currentImage;
    empty.currentImageId = parsed.currentImageId;
    empty.previousImage = parsed.previousImage;
    empty.previousImageId = parsed.previousImageId;
    empty.whatsNew = parsed.whatsNew ? sanitizeWhatsNew(parsed.whatsNew) : null;
    empty.handledRequestIds = Array.isArray(parsed.handledRequestIds) ? parsed.handledRequestIds.slice(-50) : [];
    return empty;
  }

  /**
   * 当前真实运行版本：执行器在线时以其记录为准（回退到更低版本也必须如实反映）；
   * 执行器离线时只接受高于网关构建版本的记录（升级成功后执行器退出），避免陈旧记录把版本误报得更低。
   */
  _currentVersionForComparison() {
    return this._resolveCurrentVersion(this._readExecutorState());
  }

  _resolveCurrentVersion(exec) {
    // 运行版本以服务进程自身构建版本为准（ADR-0027 §2、§后果：手工重建后以本地包版本判定）。
    // 只有进程没有任何有效版本（受限旧镜像回落 0.0.0）时才采信执行器记录，执行器记录仅用于
    // 上一版本/本次更新说明等历史信息，避免在线执行器的陈旧记录覆盖真实运行版本。
    if (isValidVersion(this.currentVersion) && this.currentVersion !== '0.0.0') return this.currentVersion;
    if (exec && isValidVersion(exec.currentVersion)) return exec.currentVersion;
    return this.currentVersion;
  }

  /**
   * 执行器离线时把残留的 running 操作派生为可读的 interrupted 状态：
   * 不能把“上次进程已不在线”一直显示成仍在进行，也不能据此阻塞手动下载；
   * 执行器恢复新鲜心跳后仍以其记录的真实状态为准。
   */
  _offlineAwareOperation(op, online) {
    if (!op) return null;
    if (online || op.status !== 'running') return { ...op };
    const label = op.action === 'rollback' ? '回退' : '更新';
    const phaseText = op.phase && op.phase !== 'unknown' ? `（最后阶段：${op.phase}）` : '';
    return buildOperationRecord({
      ...op,
      status: 'interrupted',
      message: `更新执行器已离线，${label}操作状态未知或已中断${phaseText}；等待执行器恢复心跳后以其真实状态为准`.slice(0, 500),
    });
  }

  _pendingRequestExpired(pending, nowMs) {
    const requestedMs = Date.parse(pending.requestedAt);
    const age = Number.isFinite(requestedMs) ? nowMs - requestedMs : 0;
    return !(age >= -5000 && age <= this.applyPendingTimeoutMs);
  }

  _requestFileId() {
    try {
      const st = fs.statSync(this.requestPath);
      if (!st.isFile() || st.size > 16 * 1024) return null;
      const raw = JSON.parse(fs.readFileSync(this.requestPath, 'utf8'));
      return raw && typeof raw === 'object' && typeof raw.id === 'string' ? raw.id : null;
    } catch (_) {
      return null;
    }
  }

  _requestFileMatchesPending(pending) {
    return this._requestFileId() === pending.id;
  }

  /** 按请求 id 精确清理请求文件（仅当文件内容 id 匹配），避免误删已被新请求替换的文件。 */
  _removeRequestFileIfIdMatches(id) {
    if (typeof id !== 'string' || !REQUEST_ID_RE.test(id)) return false;
    try {
      const st = fs.statSync(this.requestPath);
      if (!st.isFile() || st.size > 16 * 1024) return false;
      const raw = JSON.parse(fs.readFileSync(this.requestPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.id !== id) return false;
      fs.rmSync(this.requestPath, { force: true });
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * 待处理请求是否已失效/应清理（纯判定）：
   *   - 超过兜底超时；执行器记录已匹配该请求 ID（被接手或到达终态）或已列入手动请求 ID；
   *   - 请求文件已不存在/已被替换；执行器已有在本请求之后结束的终态操作。
   * 执行器离线/未知但请求文件仍在且未超时时保留，避免误清仍在等待执行器的请求。
   */
  _shouldDropPending(pending, exec, nowMs) {
    if (!pending) return false;
    if (this._pendingRequestExpired(pending, nowMs)) return true;
    const op = exec && exec.operation;
    if (op && op.id === pending.id) return true;
    if (exec && Array.isArray(exec.handledRequestIds) && exec.handledRequestIds.includes(pending.id)) return true;
    if (op && (op.status === 'succeeded' || op.status === 'failed') && op.finishedAt) {
      const finMs = Date.parse(op.finishedAt);
      const reqMs = Date.parse(pending.requestedAt);
      if (Number.isFinite(finMs) && Number.isFinite(reqMs) && reqMs <= finMs) return true;
    }
    return !this._requestFileMatchesPending(pending);
  }

  _isPendingRequestActive(pending, exec, nowMs) {
    return !!(pending && !this._shouldDropPending(pending, exec, nowMs));
  }

  /** 非 GET 路径清理已到达终态/已失效的 pendingRequest；超时丢弃时同步清理匹配 id 的请求文件。返回是否发生变化。 */
  _reconcilePendingRequest(exec, nowMs = Date.now(), { persist = true } = {}) {
    const pending = this.state.pendingRequest;
    if (!pending || !this._shouldDropPending(pending, exec, nowMs)) return false;
    const expired = this._pendingRequestExpired(pending, nowMs);
    this.state.pendingRequest = null;
    if (expired) this._removeRequestFileIfIdMatches(pending.id);
    if (persist) this._persist();
    return true;
  }

  /** 合并网关待处理请求与执行器操作状态：执行器已接手同一请求时以执行器阶段为准，离线时派生中断。 */
  _computeOperation(exec, nowMs = Date.now()) {
    const execOperation = exec && exec.operation;
    const online = !!(exec && exec.online);
    const pending = this.state.pendingRequest;
    if (pending) {
      if (execOperation && execOperation.id === pending.id) {
        return this._offlineAwareOperation(execOperation, online);
      }
      if (this._isPendingRequestActive(pending, exec, nowMs)) {
        return buildOperationRecord({
          id: pending.id,
          action: pending.action,
          targetVersion: pending.targetVersion,
          status: online ? 'running' : 'interrupted',
          phase: 'queued',
          message: (pending.action === 'rollback'
            ? '已提交回退请求，等待更新执行器处理'
            : '已提交更新请求，等待更新执行器处理')
            + (online ? '' : `（更新执行器已离线，${pending.action === 'rollback' ? '回退' : '更新'}可能尚未执行或已中断，等待恢复心跳后继续）`),
          startedAt: pending.requestedAt,
        });
      }
    }
    return execOperation ? this._offlineAwareOperation(execOperation, online) : null;
  }

  /** 已准备源码包文件是否仍存在且大小一致（GET 纯读：只做只读校验，不做任何写入/删除）。 */
  _stagedFileIntact() {
    if (!this.state.staged || !Number.isFinite(this.state.staged.bytes)) return false;
    try {
      const st = fs.statSync(this.stagedPath);
      return st.isFile() && st.size === this.state.staged.bytes;
    } catch (_) {
      return false;
    }
  }

  getStatus() {
    const state = this.state;
    const now = Date.now();
    const exec = this._readExecutorState(now);
    const currentVersion = this._resolveCurrentVersion(exec);
    const relation = relationOf(currentVersion, state);    // 纯读判定：GET 不改变任何状态。仅当当前仍可更新、已准备包就是最新目标版本且磁盘文件仍完整时，
    // staged 才作为可应用/待应用更新返回；过期 staged 的实际清理由 _load/check/apply/download 等非 GET 路径完成。
    const stagedApplies = !!(state.staged && relation === 'update_available'
      && state.latestVersion && state.staged.version === state.latestVersion
      && this._stagedFileIntact());
    const targetVersion = relation === 'update_available' ? state.latestVersion : null;
    let effectiveDownload = state.download;
    if (state.download && state.download.status !== 'downloading') {
      if (!targetVersion) {
        effectiveDownload = emptyDownload();
      } else if (state.download.status === 'idle'
        && state.download.version && state.download.version !== targetVersion) {
        effectiveDownload = emptyDownload();
      }
    }
    const operation = this._computeOperation(exec, now);
    // 「本次更新」说明必须对应当前运行的版本；执行器记录优先，其次保守回退网关状态。
    // 回退成功后执行器会清空 whatsNew，此时不再回退网关旧说明，避免展示不合当前版本的本次更新。
    const rollbackSucceeded = !!(exec.operation
      && exec.operation.action === 'rollback' && exec.operation.status === 'succeeded');
    const whatsNew = rollbackSucceeded
      ? null
      : (currentWhatsNew(exec.whatsNew, currentVersion)
        || currentWhatsNew(state.whatsNew, currentVersion));
    let activeRequests = 0;
    try {
      const n = Number(this.getActiveRequests());
      activeRequests = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    } catch (_) {
      activeRequests = 0;
    }
    return {
      ok: true,
      currentVersion,
      updateCheckEnabled: !!this.isEnabled(),
      checking: !!this._inflight,
      latestVersion: state.latestVersion,
      latestTag: state.latestTag,
      updateAvailable: relation === 'update_available',
      relation,
      releaseNotes: state.releaseNotes,
      releaseUrl: state.releaseUrl,
      publishedAt: state.publishedAt,
      checkedAt: state.checkedAt,
      lastSuccessAt: state.lastSuccessAt,
      checkError: state.checkError ? { ...state.checkError } : null,
      staged: stagedApplies && state.staged ? { ...state.staged } : null,
      download: {
        ...effectiveDownload,
        error: effectiveDownload.error ? { ...effectiveDownload.error } : null,
      },
      operation,
      executor: { online: exec.online, heartbeatAt: exec.heartbeatAt },
      previousVersion: exec.previousVersion || null,
      // 仅当执行器记录了上一版本且保留镜像为本实例受管 hash-first 标签与合法不可变镜像 ID 时才认为可回退；离线/未启用由页面与接口另行拒绝
      rollbackAvailable: !!(exec.previousVersion
        && isManagedImageRef(exec.previousImage, this.containerName)
        && isValidImageId(exec.previousImageId)),
      whatsNew,
      activeRequests,
    };
  }

  _isOperationRunning() {
    const now = Date.now();
    const exec = this._readExecutorState(now);
    this._reconcilePendingRequest(exec, now);
    const op = this._computeOperation(exec, now);
    return !!(op && op.status === 'running');
  }

  /** 原子写入请求文件（临时文件 + 原子替换），供应用与回退共用。 */
  _writeRequestFile(request) {
    atomicWriteJson(this.requestPath, request);
  }

  /** 应用与回退共用的入口校验：确认标记、目标格式、进行中冲突与执行器在线。 */
  _precheckOperation({ version, confirm, confirmMessage, conflictMessage }) {
    if (confirm !== true) {
      return { errorResult: this._operationError(400, 'confirmation_required', confirmMessage) };
    }
    if (!isValidVersion(version)) {
      return { errorResult: this._operationError(400, 'invalid_target_version', '目标版本格式非法') };
    }
    const now = Date.now();
    if (this._reconcileStagedState()) this._persist();
    const exec = this._readExecutorState(now);
    this._reconcilePendingRequest(exec, now);
    // 离线优先返回 executor_unavailable：离线派生的 interrupted 不算进行中，不能误报 operation_in_progress
    if (!exec.online) {
      return { errorResult: this._operationError(409, 'executor_unavailable', '更新执行器未启用或不在线，请按更新区的手动升级命令操作') };
    }
    const operation = this._computeOperation(exec, now);
    if (operation && operation.status === 'running') {
      return { errorResult: this._operationError(409, 'operation_in_progress', conflictMessage) };
    }
    return { exec };
  }

  /** 应用与回退共用的请求文件提交：原子写请求、记录待处理状态并返回最新快照。 */
  _submitOperationRequest({ action, targetVersion, writeFailMessage, logFailure, logSuccess }) {
    const request = {
      schemaVersion: 1,
      id: `req-${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`,
      action,
      targetVersion,
      requestedAt: new Date().toISOString(),
    };
    try {
      this._writeRequestFile(request);
    } catch (err) {
      this._logSafe(logFailure, (err && err.code) || 'error');
      return this._operationError(500, 'persist_failed', writeFailMessage);
    }
    this.state.pendingRequest = {
      id: request.id,
      action,
      targetVersion,
      requestedAt: request.requestedAt,
    };
    this._persist();
    this._logSafe(logSuccess, targetVersion, request.id);
    return {
      statusCode: 200,
      body: {
        ...this.getStatus(),
        ok: true,
        request: { ...request },
      },
    };
  }

  /** 校验并原子写入应用更新请求文件（不直接执行任何容器操作）。 */
  apply({ version, confirm } = {}) {
    const pre = this._precheckOperation({
      version,
      confirm,
      confirmMessage: '请确认后再应用更新（需要 confirm: true）',
      conflictMessage: '已有更新操作进行中，请稍候',
    });
    if (pre.errorResult) return pre.errorResult;
    const state = this.state;
    const relation = relationOf(this._currentVersionForComparison(), state);
    if (relation !== 'update_available' || !state.latestVersion) {
      return this._operationError(409, 'no_update_available', '当前没有可更新的版本');
    }
    if (version !== state.latestVersion) {
      return this._operationError(400, 'invalid_target_version', '目标版本不是当前可更新版本');
    }
    if (state.download && state.download.status === 'downloading') {
      return this._operationError(409, 'download_in_progress', '更新包正在下载准备中，请稍候');
    }
    if (!(state.staged && state.staged.version === version && this._stagedFileOk())) {
      return this._operationError(409, 'update_not_staged', '更新包尚未准备完成，请先下载并校验更新包');
    }
    return this._submitOperationRequest({
      action: 'apply',
      targetVersion: version,
      writeFailMessage: '写入更新请求失败，请检查数据卷写入权限',
      logFailure: 'update request write failed (%s)',
      logSuccess: 'update apply requested: version=%s id=%s',
    });
  }

  /**
   * 校验并原子写入回退到上一版本的请求文件（不直接执行任何容器操作）。
   * 只接受执行器记录的上一版本及保留镜像；无上一版本、目标不符、镜像缺失、
   * 执行器离线或已有操作进行中时返回明确 4xx/409 与可读错误。
   */
  rollback({ version, confirm } = {}) {
    const pre = this._precheckOperation({
      version,
      confirm,
      confirmMessage: '请确认后再回退到上一版本（需要 confirm: true）',
      conflictMessage: '已有更新或回退操作进行中，请稍候',
    });
    if (pre.errorResult) return pre.errorResult;
    const exec = pre.exec;
    if (!exec.previousVersion) {
      return this._operationError(409, 'no_previous_version', '当前没有可回退的上一版本');
    }
    if (version !== exec.previousVersion) {
      return this._operationError(409, 'rollback_target_mismatch', `只能回退到执行器记录的上一版本 v${exec.previousVersion}`);
    }
    if (!exec.previousImage || !exec.previousImageId) {
      return this._operationError(409, 'previous_image_missing', '上一版本镜像信息缺失，无法回退');
    }
    if (!isManagedImageRef(exec.previousImage, this.containerName) || !isValidImageId(exec.previousImageId)) {
      return this._operationError(409, 'previous_image_untrusted', '上一版本镜像不属于当前实例受管镜像，拒绝回退');
    }
    return this._submitOperationRequest({
      action: 'rollback',
      targetVersion: version,
      writeFailMessage: '写入回退请求失败，请检查数据卷写入权限',
      logFailure: 'rollback request write failed (%s)',
      logSuccess: 'update rollback requested: version=%s id=%s',
    });
  }

  /** 更新控制面统一错误响应（应用/回退/下载共用）。 */
  _operationError(statusCode, code, message) {
    const error = { code, message };
    return {
      statusCode,
      error,
      body: { ok: false, error, status: this.getStatus() },
    };
  }

  /**
   * 发一次检查请求并写回状态；永远 resolve（失败记录在 checkError，保留上次成功结果）。
   * 并发调用共享同一个在途 promise；响应快照在清除在途标记之后求值，确保 checking===false，
   * 且所有并发调用方拿到同一份最终快照、上游只收到一次请求。
   */
  check() {
    if (this._inflight) return this._inflight;
    const now = Date.now();
    // 时钟回拨/NTP 校准会把上次尝试时刻带到未来，静默节流会让检查卡住；明显来自未来时重置
    if (this._lastAttemptAt > now + 5000) this._lastAttemptAt = 0;
    if (this._lastAttemptAt && now - this._lastAttemptAt < this.minIntervalMs) {
      return Promise.resolve({ throttled: true, status: this.getStatus() });
    }
    this._lastAttemptAt = now;
    let shared = null;
    shared = (async () => {
      try {
        const result = await this._performCheck();
        this._applyResult(result);
        if (result && result.ok) this._maybeAutoDownload();
      } finally {
        if (this._inflight === shared) this._inflight = null;
      }
      return { throttled: false, status: this.getStatus() };
    })();
    this._inflight = shared;
    return shared;
  }

  _fail(code, message) {
    return { ok: false, error: { code, message } };
  }

  _performCheck() {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };

      let base;
      try {
        base = new URL(this.apiBase.replace(/\/+$/, ''));
        if (!isAllowedSourceUrl(base)) {
          return finish(this._fail('invalid_config', '更新源地址配置无效：仅允许 https 或本机回环 http'));
        }
      } catch (_) {
        return finish(this._fail('invalid_config', '更新源地址配置无效'));
      }
      if (!REPO_RE.test(this.repo)) {
        return finish(this._fail('invalid_config', '更新源仓库名配置无效'));
      }

      const target = new URL(`${this.apiBase.replace(/\/+$/, '')}/repos/${this.repo}/releases`);
      const lib = target.protocol === 'https:' ? https : http;
      const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': UPDATE_USER_AGENT,
        'X-GitHub-Api-Version': '2022-11-28',
      };
      if (this.state.etag) headers['If-None-Match'] = this.state.etag;

      let req = null;
      const timeoutSec = Math.max(0.01, this.timeoutMs / 1000);
      timer = setTimeout(() => {
        finish(this._fail('timeout', `检查更新超时（${timeoutSec} 秒）`));
        try { if (req) req.destroy(); } catch (_) {}
      }, this.timeoutMs);
      if (timer.unref) timer.unref();

      try {
        req = lib.request(target, { method: 'GET', headers }, (res) => {
          const status = res.statusCode || 0;
          if (status === 304) {
            res.resume();
            if (!this.state.lastSuccessAt && !this.state.latestVersion) {
              return finish(this._fail('invalid_response', '更新源返回 304 但没有可复用的检查结果'));
            }
            return finish({
              ok: true,
              notModified: true,
              etag: sanitizeEtag(res.headers.etag) || this.state.etag,
            });
          }
          if (status < 200 || status >= 300) {
            res.resume();
            if (status === 403 || status === 429) {
              return finish(this._fail('rate_limited', `更新源拒绝请求（HTTP ${status}，可能触发限流）`));
            }
            return finish(this._fail('http_error', `更新源返回 HTTP ${status}`));
          }
          const chunks = [];
          let total = 0;
          let overflow = false;
          res.on('data', (chunk) => {
            if (overflow || settled) return;
            total += chunk.length;
            if (total > MAX_RESPONSE_BYTES) {
              overflow = true;
              // 先落定结果再销毁：destroy 可能同步触发 aborted，不能让它把响应超限改写成网络中断
              finish(this._fail('response_too_large', '更新源响应超过 1 MiB 上限'));
              try { res.destroy(); if (req) req.destroy(); } catch (_) {}
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', (err) => {
            finish(this._fail('network_error', `无法连接更新源（${(err && err.code) || 'network_error'}）`));
          });
          res.on('aborted', () => {
            finish(this._fail('network_error', '无法连接更新源（aborted）'));
          });
          res.on('end', () => {
            if (overflow || settled) return;
            let parsed;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (_) {
              return finish(this._fail('invalid_response', '更新源返回内容不是合法 JSON'));
            }
            if (!Array.isArray(parsed)) {
              return finish(this._fail('invalid_response', '更新源返回内容格式不正确'));
            }
            return finish({
              ok: true,
              notModified: false,
              etag: sanitizeEtag(res.headers.etag),
              best: pickLatestRelease(parsed),
            });
          });
        });
        req.on('error', (err) => {
          if (settled) return;
          const code = (err && err.code) || 'network_error';
          finish(this._fail('network_error', `无法连接更新源（${code}）`));
        });
        req.end();
      } catch (err) {
        finish(this._fail('network_error', `无法连接更新源（${(err && err.code) || 'network_error'}）`));
      }
    });
  }

  _applyResult(result) {
    const nowIso = new Date().toISOString();
    const state = this.state;
    if (result.ok) {
      state.checkedAt = nowIso;
      state.lastSuccessAt = nowIso;
      state.checkError = null;
      if (result.notModified) {
        const reused = sanitizeEtag(result.etag);
        if (reused) state.etag = reused;
      } else {
        state.etag = sanitizeEtag(result.etag);
        const best = result.best;
        if (best) {
          state.latestVersion = best.version;
          state.latestTag = best.tag;
          const body = typeof best.release.body === 'string' ? best.release.body : '';
          state.releaseNotes = body ? truncateReleaseNotes(body) : '';
          const htmlUrl = typeof best.release.html_url === 'string' ? best.release.html_url.trim() : '';
          state.releaseUrl = /^https?:\/\//i.test(htmlUrl) && htmlUrl.length <= 2048
            ? htmlUrl
            : `https://github.com/${this.repo}/releases/tag/${best.tag}`;
          state.publishedAt = toIsoOrNull(best.release.published_at);
        } else {
          state.latestVersion = null;
          state.latestTag = null;
          state.releaseNotes = null;
          state.releaseUrl = null;
          state.publishedAt = null;
        }
      }
      this._logSafe('update check ok: current=%s latest=%s', this.currentVersion, state.latestVersion || '-');
    } else {
      state.checkedAt = nowIso;
      state.checkError = {
        code: result.error.code,
        message: result.error.message,
        at: nowIso,
      };
      // 保留上次成功的 latestVersion / releaseNotes / releaseUrl / lastSuccessAt / etag
      this._logSafe('update check failed: %s', result.error.code);
    }
    const exec = this._readExecutorState();
    this._reconcilePendingRequest(exec, Date.now(), { persist: false });
    this._reconcileStagedState();
    this._persist();
  }

  /** 最新版本变化或不再可更新时清理已准备元数据与旧源码包；下载失败记录仅对当前目标有效。返回是否变化。 */
  _reconcileStagedState(currentVersion = this._currentVersionForComparison()) {
    const state = this.state;
    const relation = relationOf(currentVersion, state);
    const target = relation === 'update_available' ? state.latestVersion : null;
    let changed = false;
    if (state.staged && state.staged.version !== target) {
      state.staged = null;
      try { fs.rmSync(this.stagedPath, { force: true }); } catch (_) {}
      changed = true;
    }
    if (state.download && state.download.status !== 'downloading') {
      if (state.download.version && state.download.version !== target) {
        state.download = emptyDownload();
        changed = true;
      } else if (!target) {
        state.download = emptyDownload();
        changed = true;
      }
    }
    return changed;
  }

  /** 清理 updates 目录中除当前已准备包以外的旧包与临时文件。 */
  _cleanStaleUpdateFiles(keepStaged) {
    try {
      if (!fs.existsSync(this.updatesDir)) return;
      for (const name of fs.readdirSync(this.updatesDir)) {
        if (keepStaged && name === STAGED_FILENAME) continue;
        try { fs.rmSync(path.join(this.updatesDir, name), { recursive: true, force: true }); } catch (_) {}
      }
    } catch (_) {}
  }

  // ------------------------------------------------------------------
  // 源码包准备（ADR-0027「决定 4」）：只写数据卷 updates/ 与状态文件
  // ------------------------------------------------------------------

  _busyDownloadResult() {
    return this._operationError(409, 'download_in_progress', '已有更新包正在下载准备中，请稍候');
  }

  _stagedFileOk() {
    try {
      const st = fs.statSync(this.stagedPath);
      return st.isFile() && (!this.state.staged || st.size === this.state.staged.bytes);
    } catch (_) {
      return false;
    }
  }

  /** 校验手动下载目标；返回 { errorResult } 或 { target, alreadyStaged }。 */
  _validateDownloadRequest(version) {
    const state = this.state;
    if (this._reconcileStagedState()) this._persist();
    // 应用/回退操作进行中时优先返回冲突，避免在重启期间启动新的下载准备
    if (this._isOperationRunning()) {
      return { errorResult: this._operationError(409, 'operation_in_progress', '更新或回退操作进行中，暂不能下载更新包') };
    }
    const relation = relationOf(this._currentVersionForComparison(), state);
    if (relation !== 'update_available' || !state.latestVersion) {
      return { errorResult: this._operationError(409, 'no_update_available', '当前没有可更新的版本') };
    }
    if (typeof version !== 'string' || version !== state.latestVersion) {
      return { errorResult: this._operationError(400, 'invalid_target_version', '目标版本不是当前可更新版本') };
    }
    // 下载与准备只是数据卷文件操作，不依赖更新执行器在线（离线只降级应用/回退）
    if (state.staged && state.staged.version === version && this._stagedFileOk()) {
      return { target: version, alreadyStaged: true };
    }
    // 元数据在但文件被外部删除/大小不符：清掉旧元数据后重新准备
    if (state.staged && state.staged.version === version && !this._stagedFileOk()) {
      state.staged = null;
      try { fs.rmSync(this.stagedPath, { force: true }); } catch (_) {}
      this._persist();
    }
    return { target: version, alreadyStaged: false };
  }

  /**
   * 手动触发准备当前可更新版本的源码包；始终 resolve：
   *   { statusCode, body, error? }，成功时 body 即 getStatus()。
   */
  download({ version } = {}) {
    if (this._downloadInflight) return Promise.resolve(this._busyDownloadResult());
    const checked = this._validateDownloadRequest(version);
    if (checked.errorResult) return Promise.resolve(checked.errorResult);
    if (checked.alreadyStaged) {
      return Promise.resolve({ statusCode: 200, body: this.getStatus() });
    }
    return this._launchDownload(checked.target);
  }

  /** 自动检查开启时，发现可更新版本自动准备（上次自动失败的同版本不反复重试，手动可重试）。 */
  _maybeAutoDownload() {
    if (!this.isEnabled()) return;
    if (this._downloadInflight) return;
    const state = this.state;
    if (relationOf(this._currentVersionForComparison(), state) !== 'update_available' || !state.latestVersion) return;
    if (this._isOperationRunning()) return;
    const version = state.latestVersion;
    if (state.staged && state.staged.version === version && this._stagedFileOk()) return;
    if (state.download && state.download.status === 'downloading') return;
    if (state.download && state.download.status === 'failed' && state.download.version === version) return;
    const run = this._launchDownload(version);
    run.then(() => {}, () => {});
  }

  _launchDownload(target) {
    const startedAt = new Date().toISOString();
    this.state.download = {
      status: 'downloading',
      version: target,
      error: null,
      startedAt,
      finishedAt: null,
    };
    this._persist();
    this._logSafe('update download started: version=%s', target);

    const run = (async () => {
      let outcome;
      try {
        outcome = await this._performDownload(target);
      } catch (err) {
        this._logSafe('update download unexpected error: %s', (err && err.code) || 'error');
        outcome = {
          ok: false,
          statusCode: 500,
          error: { code: 'internal_error', message: '下载准备失败，请重试' },
        };
      }
      return this._finishDownload(target, startedAt, outcome);
    })();
    this._downloadInflight = run;
    const settle = () => {
      if (this._downloadInflight === run) this._downloadInflight = null;
      // 下载收尾后（成功/失败/目标已切换）若开关开启且最新可更新版本仍未准备，自动补触发新目标；
      // 同版本自动失败由 _maybeAutoDownload 的去重条件阻止，避免重试风暴。
      try { this._maybeAutoDownload(); } catch (_) {}
    };
    run.then(settle, settle);
    return run;
  }

  _finishDownload(target, startedAt, outcome) {
    const finishedAt = new Date().toISOString();
    const state = this.state;
    const stillTarget = relationOf(this._currentVersionForComparison(), state) === 'update_available'
      && state.latestVersion === target;

    if (outcome && outcome.ok) {
      if (!stillTarget) {
        try { fs.rmSync(outcome.tempPath, { force: true }); } catch (_) {}
        const error = { code: 'target_changed', message: '可更新版本已变化，本次下载结果已丢弃' };
        state.download = {
          status: 'failed',
          version: target,
          error: { ...error, at: finishedAt },
          startedAt,
          finishedAt,
        };
        this._persist();
        return this._operationError(409, error.code, error.message);
      }
      try {
        fs.mkdirSync(this.updatesDir, { recursive: true });
        fs.renameSync(outcome.tempPath, this.stagedPath);
      } catch (_) {
        try { fs.rmSync(outcome.tempPath, { force: true }); } catch (__) {}
        const error = { code: 'persist_failed', message: '保存已校验的更新包失败，请检查数据卷写入权限' };
        state.download = {
          status: 'failed',
          version: target,
          error: { ...error, at: finishedAt },
          startedAt,
          finishedAt,
        };
        this._persist();
        return this._operationError(500, error.code, error.message);
      }
      state.staged = {
        version: target,
        tag: `v${target}`,
        sha256: outcome.sha256,
        bytes: outcome.bytes,
        preparedAt: finishedAt,
      };
      state.download = {
        status: 'idle',
        version: target,
        error: null,
        startedAt,
        finishedAt,
      };
      this._cleanStaleUpdateFiles(true);
      this._persist();
      this._logSafe('update staged: version=%s bytes=%s sha256=%s', target, outcome.bytes, outcome.sha256);
      return { statusCode: 200, body: this.getStatus() };
    }

    const error = (outcome && outcome.error) || { code: 'download_failed', message: '下载准备失败，请重试' };
    const statusCode = (outcome && outcome.statusCode) || 502;
    state.download = {
      status: 'failed',
      version: target,
      error: { code: error.code, message: error.message, at: finishedAt },
      startedAt,
      finishedAt,
    };
    this._persist();
    this._logSafe('update download failed: version=%s code=%s', target, error.code);
    return this._operationError(statusCode, error.code, error.message);
  }

  async _performDownload(target) {
    let base;
    try {
      base = new URL(this.downloadBase.replace(/\/+$/, ''));
      if (!isAllowedSourceUrl(base)) throw new Error('bad_protocol');
    } catch (_) {
      return { ok: false, statusCode: 500, error: { code: 'invalid_config', message: '下载源地址配置无效' } };
    }
    if (!REPO_RE.test(this.repo)) {
      return { ok: false, statusCode: 500, error: { code: 'invalid_config', message: '更新源仓库名配置无效' } };
    }
    const tag = `v${target}`;
    const url = `${this.downloadBase.replace(/\/+$/, '')}/${this.repo}/archive/refs/tags/${tag}.tar.gz`;

    try {
      fs.mkdirSync(this.updatesDir, { recursive: true });
    } catch (_) {
      return { ok: false, statusCode: 500, error: { code: 'io_error', message: '无法创建更新包目录' } };
    }
    const tempPath = path.join(
      this.updatesDir,
      `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tar.gz`,
    );

    const dl = await this._downloadToFile(url, tempPath, this.maxArchiveBytes, this.downloadTimeoutMs);
    if (!dl.ok) {
      return {
        ok: false,
        statusCode: dl.statusCode || 502,
        error: dl.error,
      };
    }

    let archiveBuf;
    try {
      archiveBuf = fs.readFileSync(tempPath);
    } catch (_) {
      try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
      return { ok: false, statusCode: 500, error: { code: 'io_error', message: '读取已下载源码包失败' } };
    }
    const checked = await validateSourceArchive(archiveBuf, target, {
      maxUnpackedBytes: this.maxUnpackedBytes,
    });
    if (!checked.ok) {
      try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
      return { ok: false, statusCode: 422, error: checked.error };
    }
    return { ok: true, tempPath, bytes: dl.bytes, sha256: dl.sha256 };
  }

  /** 流式下载到临时文件并计算 SHA-256；限制大小/超时、跟随有限重定向、不携带任何凭据。 */
  _downloadToFile(initialUrl, tempPath, maxBytes, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let fd = null;
      let req = null;
      let res = null;
      let bytes = 0;
      const hash = crypto.createHash('sha256');

      const closeFd = () => {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch (_) {}
          fd = null;
        }
      };
      const destroyActive = () => {
        try { if (res) res.destroy(); } catch (_) {}
        try { if (req) req.destroy(); } catch (_) {}
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        closeFd();
        destroyActive();
        if (!result.ok) {
          try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
        }
        resolve(result);
      };
      const fail = (statusCode, code, message) => finish({
        ok: false,
        statusCode,
        error: { code, message },
      });

      try {
        fd = fs.openSync(tempPath, 'wx');
      } catch (_) {
        return finish({ ok: false, statusCode: 500, error: { code: 'io_error', message: '无法创建更新包临时文件' } });
      }
      const timeoutSec = Math.round(timeoutMs / 100) / 10;
      timer = setTimeout(() => {
        fail(504, 'download_timeout', `下载更新包超时（${timeoutSec} 秒）`);
      }, timeoutMs);
      if (timer.unref) timer.unref();

      const headers = {
        Accept: 'application/gzip, application/octet-stream',
        'User-Agent': UPDATE_USER_AGENT,
      };

      const fetchUrl = (urlStr, redirects) => {
        if (settled) return;
        let target;
        try {
          target = new URL(urlStr);
          if (!isAllowedSourceUrl(target)) throw new Error('disallowed_source');
        } catch (_) {
          return fail(502, 'http_error', '下载源重定向目标不被允许（仅 https 或本机回环 http）');
        }
        const lib = target.protocol === 'https:' ? https : http;
        let attempt;
        try {
          attempt = lib.request(target, { method: 'GET', headers }, (response) => {
            if (settled || req !== attempt) { try { response.destroy(); } catch (_) {} return; }
            res = response;
            const status = response.statusCode || 0;
            response.on('error', () => {
              if (!settled && res === response) fail(502, 'network_error', '下载更新包时连接中断');
            });
            response.on('aborted', () => {
              if (!settled && res === response) fail(502, 'network_error', '下载更新包时连接中断');
            });
            if ([301, 302, 303, 307, 308].includes(status)) {
              response.resume();
              const location = response.headers.location;
              if (!location) return fail(502, 'http_error', `下载更新包重定向缺少地址（HTTP ${status}）`);
              if (redirects >= MAX_REDIRECTS) return fail(502, 'http_error', '下载更新包重定向次数过多');
              let next;
              try { next = new URL(location, target).toString(); } catch (_) {
                return fail(502, 'http_error', '下载更新包重定向地址无效');
              }
              res = null;
              req = null;
              fetchUrl(next, redirects + 1);
              return;
            }
            if (status < 200 || status >= 300) {
              response.resume();
              if (status === 403 || status === 429) {
                return fail(502, 'rate_limited', `下载更新包被更新源拒绝（HTTP ${status}，可能触发限流）`);
              }
              return fail(502, 'http_error', `下载更新包失败（HTTP ${status}）`);
            }
            response.on('data', (chunk) => {
              if (settled || res !== response) return;
              bytes += chunk.length;
              if (bytes > maxBytes) {
                fail(422, 'archive_too_large', `源码包大小超过上限（${formatBytes(maxBytes)}）`);
                return;
              }
              hash.update(chunk);
              try {
                fs.writeSync(fd, chunk);
              } catch (_) {
                fail(500, 'io_error', '写入更新包临时文件失败');
              }
            });
            response.on('end', () => {
              if (settled || res !== response) return;
              closeFd();
              const sha256 = hash.digest('hex');
              finish({ ok: true, bytes, sha256 });
            });
          });
        } catch (_) {
          return fail(502, 'network_error', '无法连接下载源');
        }
        req = attempt;
        attempt.on('error', (err) => {
          if (settled || req !== attempt) return;
          const code = (err && err.code) || 'network_error';
          fail(502, 'network_error', `下载更新包失败（${code}）`);
        });
        attempt.end();
      };
      fetchUrl(initialUrl, 0);
    });
  }

  start() {
    if (this._started) return;
    this._started = true;
    if (this.isEnabled()) this._schedule(this.startupDelayMs);
  }

  stop() {
    this._started = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /** 设置页保存 update_check_enabled 后立即生效：关掉取消定时器，打开补排首次检查。 */
  onConfigChanged() {
    if (!this._started) return;
    if (!this.isEnabled()) {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      return;
    }
    if (!this._timer) this._schedule(this.startupDelayMs);
    this._maybeAutoDownload();
  }

  _schedule(delayMs) {
    if (!this._started || this._timer || !this.isEnabled()) return;
    const delay = Math.max(0, Number(delayMs) || 0);
    this._timer = setTimeout(() => {
      this._timer = null;
      this._autoTick();
    }, delay);
    if (this._timer.unref) this._timer.unref();
  }

  _autoTick() {
    if (!this._started || !this.isEnabled()) return;
    Promise.resolve()
      .then(() => this.check())
      .catch(() => {})
      .then(() => {
        if (this._started && this.isEnabled() && !this._timer) {
          this._schedule(this.intervalMs);
        }
      });
  }
}

module.exports = {
  UpdateService,
  truncateReleaseNotes,
  pickLatestRelease,
  DEFAULT_API_BASE,
  DEFAULT_DOWNLOAD_BASE,
  DEFAULT_REPO,
  DEFAULT_INTERVAL_MS,
  DEFAULT_STARTUP_DELAY_MS,
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_UNPACKED_BYTES,
  MAX_RESPONSE_BYTES,
  MAX_RELEASE_NOTES_BYTES,
  STATE_FILENAME,
  EXECUTOR_FILENAME,
  REQUEST_FILENAME,
  DEFAULT_EXECUTOR_OFFLINE_MS,
  DEFAULT_APPLY_PENDING_TIMEOUT_MS,
  REQUEST_ID_RE,
  UPDATES_DIRNAME,
  STAGED_FILENAME,
  MAX_REDIRECTS,
};
