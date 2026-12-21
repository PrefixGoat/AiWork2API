'use strict';
/**
 * 软件更新执行器（src/update-executor.js）—— ADR-0027「决定 5 / 7 / 8」
 *
 * 独立于网关主进程的可选组件（Compose 的 updater 服务，复用同一网关镜像）：
 *   - 只通过数据卷文件与网关通信：读 update-request.json，写 update-executor.json（心跳 + 执行状态）；
 *   - 不监听任何网络端口，不依赖 git 或 docker CLI，直接调用 Docker Engine API；
 *   - 不信任网关暂存源码包：按目标版本自行向公开仓获取 Release 元数据与官方源码包，
 *     校验归档/版本/结构后安全解包到数据卷内临时目录并构建唯一标签镜像；
 *   - 保留旧容器配置（环境变量、挂载/卷、端口、网络、重启策略、标签、入口/命令等）：
 *     优雅停机 → 重命名备份 → 同名新容器 → 健康检查 + 稳定窗口通过后记成功、清理备份与过早镜像。
 *
 * 处理 action=apply：成功路径与各失败阶段自动回滚（恢复旧容器与备份标识）；
 * 处理 action=rollback：仅接受记录的上一版本，校验保留镜像后按原配置走同样的停机/备份/创建/健康/稳定窗口流程，
 *   成功后当前与上一版本记录互换并清理更早镜像（允许再切回），失败恢复回退前容器；支持重启恢复与重复请求幂等。
 * 所有时长、更新源与 Docker 端点均可用环境变量覆盖（测试用本地模拟服务）：
 *   GATEWAY_DATA_DIR、CONTAINER_NAME、UPDATE_DOCKER_ENDPOINT（或 DOCKER_HOST）、
 *   UPDATE_SOURCE_API_BASE、UPDATE_SOURCE_DOWNLOAD_BASE、UPDATE_SOURCE_REPO、
 *   UPDATE_EXECUTOR_HEARTBEAT_MS、UPDATE_EXECUTOR_POLL_MS、
 *   UPDATE_EXECUTOR_STOP_TIMEOUT_MS、UPDATE_EXECUTOR_STABLE_WINDOW_MS、
 *   UPDATE_EXECUTOR_HEALTH_POLL_MS、UPDATE_EXECUTOR_HEALTH_TIMEOUT_MS、
 *   UPDATE_EXECUTOR_BUILD_TIMEOUT_MS、UPDATE_EXECUTOR_DOWNLOAD_TIMEOUT_MS、
 *   UPDATE_EXECUTOR_CHECK_TIMEOUT_MS、UPDATE_EXECUTOR_CREATE_TIMEOUT_MS、
 *   UPDATE_EXECUTOR_LATE_IMAGE_CLEANUP_MS、UPDATE_EXECUTOR_WORK_DIR、
 *   UPDATE_EXECUTOR_MAX_ARCHIVE_BYTES、UPDATE_EXECUTOR_MAX_UNPACKED_BYTES、UPDATE_APPLY_PENDING_TIMEOUT_MS。
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { compareSemver, normalizeReleaseTag, isValidVersion } = require('./version');
const { extractSourceArchive } = require('./update-archive');
const {
  DEFAULT_API_BASE,
  DEFAULT_DOWNLOAD_BASE,
  DEFAULT_REPO,
  DEFAULT_CONTAINER_NAME,
  IMAGE_REPO,
  MAX_REDIRECTS,
  MAX_RESPONSE_BYTES,
  REQUEST_ID_RE,
  REPO_RE,
  REQUEST_FILENAME,
  EXECUTOR_FILENAME,
  GATEWAY_STATE_FILENAME,
  MAX_EXECUTOR_STATE_BYTES,
  MAX_GATEWAY_STATE_BYTES,
  cleanStaleAtomicTmp,
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_UNPACKED_BYTES,
  DEFAULT_APPLY_PENDING_TIMEOUT_MS,
  readIntEnv,
  sanitizeInstanceId,
  managedImagePrefixFor,
  isManagedImageRef,
  isValidImageId,
  truncateReleaseNotes,
  atomicWriteJson,
  readJsonFileBounded,
  buildOperationRecord,
  emptyExecutorState,
  sanitizeExecutorState,
} = require('./update-shared');

const DEFAULT_DOCKER_ENDPOINT = 'unix:///var/run/docker.sock';
const DEFAULT_HEARTBEAT_MS = 10 * 1000;
const DEFAULT_POLL_MS = 1000;
const DEFAULT_STOP_TIMEOUT_MS = 15 * 1000;
const DEFAULT_STABLE_WINDOW_MS = 30 * 1000;
const DEFAULT_HEALTH_POLL_MS = 1000;
const DEFAULT_HEALTH_TIMEOUT_MS = 60 * 1000;
const DEFAULT_BUILD_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120 * 1000;
const DEFAULT_CHECK_TIMEOUT_MS = 15 * 1000;
const DEFAULT_CREATE_TIMEOUT_MS = 60 * 1000;
const DEFAULT_LATE_IMAGE_CLEANUP_MS = 5 * 60 * 1000;
const MAX_BUILD_RESPONSE_BYTES = 16 * 1024 * 1024;
// 状态文件名契约统一来自 update-shared（EXECUTOR_FILENAME=执行器状态，GATEWAY_STATE_FILENAME=网关状态）
const STATE_FILENAME = EXECUTOR_FILENAME;

/** 正则转义，保证容器名中的 . - 等字符只按字面匹配。 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 本实例备份容器名的严格锚定格式：<容器名>-update-backup-<8位请求hash>-<base36时间戳>。
 * 只接受精确边界，避免 `aiwork-update-backup-x` 或其他实例/更长的容器名前缀被误命中。
 */
function backupContainerNameRegex(containerName) {
  return new RegExp(`^${escapeRegExp(containerName)}-update-backup-[0-9a-f]{8}-[0-9a-z]+$`);
}

class ExecError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ExecError';
    this.code = code;
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(0, ms));
    if (t.unref) t.unref();
  });
}

function isLocalHost(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

/** 更新源只允许 HTTPS；本机回环 HTTP 仅用于离线测试。 */
function assertAllowedSourceUrl(urlStr, label) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch (_) {
    throw new ExecError('invalid_source', `${label}地址配置无效`);
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && isLocalHost(parsed.hostname)) return parsed;
  throw new ExecError('invalid_source', `${label}必须使用 HTTPS`);
}

// ---------------------------------------------------------------------------
// Docker Engine API 客户端（unix socket 或本地 HTTP，不依赖 docker CLI）
// ---------------------------------------------------------------------------

function parseDockerEndpoint(rawEndpoint) {
  const endpoint = String(rawEndpoint || '').trim() || DEFAULT_DOCKER_ENDPOINT;
  if (endpoint.startsWith('unix://')) {
    const socketPath = endpoint.slice('unix://'.length);
    if (!socketPath || !socketPath.startsWith('/')) {
      throw new ExecError('invalid_docker_endpoint', 'Docker Engine 端点配置无效');
    }
    return { socketPath };
  }
  let url;
  try {
    url = new URL(endpoint.startsWith('tcp://') ? `http://${endpoint.slice('tcp://'.length)}` : endpoint);
  } catch (_) {
    throw new ExecError('invalid_docker_endpoint', 'Docker Engine 端点配置无效');
  }
  if (url.protocol !== 'http:') {
    throw new ExecError('invalid_docker_endpoint', 'Docker Engine 端点仅支持 unix:// 或 http://');
  }
  return {
    hostname: url.hostname,
    port: url.port ? Number(url.port) : 80,
    basePath: url.pathname && url.pathname !== '/' ? url.pathname.replace(/\/+$/, '') : '',
  };
}

function createDockerClient(rawEndpoint) {
  const target = parseDockerEndpoint(rawEndpoint);

  function request(method, apiPath, options = {}) {
    const timeoutMs = options.timeoutMs || 30000;
    const maxBytes = options.maxBytes || 4 * 1024 * 1024;
    const headers = { ...(options.headers || {}) };
    let body = null;
    if (options.body != null) {
      body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body), 'utf8');
      headers['Content-Length'] = String(body.length);
    }
    const reqOptions = {
      method,
      path: (target.basePath || '') + apiPath,
      headers,
    };
    if (target.socketPath) {
      reqOptions.socketPath = target.socketPath;
    } else {
      reqOptions.hostname = target.hostname;
      reqOptions.port = target.port;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };
      let timer = setTimeout(() => {
        finish(reject, new ExecError('docker_timeout', `Docker Engine 请求超时（${method} ${apiPath.split('?')[0]}）`));
        try { req.destroy(); } catch (_) {}
      }, timeoutMs);
      if (timer.unref) timer.unref();

      let req;
      try {
        req = http.request(reqOptions, (res) => {
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
              finish(reject, new ExecError('docker_response_too_large', 'Docker Engine 响应超过上限'));
              try { res.destroy(); } catch (_) {}
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', (err) => {
            finish(reject, new ExecError('docker_network_error', `Docker Engine 响应中断（${(err && err.code) || 'error'}）`));
          });
          res.on('end', () => {
            finish(resolve, {
              statusCode: res.statusCode || 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        });
      } catch (err) {
        finish(reject, new ExecError('docker_network_error', `无法连接 Docker Engine（${(err && err.code) || 'error'}）`));
        return;
      }
      req.on('error', (err) => {
        finish(reject, new ExecError('docker_network_error', `无法连接 Docker Engine（${(err && err.code) || 'error'}）`));
      });
      if (body) req.write(body);
      req.end();
    });
  }

  function describeError(res) {
    const text = res.body ? res.body.toString('utf8') : '';
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim().slice(0, 300);
    } catch (_) {}
    return text.trim().slice(0, 300) || `HTTP ${res.statusCode}`;
  }

  async function json(method, apiPath, options = {}) {
    const res = await request(method, apiPath, options);
    if (res.statusCode === 304) return { statusCode: 304, data: null };
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new ExecError('docker_api_error', `Docker Engine 返回 HTTP ${res.statusCode}：${describeError(res)}`);
    }
    if (!res.body.length) return { statusCode: res.statusCode, data: null };
    try {
      return { statusCode: res.statusCode, data: JSON.parse(res.body.toString('utf8')) };
    } catch (_) {
      throw new ExecError('docker_api_error', 'Docker Engine 返回内容不是合法 JSON');
    }
  }

  return { request, json, describeError };
}

// ---------------------------------------------------------------------------
// 纯 JS tar 写入（构建上下文）与安全解析（测试/验证不依赖系统 tar）
// ---------------------------------------------------------------------------

function encodeUstarPath(relPath) {
  if (Buffer.byteLength(relPath, 'utf8') <= 100) return { name: relPath, prefix: '' };
  let idx = relPath.lastIndexOf('/');
  while (idx > 0) {
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
    idx = relPath.lastIndexOf('/', idx - 1);
  }
  throw new ExecError('context_invalid', `构建上下文路径过长：${relPath.slice(0, 80)}`);
}

function tarHeader(relPath, size, type, mode) {
  const { name, prefix } = encodeUstarPath(relPath);
  const header = Buffer.alloc(512, 0);
  const put = (text, offset, max) => {
    const b = Buffer.from(String(text), 'utf8');
    b.copy(header, offset, 0, Math.min(b.length, max));
  };
  const octal = (n, width) => (n.toString(8).padStart(width - 1, '0') + '\0');
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(0, 12), 136, 12);
  header.fill(0x20, 148, 156);
  put(type, 156, 1);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  put('updater', 265, 32);
  put('updater', 297, 32);
  put(prefix, 345, 155);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function collectContextEntries(rootDir) {
  const entries = [];
  const walk = (dir, relBase) => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new ExecError('context_invalid', `构建上下文不能包含符号链接：${rel.slice(0, 80)}`);
      }
      if (st.isDirectory()) {
        entries.push({ rel, type: '5', mode: 0o755 });
        walk(full, rel);
      } else if (st.isFile()) {
        entries.push({ rel, type: '0', mode: (st.mode & 0o111) ? 0o755 : 0o644, full, size: st.size });
      } else {
        throw new ExecError('context_invalid', `构建上下文包含不支持的条目类型：${rel.slice(0, 80)}`);
      }
    }
  };
  walk(rootDir, '');
  return entries;
}

function createBuildContextTar(rootDir) {
  const entries = collectContextEntries(rootDir);
  const parts = [];
  for (const ent of entries) {
    if (ent.type === '5') {
      parts.push(tarHeader(`${ent.rel}/`, 0, '5', ent.mode));
      continue;
    }
    const content = fs.readFileSync(ent.full);
    parts.push(tarHeader(ent.rel, content.length, '0', ent.mode));
    if (content.length) {
      parts.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// 公开仓 Release 元数据与源码包下载（仅 HTTPS，本机回环 HTTP 仅测试）
// ---------------------------------------------------------------------------

function httpGet(initialUrl, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const maxBytes = options.maxBytes || MAX_RESPONSE_BYTES;
  const headers = {
    'User-Agent': options.userAgent || 'aiwork-gateway-updater',
    ...(options.headers || {}),
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let currentReq = null;
    let currentRes = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (currentRes) currentRes.destroy(); } catch (_) {}
      try { if (currentReq) currentReq.destroy(); } catch (_) {}
      fn(value);
    };
    timer = setTimeout(() => {
      finish(reject, new ExecError('source_timeout', `访问更新源超时（${Math.round(timeoutMs / 100) / 10} 秒）`));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const fetchOnce = (urlStr, redirects) => {
      if (settled) return;
      let parsed;
      try {
        parsed = assertAllowedSourceUrl(urlStr, '更新源');
      } catch (err) {
        return finish(reject, err);
      }
      const lib = parsed.protocol === 'https:' ? https : http;
      let attempt;
      try {
        attempt = lib.request(parsed, { method: 'GET', headers }, (res) => {
          if (settled || currentReq !== attempt) {
            try { res.destroy(); } catch (_) {}
            return;
          }
          currentRes = res;
          const status = res.statusCode || 0;
          res.on('error', () => {
            // 重定向后旧连接迟到的 error/aborted 不得误判新响应失败
            if (settled || res !== currentRes) return;
            finish(reject, new ExecError('source_network_error', '读取更新源响应时连接中断'));
          });
          res.on('aborted', () => {
            if (settled || res !== currentRes) return;
            finish(reject, new ExecError('source_network_error', '读取更新源响应时连接中断'));
          });
          if ([301, 302, 303, 307, 308].includes(status)) {
            res.resume();
            const location = res.headers.location;
            if (!location) return finish(reject, new ExecError('source_http_error', `更新源重定向缺少地址（HTTP ${status}）`));
            if (redirects >= MAX_REDIRECTS) return finish(reject, new ExecError('source_http_error', '更新源重定向次数过多'));
            let next;
            try { next = new URL(location, parsed).toString(); } catch (_) {
              return finish(reject, new ExecError('source_http_error', '更新源重定向地址无效'));
            }
            currentRes = null;
            currentReq = null;
            fetchOnce(next, redirects + 1);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            const code = status === 403 || status === 429 ? 'source_rate_limited' : 'source_http_error';
            return finish(reject, new ExecError(code, `更新源返回 HTTP ${status}`));
          }
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            if (settled || currentRes !== res) return;
            total += chunk.length;
            if (total > maxBytes) {
              finish(reject, new ExecError('source_too_large', `更新源响应或源码包超过大小上限（${maxBytes} 字节）`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (settled || currentRes !== res) return;
            finish(resolve, {
              statusCode: status,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        });
      } catch (err) {
        return finish(reject, new ExecError('source_network_error', `无法连接更新源（${(err && err.code) || 'error'}）`));
      }
      currentReq = attempt;
      attempt.on('error', (err) => {
        if (settled || currentReq !== attempt) return;
        finish(reject, new ExecError('source_network_error', `无法连接更新源（${(err && err.code) || 'error'}）`));
      });
      attempt.end();
    };
    fetchOnce(initialUrl, 0);
  });
}

// ---------------------------------------------------------------------------
// 容器配置保留与版本识别
// ---------------------------------------------------------------------------

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function buildCreatePayload(oldInspect, imageRef, version = null) {
  const cfg = (oldInspect && oldInspect.Config) || {};
  const hc = (oldInspect && oldInspect.HostConfig) || {};
  const labels = cloneJson(cfg.Labels) || {};
  if (isValidVersion(version)) labels['org.opencontainers.image.version'] = version;
  const payload = {
    Image: imageRef,
    Hostname: cfg.Hostname,
    Domainname: cfg.Domainname,
    Env: cloneJson(cfg.Env),
    Cmd: cloneJson(cfg.Cmd),
    Entrypoint: cloneJson(cfg.Entrypoint),
    WorkingDir: cfg.WorkingDir,
    User: cfg.User,
    Labels: labels,
    ExposedPorts: cloneJson(cfg.ExposedPorts),
    Volumes: cloneJson(cfg.Volumes),
    StopSignal: cfg.StopSignal,
    StopTimeout: cfg.StopTimeout,
    Healthcheck: cloneJson(cfg.Healthcheck),
    HostConfig: {
      Binds: cloneJson(hc.Binds),
      Mounts: cloneJson(hc.Mounts),
      PortBindings: cloneJson(hc.PortBindings),
      RestartPolicy: cloneJson(hc.RestartPolicy),
      NetworkMode: hc.NetworkMode,
      AutoRemove: hc.AutoRemove,
      Privileged: hc.Privileged,
      ReadonlyRootfs: hc.ReadonlyRootfs,
      CapAdd: cloneJson(hc.CapAdd),
      CapDrop: cloneJson(hc.CapDrop),
      ExtraHosts: cloneJson(hc.ExtraHosts),
      Devices: cloneJson(hc.Devices),
      LogConfig: cloneJson(hc.LogConfig),
      SecurityOpt: cloneJson(hc.SecurityOpt),
      Tmpfs: cloneJson(hc.Tmpfs),
      Ulimits: cloneJson(hc.Ulimits),
      // 其余按原样保留的自定义运行配置：升级后不得静默丢失
      Dns: cloneJson(hc.Dns),
      DnsOptions: cloneJson(hc.DnsOptions),
      DnsSearch: cloneJson(hc.DnsSearch),
      GroupAdd: cloneJson(hc.GroupAdd),
      IpcMode: hc.IpcMode,
      PidMode: hc.PidMode,
      UTSMode: hc.UTSMode,
      UsernsMode: hc.UsernsMode,
      ShmSize: hc.ShmSize,
      Sysctls: cloneJson(hc.Sysctls),
      Runtime: hc.Runtime,
    },
  };
  const networks = oldInspect && oldInspect.NetworkSettings && oldInspect.NetworkSettings.Networks;
  if (networks && typeof networks === 'object' && !Array.isArray(networks)) {
    const endpoints = {};
    for (const [netName, net] of Object.entries(networks)) {
      if (!netName) continue;
      const ep = {};
      if (net && Array.isArray(net.Aliases) && net.Aliases.length) ep.Aliases = cloneJson(net.Aliases);
      if (net && net.IPAMConfig && typeof net.IPAMConfig === 'object') ep.IPAMConfig = cloneJson(net.IPAMConfig);
      endpoints[netName] = ep;
    }
    if (Object.keys(endpoints).length) payload.NetworkingConfig = { EndpointsConfig: endpoints };
  }
  // 去掉值为 undefined 的键，保持请求体干净
  const clean = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    for (const key of Object.keys(obj)) {
      if (obj[key] === undefined) delete obj[key];
      else if (obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key])) clean(obj[key]);
    }
    return obj;
  };
  return clean(payload);
}

// ---------------------------------------------------------------------------
// UpdateExecutor
// ---------------------------------------------------------------------------

class UpdateExecutor {
  constructor(options = {}) {
    this.dataDir = options.dataDir || process.env.GATEWAY_DATA_DIR || process.env.DATA_DIR || '/data';
    this.containerName = String(options.containerName || process.env.CONTAINER_NAME || DEFAULT_CONTAINER_NAME).trim()
      || DEFAULT_CONTAINER_NAME;
    this.statePath = path.join(this.dataDir, STATE_FILENAME);
    this.requestPath = path.join(this.dataDir, REQUEST_FILENAME);
    this.gatewayStatePath = path.join(this.dataDir, GATEWAY_STATE_FILENAME);
    // 解包与构建上下文绝不放在与网关共享的可写数据卷：网关被攻陷时可在 context 中投毒 Dockerfile。
    // 默认使用执行器私有临时目录（按数据目录 + 容器名隔离），可用 UPDATE_EXECUTOR_WORK_DIR 覆盖（测试用）。
    const workHash = crypto.createHash('sha256').update(`${this.dataDir}\0${this.containerName}`).digest('hex').slice(0, 12);
    this.workRoot = String(options.workRoot || process.env.UPDATE_EXECUTOR_WORK_DIR || '').trim()
      || path.join(os.tmpdir(), `aiwork-updater-${workHash}`);
    this.endpoint = options.dockerEndpoint || process.env.UPDATE_DOCKER_ENDPOINT || process.env.DOCKER_HOST || DEFAULT_DOCKER_ENDPOINT;
    this.apiBase = String(options.apiBase || process.env.UPDATE_SOURCE_API_BASE || DEFAULT_API_BASE).trim();
    this.downloadBase = String(options.downloadBase || process.env.UPDATE_SOURCE_DOWNLOAD_BASE || DEFAULT_DOWNLOAD_BASE).trim();
    this.repo = String(options.repo || process.env.UPDATE_SOURCE_REPO || DEFAULT_REPO).trim();
    this.heartbeatMs = options.heartbeatMs != null ? options.heartbeatMs : readIntEnv('UPDATE_EXECUTOR_HEARTBEAT_MS', DEFAULT_HEARTBEAT_MS);
    this.pollMs = options.pollMs != null ? options.pollMs : readIntEnv('UPDATE_EXECUTOR_POLL_MS', DEFAULT_POLL_MS);
    this.stopTimeoutMs = options.stopTimeoutMs != null ? options.stopTimeoutMs : readIntEnv('UPDATE_EXECUTOR_STOP_TIMEOUT_MS', DEFAULT_STOP_TIMEOUT_MS);
    this.stableWindowMs = options.stableWindowMs != null ? options.stableWindowMs : readIntEnv('UPDATE_EXECUTOR_STABLE_WINDOW_MS', DEFAULT_STABLE_WINDOW_MS, { allowZero: true });
    this.healthPollMs = options.healthPollMs != null ? options.healthPollMs : readIntEnv('UPDATE_EXECUTOR_HEALTH_POLL_MS', DEFAULT_HEALTH_POLL_MS);
    this.healthTimeoutMs = options.healthTimeoutMs != null ? options.healthTimeoutMs : readIntEnv('UPDATE_EXECUTOR_HEALTH_TIMEOUT_MS', DEFAULT_HEALTH_TIMEOUT_MS);
    this.buildTimeoutMs = options.buildTimeoutMs != null ? options.buildTimeoutMs : readIntEnv('UPDATE_EXECUTOR_BUILD_TIMEOUT_MS', DEFAULT_BUILD_TIMEOUT_MS);
    this.downloadTimeoutMs = options.downloadTimeoutMs != null ? options.downloadTimeoutMs : readIntEnv('UPDATE_EXECUTOR_DOWNLOAD_TIMEOUT_MS', DEFAULT_DOWNLOAD_TIMEOUT_MS);
    this.checkTimeoutMs = options.checkTimeoutMs != null ? options.checkTimeoutMs : readIntEnv('UPDATE_EXECUTOR_CHECK_TIMEOUT_MS', DEFAULT_CHECK_TIMEOUT_MS);
    this.maxArchiveBytes = options.maxArchiveBytes != null ? options.maxArchiveBytes : readIntEnv('UPDATE_EXECUTOR_MAX_ARCHIVE_BYTES', DEFAULT_MAX_ARCHIVE_BYTES);
    this.maxUnpackedBytes = options.maxUnpackedBytes != null ? options.maxUnpackedBytes : readIntEnv('UPDATE_EXECUTOR_MAX_UNPACKED_BYTES', DEFAULT_MAX_UNPACKED_BYTES);
    this.log = typeof options.log === 'function' ? options.log : (...args) => console.log('[updater]', ...args);

    this.createTimeoutMs = options.createTimeoutMs != null
      ? options.createTimeoutMs
      : readIntEnv('UPDATE_EXECUTOR_CREATE_TIMEOUT_MS', DEFAULT_CREATE_TIMEOUT_MS);
    this.applyPendingTimeoutMs = options.applyPendingTimeoutMs != null
      ? options.applyPendingTimeoutMs
      : readIntEnv('UPDATE_APPLY_PENDING_TIMEOUT_MS', DEFAULT_APPLY_PENDING_TIMEOUT_MS, { allowZero: true });
    const defaultLateCleanupMs = Math.max(DEFAULT_LATE_IMAGE_CLEANUP_MS, this.buildTimeoutMs + 60 * 1000);
    this.lateImageCleanupGraceMs = options.lateImageCleanupGraceMs != null
      ? options.lateImageCleanupGraceMs
      : readIntEnv('UPDATE_EXECUTOR_LATE_IMAGE_CLEANUP_MS', defaultLateCleanupMs);
    this.instanceId = sanitizeInstanceId(this.containerName);
    this.managedImagePrefix = managedImagePrefixFor(this.containerName);
    this.backupNameRe = backupContainerNameRegex(this.containerName);
    this.docker = createDockerClient(this.endpoint);
    this.state = emptyExecutorState();
    this.busy = false;
    this._started = false;
    this._heartbeatTimer = null;
    this._pollTimer = null;
    this._stopped = false;
    this._startupStartedAtMs = null;
    this._startupRequestSnapshot = null;
    this._imageCleanupTimer = null;
    this._imageCleanupPassBusy = false;
    this._imageCleanupDeleteFailures = 0;
  }

  _log(...args) {
    try { this.log(...args); } catch (_) {}
  }

  _loadState() {
    // 状态文件损坏或缺失：按初始状态继续启动，稍后由启动恢复检查容器现场
    cleanStaleAtomicTmp(this.statePath);
    const raw = readJsonFileBounded(this.statePath, MAX_EXECUTOR_STATE_BYTES);
    this.state = raw == null ? emptyExecutorState() : sanitizeExecutorState(raw);
  }

  _persist() {
    this.state.schemaVersion = 1;
    this.state.pid = process.pid;
    this.state.containerName = this.containerName;
    atomicWriteJson(this.statePath, this.state);
  }

  _touchHeartbeat() {
    this.state.heartbeatAt = new Date().toISOString();
    this._persist();
  }

  _cleanWorkRoot() {
    try {
      // 拒绝符号链接：多用户宿主机上 tmp 目录可能被预建软链，清扫会把链接目标内容删掉
      let workSt = null;
      try { workSt = fs.lstatSync(this.workRoot); } catch (_) {}
      if (workSt && workSt.isSymbolicLink()) {
        try { fs.rmSync(this.workRoot, { force: true }); } catch (_) {}
        workSt = null;
        this._log('removed symlinked update work root:', this.workRoot);
      }
      if (!workSt) {
        fs.mkdirSync(this.workRoot, { recursive: true, mode: 0o700 });
      }
      try { fs.chmodSync(this.workRoot, 0o700); } catch (_) {}
      for (const name of fs.readdirSync(this.workRoot)) {
        try { fs.rmSync(path.join(this.workRoot, name), { recursive: true, force: true }); } catch (_) {}
      }
    } catch (_) {}
  }

  _isManagedImageRef(ref) {
    return isManagedImageRef(ref, this.containerName);
  }

  /** 是否为本实例精确格式的备份容器名（清理/恢复/回退校验统一复用）。 */
  _isOwnBackupName(name) {
    return typeof name === 'string' && name !== this.containerName && this.backupNameRe.test(name);
  }

  /**
   * 校验镜像属于本实例受管镜像：标签带本实例受管前缀，或镜像标签显式标注本实例标识。
   * 禁止把任意本地镜像（其他实例、手动镜像）当作回退来源。
   */
  _isManagedImageInfo(imageInfo) {
    if (!imageInfo || typeof imageInfo !== 'object') return false;
    const tags = Array.isArray(imageInfo.RepoTags) ? imageInfo.RepoTags : [];
    if (tags.some((tag) => this._isManagedImageRef(tag))) return true;
    const labelSets = [];
    if (imageInfo.Config && imageInfo.Config.Labels && typeof imageInfo.Config.Labels === 'object') {
      labelSets.push(imageInfo.Config.Labels);
    }
    if (imageInfo.Labels && typeof imageInfo.Labels === 'object') labelSets.push(imageInfo.Labels);
    for (const labels of labelSets) {
      for (const [key, value] of Object.entries(labels)) {
        if (typeof value !== 'string') continue;
        if (value !== this.instanceId) continue;
        if (/update.*instance|instance.*update/i.test(key)) return true;
      }
    }
    return false;
  }

  /**
   * 确保上一版本容器镜像被纳管：原容器 Config.Image 可能是可变 tag（如 aiwork-gateway:latest），
   * 不能作为回退依据。优先复用已属于本实例的受管 tag，否则按不可变镜像 ID 追加一个本实例受管 tag；
   * 纳管失败时返回 tag=null（回退不可用），但仍记录不可变镜像 ID。
   */
  async _ensureManagedPreviousImage(oldImageRef, oldImageId, previousVersion, reqHash) {
    const imageId = isValidImageId(oldImageId) ? oldImageId.trim() : null;
    if (!imageId) return { tag: null, id: null };
    if (this._isManagedImageRef(oldImageRef)) return { tag: oldImageRef, id: imageId };
    try {
      const res = await this.docker.json('GET', `/images/${encodeURIComponent(imageId)}/json`, { timeoutMs: 30000 });
      const info = res && res.data;
      if (info && this._isManagedImageInfo(info)) {
        const tags = Array.isArray(info.RepoTags) ? info.RepoTags : [];
        const existing = tags.find((tag) => this._isManagedImageRef(tag));
        if (existing) return { tag: existing, id: imageId };
      }
    } catch (_) {}
    const versionPart = isValidVersion(previousVersion) ? `v${previousVersion}` : 'prev';
    const tagName = `update-${this.instanceId}-${versionPart}-${reqHash}-base`.slice(0, 120);
    try {
      const res = await this.docker.request(
        'POST',
        `/images/${encodeURIComponent(imageId)}/tag?repo=${encodeURIComponent(IMAGE_REPO)}&tag=${encodeURIComponent(tagName)}`,
        { timeoutMs: 30000 },
      );
      if ([200, 201, 204].includes(res.statusCode)) {
        return { tag: `${IMAGE_REPO}:${tagName}`, id: imageId };
      }
      this._log('adopt previous image tag failed:', `HTTP ${res.statusCode}`);
    } catch (err) {
      this._log('adopt previous image tag failed:', (err && err.code) || 'error');
    }
    return { tag: null, id: imageId };
  }

  start() {
    if (this._started) return;
    this._started = true;
    this._stopped = false;
    this._loadState();
    this._cleanWorkRoot();
    // 启动时记录启动时刻与请求文件快照：重启恢复只清理启动前遗留的旧请求，
    // 不误删启动后网关新写入的请求文件。
    this._startupStartedAtMs = Date.now();
    this._startupRequestSnapshot = this._readRequestSnapshot();
    try {
      this._touchHeartbeat();
    } catch (err) {
      this._log('heartbeat write failed:', (err && err.code) || 'error');
    }
    this._heartbeatTimer = setInterval(() => {
      if (this._stopped) return;
      try { this._touchHeartbeat(); } catch (err) {
        this._log('heartbeat write failed:', (err && err.code) || 'error');
      }
    }, this.heartbeatMs);
    this._pollTimer = setInterval(() => { this._tick(); }, this.pollMs);
    // 上次失败应用留下的待清理镜像标记（构建超时/断连稍后才打标）：启动后继续补删。
    if (this.state.pendingImageCleanup.length) this._scheduleImageCleanup(1000);
    // 启动时先检查上次未完成操作/遗留备份容器并恢复旧服务，再处理待处理请求
    this.busy = true;
    this._recoverOnStartup()
      .catch((err) => {
        this._log('startup recovery unexpected error:', (err && err.code) || 'error');
      })
      .finally(() => {
        this.busy = false;
        this._tick();
      });
  }

  _recoveryRequestId() {
    return `recovery-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  }

  /**
   * 启动恢复操作的基础记录：优先保留上一操作状态（即使上次已 failed，仍保住原 action 与目标版本），
   * 其次从请求文件上下文补全；两者都缺失时才按未知 apply 处理。
   */
  _recoveryOperationBase(prevOp, nowIso) {
    const request = this._readRequest();
    const prev = prevOp && typeof prevOp === 'object' ? prevOp : null;
    const reqAction = request && (request.action === 'rollback' || request.action === 'apply')
      ? request.action
      : null;
    const reqVersion = request && isValidVersion(request.targetVersion) ? request.targetVersion : null;
    const base = prev
      ? { ...prev }
      : buildOperationRecord({
        id: this._recoveryRequestId(),
        action: reqAction || 'apply',
        targetVersion: reqVersion,
        startedAt: nowIso,
      });
    if (!isValidVersion(base.targetVersion) && reqVersion) base.targetVersion = reqVersion;
    base.status = 'failed';
    base.phase = 'interrupted';
    base.finishedAt = nowIso;
    base.rolledBack = false;
    base.backupContainer = null;
    return base;
  }

  /** 列出遗留的备份容器（仅严格匹配本实例备份名格式，按创建时间倒序；异常向上抛出由调用方降级）。 */
  async _listBackupContainers() {
    const res = await this.docker.json('GET', '/containers/json?all=1', { timeoutMs: 15000 });
    const list = Array.isArray(res.data) ? res.data : [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const names = Array.isArray(item.Names) ? item.Names : [];
      for (const rawName of names) {
        if (typeof rawName !== 'string') continue;
        const name = rawName.replace(/^\//, '');
        if (this._isOwnBackupName(name)) {
          out.push({ name, created: typeof item.Created === 'number' ? item.Created : 0 });
          break;
        }
      }
    }
    out.sort((a, b) => (b.created - a.created) || (a.name < b.name ? 1 : -1));
    return out;
  }

  /** 写入启动恢复结果：记录操作状态、标记已处理、清理启动前遗留请求并持久化。 */
  _finishStartupRecovery(op, discardId = null) {
    op.message = String(op.message || '').slice(0, 500);
    this._markHandled(op.id);
    this.state.operation = op;
    this._discardStartupRequest(discardId);
    try {
      this._persist();
    } catch (err) {
      this._log('recovery state persist failed:', (err && err.code) || 'error');
    }
  }

  /** 仅从容器 inspect 信息识别版本（不参考当前状态记录），用于恢复旧容器后校正版本记录。 */
  _containerVersionFromInspect(inspect) {
    const cfg = (inspect && inspect.Config) || {};
    const imageRef = String((cfg && cfg.Image) || (inspect && inspect.Image) || '');
    // 受管镜像标签直接编码版本，优先于可能从旧容器继承的标签/环境变量。
    if (imageRef.startsWith(this.managedImagePrefix)) {
      const rest = imageRef.slice(this.managedImagePrefix.length);
      const own = /^v?(\d+\.\d+\.\d+)-/.exec(rest);
      if (own && isValidVersion(own[1])) return own[1];
    }
    const labelVersion = cfg.Labels && typeof cfg.Labels['org.opencontainers.image.version'] === 'string'
      ? cfg.Labels['org.opencontainers.image.version'].trim().replace(/^v/, '') : '';
    if (isValidVersion(labelVersion)) return labelVersion;
    if (Array.isArray(cfg.Env)) {
      for (const env of cfg.Env) {
        if (typeof env !== 'string') continue;
        // 只认 AIWORK_VERSION：GATEWAY_VERSION 在 version.js 里是"上报版本覆盖"（可偏离实际运行版本），
        // 不能当作容器实际版本的识别来源，否则覆盖值会污染 previousVersion/回退目标。
        const m = /^AIWORK_VERSION=v?(\d+\.\d+\.\d+)$/.exec(env.trim());
        if (m && isValidVersion(m[1])) return m[1];
      }
    }
    const m = /:update-.+?-v?(\d+\.\d+\.\d+)-/.exec(imageRef);
    if (m && isValidVersion(m[1])) return m[1];
    return null;
  }

  /**
   * 恢复旧容器后把版本/镜像记录回滚到实际被恢复的版本：
   *   - 恢复版本等于记录的上一版本时交换当前/上一版本与镜像（回到更新前状态）；
   *   - 等于当前版本时保持记录，仅清掉不匹配的「本次更新」说明；
   *   - 两者都不匹配或无法识别版本时按保守策略清空版本与回退记录，绝不继续显示已更新。
   */
  _reconcileStateAfterRestore(restoredInspect) {
    const state = this.state;
    const restoredVersion = this._containerVersionFromInspect(restoredInspect);
    const restoredImageRef = restoredInspect && restoredInspect.Config && typeof restoredInspect.Config.Image === 'string'
      ? restoredInspect.Config.Image : null;
    const restoredImageId = restoredInspect && typeof restoredInspect.Image === 'string' && isValidImageId(restoredInspect.Image)
      ? restoredInspect.Image.trim() : null;
    if (!restoredVersion) {
      state.currentVersion = null;
      state.currentImage = restoredImageRef || null;
      state.currentImageId = restoredImageId;
      state.previousVersion = null;
      state.previousImage = null;
      state.previousImageId = null;
      state.whatsNew = null;
      return;
    }
    const curVersion = state.currentVersion;
    const curImage = state.currentImage;
    const curImageId = state.currentImageId;
    if (restoredVersion === curVersion) {
      if (state.whatsNew && state.whatsNew.version !== restoredVersion) state.whatsNew = null;
      return;
    }
    if (restoredVersion === state.previousVersion) {
      state.currentVersion = restoredVersion;
      state.currentImage = state.previousImage || restoredImageRef || null;
      state.currentImageId = restoredImageId || state.previousImageId || null;
      state.previousVersion = (curVersion && curVersion !== restoredVersion) ? curVersion : null;
      state.previousImage = state.previousVersion ? (curImage || null) : null;
      state.previousImageId = state.previousVersion ? (curImageId || null) : null;
      state.whatsNew = null;
      return;
    }
    state.currentVersion = restoredVersion;
    state.currentImage = restoredImageRef || null;
    state.currentImageId = restoredImageId;
    state.previousVersion = null;
    state.previousImage = null;
    state.previousImageId = null;
    state.whatsNew = null;
  }

  /** 恢复旧容器成功后读取其实际版本并校正状态；读取失败按无法识别版本保守清空。 */
  async _refreshStateAfterRestore() {
    try {
      const inspect = await this._inspectContainer(this.containerName);
      this._reconcileStateAfterRestore(inspect);
    } catch (err) {
      this.state.currentVersion = null;
      this.state.currentImage = null;
      this.state.currentImageId = null;
      this.state.previousVersion = null;
      this.state.previousImage = null;
      this.state.previousImageId = null;
      this.state.whatsNew = null;
      this._log('read restored container version failed:', (err && err.code) || 'error');
    }
  }

  /**
   * 执行器重启恢复：
   *   - 先判断 Docker 是否可达与主容器状态（存在/缺失/未知），未知时不清理任何备份；
   *   - 主容器存在时才清理本实例陈旧备份；若记录了本实例备份则按原流程回滚失败新容器；
   *   - 主容器缺失时只用严格匹配本实例格式的最新可用备份恢复（优先记录匹配的备份），绝不删除备份；
   *   - 恢复旧容器后校正版本/镜像记录（不再显示失败的新版本）；无备份时明确记录人工处理信息；
   *   - Docker 不可达时不崩溃、不丢弃已记录的 backupContainer，保留供下次恢复。
   */
  async _recoverOnStartup() {
    const hadRunning = !!(this.state.operation && this.state.operation.status === 'running');
    const now = new Date().toISOString();
    const prevOp = this.state.operation;
    // 备份归属校验：只信任上次操作在 rename 前持久化记录下来的 backupContainer，且必须符合本实例严格备份名格式
    // （排除历史上可能被误写成主容器名的情况）；其他备份只清理，绝不用于回滚当前进行中的操作。
    const rawRecordedBackup = prevOp && typeof prevOp.backupContainer === 'string' && prevOp.backupContainer.trim()
      ? prevOp.backupContainer.trim()
      : null;
    const recordedBackup = rawRecordedBackup && this._isOwnBackupName(rawRecordedBackup)
      ? rawRecordedBackup
      : null;
    const completedOutcome = !!prevOp && (prevOp.status === 'succeeded'
      || (prevOp.status === 'failed' && prevOp.rolledBack === true));
    const unrecovered = !hadRunning && !!prevOp && prevOp.status === 'failed'
      && prevOp.rolledBack !== true && !!recordedBackup;

    let backups = [];
    let dockerReachable = true;
    try {
      backups = await this._listBackupContainers();
    } catch (err) {
      dockerReachable = false;
      this._log('startup container check failed:', (err && (err.code || err.message)) || 'error');
    }
    let presence = { known: false, exists: false };
    if (dockerReachable) {
      presence = await this._containerPresence(this.containerName);
      if (!presence.known) dockerReachable = false;
    }
    const ownedBackup = recordedBackup ? (backups.find((b) => b.name === recordedBackup) || null) : null;
    const staleBackups = backups.filter((b) => !ownedBackup || b.name !== ownedBackup.name);

    // 已成功/已自动回滚的操作若还遗留备份容器（例如上次删除备份失败），主容器存在时只清理过期备份；
    // 主容器缺失时必须按本实例匹配的最新遗留备份恢复服务并如实记录失败，不能删掉最后备份后静默保留成功状态。
    if (completedOutcome) {
      if (!dockerReachable || !presence.known) return;
      if (presence.exists) {
        for (const stale of backups) {
          await this._deleteContainerQuietly(stale.name);
        }
        return;
      }

      const op = this._recoveryOperationBase(prevOp, now);
      const opLabel = op.action === 'rollback' ? '回退' : '更新';
      const outcomeDesc = prevOp.status === 'succeeded'
        ? `上次${opLabel}成功`
        : `上次${opLabel}失败并已自动回滚`;
      const prefix = `检测到${outcomeDesc}后主容器 ${this.containerName} 缺失`;
      const candidate = backups.length ? backups[0] : null;
      if (candidate) {
        const restore = await this._restoreOldContainer({
          containerName: this.containerName,
          backupName: candidate.name,
        });
        let confirmed = restore.ok === true;
        let detail = restore.message;
        if (restore.ok) {
          // 恢复旧容器后先把版本/镜像记录回滚到被恢复版本，避免状态继续显示失败的新版本；
          // 改名并启动后再确认旧容器确实处于运行状态，避免只凭启动响应误报已恢复
          await this._refreshStateAfterRestore();
          const ensure = await this._ensureOldContainerRunning(this.containerName);
          confirmed = ensure.ok === true;
          if (!ensure.ok) detail = `${restore.message}；${ensure.message}`;
        }
        const ref = restore.backupLocation && restore.backupLocation !== candidate.name
          ? `${candidate.name}（现名 ${restore.backupLocation}）`
          : candidate.name;
        if (confirmed) {
          op.message = `${prefix}；已使用遗留备份 ${candidate.name} 恢复旧容器并确认运行`;
          op.rolledBack = true;
          op.backupContainer = candidate.name;
        } else {
          op.message = `${prefix}；使用遗留备份恢复旧容器失败：${detail || '未知原因'}（备份容器 ${ref}）`;
          op.rolledBack = false;
          op.backupContainer = candidate.name;
        }
      } else {
        op.message = `${prefix}，且未找到可用遗留备份，请人工检查并恢复服务`;
        op.rolledBack = false;
        op.backupContainer = null;
      }
      this._finishStartupRecovery(op, null);
      this._log('startup recovered completed outcome with missing main container:',
        candidate ? candidate.name.slice(0, 80) : '-', 'ok=', op.rolledBack);
      return;
    }

    // Docker 不可达或主容器状态未知：不做任何容器清理；保留已记录的备份名供下次启动恢复。
    if (!dockerReachable || !presence.known) {
      if (!hadRunning && !unrecovered) return;
      const op = this._recoveryOperationBase(prevOp, now);
      const interruptedRollback = op.action === 'rollback';
      const fallbackRestoreLabel = interruptedRollback ? '上次恢复回退前容器失败' : '上次恢复旧容器失败';
      if (hadRunning) {
        op.message = interruptedRollback
          ? '上次回退操作被中断，且无法连接 Docker Engine 检查容器状态，请人工确认回退前服务'
          : '上次更新操作被中断，且无法连接 Docker Engine 检查容器状态，请人工确认旧服务';
      } else {
        op.message = `${prevOp.message || fallbackRestoreLabel}；执行器重启时无法连接 Docker Engine 检查容器状态`;
      }
      op.rolledBack = false;
      op.backupContainer = recordedBackup;
      this._finishStartupRecovery(op, op.id);
      this._log('startup recovered interrupted operation:', op.id, 'rolledBack=', op.rolledBack);
      return;
    }

    // 主容器存在：此时才允许清理本实例陈旧备份（非当前记录备份）
    if (presence.exists) {
      if (ownedBackup) {
        for (const stale of staleBackups) {
          await this._deleteContainerQuietly(stale.name);
        }
        const restore = await this._restoreOldContainer({
          containerName: this.containerName,
          backupName: ownedBackup.name,
        });
        const op = this._recoveryOperationBase(prevOp, now);
        const recoveringRollback = op.action === 'rollback';
        const prefix = hadRunning
          ? (recoveringRollback ? '上次回退操作被中断' : '上次更新操作被中断')
          : (recoveringRollback ? '检测到上次回退遗留的备份容器' : '检测到上次更新遗留的备份容器');
        const ref = restore.backupLocation && restore.backupLocation !== ownedBackup.name
          ? `${ownedBackup.name}（现名 ${restore.backupLocation}）`
          : ownedBackup.name;
        op.message = restore.ok
          ? `${prefix}；${recoveringRollback ? '已恢复回退前容器' : '已自动回滚并恢复旧容器'}（备份 ${ownedBackup.name}）`
          : `${prefix}；${recoveringRollback ? '恢复回退前容器失败' : '恢复旧容器失败'}：${restore.message}（备份容器 ${ref}）`;
        op.rolledBack = restore.ok === true;
        op.backupContainer = ownedBackup.name;
        this._finishStartupRecovery(op, hadRunning ? op.id : null);
        this._log('startup recovered backup container:', ownedBackup.name.slice(0, 80), 'ok=', restore.ok);
        return;
      }

      // 主容器存在且没有归属当前记录的备份：清理过期/不归属的备份容器
      for (const stale of staleBackups) {
        await this._deleteContainerQuietly(stale.name);
      }

      if (hadRunning || unrecovered) {
        const op = this._recoveryOperationBase(prevOp, now);
        const interruptedRollback = op.action === 'rollback';
        const fallbackRestoreLabel = interruptedRollback ? '上次恢复回退前容器失败' : '上次恢复旧容器失败';
        const backupRef = unrecovered ? recordedBackup : null;
        const ensure = await this._ensureOldContainerRunning(this.containerName);
        if (ensure.ok) {
          const restarted = ensure.restarted === true;
          if (unrecovered) {
            op.message = interruptedRollback
              ? `上次恢复回退前容器失败；执行器重启后已恢复回退前容器运行（备份 ${backupRef}）`
              : `上次恢复旧容器失败；执行器重启后已自动回滚并恢复旧容器运行（备份 ${backupRef}）`;
            op.rolledBack = true;
            op.backupContainer = backupRef;
          } else {
            if (interruptedRollback) {
              op.message = restarted
                ? '上次回退操作被中断；已重新启动回退前容器'
                : '上次回退操作被中断，回退前容器仍在运行，可重试回退';
            } else {
              op.message = restarted
                ? '上次更新操作被中断；已自动回滚并重新启动旧容器'
                : '上次更新操作被中断，旧容器仍在运行，可重试更新';
            }
            op.rolledBack = restarted;
            op.backupContainer = backupRef;
          }
        } else if (ensure.missing) {
          op.message = hadRunning
            ? (interruptedRollback
              ? `上次回退操作被中断；未找到网关容器 ${this.containerName} 及遗留备份容器，请人工检查`
              : `上次更新操作被中断；未找到网关容器 ${this.containerName} 及遗留备份容器，请人工检查`)
            : `${prevOp.message || fallbackRestoreLabel}；执行器重启后仍未找到旧容器 ${this.containerName}`;
          op.rolledBack = false;
          op.backupContainer = backupRef;
        } else {
          op.message = hadRunning
            ? (interruptedRollback
              ? `上次回退操作被中断；恢复回退前容器失败：${ensure.message}（容器 ${this.containerName}）`
              : `上次更新操作被中断；恢复旧容器失败：${ensure.message}（容器 ${this.containerName}）`)
            : `${prevOp.message || fallbackRestoreLabel}；执行器重启后恢复旧容器仍失败：${ensure.message}（备份 ${backupRef}）`;
          op.rolledBack = false;
          op.backupContainer = backupRef;
        }
        this._finishStartupRecovery(op, op.id);
        this._log('startup recovered interrupted operation:', op.id, 'rolledBack=', op.rolledBack);
        return;
      }

      // 状态缺失/损坏且主容器存在：清理了归属不明的遗留备份后记录可读原因，不用于回滚
      if (staleBackups.length > 0) {
        const op = this._recoveryOperationBase(prevOp, now);
        op.message = '检测到归属不明的遗留备份容器，已清理但不用于回滚；如需恢复请人工确认服务状态';
        op.rolledBack = false;
        op.backupContainer = null;
        this._finishStartupRecovery(op, null);
        this._log('startup cleaned unmatched backup containers:', staleBackups.length);
      }
      return;
    }

    // 主容器缺失：只能使用本实例严格格式匹配的最新可用备份恢复（优先当前记录匹配的备份），绝不删除任何备份
    const candidate = ownedBackup || (backups.length ? backups[0] : null);
    const op = this._recoveryOperationBase(prevOp, now);
    const recoveringRollback = op.action === 'rollback';
    const fallbackRestoreLabel = recoveringRollback ? '上次恢复回退前容器失败' : '上次恢复旧容器失败';
    if (candidate) {
      const restore = await this._restoreOldContainer({
        containerName: this.containerName,
        backupName: candidate.name,
      });
      const ref = restore.backupLocation && restore.backupLocation !== candidate.name
        ? `${candidate.name}（现名 ${restore.backupLocation}）`
        : candidate.name;
      if (ownedBackup) {
        const prefix = hadRunning
          ? (recoveringRollback ? '上次回退操作被中断' : '上次更新操作被中断')
          : (recoveringRollback ? '检测到上次回退遗留的备份容器' : '检测到上次更新遗留的备份容器');
        op.message = restore.ok
          ? `${prefix}；${recoveringRollback ? '已恢复回退前容器' : '已自动回滚并恢复旧容器'}（备份 ${candidate.name}）`
          : `${prefix}；${recoveringRollback ? '恢复回退前容器失败' : '恢复旧容器失败'}：${restore.message}（备份容器 ${ref}）`;
      } else {
        const prefix = `检测到主容器 ${this.containerName} 缺失且存在本实例遗留备份容器`;
        op.message = restore.ok
          ? `${prefix}；已使用遗留备份恢复旧容器（备份 ${candidate.name}）`
          : `${prefix}；使用遗留备份恢复旧容器失败：${restore.message}（备份容器 ${ref}）`;
      }
      op.rolledBack = restore.ok === true;
      op.backupContainer = candidate.name;
    } else {
      if (hadRunning) {
        op.message = recoveringRollback
          ? `上次回退操作被中断；未找到网关容器 ${this.containerName} 及遗留备份容器，请人工检查`
          : `上次更新操作被中断；未找到网关容器 ${this.containerName} 及遗留备份容器，请人工检查`;
      } else if (unrecovered) {
        op.message = `${prevOp.message || fallbackRestoreLabel}；执行器重启后仍未找到旧容器 ${this.containerName} 及遗留备份容器，请人工检查`;
      } else {
        op.message = `检测到网关容器 ${this.containerName} 缺失且未找到本实例遗留备份容器，请人工检查并恢复服务`;
      }
      op.rolledBack = false;
      op.backupContainer = null;
    }
    this._finishStartupRecovery(op, hadRunning || unrecovered ? op.id : null);
    this._log('startup recovered missing main container:', op.id, 'rolledBack=', op.rolledBack);
  }
  async _deleteContainerQuietly(name) {
    try {
      const res = await this.docker.request('DELETE', `/containers/${encodeURIComponent(name)}?force=1`, { timeoutMs: 30000 });
      if ([200, 204, 404].includes(res.statusCode)) return true;
      this._log('remove stale backup container failed:', `HTTP ${res.statusCode}`);
      return false;
    } catch (err) {
      this._log('remove stale backup container failed:', (err && err.code) || 'error');
      return false;
    }
  }

  /** 查询容器是否存在：unknown 表示 Docker 异常（非 404），调用方不得据此做破坏性决策。 */
  async _containerPresence(name) {
    try {
      const res = await this.docker.json('GET', `/containers/${encodeURIComponent(name)}/json`, { timeoutMs: 15000 });
      return { known: true, exists: !!(res && res.data) };
    } catch (err) {
      const msg = String((err && err.message) || '');
      if (/HTTP 404|No such container|未找到/.test(msg)) return { known: true, exists: false };
      return { known: false, exists: false };
    }
  }

  /** 读取旧容器状态：仍在运行则无需操作；被停止则重新启动；名称不存在标记 missing。 */
  async _ensureOldContainerRunning(name) {
    let res;
    try {
      res = await this.docker.json('GET', `/containers/${encodeURIComponent(name)}/json`, { timeoutMs: 15000 });
    } catch (err) {
      const msg = String((err && err.message) || '');
      if (/HTTP 404|No such container|未找到/.test(msg)) {
        return { ok: false, missing: true, message: '未找到旧容器' };
      }
      return { ok: false, message: `无法读取旧容器状态（${(err && err.code) || 'error'}）` };
    }
    const st = (res && res.data && res.data.State) || {};
    if (st.Running === true || st.Status === 'running') {
      return { ok: true, restarted: false, message: '旧容器保持运行' };
    }
    try {
      const startRes = await this.docker.request('POST', `/containers/${encodeURIComponent(name)}/start`, {
        timeoutMs: this.stopTimeoutMs + 10000,
      });
      if ([200, 204, 304].includes(startRes.statusCode)) {
        return { ok: true, restarted: true, message: '已重新启动旧容器' };
      }
      return { ok: false, message: `启动旧容器失败（HTTP ${startRes.statusCode}）` };
    } catch (err) {
      return { ok: false, message: `启动旧容器失败（${(err && err.code) || 'error'}）` };
    }
  }

  /** 读取请求文件当前快照（用于识别启动前遗留的旧请求 vs 启动后网关新写入的请求）。 */
  _inspectRequestFile() {
    try {
      if (!fs.existsSync(this.requestPath)) return { exists: false, mtimeMs: null, size: 0, id: null };
      const st = fs.statSync(this.requestPath);
      if (!st.isFile()) return { exists: false, mtimeMs: null, size: 0, id: null };
      let id = null;
      if (st.size <= 16 * 1024) {
        try {
          const raw = JSON.parse(fs.readFileSync(this.requestPath, 'utf8'));
          if (raw && typeof raw === 'object' && typeof raw.id === 'string') id = raw.id;
        } catch (_) {}
      }
      return { exists: true, mtimeMs: st.mtimeMs, size: st.size, id };
    } catch (_) {
      return { exists: false, mtimeMs: null, size: 0, id: null };
    }
  }

  _readRequestSnapshot() {
    return this._inspectRequestFile();
  }

  /**
   * 启动恢复专用请求清理：只删除启动时已存在且内容未被改写的旧请求快照
   * （id 为 null 时删除任意未变化的旧快照，否则仅删除 id 匹配者）。
   * 启动后网关新写入/覆盖的请求文件一律保留，交给常规轮询处理。
   */
  _discardStartupRequest(id) {
    try {
      const snap = this._startupRequestSnapshot;
      if (!snap || !snap.exists) return;
      const cur = this._inspectRequestFile();
      if (!cur.exists) return;
      const unchanged = cur.mtimeMs === snap.mtimeMs && cur.size === snap.size && cur.id === snap.id;
      if (!unchanged) return;
      if (id == null || cur.id === id) fs.rmSync(this.requestPath, { force: true });
    } catch (_) {}
  }

  /** 消费请求文件：id 为 null 时无条件移除（处理请求/测试用），否则仅在内容 id 匹配时移除。 */
  _discardRequestFile(id) {
    try {
      if (!fs.existsSync(this.requestPath)) return;
      if (id == null) {
        fs.rmSync(this.requestPath, { force: true });
        return;
      }
      const st = fs.statSync(this.requestPath);
      if (!st.isFile() || st.size > 16 * 1024) return;
      let raw;
      try { raw = JSON.parse(fs.readFileSync(this.requestPath, 'utf8')); } catch (_) { return; }
      if (raw && typeof raw === 'object' && raw.id === id) fs.rmSync(this.requestPath, { force: true });
    } catch (_) {}
  }

  stop() {
    this._stopped = true;
    this._started = false;
    if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null; }
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    if (this._imageCleanupTimer) { clearTimeout(this._imageCleanupTimer); this._imageCleanupTimer = null; }
  }

  _readRequest() {
    try {
      if (!fs.existsSync(this.requestPath)) return null;
      const st = fs.statSync(this.requestPath);
      if (!st.isFile() || st.size > 16 * 1024) return null;
      const raw = JSON.parse(fs.readFileSync(this.requestPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      return raw;
    } catch (_) {
      return null;
    }
  }

  async _tick() {
    if (this._stopped || this.busy) return;
    const req = this._readRequest();
    if (!req) return;
    if (typeof req.id !== 'string' || !REQUEST_ID_RE.test(req.id)) return;
    if (this.state.handledRequestIds.includes(req.id)) return;
    if (this.state.operation && this.state.operation.id === req.id) return;
    this.busy = true;
    try {
      await this._handleRequest(req);
    } catch (err) {
      this._log('request handler unexpected error:', (err && err.code) || 'error');
    } finally {
      this.busy = false;
    }
  }

  _markHandled(id) {
    if (!this.state.handledRequestIds.includes(id)) {
      this.state.handledRequestIds.push(id);
      if (this.state.handledRequestIds.length > 50) {
        this.state.handledRequestIds = this.state.handledRequestIds.slice(-50);
      }
    }
  }

  /** 请求时效校验：missing/非法 requestedAt 或超过待处理时限（与网关同环境变量/默认值）一律拒绝。 */
  _assertRequestFresh(req, nowMs = Date.now()) {
    const requestedMs = req && typeof req.requestedAt === 'string' ? Date.parse(req.requestedAt) : NaN;
    if (!Number.isFinite(requestedMs)) {
      throw new ExecError('request_stale', '更新请求缺少有效的请求时间（request_stale），已拒绝执行');
    }
    const age = nowMs - requestedMs;
    if (age < -5000 || age > this.applyPendingTimeoutMs) {
      throw new ExecError('request_stale', `更新请求已超过待处理时限（request_stale），已拒绝执行`);
    }
  }

  /**
   * apply 目标校验（构建/替换前）：
   *   - 有界读取网关状态 update-state.json，要求 staged.version === 目标版本，
   *     且存在 latestVersion 时也必须 === 目标版本；
   *   - 目标版本必须严格高于当前已知版本（执行器/网关记录的 currentVersion）；
   *   - 状态缺失、损坏或字段不一致时一律安全拒绝并给出明确原因，不构建不替换。
   */
  _validateApplyTarget(targetVersion) {
    const raw = readJsonFileBounded(this.gatewayStatePath, MAX_GATEWAY_STATE_BYTES);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ExecError('target_mismatch', '无法确认待应用更新：网关更新状态缺失或损坏（target_mismatch），已拒绝执行');
    }
    const staged = raw.staged;
    if (!staged || typeof staged !== 'object' || Array.isArray(staged) || typeof staged.version !== 'string') {
      throw new ExecError('target_mismatch', `网关没有已准备的待应用更新包，拒绝应用 v${targetVersion}（target_mismatch）`);
    }
    if (staged.version !== targetVersion) {
      throw new ExecError('target_mismatch',
        `请求目标 v${targetVersion} 与网关已准备待应用版本 v${staged.version} 不一致（target_mismatch），已拒绝执行`);
    }
    const hasLatest = raw.latestVersion !== undefined && raw.latestVersion !== null && raw.latestVersion !== '';
    if (hasLatest && raw.latestVersion !== targetVersion) {
      throw new ExecError('target_mismatch',
        `请求目标 v${targetVersion} 与网关最新版本 v${raw.latestVersion} 不一致（target_mismatch），已拒绝执行`);
    }
    const knownVersions = [];
    if (isValidVersion(this.state.currentVersion)) knownVersions.push(this.state.currentVersion);
    if (isValidVersion(raw.currentVersion)) knownVersions.push(raw.currentVersion);
    for (const known of knownVersions) {
      const cmp = compareSemver(targetVersion, known);
      if (cmp != null && cmp <= 0) {
        throw new ExecError('target_not_newer',
          `目标版本 v${targetVersion} 不高于当前已知版本 v${known}（target_not_newer），已拒绝执行`);
      }
    }
  }

  async _handleRequest(req) {
    const id = req.id;
    const action = req.action;
    const targetVersion = typeof req.targetVersion === 'string' ? req.targetVersion : null;
    const startedAt = new Date().toISOString();
    this._markHandled(id);
    this.state.operation = buildOperationRecord({
      id,
      action,
      targetVersion,
      status: 'running',
      phase: 'validating',
      message: '开始处理更新请求',
      startedAt,
    });
    try {
      this._persist();
    } catch (err) {
      // 状态落盘失败时撤回内存中的已处理标记，避免请求被静默吞掉且无状态记录
      this.state.handledRequestIds = this.state.handledRequestIds.filter((x) => x !== id);
      this.state.operation = null;
      this._log('apply request state persist failed:', (err && err.code) || 'error');
      return;
    }
    // 状态已落盘记录该请求 ID：消费请求文件，避免状态文件丢失后旧请求被重复执行
    this._discardRequestFile(id);
    this._log(`${action === 'rollback' ? 'rollback' : 'apply'} request accepted:`, id, 'target=', targetVersion || '-');

    const isRollback = action === 'rollback';
    try {
      this._assertRequestFresh(req);
      if (action === 'apply') {
        if (!isValidVersion(targetVersion)) {
          throw new ExecError('invalid_target_version', '目标版本格式非法');
        }
        await this._runApply(id, targetVersion);
      } else if (isRollback) {
        await this._runRollback(id, targetVersion);
      } else {
        throw new ExecError('unsupported_action', '不支持的更新操作（仅支持应用更新与回退上一版本）');
      }
      // 成功状态已在替换完成、健康稳定窗口通过后且清理备份/旧镜像之前原子落盘；
      // 此处绝不因清理或重复落盘失败把已成功更新改写成失败。仅兜底记录（正常不会进入）。
      if (!(this.state.operation && this.state.operation.status === 'succeeded')) {
        const finishedAt = new Date().toISOString();
        this.state.operation = buildOperationRecord({
          ...this.state.operation,
          status: 'succeeded',
          phase: 'done',
          message: isRollback ? `已回退到 v${targetVersion}` : `已更新到 v${targetVersion}`,
          finishedAt,
          rolledBack: false,
          backupContainer: null,
        });
        try { this._persist(); } catch (err) {
          this._log('finalize success state persist failed:', (err && err.code) || 'error');
        }
      }
      this._log(`${isRollback ? 'rollback' : 'apply'} succeeded:`, id, 'version=', targetVersion);
    } catch (err) {
      const finishedAt = new Date().toISOString();
      const baseMessage = (err && err.message) ? err.message : (isRollback ? '回退到上一版本失败' : '应用更新失败');
      let message = baseMessage;
      const rolledBack = !!(err && err.rolledBack);
      const backupName = (err && err.backupName) || null;
      const backupLocation = (err && err.backupLocation) || backupName;
      if (isRollback) {
        const targetTitle = isValidVersion(targetVersion) ? `回退到 v${targetVersion}` : '回退到上一版本';
        if (err && err.restoreMessage) {
          if (rolledBack) {
            message = `${targetTitle} 失败：${baseMessage}；已恢复回退前容器`;
          } else {
            const ref = backupName
              ? `${backupName}${backupLocation && backupLocation !== backupName ? `（现名 ${backupLocation}）` : ''}`
              : '';
            message = `${targetTitle} 失败：${baseMessage}；恢复回退前容器失败：${err.restoreMessage}${ref ? `（备份容器 ${ref}）` : ''}`;
          }
        } else {
          message = `${targetTitle} 失败：${baseMessage}；回退前容器未受影响，可重试`;
        }
      } else if (err && err.restoreMessage) {
        if (rolledBack) {
          message = `${baseMessage}；已自动回滚并恢复旧容器`;
        } else {
          const ref = backupName
            ? `${backupName}${backupLocation && backupLocation !== backupName ? `（现名 ${backupLocation}）` : ''}`
            : '';
          const refLabel = backupName && backupName !== this.containerName ? '备份容器' : '容器';
          message = `${baseMessage}；恢复旧容器失败：${err.restoreMessage}${ref ? `（${refLabel} ${ref}）` : ''}`;
        }
      } else {
        // 替换前阶段失败：旧容器未被触碰，明确告知可重试
        message = `${baseMessage}；旧容器未受影响，可重试`;
      }
      this.state.operation = buildOperationRecord({
        ...this.state.operation,
        status: 'failed',
        phase: this.state.operation && this.state.operation.phase ? this.state.operation.phase : 'failed',
        message: message.slice(0, 500),
        finishedAt,
        rolledBack,
        // 已恢复时备份容器已改回主容器名，不再记录为遗留备份；恢复失败才保留标识供排障
        backupContainer: rolledBack ? null : backupName,
      });
      try { this._persist(); } catch (persistErr) {
        this._log('failure state persist failed:', (persistErr && persistErr.code) || 'error');
      }
      this._log(`${isRollback ? 'rollback' : 'apply'} failed:`, id, 'phase=', this.state.operation.phase, 'code=', (err && err.code) || 'error');
    }
  }

  _setPhase(phase, message) {
    if (!this.state.operation) return;
    this.state.operation.phase = phase;
    if (message) this.state.operation.message = message;
    this._persist();
  }

  async _fetchRelease(targetVersion) {
    if (!REPO_RE.test(this.repo)) {
      throw new ExecError('invalid_source', '更新源仓库名配置无效');
    }
    assertAllowedSourceUrl(this.apiBase, '更新源 API');
    const url = `${this.apiBase.replace(/\/+$/, '')}/repos/${this.repo}/releases`;
    const res = await httpGet(url, {
      timeoutMs: this.checkTimeoutMs,
      maxBytes: MAX_RESPONSE_BYTES,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    let parsed;
    try {
      parsed = JSON.parse(res.body.toString('utf8'));
    } catch (_) {
      throw new ExecError('invalid_response', '更新源返回内容不是合法 JSON');
    }
    if (!Array.isArray(parsed)) {
      throw new ExecError('invalid_response', '更新源返回内容格式不正确');
    }
    const release = parsed.find((rel) => rel && typeof rel === 'object'
      && rel.draft !== true && rel.prerelease !== true
      && normalizeReleaseTag(rel.tag_name) === targetVersion);
    if (!release) {
      throw new ExecError('release_not_found', `公开仓不存在正式版本 v${targetVersion}`);
    }
    return {
      version: targetVersion,
      tag: release.tag_name,
      notes: typeof release.body === 'string' ? release.body : '',
    };
  }

  async _downloadArchive(tag) {
    assertAllowedSourceUrl(this.downloadBase, '下载源');
    const url = `${this.downloadBase.replace(/\/+$/, '')}/${this.repo}/archive/refs/tags/${tag}.tar.gz`;
    const res = await httpGet(url, {
      timeoutMs: this.downloadTimeoutMs,
      maxBytes: this.maxArchiveBytes,
      headers: { Accept: 'application/gzip, application/octet-stream' },
    });
    return res.body;
  }

  async _runApply(requestId, targetVersion) {
    this._validateApplyTarget(targetVersion);
    const reqHash = crypto.createHash('sha256').update(requestId).digest('hex').slice(0, 8);
    const release = await this._fetchRelease(targetVersion);

    this._setPhase('downloading', `正在下载 v${targetVersion} 官方源码包`);
    const archiveBuf = await this._downloadArchive(release.tag);

    this._setPhase('verifying', '正在校验源码包版本与结构');
    const runDir = path.join(this.workRoot, `run-${reqHash}-${Date.now().toString(36)}`);
    const contextDir = path.join(runDir, 'context');
    let builtImageTag = null;
    let builtImageId = null;
    try {
      let extracted;
      try {
        extracted = await extractSourceArchive(archiveBuf, contextDir, targetVersion, {
          maxUnpackedBytes: this.maxUnpackedBytes,
        });
      } catch (err) {
        throw new ExecError('archive_invalid', `校验源码包失败：${(err && err.message) || '归档无效'}`);
      }
      if (!extracted.ok) {
        throw new ExecError(extracted.error.code || 'archive_invalid', `校验源码包失败：${extracted.error.message}`);
      }
      // 解包后再核对一次 package.json 版本（双保险，防止归档解析差异）
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(contextDir, 'package.json'), 'utf8'));
        if (!pkg || pkg.version !== targetVersion) {
          throw new ExecError('version_mismatch', `源码包版本与目标版本（v${targetVersion}）不一致`);
        }
      } catch (err) {
        if (err instanceof ExecError) throw err;
        throw new ExecError('version_mismatch', `无法读取源码包 package.json（目标 v${targetVersion}）`);
      }

      this._setPhase('building', `正在构建 v${targetVersion} 本地镜像`);
      const imageTag = `${this.managedImagePrefix}v${targetVersion}-${reqHash}-${Date.now().toString(36)}`;
      // 先在本机生成构建上下文 tar；若此步失败说明尚未向 Docker 发出 /build，不入队待清理。
      const tarBuf = createBuildContextTar(contextDir);
      // 发出构建请求前先持久化待清理标记：构建途中执行器被重启时 Docker 仍会完成并延迟打标，
      // 重启后凭该标记补删；标记须保留到成功状态落盘或失败清理确认删除后才撤销。
      builtImageTag = imageTag;
      this._queuePendingImageCleanup(imageTag, null);
      try {
        this._persist();
      } catch (persistErr) {
        this._removePendingImageCleanup(imageTag);
        builtImageTag = null;
        throw new ExecError('state_persist_failed', `保存更新状态失败：${(persistErr && persistErr.code) || 'error'}`);
      }
      const auxId = await this._buildImage(tarBuf, imageTag);
      const imageId = await this._resolveImageId(imageTag, auxId);
      builtImageId = imageId;
      // 把待清理标记里的镜像 ID 补全为不可变 ID：后续失败补删即使标签丢失也能按 ID 删除
      this._queuePendingImageCleanup(imageTag, imageId);

      this._setPhase('inspecting', '正在读取当前网关容器配置');
      const oldInspect = await this._inspectContainer(this.containerName);
      const oldVersion = await this._resolveOldVersion(oldInspect);
      const oldImageRef = (oldInspect.Config && oldInspect.Config.Image) || oldInspect.Image || null;
      const oldImageId = oldInspect.Image || null;
      const createPayload = buildCreatePayload(oldInspect, imageTag, targetVersion);
      await this._replaceContainer({
        mode: 'apply',
        previous: { version: oldVersion, imageRef: oldImageRef, imageId: oldImageId },
        target: { version: targetVersion, imageTag, imageId },
        createPayload,
        release,
        reqHash,
      });
      // 成功状态已持久化且新容器稳定运行：此时才撤销本次构建的待清理标记。
      this._removePendingImageCleanup(imageTag);
      try {
        this._persist();
      } catch (persistErr) {
        this._log('persist cleared pending image marker failed:', (persistErr && persistErr.code) || 'error');
      }
    } catch (err) {
      // 本次已构建出的受管镜像在任一失败路径都尽力清理；只有确认清理完成（或构建显式失败）
      // 才撤销持久化待清理标记，否则保留给后台补删循环避免孤儿镜像。
      if (builtImageTag) {
        let cleaned = false;
        if (builtImageId) {
          try {
            cleaned = await this._cleanupFailedApplyImage(builtImageTag, builtImageId, err);
          } catch (cleanupErr) {
            this._log('cleanup failed apply image unexpected error:', (cleanupErr && cleanupErr.code) || 'error');
          }
        } else if (err && err.code === 'build_failed') {
          cleaned = true;
        } else {
          try {
            await this._cleanupFailedApplyImage(builtImageTag, null, err);
          } catch (cleanupErr) {
            this._log('cleanup failed apply image unexpected error:', (cleanupErr && cleanupErr.code) || 'error');
          }
        }
        if (cleaned) this._removePendingImageCleanup(builtImageTag);
        try { this._persist(); } catch (persistErr) {
          this._log('persist pending image cleanup failed:', (persistErr && persistErr.code) || 'error');
        }
      }
      throw err;
    } finally {
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  /**
   * 手动回退到上一版本（ADR-0027 §8）：
   *   - 只接受执行器记录的上一版本；校验目标版本与保留镜像仍存在；
   *   - 读取当前容器配置，用保留的上一版本镜像按原配置走同样的停机/备份/创建/健康/稳定窗口流程；
   *   - 成功后当前与上一版本记录互换并清理更早镜像（允许之后切回）；失败恢复回退前容器。
   */
  async _runRollback(requestId, targetVersion) {
    if (!isValidVersion(targetVersion)) {
      throw new ExecError('invalid_target_version', '目标版本格式非法');
    }
    const previousVersion = isValidVersion(this.state.previousVersion) ? this.state.previousVersion : null;
    if (!previousVersion) {
      throw new ExecError('no_previous_version', '没有可回退的上一版本');
    }
    if (targetVersion !== previousVersion) {
      throw new ExecError('rollback_target_mismatch', `只能回退到执行器记录的上一版本 v${previousVersion}`);
    }
    const previousImage = typeof this.state.previousImage === 'string' && this.state.previousImage.trim()
      ? this.state.previousImage.trim()
      : null;
    const previousImageId = isValidImageId(this.state.previousImageId) ? this.state.previousImageId.trim() : null;
    if (!previousImage || !previousImageId) {
      throw new ExecError('previous_image_missing', `上一版本 v${previousVersion} 的镜像信息缺失，无法回退`);
    }
    if (!this._isManagedImageRef(previousImage)) {
      throw new ExecError('previous_image_untrusted', `上一版本 v${previousVersion} 的镜像不属于本实例受管镜像，拒绝回退`);
    }

    this._setPhase('validating', `正在校验上一版本 v${previousVersion} 的镜像`);
    // 只按不可变镜像 ID 查询，不信任可能被重新指向的可变 tag
    let imageInfo = null;
    try {
      const res = await this.docker.json('GET', `/images/${encodeURIComponent(previousImageId)}/json`, { timeoutMs: 30000 });
      imageInfo = res.data;
    } catch (err) {
      const detail = (err && err.message) ? err.message : '无法读取镜像';
      if (/HTTP 404|No such image|未找到/.test(detail)) {
        throw new ExecError('previous_image_missing', `上一版本 v${previousVersion} 的镜像 ${previousImageId} 不存在，无法回退`);
      }
      throw new ExecError('previous_image_missing', `无法确认上一版本镜像是否存在：${detail}`);
    }
    if (!imageInfo || typeof imageInfo !== 'object' || !imageInfo.Id || imageInfo.Id !== previousImageId) {
      throw new ExecError('previous_image_missing', `上一版本 v${previousVersion} 的镜像信息无效，无法回退`);
    }
    if (!this._isManagedImageInfo(imageInfo)) {
      throw new ExecError('previous_image_untrusted', `上一版本 v${previousVersion} 的镜像不属于本实例受管镜像（可能已被替换或来自其他实例），拒绝回退`);
    }
    // 记录当前实际持有的受管 tag（校验镜像 ID 与受管标识一致后用于状态记录）；创建容器使用不可变镜像 ID
    const managedTags = (Array.isArray(imageInfo.RepoTags) ? imageInfo.RepoTags : []).filter((t) => this._isManagedImageRef(t));
    const targetImageRef = managedTags.includes(previousImage) ? previousImage : (managedTags[0] || previousImage);

    this._setPhase('inspecting', '正在读取当前网关容器配置');
    const oldInspect = await this._inspectContainer(this.containerName);
    const oldVersion = await this._resolveOldVersion(oldInspect);
    if (oldVersion && oldVersion === targetVersion) {
      throw new ExecError('rollback_target_mismatch', `当前已运行 v${targetVersion}，无需回退`);
    }
    const oldImageRef = (oldInspect.Config && oldInspect.Config.Image) || oldInspect.Image || null;
    const oldImageId = oldInspect.Image || null;
    const createPayload = buildCreatePayload(oldInspect, previousImageId, targetVersion);
    const reqHash = crypto.createHash('sha256').update(requestId).digest('hex').slice(0, 8);
    await this._replaceContainer({
      mode: 'rollback',
      previous: {
        version: oldVersion || (isValidVersion(this.state.currentVersion) ? this.state.currentVersion : null),
        imageRef: oldImageRef,
        imageId: oldImageId,
      },
      target: { version: targetVersion, imageTag: targetImageRef, imageId: previousImageId },
      createPayload,
      release: null,
      reqHash,
    });
  }

  async _replaceContainer(options) {
    const { mode, previous, target, createPayload, release, reqHash } = options;
    const oldVersion = previous && previous.version;
    const oldImageRef = previous && previous.imageRef;
    const oldImageId = previous && previous.imageId;
    const imageTag = target.imageTag;
    const imageId = target.imageId;
    const targetVersion = target.version;
    const containerName = this.containerName;
    const encodedName = encodeURIComponent(containerName);
    const stopSec = Math.max(1, Math.ceil(this.stopTimeoutMs / 1000));

    this._setPhase('replacing', '正在优雅停止并替换网关容器');
    let stopRes;
    try {
      stopRes = await this.docker.request('POST', `/containers/${encodedName}/stop?t=${stopSec}`, { timeoutMs: this.stopTimeoutMs + 10000 });
    } catch (err) {
      const ensure = await this._ensureOldContainerRunning(containerName);
      err.rolledBack = ensure.ok;
      err.restoreMessage = ensure.message;
      err.backupName = containerName;
      err.backupLocation = containerName;
      throw err;
    }
    if (stopRes.statusCode !== 204 && stopRes.statusCode !== 304 && stopRes.statusCode !== 200) {
      const stopErr = new ExecError('stop_failed', `停止旧容器失败：${this.docker.describeError(stopRes)}`);
      // 停止失败后确认旧容器仍在运行；若实际已被停止则重新启动
      const ensure = await this._ensureOldContainerRunning(containerName);
      stopErr.rolledBack = ensure.ok;
      stopErr.restoreMessage = ensure.message;
      stopErr.backupName = containerName;
      stopErr.backupLocation = containerName;
      throw stopErr;
    }

    // 严格格式：<容器名>-update-backup-<8位请求hash>-<base36时间戳>；不做前缀截断，避免截掉时间戳后无法按锚定格式识别
    const backupName = `${containerName}-update-backup-${reqHash}-${Date.now().toString(36)}`;
    // rename 前先把本次备份容器名原子持久化进执行器状态：重启恢复只承认记录匹配的备份，
    // 防止过期/归属不明的 update-backup-* 被误当成当前操作的备份用于回滚。
    if (this.state.operation) {
      this.state.operation.backupContainer = backupName;
      try {
        this._persist();
      } catch (persistErr) {
        const ensure = await this._ensureOldContainerRunning(containerName);
        const recErr = new ExecError('backup_record_failed', `记录备份容器失败：${(persistErr && persistErr.code) || 'error'}`);
        recErr.rolledBack = ensure.ok;
        recErr.restoreMessage = ensure.message;
        recErr.backupName = containerName;
        recErr.backupLocation = containerName;
        throw recErr;
      }
    }
    try {
      const renameRes = await this.docker.request(
        'POST',
        `/containers/${encodedName}/rename?name=${encodeURIComponent(backupName)}`,
        { timeoutMs: 30000 },
      );
      if (renameRes.statusCode !== 204 && renameRes.statusCode !== 200) {
        throw new ExecError('rename_failed', `备份旧容器失败：${this.docker.describeError(renameRes)}`);
      }
    } catch (err) {
      // 旧容器原名未变时重新启动；若原名已不存在（重命名实际生效但响应失败），按遗留备份恢复
      const ensure = await this._ensureOldContainerRunning(containerName);
      if (ensure.ok) {
        err.rolledBack = true;
        err.restoreMessage = ensure.message;
      } else if (ensure.missing) {
        const restore = await this._restoreOldContainer({ containerName, backupName });
        err.rolledBack = restore.ok;
        err.restoreMessage = restore.message;
        err.backupName = backupName;
        err.backupLocation = restore.backupLocation || backupName;
      } else {
        err.rolledBack = false;
        err.restoreMessage = ensure.message;
        err.backupName = containerName;
        err.backupLocation = containerName;
      }
      throw err;
    }

    try {
      this._setPhase('starting', '正在创建并启动新版本容器');
      let createRes;
      try {
        createRes = await this.docker.json('POST', `/containers/create?name=${encodedName}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(createPayload),
          timeoutMs: this.createTimeoutMs,
        });
      } catch (createErr) {
        throw new ExecError('create_failed', `创建新容器失败：${(createErr && createErr.message) || 'unknown'}`);
      }
      if (createRes.statusCode !== 201 && createRes.statusCode !== 200) {
        throw new ExecError('create_failed', `创建新容器失败：${this.docker.describeError(createRes)}`);
      }
      let startRes;
      try {
        startRes = await this.docker.request('POST', `/containers/${encodedName}/start`, { timeoutMs: 60000 });
      } catch (startErr) {
        throw new ExecError('start_failed', `启动新容器失败：${(startErr && startErr.message) || 'unknown'}`);
      }
      if (startRes.statusCode !== 204 && startRes.statusCode !== 304 && startRes.statusCode !== 200) {
        throw new ExecError('start_failed', `启动新容器失败：${this.docker.describeError(startRes)}`);
      }
      this._setPhase('waiting_healthy', '等待新容器通过健康检查');
      await this._waitHealthyAndStable(containerName);

      // 健康检查 + 稳定窗口通过：先落盘成功状态（含版本/镜像记录），再清理备份与旧镜像。
      // 这样清理阶段崩溃/失败不会被误判为更新失败，也不会丢失新版本记录。
      await this._persistSuccessState({ mode, targetVersion, imageTag, imageId, oldVersion, oldImageRef, oldImageId, release, reqHash });
    } catch (err) {
      // 无论新容器是否已创建，都按目标容器名检查并移除可能已创建的新容器再恢复备份
      const restore = await this._restoreOldContainer({ containerName, backupName });
      err.rolledBack = restore.ok;
      err.restoreMessage = restore.message;
      err.backupName = backupName;
      err.backupLocation = restore.backupLocation || backupName;
      throw err;
    }

    // 成功状态已原子落盘：删除备份容器与清理旧镜像只是尽力收尾，失败仅记日志/状态警告，
    // 绝不改判失败或二次写入失败状态。
    await this._cleanupAfterSuccess({ backupName, imageTag, imageId });
  }

  /**
   * 原子持久化成功状态：版本记录、上一版本受管镜像标识、本次更新说明与 succeeded 操作。
   * 写盘失败时恢复内存快照并抛出，让替换流程回滚旧容器（不得先删备份）。
   */
  async _persistSuccessState({ mode, targetVersion, imageTag, imageId, oldVersion, oldImageRef, oldImageId, release, reqHash }) {
    const isRollback = mode === 'rollback';
    const previousVersion = (oldVersion && oldVersion !== targetVersion)
      ? oldVersion
      : (this.state.currentVersion && this.state.currentVersion !== targetVersion ? this.state.currentVersion : null);
    // 应用与回退都把旧容器实际使用的镜像纳管为上一版本（按不可变镜像 ID，不信任 Config.Image 可变 tag）
    const inspectedOldImageId = isValidImageId(oldImageId)
      ? oldImageId.trim()
      : (isValidImageId(this.state.currentImageId) ? this.state.currentImageId.trim() : null);
    const adopted = await this._ensureManagedPreviousImage(oldImageRef, inspectedOldImageId, previousVersion, reqHash);
    const previousImage = adopted.tag || null;
    const previousImageId = adopted.id || null;
    const finishedAt = new Date().toISOString();
    const snapshot = {
      currentVersion: this.state.currentVersion,
      currentImage: this.state.currentImage,
      currentImageId: this.state.currentImageId,
      previousVersion: this.state.previousVersion,
      previousImage: this.state.previousImage,
      previousImageId: this.state.previousImageId,
      whatsNew: this.state.whatsNew,
      operation: this.state.operation,
    };
    this.state.currentVersion = targetVersion;
    this.state.currentImage = imageTag;
    this.state.currentImageId = imageId || imageTag;
    this.state.previousVersion = previousVersion;
    this.state.previousImage = previousImage;
    this.state.previousImageId = previousImageId;
    // 回退后当前版本不是本次升级得到的版本：保守清空「本次更新」说明，避免展示不合当前版本的说明
    this.state.whatsNew = isRollback
      ? null
      : {
        version: targetVersion,
        notes: truncateReleaseNotes(release && release.notes ? release.notes : ''),
        appliedAt: finishedAt,
      };
    this.state.operation = buildOperationRecord({
      ...(this.state.operation || {}),
      status: 'succeeded',
      phase: 'done',
      message: isRollback ? `已回退到 v${targetVersion}` : `已更新到 v${targetVersion}`,
      finishedAt,
      rolledBack: false,
      backupContainer: null,
    });
    try {
      this._persist();
    } catch (err) {
      // 状态未成功落盘：恢复内存快照，由外层 catch 回滚旧容器（保留备份直到成功状态确认落盘）
      Object.assign(this.state, snapshot);
      throw new ExecError('state_persist_failed', `保存更新成功状态失败（${(err && err.code) || 'error'}）`);
    }
  }

  /** 成功状态落盘后的尽力清理：失败只记日志/状态警告，不影响已成功结果。 */
  async _cleanupAfterSuccess({ backupName, imageTag, imageId }) {
    try {
      const res = await this.docker.request('DELETE', `/containers/${encodeURIComponent(backupName)}?force=1`, { timeoutMs: 30000 });
      if (![200, 204, 404].includes(res.statusCode)) {
        this._log('remove backup container failed:', `HTTP ${res.statusCode}`);
      }
    } catch (err) {
      this._log('remove backup container failed:', (err && err.code) || 'error');
    }
    try {
      const keepTags = [imageTag, this.state.previousImage].filter(Boolean);
      const keepIds = [imageId, this.state.previousImageId].filter(Boolean);
      await this._cleanupOldImages(keepTags, keepIds);
    } catch (err) {
      this._log('cleanup old images failed:', (err && err.code) || 'error');
    }
  }

  /** 判断目标镜像是否仍被任意容器引用（true/false；查询失败返回 null，调用方保守跳过删除）。 */
  async _isImageReferencedByContainers(imageTag, imageId) {
    let res;
    try {
      res = await this.docker.json('GET', '/containers/json?all=1', { timeoutMs: 15000 });
    } catch (err) {
      this._log('check failed update image usage failed:', (err && err.code) || 'error');
      return null;
    }
    if (!Array.isArray(res && res.data)) return null;
    const list = res.data;
    const targets = new Set([imageTag, imageId].filter((v) => typeof v === 'string' && v));
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.Image === 'string' && targets.has(item.Image)) return true;
      if (typeof item.ImageID === 'string' && targets.has(item.ImageID)) return true;
    }
    return false;
  }

  /**
   * 失败应用 best-effort 删除本次新建镜像（tag 与不可变镜像 ID）：
   *   - 仅当已确认旧容器已恢复/新容器已移除（err.rolledBack === true），
   *     或查询确认没有容器仍引用该镜像时才删除；无法确认时保守保留；
   *   - 删除失败只记日志，不影响失败状态与错误信息。
   */
  async _cleanupFailedApplyImage(imageTag, imageId, err) {
    const refs = [];
    if (typeof imageTag === 'string' && imageTag.trim()) refs.push(imageTag.trim());
    if (isValidImageId(imageId) && !refs.includes(imageId.trim())) refs.push(imageId.trim());
    if (!refs.length) return true;
    // 先确认镜像当前真实存在：构建超时/断连时 Docker 可能尚未完成构建（稍后才打标），
    // 此时查询 404 不能当作"已删除"——必须返回 false 保留待清理标记，由补删循环在宽限期内
    // 持续确认后再删除/丢弃；查询瞬态失败同样不确认，避免标记被过早撤销后镜像泄漏。
    const lookupRefs = isValidImageId(imageId) ? [imageId.trim(), refs[0]] : [refs[0]];
    let exists = false;
    for (const ref of lookupRefs) {
      try {
        const res = await this.docker.request('GET', `/images/${encodeURIComponent(ref)}/json`, { timeoutMs: 5000 });
        if (res.statusCode === 200) { exists = true; break; }
      } catch (_) {
        return false;
      }
    }
    if (!exists) return false;
    const restored = !!(err && err.rolledBack === true);
    if (!restored) {
      const referenced = await this._isImageReferencedByContainers(refs[0], isValidImageId(imageId) ? imageId.trim() : null);
      if (referenced !== false) {
        this._log('failed update image retained (still referenced or usage unknown):', refs[0].slice(0, 60));
        return false;
      }
    }
    let allRemoved = true;
    for (const ref of refs) {
      try {
        const res = await this.docker.request('DELETE', `/images/${encodeURIComponent(ref)}`, { timeoutMs: 30000 });
        // 存在性已在上方确认，此处 404 视为并发已被删除
        if (![200, 204, 404].includes(res.statusCode)) {
          allRemoved = false;
          this._log('remove failed update image failed:', ref.slice(0, 60), `HTTP ${res.statusCode}`);
        }
      } catch (deleteErr) {
        allRemoved = false;
        this._log('remove failed update image failed:', ref.slice(0, 60), (deleteErr && deleteErr.code) || 'error');
      }
    }
    return allRemoved;
  }

  _removePendingImageCleanup(imageTag) {
    if (!Array.isArray(this.state.pendingImageCleanup) || !this.state.pendingImageCleanup.length) return;
    this.state.pendingImageCleanup = this.state.pendingImageCleanup.filter((x) => x && x.tag !== imageTag);
  }

  _queuePendingImageCleanup(imageTag, imageId) {
    if (typeof imageTag !== 'string' || !imageTag.startsWith(this.managedImagePrefix)) return;
    const list = Array.isArray(this.state.pendingImageCleanup) ? this.state.pendingImageCleanup : [];
    const next = list.filter((x) => x && x.tag !== imageTag);
    next.push({
      tag: imageTag,
      imageId: isValidImageId(imageId) ? imageId.trim() : null,
      createdAt: new Date().toISOString(),
    });
    this.state.pendingImageCleanup = next.slice(-10);
    if (next.length > 10) {
      for (const dropped of next.slice(0, next.length - 10)) {
        this._log('pending image cleanup queue overflow, dropped:', String(dropped && dropped.tag).slice(0, 60));
      }
    }
    this._scheduleImageCleanup(1000);
  }

  _scheduleImageCleanup(delayMs) {
    if (this._stopped || this._imageCleanupTimer || !this.state.pendingImageCleanup.length) return;
    const delay = Math.max(100, Number.isFinite(delayMs) ? delayMs : 1000);
    this._imageCleanupTimer = setTimeout(() => {
      this._imageCleanupTimer = null;
      if (this._stopped) return;
      if (this.busy) {
        // 当前正在执行 apply/rollback：不得删除可能即将被新容器使用的本次镜像，稍后再查。
        this._scheduleImageCleanup(500);
        return;
      }
      let passChanged;
      this._runPendingImageCleanupPass()
        .then((changed) => { passChanged = changed; })
        .catch((err) => this._log('pending image cleanup pass failed:', (err && err.code) || 'error'))
        .finally(() => {
          if (!this._stopped && this.state.pendingImageCleanup.length) {
            const oldest = this.state.pendingImageCleanup[0];
            const parsed = oldest && oldest.createdAt ? Date.parse(oldest.createdAt) : NaN;
            const age = Number.isFinite(parsed) ? Math.max(0, Date.now() - parsed) : 0;
            // 仅在删除尝试连续失败时退避，避免每 2 秒一次的无效删除；
            // 404（构建未完成）与被引用等未尝试删除的情形仍按正常节奏复查
            const failing = (this._imageCleanupDeleteFailures || 0) >= 3;
            this._scheduleImageCleanup(failing ? 15000 : (age < 5000 ? 500 : 2000));
          }
        });
    }, delay);
    if (this._imageCleanupTimer.unref) this._imageCleanupTimer.unref();
  }

  async _runPendingImageCleanupPass() {
    if (this._stopped || this.busy || this._imageCleanupPassBusy) return;
    this._imageCleanupPassBusy = true;
    try {
      const now = Date.now();
      const snapshot = (this.state.pendingImageCleanup || []).map((x) => (x && typeof x === 'object' ? { ...x } : x));
      const keep = [];
      let changed = false;
      for (const item of snapshot) {
        if (!item || typeof item.tag !== 'string' || !item.tag.startsWith(this.managedImagePrefix)) {
          changed = true;
          continue;
        }
        if (typeof item.imageId === 'string' && item.imageId && !isValidImageId(item.imageId)) {
          changed = true;
          this._log('late update image invalid image id dropped:', item.tag.slice(0, 60));
          continue;
        }
        let createdMs = Date.parse(item.createdAt || '');
        if (!Number.isFinite(createdMs)) {
          // 损坏/缺失 createdMs 不能让条目永久轮询：按当前时刻重新计时并落盘。
          item.createdAt = new Date(now).toISOString();
          createdMs = now;
          changed = true;
        }
        const expired = now - createdMs > this.lateImageCleanupGraceMs;
        let exists = false;
        let confirmedMissing = false;
        try {
          const res = await this.docker.request('GET', `/images/${encodeURIComponent(item.tag)}/json`, { timeoutMs: 5000 });
          if (res.statusCode === 200) {
            exists = true;
          } else if (res.statusCode === 404) {
            confirmedMissing = true;
          } else {
            // 5xx/其他状态属于查询瞬态失败：保留标记，不因过期而静默丢弃。
            keep.push(item);
            continue;
          }
        } catch (_) {
          // 网络/超时等瞬态错误同样保留重试，只有明确 404 才能判定镜像尚不存在/已删除。
          keep.push(item);
          continue;
        }
        if (confirmedMissing) {
          if (expired) {
            // 标签始终未出现且已过宽限：若持有不可变镜像 ID，最后按 ID 尝试一次删除，
            // 防止受管镜像以未打标形式残留（删除失败不再重试，交由下次成功更新清理）。
            if (isValidImageId(item.imageId)) {
              try {
                const delRes = await this.docker.request('DELETE', `/images/${encodeURIComponent(item.imageId)}`, { timeoutMs: 30000 });
                if ([200, 204].includes(delRes.statusCode)) {
                  this._log('removed late-built update image by id:', item.tag.slice(0, 60));
                }
              } catch (_) {}
            }
            changed = true;
            this._log('late update image cleanup window expired (tag never appeared):', item.tag.slice(0, 60));
          } else {
            keep.push(item);
          }
          continue;
        }
        if (!exists) { keep.push(item); continue; }
        let referenced = null;
        try {
          referenced = await this._isImageReferencedByContainers(item.tag, item.imageId || null);
        } catch (_) {
          referenced = null;
        }
        if (referenced === null) {
          // 引用查询失败/响应异常：无法判断是否安全删除，保留重试（即使已过宽限）。
          keep.push(item);
          continue;
        }
        if (referenced === true) {
          if (expired) {
            changed = true;
            this._log('late update image is in use; stop cleanup:', item.tag.slice(0, 60));
          } else {
            keep.push(item);
          }
          continue;
        }
        let removed = true;
        const refs = [item.tag];
        if (isValidImageId(item.imageId)) refs.push(item.imageId);
        for (const ref of refs) {
          try {
            const res = await this.docker.request('DELETE', `/images/${encodeURIComponent(ref)}`, { timeoutMs: 30000 });
            if (![200, 204, 404].includes(res.statusCode)) removed = false;
          } catch (_) {
            removed = false;
          }
        }
        if (removed) {
          changed = true;
          this._imageCleanupDeleteFailures = 0;
          this._log('removed late-built failed update image:', item.tag.slice(0, 60));
        } else {
          // 镜像存在且未被引用但删除暂时失败：继续保留重试，不因超过宽限而静默丢弃。
          this._imageCleanupDeleteFailures = (this._imageCleanupDeleteFailures || 0) + 1;
          keep.push(item);
        }
      }
      // 合并本轮 await 期间新入队的条目，避免轮初快照覆盖丢失新标记。
      const snapshotTags = new Set(snapshot.filter((x) => x && typeof x.tag === 'string').map((x) => x.tag));
      const current = Array.isArray(this.state.pendingImageCleanup) ? this.state.pendingImageCleanup : [];
      const added = current.filter((x) => x && typeof x.tag === 'string'
        && !snapshotTags.has(x.tag) && !keep.some((k) => k && k.tag === x.tag));
      const merged = [...keep, ...added];
      if (merged.length > 10) {
        for (const dropped of merged.slice(0, merged.length - 10)) {
          this._log('pending image cleanup overflow, dropped:', String(dropped && dropped.tag).slice(0, 60));
        }
      }
      const next = merged.slice(-10);
      if (changed || JSON.stringify(next) !== JSON.stringify(current)) {
        this.state.pendingImageCleanup = next;
        try {
          this._persist();
        } catch (err) {
          this._log('pending image cleanup state persist failed:', (err && err.code) || 'error');
        }
      }
      return changed;
    } finally {
      this._imageCleanupPassBusy = false;
    }
  }

  async _restoreOldContainer(options) {
    const { containerName, backupName } = options;
    // 恢复来源必须是本实例精确格式的备份容器名，拒绝任意容器名（包括主容器名/异常命名容器）
    if (!this._isOwnBackupName(backupName) || containerName !== this.containerName) {
      return {
        ok: false,
        message: `备份容器名不符合本实例格式：${String(backupName).slice(0, 80)}`,
        backupName,
        backupLocation: backupName,
      };
    }
    const errors = [];
    let backupLocation = backupName;
    // 无论是否知道新容器已创建，都按目标容器名移除占用（覆盖创建响应丢失/超时但 Docker 已建出容器的情况）
    let deleteWarning = null;
    try {
      const del = await this.docker.request('DELETE', `/containers/${encodeURIComponent(containerName)}?force=1`, { timeoutMs: 30000 });
      if (![200, 204, 404].includes(del.statusCode)) {
        deleteWarning = `移除新容器失败（HTTP ${del.statusCode}）`;
      }
    } catch (err) {
      deleteWarning = `移除新容器失败（${(err && err.code) || 'error'}）`;
    }
    let renamed = false;
    try {
      const res = await this.docker.request(
        'POST',
        `/containers/${encodeURIComponent(backupName)}/rename?name=${encodeURIComponent(containerName)}`,
        { timeoutMs: 30000 },
      );
      if (res.statusCode === 204 || res.statusCode === 200) {
        renamed = true;
        backupLocation = containerName;
      } else {
        if (deleteWarning) errors.push(deleteWarning);
        errors.push(`恢复备份容器名称失败（HTTP ${res.statusCode}）`);
      }
    } catch (err) {
      if (deleteWarning) errors.push(deleteWarning);
      errors.push(`恢复备份容器名称失败（${(err && err.code) || 'error'}）`);
    }
    if (renamed) {
      try {
        const res = await this.docker.request('POST', `/containers/${encodeURIComponent(containerName)}/start`, { timeoutMs: 60000 });
        if (res.statusCode !== 204 && res.statusCode !== 304 && res.statusCode !== 200) {
          errors.push(`启动旧容器失败（HTTP ${res.statusCode}）`);
        }
      } catch (err) {
        errors.push(`启动旧容器失败（${(err && err.code) || 'error'}）`);
      }
    }
    if (errors.length) return { ok: false, message: errors.join('；'), backupName, backupLocation };
    return { ok: true, message: '已恢复旧容器', backupName, backupLocation };
  }

  async _inspectContainer(name) {
    let res;
    try {
      res = await this.docker.json('GET', `/containers/${encodeURIComponent(name)}/json`, { timeoutMs: 30000 });
    } catch (err) {
      throw new ExecError('inspect_failed', `读取网关容器配置失败：${(err && err.message) || 'unknown'}`);
    }
    if (!res.data || typeof res.data !== 'object') {
      throw new ExecError('inspect_failed', `未找到网关容器 ${name}`);
    }
    return res.data;
  }

  async _resolveOldVersion(oldInspect) {
    // 优先以当前运行容器 inspect 的实际版本为准；不可识别时参考网关状态文件，最后才兜底执行器旧记录，
    // 避免手工重建/换镜像后执行器陈旧 currentVersion 把上一版本标错。
    const inspected = this._containerVersionFromInspect(oldInspect);
    if (inspected) return inspected;
    const gwRaw = readJsonFileBounded(this.gatewayStatePath, MAX_GATEWAY_STATE_BYTES);
    // 排除回落值 0.0.0：受限旧镜像写进网关状态的占位版本不能当作真实上一版本
    if (gwRaw && isValidVersion(gwRaw.currentVersion) && gwRaw.currentVersion !== '0.0.0') return gwRaw.currentVersion;
    if (isValidVersion(this.state.currentVersion) && this.state.currentVersion !== '0.0.0') return this.state.currentVersion;
    return null;
  }

  _buildImage(tarBuf, imageTag) {
    return this.docker.request('POST', `/build?t=${encodeURIComponent(imageTag)}`, {
      headers: { 'Content-Type': 'application/x-tar' },
      body: tarBuf,
      timeoutMs: this.buildTimeoutMs,
      maxBytes: MAX_BUILD_RESPONSE_BYTES,
    }).then((res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new ExecError('build_failed', `构建更新镜像失败：${this.docker.describeError(res)}`);
      }
      const text = res.body.toString('utf8');
      let buildError = '';
      let auxId = null;
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj;
        try { obj = JSON.parse(trimmed); } catch (_) { continue; }
        if (!obj || typeof obj !== 'object') continue;
        if (typeof obj.error === 'string' && obj.error) {
          buildError = (obj.errorDetail && obj.errorDetail.message) || obj.error;
        } else if (obj.errorDetail && typeof obj.errorDetail.message === 'string' && obj.errorDetail.message) {
          buildError = obj.errorDetail.message;
        }
        if (obj.aux && typeof obj.aux.ID === 'string') auxId = obj.aux.ID;
      }
      if (buildError) {
        throw new ExecError('build_failed', `构建更新镜像失败：${buildError.slice(0, 300)}`);
      }
      return auxId;
    });
  }

  async _resolveImageId(imageTag, auxId) {
    try {
      const res = await this.docker.json('GET', `/images/${encodeURIComponent(imageTag)}/json`, { timeoutMs: 30000 });
      if (res.data && typeof res.data.Id === 'string' && res.data.Id) return res.data.Id;
    } catch (_) {}
    return auxId || imageTag;
  }

  async _waitHealthyAndStable(containerName) {
    const started = Date.now();
    let healthyAt = null;
    const poll = Math.max(10, this.healthPollMs);
    for (;;) {
      let res;
      try {
        res = await this.docker.json('GET', `/containers/${encodeURIComponent(containerName)}/json`, { timeoutMs: 15000 });
      } catch (err) {
        throw new ExecError('health_check_failed', `读取新容器状态失败：${(err && err.message) || 'unknown'}`);
      }
      const inspect = res.data || {};
      const st = inspect.State || {};
      const running = st.Running === true || st.Status === 'running';
      if (!running) {
        throw new ExecError('container_exited', `新容器未保持运行（状态：${st.Status || 'unknown'}）`);
      }
      const healthStatus = st.Health && typeof st.Health.Status === 'string' ? st.Health.Status : null;
      if (healthStatus === 'unhealthy') {
        throw new ExecError('health_check_failed', '新容器健康检查未通过（unhealthy）');
      }
      const healthy = healthStatus ? healthStatus === 'healthy' : true;
      const now = Date.now();
      if (healthy && healthyAt == null) healthyAt = now;
      if (healthyAt != null && now - healthyAt >= this.stableWindowMs) return;
      if (healthyAt == null && now - started > this.healthTimeoutMs) {
        throw new ExecError('health_check_timeout', `等待新容器通过健康检查超时（${Math.round(this.healthTimeoutMs / 1000)} 秒）`);
      }
      const remaining = healthyAt != null
        ? Math.max(1, this.stableWindowMs - (now - healthyAt))
        : Math.max(1, Math.min(poll, this.healthTimeoutMs - (now - started)));
      await delay(Math.min(poll, remaining));
    }
  }

  async _cleanupOldImages(keepTags, keepIds) {
    let res;
    try {
      res = await this.docker.json('GET', '/images/json', { timeoutMs: 30000 });
    } catch (err) {
      this._log('list images failed:', (err && err.code) || 'error');
      return;
    }
    const list = Array.isArray(res.data) ? res.data : [];
    const keep = new Set([...keepTags, ...keepIds].filter(Boolean));
    const removed = new Set();
    for (const img of list) {
      if (!img || typeof img !== 'object') continue;
      const tags = Array.isArray(img.RepoTags) ? img.RepoTags : [];
      for (const tag of tags) {
        if (typeof tag !== 'string' || !this._isManagedImageRef(tag)) continue;
        if (keep.has(tag) || (img.Id && keep.has(img.Id)) || removed.has(tag)) continue;
        removed.add(tag);
        try {
          await this.docker.request('DELETE', `/images/${encodeURIComponent(tag)}`, { timeoutMs: 30000 });
        } catch (err) {
          this._log('remove old image failed:', tag.slice(0, 60), (err && err.code) || 'error');
        }
      }
    }
  }
}

module.exports = {
  UpdateExecutor,
  buildCreatePayload,
  createBuildContextTar,
  sanitizeExecutorState,
  parseDockerEndpoint,
  DEFAULT_API_BASE,
  DEFAULT_DOWNLOAD_BASE,
  DEFAULT_REPO,
  DEFAULT_CONTAINER_NAME,
  DEFAULT_DOCKER_ENDPOINT,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_POLL_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  DEFAULT_STABLE_WINDOW_MS,
  DEFAULT_HEALTH_POLL_MS,
  DEFAULT_HEALTH_TIMEOUT_MS,
  STATE_FILENAME,
  REQUEST_FILENAME,
  REQUEST_ID_RE,
  DEFAULT_APPLY_PENDING_TIMEOUT_MS,
  sanitizeInstanceId,
  managedImagePrefixFor,
  isManagedImageRef,
  isValidImageId,
};

if (require.main === module) {
  const executor = new UpdateExecutor();
  const shutdown = (signal) => {
    try { executor.stop(); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  executor.start();
}
