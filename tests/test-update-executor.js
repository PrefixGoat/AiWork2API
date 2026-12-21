'use strict';
/**
 * 回归测试：可选更新执行器成功应用路径与基础失败恢复（工单 03）。
 *
 * 真实执行器子进程 + 临时数据目录 + 本地模拟 GitHub Releases/源码包源 + 本地模拟 Docker Engine HTTP 端点：
 *   - 周期写心跳与自有状态文件（原子写），与网关状态文件分离；
 *   - 自行获取官方 Release 与源码包（不信任/不读取网关暂存包），校验版本与结构；
 *   - 安全解包到数据卷内临时目录并清理，构建上下文 tar 经 Docker Engine /build 上传；
 *   - 唯一镜像标签；保留旧容器环境变量/挂载/端口/网络/重启策略/标签/入口命令；
 *   - 优雅停机 → 备份 → 同名新容器 → 健康检查 + 稳定窗口 → 记录当前/上一版本与说明 → 清理备份与过早镜像；
 *   - 请求幂等（重复/重启不重复执行，请求文件消费）、无效目标/归档拒绝、构建/下载失败不动旧容器；
 *   - 停止/重命名/创建/启动/健康检查/稳定窗口失败自动回滚并记录已回滚或恢复失败+备份标识；
 *   - 执行器重启恢复遗留备份容器/中断操作，请求/状态文件损坏与 Docker 不可达可容忍。
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const { managedImagePrefixFor, sanitizeInstanceId } = require('../src/update-executor');
const managedTag = (containerName, version, suffix) => `${managedImagePrefixFor(containerName)}v${version}-${suffix}`;
const REPO = 'TestOwner/TestRepo';
const DELAY = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitFor(fn, timeoutMs = 8000, label = 'condition', stepMs = 30) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await DELAY(stepMs);
  }
  throw new Error(`等待超时：${label}${lastErr ? '（' + lastErr.message + '）' : ''}`);
}

// ---- 最小 tar 生成/解析（测试侧独立实现）----

function tarHeader(name, size, type, linkname = '') {
  const header = Buffer.alloc(512, 0);
  const put = (text, offset, max) => {
    const b = Buffer.from(text, 'utf8');
    b.copy(header, offset, 0, Math.min(b.length, max));
  };
  const octal = (n, width) => n.toString(8).padStart(width - 1, '0') + '\0';
  put(name, 0, 100);
  put(octal(type === '5' ? 0o755 : 0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(0, 12), 136, 12);
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  put(linkname, 157, 100);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  put('test', 265, 32);
  put('test', 297, 32);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function makeTar(entries) {
  const parts = [];
  for (const ent of entries) {
    const type = ent.type || '0';
    const content = type === '0' ? Buffer.from(ent.content == null ? '' : ent.content, 'utf8') : Buffer.alloc(0);
    parts.push(tarHeader(ent.name, content.length, type, ent.linkname || ''));
    if (content.length > 0) {
      parts.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

function makeArchive(entries) {
  return zlib.gzipSync(makeTar(entries));
}

function sourceEntries(version, root = `AiWork2API-${version}`) {
  return [
    { name: `${root}/package.json`, content: JSON.stringify({ name: 'aiwork-gateway', version }, null, 2) },
    { name: `${root}/Dockerfile`, content: 'FROM node:22-bookworm-slim\nCOPY package.json /app/package.json\nCOPY src/ /app/src/\n' },
    { name: `${root}/src/api-bridge.js`, content: "'use strict';\n// fixture bridge\n" },
    { name: `${root}/scripts/check-syntax.js`, content: "'use strict';\n// fixture script\n" },
  ];
}

function parseTar(buf) {
  const entries = [];
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const block = buf.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;
    let name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = block.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(block.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(block[156] || 0x30);
    const dataStart = offset + 512;
    const content = type === '0' ? buf.subarray(dataStart, dataStart + size) : Buffer.alloc(0);
    entries.push({ name, type, size, content });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// ---- 本地模拟更新源 ----

async function startMockSource() {
  const state = {
    releases: [],
    archives: new Map(),
    requests: [],
  };
  const server = http.createServer((req, res) => {
    const url = String(req.url || '').split('?')[0];
    state.requests.push({ path: url, headers: req.headers });
    if (url === `/repos/${REPO}/releases`) {
      const body = Buffer.from(JSON.stringify(state.releases), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
      res.end(body);
      return;
    }
    const m = new RegExp(`^/${REPO}/archive/refs/tags/([^/]+)\\.tar\\.gz$`).exec(url);
    if (m) {
      const entry = state.archives.get(m[1]);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'archive not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': String(entry.length) });
      res.end(entry);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    base: `http://127.0.0.1:${server.address().port}`,
    setRelease(version, notes) {
      state.releases = state.releases.filter((r) => r.tag_name !== `v${version}`);
      state.releases.push({
        tag_name: `v${version}`,
        draft: false,
        prerelease: false,
        body: notes || '',
        html_url: `https://github.com/${REPO}/releases/tag/v${version}`,
        published_at: '2026-12-20T08:00:00Z',
      });
    },
    setArchive(tag, body) {
      state.archives.set(tag, Buffer.isBuffer(body) ? body : Buffer.from(body));
    },
    stop() {
      try { server.closeAllConnections(); } catch (_) {}
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

// ---- 本地模拟 Docker Engine HTTP 端点 ----

function baseOldInspect(containerName) {
  return {
    Id: 'old-container-id-0001',
    Image: 'sha256:old-image-id',
    Name: `/${containerName}`,
    Created: '2026-12-01T00:00:00Z',
    Config: {
      Image: 'aiwork-gateway:latest',
      Env: [
        'GATEWAY_DATA_DIR=/data',
        'UPSTREAM=direct',
        'API_KEYS=sk-test-secret-should-be-preserved',
        'PORT=8080',
      ],
      Cmd: null,
      Entrypoint: ['/usr/bin/tini', '--', '/app/scripts/entrypoint.sh'],
      WorkingDir: '/app',
      User: '',
      Labels: {
        'com.docker.compose.project': 'aiwork',
        'com.docker.compose.service': 'aiwork',
        'org.opencontainers.image.title': 'aiwork-gateway',
        'org.opencontainers.image.version': '1.3.0',
      },
      ExposedPorts: { '8080/tcp': {} },
      Volumes: { '/data': {} },
      StopSignal: 'SIGTERM',
      StopTimeout: 15,
      Healthcheck: {
        Test: ['CMD-SHELL', 'curl -fsS http://127.0.0.1:8080/healthz || exit 1'],
        Interval: 30000000000,
        Timeout: 5000000000,
        StartPeriod: 10000000000,
        Retries: 3,
      },
    },
    HostConfig: {
      Binds: ['gateway-data:/data'],
      Mounts: [{
        Type: 'bind',
        Source: '/home/deployer/.agentix',
        Target: '/accounts/default',
        ReadOnly: true,
      }],
      PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] },
      RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      NetworkMode: 'aiwork_default',
      LogConfig: { Type: 'json-file', Config: { 'max-size': '20m', 'max-file': '3' } },
    },
    NetworkSettings: {
      Networks: {
        aiwork_default: {
          IPAddress: '172.18.0.2',
          Aliases: ['aiwork', 'gateway'],
          IPAMConfig: null,
        },
      },
    },
    State: { Status: 'running', Running: true, Health: { Status: 'healthy' } },
  };
}

async function startMockDocker(options = {}) {
  const state = {
    requests: [],
    builds: [],
    buildCompletedTags: [],
    containers: new Map(),
    images: new Map(), // tag -> Id
    imagesList: options.imagesList ? JSON.parse(JSON.stringify(options.imagesList)) : [],
    buildMode: 'ok', // ok | stream_error | http_error
    buildErrorText: 'simulated build failure',
    buildDelayMs: 0,
    dropBuildResponse: false,
    createDelayMs: 0,
    dropCreateResponse: false,
    failImageDelete: false,
    failImageInspect: false,
    failContainerList: false,
    requestHook: null,
    startMode: 'ok', // ok | fail（仅新容器）| fail_new | fail_old | all
    failStop: false,
    failRename: false,
    failCreate: false,
    failDelete: false,
    behavior: {
      healthyAfterPolls: 2,
      exitAfterHealthyPolls: null,
      unhealthyAfterHealthyPolls: null,
    },
    nextContainerSeq: 1,
  };
  const containerName = options.containerName || 'aiwork';
  const oldInspect = baseOldInspect(containerName);
  const oldRecord = {
    name: containerName,
    old: true,
    running: true,
    inspect: oldInspect,
    newlyCreated: false,
    id: oldInspect.Id,
    createdAt: Math.floor(Date.now() / 1000) - 10000,
  };
  state.containers.set(containerName, oldRecord);
  if (oldInspect.Config.Labels['org.opencontainers.image.version']) {
    state.images.set('aiwork-gateway:latest', { Id: 'sha256:old-image-id' });
  }

  function newInspectFor(rec) {
    const payload = rec.payload || {};
    const networks = {};
    const epConfig = payload.NetworkingConfig && payload.NetworkingConfig.EndpointsConfig;
    if (epConfig && typeof epConfig === 'object') {
      for (const [netName, ep] of Object.entries(epConfig)) {
        networks[netName] = {
          IPAddress: '172.18.0.9',
          Aliases: (ep && Array.isArray(ep.Aliases)) ? ep.Aliases : [],
          IPAMConfig: (ep && ep.IPAMConfig) || null,
        };
      }
    }
    const st = rec.running
      ? { Status: 'running', Running: true }
      : { Status: 'exited', Running: false, ExitCode: 1 };
    if (rec.running) {
      rec.healthyPolls = rec.healthyPolls || 0;
      rec.inspectCount = rec.inspectCount || 0;
      rec.inspectCount += 1;
      const b = state.behavior;
      if (b.healthyAfterPolls != null && rec.inspectCount <= b.healthyAfterPolls) {
        st.Health = { Status: 'starting' };
      } else if (b.exitAfterHealthyPolls != null
        && rec.inspectCount > (b.healthyAfterPolls || 0) + b.exitAfterHealthyPolls) {
        rec.running = false;
        st.Status = 'exited';
        st.Running = false;
        st.ExitCode = 1;
      } else if (b.unhealthyAfterHealthyPolls != null
        && rec.inspectCount > (b.healthyAfterPolls || 0) + b.unhealthyAfterHealthyPolls) {
        st.Health = { Status: 'unhealthy' };
      } else {
        st.Health = { Status: 'healthy' };
      }
    } else {
      st.Health = { Status: 'none' };
    }
    return {
      Id: rec.id,
      Image: rec.imageId || payload.Image,
      Name: `/${rec.name}`,
      Config: {
        Image: payload.Image,
        Env: payload.Env || [],
        Cmd: payload.Cmd,
        Entrypoint: payload.Entrypoint,
        WorkingDir: payload.WorkingDir,
        User: payload.User,
        Labels: payload.Labels || {},
        ExposedPorts: payload.ExposedPorts || {},
        Volumes: payload.Volumes || {},
        StopSignal: payload.StopSignal,
        StopTimeout: payload.StopTimeout,
        Healthcheck: payload.Healthcheck,
      },
      HostConfig: payload.HostConfig || {},
      NetworkSettings: { Networks: networks },
      State: st,
    };
  }

  function findContainer(name, altRecord) {
    if (altRecord && altRecord.name === name) return altRecord;
    return state.containers.get(name) || null;
  }

  function respondJson(res, status, obj) {
    try {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
      res.end(body);
    } catch (_) {}
  }

  function resolveImageIdByRef(ref) {
    if (typeof ref !== 'string' || !ref) return null;
    for (const x of state.imagesList) {
      if (!x || typeof x !== 'object') continue;
      if (x.Id === ref || (Array.isArray(x.RepoTags) && x.RepoTags.includes(ref))) return x.Id;
    }
    const direct = state.images.get(ref);
    return direct ? direct.Id : null;
  }

  /** 统一按 tag 或镜像 ID 查找镜像记录（Id + 全部 RepoTags + Labels）。 */
  function findImageRecordByRef(ref) {
    for (const x of state.imagesList) {
      if (!x || typeof x !== 'object') continue;
      if (x.Id === ref) {
        return { Id: x.Id, RepoTags: Array.isArray(x.RepoTags) ? [...x.RepoTags] : [], Labels: x.Labels || (x.Config && x.Config.Labels) || {} };
      }
      if (Array.isArray(x.RepoTags) && x.RepoTags.includes(ref)) {
        return { Id: x.Id, RepoTags: [...x.RepoTags], Labels: x.Labels || (x.Config && x.Config.Labels) || {} };
      }
    }
    const direct = state.images.get(ref);
    if (direct) {
      const tags = [];
      for (const [tag, info] of state.images.entries()) {
        if (info.Id === direct.Id && !tags.includes(tag)) tags.push(tag);
      }
      for (const x of state.imagesList) {
        if (x && x.Id === direct.Id && Array.isArray(x.RepoTags)) {
          for (const t of x.RepoTags) if (!tags.includes(t)) tags.push(t);
        }
      }
      return { Id: direct.Id, RepoTags: tags, Labels: direct.Labels || {} };
    }
    const tags = [];
    for (const [tag, info] of state.images.entries()) {
      if (info.Id === ref && !tags.includes(tag)) tags.push(tag);
    }
    if (tags.length) return { Id: ref, RepoTags: tags, Labels: {} };
    return null;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;
      const method = req.method;
      const query = Object.fromEntries(parsedUrl.searchParams.entries());
      const record = { method, path: pathname, query, headers: req.headers };
      // /build 单独记录在 builds；容器列表查询属于只读巡检，不计入容器操作序列
      if (pathname !== '/build' && !(method === 'GET' && pathname === '/containers/json')) {
        state.requests.push(record);
      }
      if (typeof state.requestHook === 'function') {
        try { state.requestHook(record); } catch (_) {}
      }

      if (method === 'POST' && pathname === '/build') {
        const tag = query.t || '';
        const entries = parseTar(body);
        const buildRec = {
          tag,
          entries: entries.map((e) => ({ name: e.name, type: e.type, size: e.size, content: e.content })),
          tarBytes: body.length,
          headers: req.headers,
        };
        state.builds.push(buildRec);
        state.requests.push(record);
        if (state.buildMode === 'http_error') {
          return respondJson(res, 500, { message: state.buildErrorText });
        }
        if (state.buildMode === 'stream_error') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            errorDetail: { message: state.buildErrorText },
            error: state.buildErrorText,
          }) + '\n');
          return;
        }
        const imageId = `sha256:new-image-${state.builds.length}-${sha256(Buffer.from(tag)).slice(0, 12)}`;
        // 与真实 Docker 一样：镜像标签在构建完成时才生效；响应延迟/断连不会撤销稍后完成的构建
        const markTagged = () => {
          if (!tag) return;
          state.images.set(tag, { Id: imageId });
          state.buildCompletedTags.push(tag);
        };
        const payload = [
          JSON.stringify({ stream: 'Step 1/1 : FROM node:22-bookworm-slim' }),
          JSON.stringify({ aux: { ID: imageId } }),
          JSON.stringify({ stream: 'Successfully built abcdef123456\n' }),
          '',
        ].join('\n');
        const finishBuild = () => {
          markTagged();
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(payload);
        };
        if (state.dropBuildResponse) {
          try { res.destroy(); } catch (_) {}
          // 客户端断开后 Docker 仍会完成构建并打标：延迟模拟真实“稍后才出现镜像标签”
          const lateDelay = state.buildDelayMs > 0 ? state.buildDelayMs : 400;
          setTimeout(markTagged, lateDelay);
          return;
        }
        if (state.buildDelayMs > 0) {
          setTimeout(finishBuild, state.buildDelayMs);
          return;
        }
        finishBuild();
        return;
      }

      if (method === 'GET' && pathname === '/images/json') {
        const list = state.imagesList.map((x) => ({
          ...x,
          RepoTags: Array.isArray(x.RepoTags) ? [...x.RepoTags] : [],
        }));
        const seenTags = new Set();
        for (const x of list) for (const t of (x.RepoTags || [])) seenTags.add(t);
        for (const [tag, info] of state.images.entries()) {
          if (seenTags.has(tag)) continue;
          if (tag === 'aiwork-gateway:latest' && list.some((x) => (x.RepoTags || []).includes(tag))) continue;
          seenTags.add(tag);
          list.push({ Id: info.Id, RepoTags: [tag], Labels: info.Labels || {} });
        }
        return respondJson(res, 200, list);
      }

      let m = /^\/images\/([^/]+)\/json$/.exec(pathname);
      if (method === 'GET' && m) {
        if (state.failImageInspect) return respondJson(res, 500, { message: 'simulated image inspect failure' });
        const ref = decodeURIComponent(m[1]);
        const rec = findImageRecordByRef(ref);
        if (!rec) return respondJson(res, 404, { message: 'No such image' });
        return respondJson(res, 200, {
          Id: rec.Id,
          RepoTags: rec.RepoTags,
          Config: { Labels: rec.Labels || {} },
          Labels: rec.Labels || {},
        });
      }

      m = /^\/images\/([^/]+)\/tag$/.exec(pathname);
      if (method === 'POST' && m) {
        const ref = decodeURIComponent(m[1]);
        const repo = query.repo || '';
        const tag = query.tag || '';
        if (!repo || !tag) return respondJson(res, 400, { message: 'repo and tag required' });
        const full = `${repo}:${tag}`;
        let rec = findImageRecordByRef(ref);
        let id = rec ? rec.Id : null;
        if (!id) {
          // 允许按不存在的 sha256 ID 模拟真实宿主机镜像（容器正在运行的旧镜像 ID）
          if (/^sha256:[A-Za-z0-9_.:-]+$/.test(ref)) id = ref;
          else return respondJson(res, 404, { message: 'No such image' });
        }
        state.images.set(full, { Id: id });
        let updated = false;
        for (const x of state.imagesList) {
          if (x && x.Id === id) {
            if (!Array.isArray(x.RepoTags)) x.RepoTags = [];
            if (!x.RepoTags.includes(full)) x.RepoTags.push(full);
            updated = true;
          }
        }
        return respondJson(res, 201, { Id: id, updated });
      }

      m = /^\/images\/(.+)$/.exec(pathname);
      if (method === 'DELETE' && m) {
        const ref = decodeURIComponent(m[1]);
        if (state.failImageDelete) return respondJson(res, 500, { message: 'simulated image delete failure' });
        state.images.delete(ref);
        for (const [tag, info] of [...state.images.entries()]) {
          if (info && info.Id === ref) state.images.delete(tag);
        }
        for (const x of state.imagesList) {
          if (!x || !Array.isArray(x.RepoTags)) continue;
          if (x.Id === ref) x.RepoTags = [];
          else x.RepoTags = x.RepoTags.filter((t) => t !== ref);
        }
        state.imagesList = state.imagesList.filter((x) => !x || !Array.isArray(x.RepoTags) || x.RepoTags.length > 0);
        return respondJson(res, 200, [{ Untagged: ref }]);
      }

      if (method === 'GET' && pathname === '/containers/json') {
        if (state.failContainerList) return respondJson(res, 500, { message: 'simulated container list failure' });
        const list = [];
        for (const rec of state.containers.values()) {
          list.push({
            Id: rec.id || 'container-id-unknown',
            Names: [`/${rec.name}`],
            Image: (rec.inspect && rec.inspect.Image) || (rec.payload && rec.payload.Image) || 'aiwork-gateway:latest',
            Created: rec.createdAt || Math.floor(Date.now() / 1000),
            State: rec.running ? 'running' : 'exited',
          });
        }
        return respondJson(res, 200, list);
      }

      if (method === 'POST' && pathname === '/containers/create') {
        const name = query.name || '';
        if (state.failCreate) {
          return respondJson(res, 500, { message: 'simulated create failure' });
        }
        if (state.containers.has(name)) {
          return respondJson(res, 409, { message: `Conflict. The container name "/${name}" is already in use` });
        }
        let payload;
        try { payload = JSON.parse(body.toString('utf8')); } catch (_) {
          return respondJson(res, 400, { message: 'invalid json body' });
        }
        const rec = {
          name,
          old: false,
          running: false,
          newlyCreated: true,
          id: `new-container-id-${state.nextContainerSeq++}`,
          imageId: resolveImageIdByRef(payload.Image) || payload.Image,
          payload,
          createdAt: Math.floor(Date.now() / 1000),
        };
        state.containers.set(name, rec);
        state.lastCreated = rec;
        // 注入创建响应超时/响应丢失：容器已经实际创建，仅响应未按预期返回
        if (state.dropCreateResponse) {
          try { res.destroy(); } catch (_) {}
          return;
        }
        if (state.createDelayMs > 0) {
          setTimeout(() => respondJson(res, 201, { Id: rec.id, Warnings: [] }), state.createDelayMs);
          return;
        }
        return respondJson(res, 201, { Id: rec.id, Warnings: [] });
      }

      m = /^\/containers\/([^/]+)\/json$/.exec(pathname);
      if (method === 'GET' && m) {
        const name = decodeURIComponent(m[1]);
        const rec = findContainer(name);
        if (!rec) return respondJson(res, 404, { message: `No such container: ${name}` });
        if (rec.old) return respondJson(res, 200, rec.inspect);
        return respondJson(res, 200, newInspectFor(rec));
      }

      m = /^\/containers\/([^/]+)\/stop$/.exec(pathname);
      if (method === 'POST' && m) {
        const name = decodeURIComponent(m[1]);
        const rec = findContainer(name);
        if (!rec) return respondJson(res, 404, { message: `No such container: ${name}` });
        if (state.failStop) {
          return respondJson(res, 500, { message: 'simulated stop failure' });
        }
        if (!rec.running) return respondJson(res, 304, { message: 'container already stopped' });
        rec.running = false;
        if (rec.old) rec.inspect.State = { Status: 'exited', Running: false };
        res.writeHead(204);
        res.end();
        return;
      }

      m = /^\/containers\/([^/]+)\/rename$/.exec(pathname);
      if (method === 'POST' && m) {
        const oldName = decodeURIComponent(m[1]);
        const newName = query.name || '';
        const rec = findContainer(oldName);
        if (!rec) return respondJson(res, 404, { message: `No such container: ${oldName}` });
        if (state.failRename) {
          return respondJson(res, 500, { message: 'simulated rename failure' });
        }
        if (!newName || state.containers.has(newName)) {
          return respondJson(res, 409, { message: 'rename conflict' });
        }
        state.containers.delete(oldName);
        rec.name = newName;
        state.containers.set(newName, rec);
        res.writeHead(204);
        res.end();
        return;
      }

      m = /^\/containers\/([^/]+)\/start$/.exec(pathname);
      if (method === 'POST' && m) {
        const name = decodeURIComponent(m[1]);
        const rec = findContainer(name);
        if (!rec) return respondJson(res, 404, { message: `No such container: ${name}` });
        const failStart = state.startMode === 'all'
          || ((state.startMode === 'fail' || state.startMode === 'fail_new') && rec.newlyCreated)
          || (state.startMode === 'fail_old' && rec.old)
          || (typeof state.failStart === 'function' && state.failStart(rec) === true);
        if (failStart) {
          return respondJson(res, 500, { message: 'simulated start failure' });
        }
        if (rec.running) return respondJson(res, 304, { message: 'already started' });
        rec.running = true;
        if (rec.old) rec.inspect.State = { Status: 'running', Running: true, Health: { Status: 'healthy' } };
        else {
          rec.startedAt = Date.now();
          state.lastNewStartedAt = rec.startedAt;
        }
        res.writeHead(204);
        res.end();
        return;
      }

      m = /^\/containers\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && m) {
        const name = decodeURIComponent(m[1]);
        const rec = findContainer(name);
        if (!rec) return respondJson(res, 404, { message: `No such container: ${name}` });
        if (state.failDelete) return respondJson(res, 500, { message: 'simulated delete failure' });
        state.containers.delete(name);
        res.writeHead(204);
        res.end();
        return;
      }

      respondJson(res, 404, { message: `unhandled ${method} ${pathname}` });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    state,
    base: `http://127.0.0.1:${server.address().port}`,
    containerName,
    oldInspect,
    stop() {
      try { server.closeAllConnections(); } catch (_) {}
      return new Promise((resolve) => server.close(resolve));
    },
    requestsOf(method, pathRe) {
      return state.requests.filter((r) => r.method === method && pathRe.test(r.path));
    },
    /** 测试夹具：把当前主容器搬到备份名（模拟停机/重命名后执行器崩溃或遗留备份）。 */
    moveMainToBackup(backupName, { running = false } = {}) {
      const main = state.containers.get(containerName);
      if (!main) throw new Error('mock docker 中没有主容器可搬移');
      state.containers.delete(containerName);
      main.name = backupName;
      main.running = running;
      if (main.old) {
        main.inspect.State = running
          ? { Status: 'running', Running: true, Health: { Status: 'healthy' } }
          : { Status: 'exited', Running: false };
      } else if (!running) {
        main.inspectCount = 0;
      }
      state.containers.set(backupName, main);
      return main;
    },
    /** 测试夹具：直接把旧容器搬到备份名（模拟重命名后执行器崩溃）。 */
    moveOldToBackup(backupName, options = {}) {
      const main = state.containers.get(containerName);
      if (!main || !main.old) throw new Error('mock docker 中没有旧主容器可搬移');
      return this.moveMainToBackup(backupName, options);
    },
    /** 测试夹具：放置一个失败的新容器占着主容器名。 */
    addFailedMainContainer(name = containerName, { running = true } = {}) {
      const rec = {
        name,
        old: false,
        running,
        newlyCreated: true,
        id: `failed-new-${state.nextContainerSeq++}`,
        payload: { Image: 'aiwork-gateway:update-v9.9.9-failed' },
        createdAt: Math.floor(Date.now() / 1000),
      };
      state.containers.set(name, rec);
      return rec;
    },
    /** 测试夹具：直接放置一个指定名称/创建时间的旧容器（用于构造多个遗留备份或异常命名的容器）。 */
    addBackupContainer(name, { running = false, createdAt = Math.floor(Date.now() / 1000), id = null } = {}) {
      const inspect = baseOldInspect(containerName);
      inspect.Id = id || `old-backup-id-${name}`;
      inspect.Image = `sha256:image-${name}`;
      inspect.Name = `/${name}`;
      inspect.State = running
        ? { Status: 'running', Running: true, Health: { Status: 'healthy' } }
        : { Status: 'exited', Running: false };
      const rec = {
        name,
        old: true,
        running,
        newlyCreated: false,
        inspect,
        id: inspect.Id,
        createdAt,
      };
      state.containers.set(name, rec);
      return rec;
    },
  };
}

// ---- 执行器进程与应用状态辅助 ----

function startExecutor(dataDir, env) {
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'src', 'update-executor.js')], {
    cwd: ROOT,
    env: {
      // 剔除宿主机可能污染版本口径（GATEWAY_VERSION）与容器名判定（CONTAINER_NAME）的环境变量
      ...(({ GATEWAY_VERSION: _gv, CONTAINER_NAME: _cn, ...rest }) => rest)(process.env),
      GATEWAY_DATA_DIR: dataDir,
      UPDATE_SOURCE_REPO: REPO,
      // 测试固定 work 目录到临时数据目录内，便于断言临时解包目录已清理（生产默认在执行器私有 tmp 目录）。
      UPDATE_EXECUTOR_WORK_DIR: path.join(dataDir, 'update-work'),
      QUIET: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  let exited = false;
  child.stdout.on('data', (d) => { logs += d.toString('utf8'); });
  child.stderr.on('data', (d) => { logs += d.toString('utf8'); });
  child.on('exit', () => { exited = true; });
  return {
    child,
    logs: () => logs,
    stop: () => new Promise((resolve) => {
      if (exited || child.exitCode !== null) return resolve();
      let settled = false;
      const finish = () => { if (settled) return; settled = true; resolve(); };
      child.once('exit', finish);
      try { child.kill('SIGTERM'); } catch (_) { finish(); }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} finish(); }, 2000).unref();
    }),
  };
}

function renameReplacing(from, to) {
  // Windows 上目标文件正被其他进程短暂读取时 rename 可能返回 EPERM/EBUSY，稍等重试
  const sleepCell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 40; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = err && err.code;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || i === 39) throw err;
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
}

function writeJsonAtomic(filePath, value) {
  const tmp = `${filePath}.tmp-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  renameReplacing(tmp, filePath);
}

function writeGatewayState(dataDir, targetVersion, options = {}) {
  const now = new Date().toISOString();
  const latestVersion = options.latestVersion !== undefined ? options.latestVersion : targetVersion;
  const stagedVersion = options.stagedVersion !== undefined ? options.stagedVersion : targetVersion;
  const state = {
    schemaVersion: 1,
    currentVersion: options.currentVersion !== undefined ? options.currentVersion : '1.3.0',
    latestVersion,
    latestTag: latestVersion ? `v${latestVersion}` : null,
    staged: options.staged === false || stagedVersion == null ? null : {
      version: stagedVersion,
      tag: `v${stagedVersion}`,
      sha256: 'a'.repeat(64),
      bytes: 1024,
      preparedAt: now,
    },
    pendingRequest: null,
  };
  if (options.omitLatest) delete state.latestVersion;
  writeJsonAtomic(path.join(dataDir, 'update-state.json'), state);
}

function writeRequest(dataDir, req, options = {}) {
  const request = {
    schemaVersion: 1,
    requestedAt: new Date().toISOString(),
    ...req,
  };
  writeJsonAtomic(path.join(dataDir, 'update-request.json'), request);
  // 正常 apply 夹具默认同步一份匹配的网关状态（staged/latest=目标版本），
  // 需要测试缺失/损坏/不一致状态时用 syncGatewayState:false 自行写入。
  if (options.syncGatewayState !== false && request.action === 'apply'
    && typeof request.targetVersion === 'string'
    && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(request.targetVersion)) {
    writeGatewayState(dataDir, request.targetVersion, options.gatewayState || {});
  }
}

function staleExecutorState(extra = {}) {
  return {
    schemaVersion: 1,
    heartbeatAt: '2020-01-01T00:00:00.000Z',
    pid: 4242,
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

function writeExecutorState(dataDir, value) {
  writeJsonAtomic(path.join(dataDir, 'update-executor.json'), value);
}

function readExecutorState(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'update-executor.json'), 'utf8'));
}

async function waitOperation(dataDir, id, status = 'succeeded', timeoutMs = 8000) {
  let last = null;
  try {
    return await waitFor(() => {
      try {
        const st = readExecutorState(dataDir);
        last = st.operation;
        if (st.operation && st.operation.id === id && st.operation.status === status) return st;
      } catch (_) {}
      return null;
    }, timeoutMs, `操作 ${id} 进入 ${status}`);
  } catch (err) {
    err.message += `（最后操作：${JSON.stringify(last)}）`;
    throw err;
  }
}

function listDir(dir) {
  try { return fs.readdirSync(dir).sort(); } catch (_) { return []; }
}

function fastEnv(sourceBase, dockerBase, extra = {}) {
  return {
    CONTAINER_NAME: 'aiwork',
    UPDATE_DOCKER_ENDPOINT: dockerBase,
    UPDATE_SOURCE_API_BASE: sourceBase,
    UPDATE_SOURCE_DOWNLOAD_BASE: sourceBase,
    UPDATE_EXECUTOR_HEARTBEAT_MS: '80',
    UPDATE_EXECUTOR_POLL_MS: '30',
    UPDATE_EXECUTOR_STOP_TIMEOUT_MS: '500',
    UPDATE_EXECUTOR_STABLE_WINDOW_MS: '220',
    UPDATE_EXECUTOR_HEALTH_POLL_MS: '25',
    UPDATE_EXECUTOR_HEALTH_TIMEOUT_MS: '2500',
    UPDATE_EXECUTOR_BUILD_TIMEOUT_MS: '4000',
    UPDATE_EXECUTOR_DOWNLOAD_TIMEOUT_MS: '3000',
    UPDATE_EXECUTOR_CHECK_TIMEOUT_MS: '2000',
    UPDATE_EXECUTOR_CREATE_TIMEOUT_MS: '4000',
    UPDATE_EXECUTOR_LATE_IMAGE_CLEANUP_MS: '600000',
    UPDATE_APPLY_PENDING_TIMEOUT_MS: '600000',
    ...extra,
  };
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------

async function testDefaults() {
  console.log('[Test 0] 执行器默认配置与安全边界...');
  const mod = require('../src/update-executor');
  assert.strictEqual(mod.DEFAULT_CONTAINER_NAME, 'aiwork');
  assert.strictEqual(mod.DEFAULT_DOCKER_ENDPOINT, 'unix:///var/run/docker.sock');
  assert.strictEqual(mod.DEFAULT_STABLE_WINDOW_MS, 30 * 1000, '稳定观察窗口默认 30 秒');
  assert.strictEqual(mod.DEFAULT_STOP_TIMEOUT_MS, 15 * 1000, '优雅停机等待默认 15 秒');
  assert.strictEqual(mod.DEFAULT_HEARTBEAT_MS, 10 * 1000, '心跳默认每 10 秒');
  assert.strictEqual(mod.DEFAULT_API_BASE, 'https://api.github.com');
  assert.strictEqual(mod.DEFAULT_DOWNLOAD_BASE, 'https://github.com');
  assert.strictEqual(mod.DEFAULT_REPO, 'PrefixGoat/AiWork2API');
  assert.strictEqual(mod.STATE_FILENAME, 'update-executor.json');
  assert.strictEqual(mod.REQUEST_FILENAME, 'update-request.json');
  const src = fs.readFileSync(path.join(ROOT, 'src', 'update-executor.js'), 'utf8');
  assert.ok(!/child_process|execFileSync|spawnSync|docker\s+build/.test(src), '执行器不得依赖 docker CLI 或外部命令');
  const probe = new mod.UpdateExecutor({
    dataDir: path.join(os.tmpdir(), 'aiwork-workroot-probe-data'),
    containerName: 'aiwork',
    dockerEndpoint: 'http://127.0.0.1:1',
    apiBase: 'http://127.0.0.1:1',
    downloadBase: 'http://127.0.0.1:1',
  });
  const probeData = path.resolve(probe.dataDir);
  const probeWork = path.resolve(probe.workRoot);
  assert.ok(!(probeWork === probeData || probeWork.startsWith(probeData + path.sep)),
    '执行器构建工作目录不得位于与网关共享的数据卷内');
  assert.ok(probeWork.startsWith(path.resolve(os.tmpdir()) + path.sep), '默认构建工作目录应位于执行器私有临时根目录');
  console.log('  ✓ 默认容器名 / Docker 端点 / 时长 / 更新源 / 文件名 / 无 CLI 依赖 / 构建目录隔离');
}

async function testHeartbeatAndStateIsolation() {
  console.log('[Test 1] 心跳与自有状态文件周期原子写入 / 与网关状态分离...');
  const dir = tmpDir('aiwork-exec-hb-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // 预置网关状态文件，验证执行器不覆盖它
  const gatewayState = '{"schemaVersion":1,"currentVersion":"1.3.0","latestVersion":"1.3.1"}';
  fs.writeFileSync(path.join(dataDir, 'update-state.json'), gatewayState, 'utf8');
  const source = await startMockSource();
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    const first = await waitFor(() => {
      try {
        const st = readExecutorState(dataDir);
        return st.heartbeatAt ? st : null;
      } catch (_) { return null; }
    }, 4000, '执行器写入首次心跳');
    assert.ok(Number.isFinite(Date.parse(first.heartbeatAt)), '心跳应为合法时间');
    assert.strictEqual(first.schemaVersion, 1);
    assert.strictEqual(first.containerName, 'aiwork');
    assert.ok(Array.isArray(first.handledRequestIds));
    assert.strictEqual(first.operation, null);
    assert.ok(fs.existsSync(path.join(dataDir, 'update-executor.json')));

    // 周期刷新心跳
    const second = await waitFor(() => {
      try {
        const st = readExecutorState(dataDir);
        return st.heartbeatAt !== first.heartbeatAt ? st : null;
      } catch (_) { return null; }
    }, 3000, '心跳周期刷新');
    assert.ok(Date.parse(second.heartbeatAt) >= Date.parse(first.heartbeatAt));

    // 执行器不得改动网关状态文件；数据目录不残留原子写临时文件
    assert.strictEqual(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'), gatewayState,
      '执行器与网关各自只写自己的状态文件');
    const files = listDir(dataDir);
    assert.ok(files.includes('update-executor.json'));
    assert.ok(!files.some((f) => f.includes('.tmp')), `不应残留临时文件：${files.join(', ')}`);

    // 不存在的请求忽略且不产生操作
    assert.strictEqual(readExecutorState(dataDir).operation, null);
    assert.ok(fs.existsSync(path.join(dataDir, 'update-state.json')));
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testSuccessfulApply() {
  console.log('[Test 2] 成功应用全链路：自行校验/下载源码包 → 构建唯一镜像 → 保留配置替换 → 健康稳定 → 清理...');
  const dir = tmpDir('aiwork-exec-ok-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // 网关暂存一个版本不符的伪造包：执行器必须不信任、不使用它
  fs.mkdirSync(path.join(dataDir, 'updates'), { recursive: true });
  const fakeStaged = makeArchive(sourceEntries('9.9.9'));
  fs.writeFileSync(path.join(dataDir, 'updates', 'staged-source.tar.gz'), fakeStaged);
  writeJsonAtomic(path.join(dataDir, 'update-state.json'), {
    schemaVersion: 1,
    currentVersion: '1.3.0',
    latestVersion: '1.3.1',
    latestTag: 'v1.3.1',
    staged: {
      version: '1.3.1', tag: 'v1.3.1', sha256: 'a'.repeat(64), bytes: 1024,
      preparedAt: new Date().toISOString(),
    },
  });

  const source = await startMockSource();
  const notes = '本次更新：\n- 新增可选更新执行器\n- 修复 <b>HTML</b> 说明展示';
  source.setRelease('1.3.1', notes);
  source.setArchive('v1.3.1', makeArchive(sourceEntries('1.3.1')));
  const docker = await startMockDocker({
    imagesList: [
      { Id: 'sha256:base-old', RepoTags: ['aiwork-gateway:latest'] },
      { Id: 'sha256:older-managed', RepoTags: [managedTag('aiwork', '1.2.0', 'deadbeef-old')] },
      { Id: 'sha256:unrelated', RepoTags: ['node:22-bookworm-slim'] },
    ],
  });
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '执行器心跳就绪');

    const id = 'req-apply-success-0001';
    writeRequest(dataDir, { id, action: 'apply', targetVersion: '1.3.1' });
    const done = await waitOperation(dataDir, id, 'succeeded', 9000);
    // 成功状态先落盘，备份容器与旧镜像清理随后异步完成：等清理收尾完成再断言容器/镜像与构建目录
    await waitFor(() => listDir(path.join(dataDir, 'update-work')).length === 0
      && (readExecutorState(dataDir).pendingImageCleanup || []).length === 0
      && ![...docker.state.containers.keys()].some((n) => n.includes('update-backup-')), 4000, '成功后清理收尾完成');

    // ---- 操作与版本记录 ----
    assert.strictEqual(done.operation.action, 'apply');
    assert.strictEqual(done.operation.targetVersion, '1.3.1');
    assert.strictEqual(done.operation.phase, 'done');
    assert.strictEqual(done.operation.rolledBack, false);
    assert.ok(Number.isFinite(Date.parse(done.operation.startedAt)));
    assert.ok(Number.isFinite(Date.parse(done.operation.finishedAt)));
    assert.ok(done.operation.finishedAt >= done.operation.startedAt);
    assert.ok(done.handledRequestIds.includes(id), '应记录最近处理的请求 ID');

    assert.strictEqual(done.currentVersion, '1.3.1', '记录当前版本');
    assert.strictEqual(done.previousVersion, '1.3.0', '记录上一版本');
    assert.ok(done.currentImage.startsWith(`${managedImagePrefixFor('aiwork')}v1.3.1-`), '唯一标签应包含实例标识与目标版本');
    assert.ok(done.currentImage.includes(id ? sha256(id).slice(0, 8) : ''), '唯一标签应包含请求后缀');
    assert.ok(/^sha256:new-image-1-/.test(done.currentImageId));
    // 旧容器 Config.Image 是可变的 aiwork-gateway:latest：不得把它当上一版本镜像依据，
    // 必须记录不可变镜像 ID 并把旧镜像纳管为本实例受管 tag
    assert.notStrictEqual(done.previousImage, 'aiwork-gateway:latest');
    assert.ok(done.previousImage.startsWith(`${managedImagePrefixFor('aiwork')}v1.3.0-`), '上一版本应记录本实例受管 tag');
    assert.strictEqual(done.previousImageId, 'sha256:old-image-id', '上一版本应记录不可变镜像 ID');
    const adoptReqs = docker.state.requests.filter((r) => r.method === 'POST' && /^\/images\/.+\/tag$/.test(r.path));
    assert.strictEqual(adoptReqs.length, 1, '应把旧容器镜像按不可变 ID 纳管为本实例受管 tag');
    assert.strictEqual(adoptReqs[0].query.repo, 'aiwork-gateway');
    assert.ok(adoptReqs[0].query.tag.startsWith(`update-${sanitizeInstanceId('aiwork')}-v1.3.0-`));
    assert.strictEqual(done.whatsNew.version, '1.3.1');
    assert.strictEqual(done.whatsNew.notes, notes, '本次更新说明应来自 Release 正文');
    assert.ok(Number.isFinite(Date.parse(done.whatsNew.appliedAt)));

    // ---- 更新源请求：自行获取 Release 与源码包，不带凭据 ----
    assert.ok(source.state.requests.some((r) => r.path === `/repos/${REPO}/releases`), '应自行获取 Release 元数据');
    const archiveReqs = source.state.requests.filter((r) => r.path === `/${REPO}/archive/refs/tags/v1.3.1.tar.gz`);
    assert.strictEqual(archiveReqs.length, 1, '应自行下载一次官方源码包');
    for (const r of source.state.requests) {
      assert.strictEqual(r.headers.authorization, undefined, '更新源请求不得携带凭据');
      assert.strictEqual(r.headers.cookie, undefined, '更新源请求不得携带 Cookie');
    }
    // 伪造暂存包保持原样（未被用作构建输入）
    assert.deepStrictEqual(fs.readFileSync(path.join(dataDir, 'updates', 'staged-source.tar.gz')), fakeStaged);
    assert.deepStrictEqual(listDir(path.join(dataDir, 'update-work')), [], '临时解包目录应清理');

    // ---- Docker 构建：唯一标签 + 构建上下文内容 ----
    assert.strictEqual(docker.state.builds.length, 1);
    const build = docker.state.builds[0];
    assert.strictEqual(build.tag, done.currentImage);
    const names = build.entries.map((e) => e.name.replace(/\/$/, ''));
    assert.ok(names.includes('package.json'), `构建上下文应包含 package.json：${names.join(', ')}`);
    assert.ok(names.includes('Dockerfile'));
    assert.ok(names.includes('src/api-bridge.js'));
    assert.ok(names.includes('scripts/check-syntax.js'));
    const pkgEntry = build.entries.find((e) => e.name === 'package.json');
    assert.strictEqual(JSON.parse(pkgEntry.content.toString('utf8')).version, '1.3.1',
      '构建上下文必须来自执行器自行校验的官方源码包');
    assert.ok(!names.some((n) => n.startsWith('AiWork2API-')), '构建上下文应去掉归档顶层目录');
    assert.strictEqual(build.headers['content-type'], 'application/x-tar');

    // ---- Docker 替换顺序与配置保留 ----
    const reqs = docker.state.requests;
    const idx = (pred) => reqs.findIndex(pred);
    const buildIdx = idx((r) => r.method === 'POST' && r.path === '/build');
    // 启动恢复阶段也会查询主容器状态；此处取构建完成后的配置读取
    const inspectOldIdx = reqs.findIndex((r, i) => i > buildIdx && r.method === 'GET' && r.path === '/containers/aiwork/json');
    const stopIdx = idx((r) => r.method === 'POST' && r.path === '/containers/aiwork/stop');
    const renameIdx = idx((r) => r.method === 'POST' && r.path === '/containers/aiwork/rename');
    const createIdx = idx((r) => r.method === 'POST' && r.path === '/containers/create');
    const startIdx = idx((r) => r.method === 'POST' && r.path === '/containers/aiwork/start');
    assert.ok(buildIdx >= 0 && inspectOldIdx >= 0 && stopIdx >= 0 && renameIdx >= 0 && createIdx >= 0 && startIdx >= 0);
    assert.ok(buildIdx < inspectOldIdx, '构建阶段不得触碰运行中的旧容器');
    assert.ok(inspectOldIdx < stopIdx, '应先读取旧容器配置再停机');
    assert.ok(stopIdx < renameIdx, '应先优雅停机再重命名备份');
    assert.ok(renameIdx < createIdx, '应先备份旧容器再创建同名新容器');
    assert.ok(createIdx < startIdx, '应先创建再启动新容器');

    const stopReq = reqs[stopIdx];
    assert.strictEqual(stopReq.query.t, '1', '优雅停机等待应按配置传给 Docker stop');

    const renameReq = reqs[renameIdx];
    const backupName = renameReq.query.name;
    assert.ok(backupName && backupName !== 'aiwork', '旧容器应重命名为备份名');
    assert.ok(backupName.includes('aiwork') && backupName.includes('backup'));

    const createReq = reqs[createIdx];
    assert.strictEqual(createReq.query.name, 'aiwork', '新容器应沿用原容器名');
    const payload = docker.state.lastCreated.payload;
    const old = docker.oldInspect;
    assert.strictEqual(payload.Image, done.currentImage, '新容器应使用新构建的唯一标签镜像');
    assert.deepStrictEqual(payload.Env, old.Config.Env, '必须保留环境变量');
    // 版本标签应改写为目标版本，使新容器 inspect 可识别运行版本（旧标签照旧保留）
    const expectedLabels = { ...old.Config.Labels, 'org.opencontainers.image.version': '1.3.1' };
    assert.deepStrictEqual(payload.Labels, expectedLabels, '必须保留标签且版本标签更新为目标版本');
    assert.deepStrictEqual(payload.Entrypoint, old.Config.Entrypoint, '必须保留入口');
    assert.strictEqual(payload.Cmd, old.Config.Cmd);
    assert.strictEqual(payload.WorkingDir, old.Config.WorkingDir);
    assert.deepStrictEqual(payload.ExposedPorts, old.Config.ExposedPorts);
    assert.deepStrictEqual(payload.Volumes, old.Config.Volumes);
    assert.deepStrictEqual(payload.Healthcheck, old.Config.Healthcheck, '应保留健康检查配置');
    assert.deepStrictEqual(payload.HostConfig.Binds, old.HostConfig.Binds, '必须保留数据卷绑定');
    assert.deepStrictEqual(payload.HostConfig.Mounts, old.HostConfig.Mounts, '必须保留挂载');
    assert.deepStrictEqual(payload.HostConfig.PortBindings, old.HostConfig.PortBindings, '必须保留端口映射');
    assert.deepStrictEqual(payload.HostConfig.RestartPolicy, old.HostConfig.RestartPolicy, '必须保留重启策略');
    assert.strictEqual(payload.HostConfig.NetworkMode, old.HostConfig.NetworkMode, '必须保留网络模式');
    assert.ok(payload.NetworkingConfig && payload.NetworkingConfig.EndpointsConfig
      && payload.NetworkingConfig.EndpointsConfig.aiwork_default, '必须保留网络连接');
    assert.deepStrictEqual(payload.HostConfig.LogConfig, old.HostConfig.LogConfig);

    // ---- 健康检查 + 稳定窗口：成功时间必须在启动且通过健康检查之后持续观察满窗口 ----
    assert.ok(docker.state.lastNewStartedAt, '新容器应已启动');
    const finishedMs = Date.parse(done.operation.finishedAt);
    assert.ok(finishedMs - docker.state.lastNewStartedAt >= 220 - 10,
      `稳定观察窗口应满足（实际 ${finishedMs - docker.state.lastNewStartedAt}ms）`);

    // ---- 备份容器已清理，新容器成为当前容器 ----
    const containers = [...docker.state.containers.values()];
    assert.ok(!containers.some((c) => c.name === backupName), '成功后应移除备份容器');
    const current = docker.state.containers.get('aiwork');
    assert.ok(current && !current.old && current.running, '新容器应以原容器名运行');
    const backupDeletes = docker.requestsOf('DELETE', new RegExp(`^/containers/${backupName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    assert.strictEqual(backupDeletes.length, 1, '应删除备份容器');

    // ---- 过早镜像清理：保留新镜像与上一版本镜像，删除更早的管理镜像 ----
    const deletedImages = docker.requestsOf('DELETE', /^\/images\/.+/).map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    assert.ok(deletedImages.includes(managedTag('aiwork', '1.2.0', 'deadbeef-old')), `应清理更早的本实例更新镜像：${deletedImages}`);
    assert.ok(!deletedImages.includes(done.currentImage), '不得删除当前版本镜像');
    assert.ok(!deletedImages.includes(done.previousImage), '不得删除上一版本受管镜像');
    assert.ok(!deletedImages.includes('aiwork-gateway:latest'), '不得删除原始可变 tag 镜像');
    assert.ok(!deletedImages.includes('node:22-bookworm-slim'), '不得触碰非本功能管理的镜像');

    // ---- 幂等：重复请求文件不重复执行 ----
    const buildsBefore = docker.state.builds.length;
    const reqCountBefore = docker.state.requests.length;
    writeRequest(dataDir, { id, action: 'apply', targetVersion: '1.3.1' });
    await DELAY(300);
    assert.strictEqual(docker.state.builds.length, buildsBefore, '重复请求不得重复构建');
    assert.strictEqual(docker.state.requests.length, reqCountBefore, '重复请求不得重复操作容器');
    assert.strictEqual(readExecutorState(dataDir).operation.id, id);
    assert.strictEqual(readExecutorState(dataDir).operation.status, 'succeeded');
    assert.ok(!listDir(dataDir).some((f) => f.includes('.tmp')), '状态文件原子写后不应残留临时文件');

    // ---- 执行器重启后同一请求也不重复执行 ----
    await exe.stop();
    const exe2 = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      await waitFor(() => {
        try {
          const st = readExecutorState(dataDir);
          return st.pid !== done.pid && st.heartbeatAt ? st : null;
        } catch (_) { return null; }
      }, 3000, '重启后的执行器写心跳');
      await DELAY(300);
      assert.strictEqual(docker.state.builds.length, buildsBefore, '重启后不得重复执行已处理请求');
      const restartWrites = docker.state.requests.slice(reqCountBefore).filter((r) => r.method !== 'GET');
      assert.deepStrictEqual(restartWrites, [], '重启后只允许只读容器巡检，不得对容器/镜像执行写操作');
      const after = readExecutorState(dataDir);
      assert.strictEqual(after.currentVersion, '1.3.1', '重启后保留成功记录');
      assert.strictEqual(after.previousVersion, '1.3.0');
      assert.strictEqual(after.whatsNew.version, '1.3.1');
    } finally {
      await exe2.stop();
    }
    console.log('  ✓ 自行下载校验 / 构建上下文 / 配置保留 / 健康稳定窗口 / 备份与旧镜像清理 / 重复与重启幂等');
  } finally {
    await exe.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testInvalidRequestsAndUnsafeArchive() {
  console.log('[Test 3] 无效目标 / 正式版不存在 / 版本不符 / 不安全归档拒绝且不触碰容器...');
  const dir = tmpDir('aiwork-exec-invalid-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.3.2', 'notes 1.3.2');
  source.setArchive('v1.3.2', makeArchive(sourceEntries('9.9.9'))); // 版本不符
  source.setRelease('1.3.3', 'notes 1.3.3');
  source.setArchive('v1.3.3', makeArchive([
    ...sourceEntries('1.3.3'),
    { name: 'AiWork2API-1.3.3/src/link', type: '2', linkname: '/etc/passwd' },
  ]));
  source.setRelease('1.3.4', 'notes 1.3.4');
  source.setArchive('v1.3.4', makeArchive([
    ...sourceEntries('1.3.4'),
    { name: 'AiWork2API-1.3.4/../evil.txt', content: 'oops' },
  ]));
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    const assertOldUntouched = (label) => {
      assert.strictEqual(docker.state.builds.length, 0, `${label}: 不得构建镜像`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length, 0, `${label}: 不得停止旧容器`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, 0, `${label}: 不得重命名旧容器`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0, `${label}: 不得创建新容器`);
      const cur = docker.state.containers.get('aiwork');
      assert.ok(cur && cur.old && cur.running, `${label}: 旧容器应保持原样运行`);
    };

    // 1) 公开仓不存在的正式版本
    writeRequest(dataDir, { id: 'req-missing-release-1', action: 'apply', targetVersion: '9.9.9' });
    let st = await waitOperation(dataDir, 'req-missing-release-1', 'failed');
    assert.match(st.operation.message, /9\.9\.9|正式版本/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, false);
    assert.strictEqual(st.currentVersion, null);
    assertOldUntouched('发布不存在');

    // 2) 非法版本字符串
    const srcBefore = source.state.requests.length;
    writeRequest(dataDir, { id: 'req-bad-version-0002', action: 'apply', targetVersion: '../1.3.1' });
    st = await waitOperation(dataDir, 'req-bad-version-0002', 'failed');
    assert.match(st.operation.message, /版本/, st.operation.message);
    assert.strictEqual(source.state.requests.length, srcBefore, '非法版本不得请求更新源');
    assertOldUntouched('非法版本');

    // 3) 归档 package.json 版本与目标不一致
    writeRequest(dataDir, { id: 'req-archive-mismatch-3', action: 'apply', targetVersion: '1.3.2' });
    st = await waitOperation(dataDir, 'req-archive-mismatch-3', 'failed');
    assert.match(st.operation.message, /版本|9\.9\.9|不一致/, st.operation.message);
    assertOldUntouched('版本不一致');

    // 4) 符号链接
    writeRequest(dataDir, { id: 'req-archive-symlink-4', action: 'apply', targetVersion: '1.3.3' });
    st = await waitOperation(dataDir, 'req-archive-symlink-4', 'failed');
    assert.match(st.operation.message, /链接|不安全/, st.operation.message);
    assertOldUntouched('符号链接');

    // 5) 路径穿越
    writeRequest(dataDir, { id: 'req-archive-traversal-5', action: 'apply', targetVersion: '1.3.4' });
    st = await waitOperation(dataDir, 'req-archive-traversal-5', 'failed');
    assert.match(st.operation.message, /路径|穿越|不安全|\.\./, st.operation.message);
    assertOldUntouched('路径穿越');
    assert.strictEqual(fs.existsSync(path.join(dir, 'evil.txt')), false);
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'evil.txt')), false);

    // 6) 未知 action（回退不在本票实现范围）不触碰容器
    writeRequest(dataDir, { id: 'req-unsupported-rollback-6', action: 'rollback', targetVersion: '1.3.1' });
    st = await waitOperation(dataDir, 'req-unsupported-rollback-6', 'failed');
    assert.match(st.operation.message, /回退|支持/, st.operation.message);
    assertOldUntouched('未支持动作');

    // 7) 非法请求 ID 直接忽略
    writeJsonAtomic(path.join(dataDir, 'update-request.json'), {
      id: 'bad', action: 'apply', targetVersion: '1.3.1', requestedAt: new Date().toISOString(),
    });
    await DELAY(200);
    assert.strictEqual(readExecutorState(dataDir).operation.id, 'req-unsupported-rollback-6', '非法请求 ID 应被忽略');
    assert.deepStrictEqual(listDir(path.join(dataDir, 'update-work')), [], '拒绝后临时目录应清理');
    console.log('  ✓ 无效目标/非法版本/版本不符/符号链接/路径穿越/未知动作/非法 ID 全部拒绝且旧容器不受影响');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testBuildFailureKeepsOldContainer() {
  console.log('[Test 4] 构建失败不触碰运行中的旧容器，状态记录失败原因...');
  const dir = tmpDir('aiwork-exec-buildfail-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.3.5', 'notes 1.3.5');
  source.setArchive('v1.3.5', makeArchive(sourceEntries('1.3.5')));
  const docker = await startMockDocker();
  docker.state.buildMode = 'stream_error';
  docker.state.buildErrorText = 'RUN npm install failed: simulated';
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');
    writeRequest(dataDir, { id: 'req-build-failure-01', action: 'apply', targetVersion: '1.3.5' });
    const st = await waitOperation(dataDir, 'req-build-failure-01', 'failed');
    assert.strictEqual(st.operation.phase, 'building');
    assert.match(st.operation.message, /构建|simulated/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, false, '构建阶段失败无需回滚（旧容器未动）');
    assert.strictEqual(st.currentVersion, null);
    assert.strictEqual(st.previousVersion, null);
    assert.strictEqual(docker.state.builds.length, 1, '已尝试构建');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length, 0);
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, 0);
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0);
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/start$/).length, 0);
    const cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '构建失败后旧容器应继续运行');
    assert.deepStrictEqual(listDir(path.join(dataDir, 'update-work')), [], '构建失败后临时目录应清理');

    // 失败后可重试（新请求 ID）：修正构建端后成功
    docker.state.buildMode = 'ok';
    writeRequest(dataDir, { id: 'req-build-retry-0002', action: 'apply', targetVersion: '1.3.5' });
    const ok = await waitOperation(dataDir, 'req-build-retry-0002', 'succeeded');
    assert.strictEqual(ok.currentVersion, '1.3.5');
    assert.strictEqual(ok.previousVersion, '1.3.0');
    assert.strictEqual(docker.state.builds.length, 2);
    assert.notStrictEqual(docker.state.builds[0].tag, docker.state.builds[1].tag,
      '不同请求/版本构建的镜像标签必须唯一，不覆盖历史版本镜像');
    assert.ok(ok.currentImage.includes(sha256('req-build-retry-0002').slice(0, 8)));
    console.log('  ✓ 构建失败旧容器不中断 / 原因可读 / 可重试成功');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testFailureAfterReplacementRestoresOldContainer() {
  console.log('[Test 5] 启动失败与稳定窗口退出：不得伪报成功，恢复旧容器并记录失败...');
  const dir = tmpDir('aiwork-exec-failrestore-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.3.6', 'notes 1.3.6');
  source.setArchive('v1.3.6', makeArchive(sourceEntries('1.3.6')));
  source.setRelease('1.3.7', 'notes 1.3.7');
  source.setArchive('v1.3.7', makeArchive(sourceEntries('1.3.7')));
  const docker = await startMockDocker();
  docker.state.startMode = 'fail';
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    // 1) 新容器启动失败 → 清理新容器、恢复备份旧容器
    writeRequest(dataDir, { id: 'req-start-failure-01', action: 'apply', targetVersion: '1.3.6' });
    let st = await waitOperation(dataDir, 'req-start-failure-01', 'failed');
    assert.strictEqual(st.operation.phase, 'starting');
    assert.match(st.operation.message, /启动新容器失败|simulated/, st.operation.message);
    assert.match(st.operation.message, /恢复|回滚/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '基础恢复成功应标记 rolledBack');
    assert.strictEqual(st.currentVersion, null, '失败不得写入新版本');
    assert.strictEqual(st.previousVersion, null);
    assert.strictEqual(st.whatsNew, null);
    let cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '旧容器应恢复原名并重新运行');
    assert.strictEqual([...docker.state.containers.values()].length, 1, '新容器应被清理，仅保留恢复后的旧容器');
    // 备份容器最终已改回原名
    assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /backup/.test(r.path)),
      '恢复应通过重命名而非删除备份');

    // 2) 新容器先健康、稳定窗口内退出 → 判定失败、清理新容器并恢复旧容器
    docker.state.startMode = 'ok';
    docker.state.behavior.healthyAfterPolls = 1;
    docker.state.behavior.exitAfterHealthyPolls = 1; // 第一次 healthy 后下一次 inspect 退出
    writeRequest(dataDir, { id: 'req-stable-window-exit-2', action: 'apply', targetVersion: '1.3.7' });
    st = await waitOperation(dataDir, 'req-stable-window-exit-2', 'failed');
    assert.match(st.operation.message, /未保持运行|退出|状态/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '稳定窗口失败应恢复旧容器');
    assert.strictEqual(st.currentVersion, null, '稳定窗口失败不得伪报成功');
    assert.strictEqual(st.whatsNew, null);
    cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '稳定窗口失败后旧容器应恢复运行');
    assert.strictEqual([...docker.state.containers.values()].length, 1, '失败的新容器应被移除');
    assert.strictEqual(docker.requestsOf('GET', /^\/images\/json$/).length, 0,
      '未成功不得执行旧镜像清理');
    console.log('  ✓ 启动失败 / 稳定窗口退出均不伪报成功，基础恢复旧容器并清理失败容器');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testDownloadFailureKeepsOldService() {
  console.log('[Test 6] 下载源码包失败：不停止旧容器、记录失败阶段与原因、可重试成功...');
  const dir = tmpDir('aiwork-exec-dlfail-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.4.0', 'notes 1.4.0'); // 故意不提供源码包 -> 下载 404
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    writeRequest(dataDir, { id: 'req-download-fail-01', action: 'apply', targetVersion: '1.4.0' });
    let st = await waitOperation(dataDir, 'req-download-fail-01', 'failed');
    assert.strictEqual(st.operation.phase, 'downloading', '应记录失败发生的下载阶段');
    assert.match(st.operation.message, /HTTP 404|下载|更新源/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, false, '未触碰旧容器无需回滚');
    assert.strictEqual(st.currentVersion, null);
    assert.strictEqual(st.previousVersion, null);
    assert.strictEqual(st.whatsNew, null);
    assert.strictEqual(docker.state.builds.length, 0, '下载失败不得构建');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length, 0, '不得停止旧容器');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, 0);
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0);
    const cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '下载失败后旧容器应保持原样运行');
    assert.deepStrictEqual(listDir(path.join(dataDir, 'update-work')), [], '临时目录应清理');

    // 源码包恢复可下载后重试成功
    source.setArchive('v1.4.0', makeArchive(sourceEntries('1.4.0')));
    writeRequest(dataDir, { id: 'req-download-retry-02', action: 'apply', targetVersion: '1.4.0' });
    const ok = await waitOperation(dataDir, 'req-download-retry-02', 'succeeded');
    assert.strictEqual(ok.currentVersion, '1.4.0');
    assert.strictEqual(ok.previousVersion, '1.3.0');
    assert.strictEqual(docker.state.builds.length, 1);
    console.log('  ✓ 下载失败旧服务不中断 / 阶段与原因可读 / 重试成功');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testStopAndRenameFailuresRollback() {
  console.log('[Test 7] 停止失败 / 重命名失败：旧容器保持或恢复运行、记录已自动回滚、可重试...');
  const dir = tmpDir('aiwork-exec-stoprename-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.4.1', 'notes 1.4.1');
  source.setArchive('v1.4.1', makeArchive(sourceEntries('1.4.1')));
  source.setRelease('1.4.2', 'notes 1.4.2');
  source.setArchive('v1.4.2', makeArchive(sourceEntries('1.4.2')));
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    // 1) 停止旧容器失败
    docker.state.failStop = true;
    writeRequest(dataDir, { id: 'req-stop-failure-01', action: 'apply', targetVersion: '1.4.1' });
    let st = await waitOperation(dataDir, 'req-stop-failure-01', 'failed');
    assert.strictEqual(st.operation.phase, 'replacing');
    assert.match(st.operation.message, /停止旧容器失败/, st.operation.message);
    assert.match(st.operation.message, /simulated stop failure|回滚|恢复/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '停止失败后旧容器确认运行应标记已回滚');
    assert.strictEqual(st.currentVersion, null);
    assert.strictEqual(st.whatsNew, null);
    assert.strictEqual(docker.state.builds.length, 1, '停止前已完成构建');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, 0, '停止失败不得重命名旧容器');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0, '停止失败不得创建新容器');
    let cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '停止失败后旧容器应继续运行');
    assert.strictEqual(docker.state.containers.size, 1);

    // 2) 备份重命名失败：旧容器停在原名，需重新启动
    docker.state.failStop = false;
    docker.state.failRename = true;
    writeRequest(dataDir, { id: 'req-rename-failure-02', action: 'apply', targetVersion: '1.4.2' });
    st = await waitOperation(dataDir, 'req-rename-failure-02', 'failed');
    assert.strictEqual(st.operation.phase, 'replacing');
    assert.match(st.operation.message, /备份旧容器失败/, st.operation.message);
    assert.match(st.operation.message, /simulated rename failure|回滚|恢复/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '重命名失败并重新启动旧容器后应标记已回滚');
    assert.strictEqual(st.currentVersion, null);
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, 1);
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0);
    assert.ok(docker.state.requests.some((r) => r.method === 'POST' && r.path === '/containers/aiwork/start'),
      '重命名失败后应重新启动旧容器');
    cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '旧容器应恢复原名并运行');
    assert.strictEqual(docker.state.containers.size, 1);

    // 3) 修复后重试成功
    docker.state.failRename = false;
    writeRequest(dataDir, { id: 'req-stoprename-retry-03', action: 'apply', targetVersion: '1.4.2' });
    const ok = await waitOperation(dataDir, 'req-stoprename-retry-03', 'succeeded');
    assert.strictEqual(ok.currentVersion, '1.4.2');
    assert.strictEqual(ok.previousVersion, '1.3.0');
    cur = docker.state.containers.get('aiwork');
    assert.ok(cur && !cur.old && cur.running, '重试成功后新容器运行');
    console.log('  ✓ 停止/重命名失败均恢复旧容器并标记已回滚，修复后可重试成功');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testCreateAndHealthFailuresRollback() {
  console.log('[Test 8] 创建失败 / 健康检查超时 / 健康检查不通过：移除新容器并恢复旧容器...');
  const dir = tmpDir('aiwork-exec-health-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  for (const v of ['1.4.3', '1.4.4', '1.4.5']) {
    source.setRelease(v, `notes ${v}`);
    source.setArchive(`v${v}`, makeArchive(sourceEntries(v)));
  }
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base, {
    // 放大健康超时，避免慢机在 healthyAfterPolls=1 场景误入超时分支
    UPDATE_EXECUTOR_HEALTH_TIMEOUT_MS: '1800',
  }));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    // 1) 创建新容器失败
    docker.state.failCreate = true;
    writeRequest(dataDir, { id: 'req-create-failure-01', action: 'apply', targetVersion: '1.4.3' });
    let st = await waitOperation(dataDir, 'req-create-failure-01', 'failed');
    assert.strictEqual(st.operation.phase, 'starting');
    assert.match(st.operation.message, /创建新容器失败/, st.operation.message);
    assert.match(st.operation.message, /回滚|恢复/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '创建失败应恢复旧容器并标记已回滚');
    assert.strictEqual(st.currentVersion, null);
    let cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '创建失败后旧容器应恢复原名运行');
    assert.strictEqual(docker.state.containers.size, 1);

    // 2) 健康检查超时（一直 starting）
    docker.state.failCreate = false;
    docker.state.behavior.healthyAfterPolls = 999999;
    writeRequest(dataDir, { id: 'req-health-timeout-02', action: 'apply', targetVersion: '1.4.4' });
    st = await waitOperation(dataDir, 'req-health-timeout-02', 'failed');
    assert.strictEqual(st.operation.phase, 'waiting_healthy');
    assert.match(st.operation.message, /健康检查|超时/, st.operation.message);
    assert.match(st.operation.message, /回滚|恢复/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '健康检查超时应恢复旧容器');
    assert.strictEqual(st.currentVersion, null);
    assert.strictEqual(st.whatsNew, null);
    cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '健康检查超时后旧容器应恢复运行');
    assert.strictEqual(docker.state.containers.size, 1, '失败的新容器应已移除');
    assert.strictEqual(docker.requestsOf('GET', /^\/images\/json$/).length, 0, '失败不得清理旧镜像');

    // 3) 健康检查不通过（unhealthy）
    docker.state.behavior.healthyAfterPolls = 1;
    docker.state.behavior.unhealthyAfterHealthyPolls = 0;
    writeRequest(dataDir, { id: 'req-unhealthy-03', action: 'apply', targetVersion: '1.4.5' });
    st = await waitOperation(dataDir, 'req-unhealthy-03', 'failed');
    assert.strictEqual(st.operation.phase, 'waiting_healthy');
    assert.match(st.operation.message, /健康检查未通过|unhealthy/, st.operation.message);
    assert.match(st.operation.message, /回滚|恢复/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true);
    assert.strictEqual(st.currentVersion, null);
    cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, 'unhealthy 后旧容器应恢复运行');
    assert.strictEqual(docker.state.containers.size, 1);
    console.log('  ✓ 创建失败/健康超时/unhealthy 均自动回滚旧容器且不伪报成功');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRestoreFailureReportsBackupAndRetry() {
  console.log('[Test 9] 恢复旧容器也失败：记录明确错误与备份标识、不谎报正常，修复后可重试...');
  const dir = tmpDir('aiwork-exec-restorefail-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.4.6', 'notes 1.4.6');
  source.setArchive('v1.4.6', makeArchive(sourceEntries('1.4.6')));
  const docker = await startMockDocker();
  docker.state.startMode = 'fail_old';
  docker.state.behavior.healthyAfterPolls = 1;
  docker.state.behavior.exitAfterHealthyPolls = 1; // 稳定窗口内退出
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    writeRequest(dataDir, { id: 'req-restore-fail-01', action: 'apply', targetVersion: '1.4.6' });
    const st = await waitOperation(dataDir, 'req-restore-fail-01', 'failed');
    assert.strictEqual(st.operation.phase, 'waiting_healthy');
    assert.match(st.operation.message, /未保持运行|退出/, st.operation.message);
    assert.match(st.operation.message, /恢复旧容器失败/, st.operation.message);
    assert.match(st.operation.message, /启动旧容器失败/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, false, '旧容器恢复失败不得标记已回滚');
    assert.strictEqual(st.currentVersion, null, '不得伪报新版本生效');
    assert.strictEqual(st.previousVersion, null);
    assert.strictEqual(st.whatsNew, null);
    const renameReq = docker.state.requests.find((r) => r.method === 'POST' && r.path === '/containers/aiwork/rename');
    assert.ok(renameReq && renameReq.query.name, '应已尝试备份旧容器');
    const backupName = renameReq.query.name;
    assert.ok(st.operation.message.includes(backupName), `失败信息应包含备份容器标识：${st.operation.message}`);
    assert.strictEqual(st.operation.backupContainer, backupName, '状态应记录备份容器标识供排障');
    // 新容器已移除；旧容器已改回原名但启动失败，仍停着（不谎报运行）
    const cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && !cur.running, '旧容器应已改回原名但因启动失败未运行');
    assert.strictEqual(docker.state.containers.size, 1);
    assert.ok(!docker.state.containers.has(backupName));
    // 恢复旧容器失败但新容器已移除：本次新建镜像仍应被 best-effort 清理，旧镜像保留
    const restoreFailDeletes = docker.requestsOf('DELETE', /^\/images\/.+/)
      .map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    assert.ok(restoreFailDeletes.includes(docker.state.builds[0].tag),
      `恢复失败后也应清理本次新建镜像：${restoreFailDeletes}`);
    assert.ok(!restoreFailDeletes.includes('aiwork-gateway:latest'));
    assert.ok(!restoreFailDeletes.includes('sha256:old-image-id'));

    // 修复启动故障后重试成功
    docker.state.startMode = 'ok';
    docker.state.behavior = { healthyAfterPolls: 2, exitAfterHealthyPolls: null, unhealthyAfterHealthyPolls: null };
    writeRequest(dataDir, { id: 'req-restore-retry-02', action: 'apply', targetVersion: '1.4.6' });
    const ok = await waitOperation(dataDir, 'req-restore-retry-02', 'succeeded');
    assert.strictEqual(ok.currentVersion, '1.4.6');
    assert.strictEqual(ok.previousVersion, '1.3.0');
    const after = docker.state.containers.get('aiwork');
    assert.ok(after && !after.old && after.running);
    console.log('  ✓ 恢复旧容器失败报告备份标识且不伪报成功；修复后可重试成功');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testStartupRecovery() {
  console.log('[Test 10] 执行器重启恢复：遗留备份/失败新容器/主容器缺失或停止恢复旧服务并幂等...');
  // ---- A：状态 running + 遗留备份 + 失败新容器占着主名 + 旧请求文件 ----
  {
    const dir = tmpDir('aiwork-exec-recA-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    source.setRelease('1.5.0', 'notes 1.5.0');
    source.setArchive('v1.5.0', makeArchive(sourceEntries('1.5.0')));
    const docker = await startMockDocker();
    const backupName = 'aiwork-update-backup-deadbeef-reca001';
    docker.moveOldToBackup(backupName, { running: false });
    docker.addFailedMainContainer('aiwork', { running: true });
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-interrupted-0001', action: 'apply', targetVersion: '1.5.0', status: 'running',
        phase: 'waiting_healthy', message: '等待新容器通过健康检查',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false, backupContainer: backupName,
      },
    }));
    writeRequest(dataDir, { id: 'req-interrupted-0001', action: 'apply', targetVersion: '1.5.0' });
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 6000, '重启后恢复遗留备份并落失败状态');
      assert.strictEqual(st.operation.id, 'req-interrupted-0001');
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.strictEqual(st.operation.rolledBack, true, '发现遗留备份恢复旧容器应标记已自动回滚');
      assert.match(st.operation.message, /中断/);
      assert.match(st.operation.message, /已自动回滚/);
      assert.strictEqual(st.operation.backupContainer, backupName);
      assert.ok(st.handledRequestIds.includes('req-interrupted-0001'), '中断的请求 ID 应记入已处理避免重复执行');
      assert.strictEqual(st.currentVersion, null, '未成功不得记新版本');
      assert.strictEqual(st.previousVersion, null);
      assert.strictEqual(st.whatsNew, null);
      const main = docker.state.containers.get('aiwork');
      assert.ok(main && main.old && main.running, '主容器应恢复为旧容器并运行');
      assert.ok(!docker.state.containers.has(backupName), '遗留备份应改回主容器名');
      assert.strictEqual(docker.state.containers.size, 1, '失败的新容器应移除');
      assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')), '旧请求文件应被消费不重复执行');
      assert.strictEqual(source.state.requests.length, 0, '恢复过程不得请求更新源');
      assert.strictEqual(docker.state.builds.length, 0, '恢复过程不得重新构建');

      // 同一请求 ID 重复写入：幂等忽略
      writeRequest(dataDir, { id: 'req-interrupted-0001', action: 'apply', targetVersion: '1.5.0' });
      await DELAY(300);
      assert.strictEqual(docker.state.builds.length, 0, '重复请求不得重新执行');
      assert.strictEqual(source.state.requests.length, 0);
      assert.strictEqual(readExecutorState(dataDir).operation.id, 'req-interrupted-0001');
      assert.strictEqual(readExecutorState(dataDir).operation.status, 'failed');

      // 恢复后重试新请求成功
      writeRequest(dataDir, { id: 'req-after-recovery-0002', action: 'apply', targetVersion: '1.5.0' });
      const ok = await waitOperation(dataDir, 'req-after-recovery-0002', 'succeeded', 9000);
      assert.strictEqual(ok.currentVersion, '1.5.0');
      assert.strictEqual(ok.previousVersion, '1.3.0');
      assert.strictEqual(docker.state.builds.length, 1);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- B：状态文件损坏/缺失 + 遗留备份 + 主容器缺失 + 旧请求文件 ----
  {
    const dir = tmpDir('aiwork-exec-recB-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    source.setRelease('1.5.1', 'notes 1.5.1');
    source.setArchive('v1.5.1', makeArchive(sourceEntries('1.5.1')));
    const docker = await startMockDocker();
    const backupName = 'aiwork-update-backup-cafebabe-recb002';
    docker.moveOldToBackup(backupName, { running: false });
    fs.writeFileSync(path.join(dataDir, 'update-executor.json'), '{"heartbeatAt": broken', 'utf8');
    writeRequest(dataDir, { id: 'req-old-stale-0001', action: 'apply', targetVersion: '1.5.1' });
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt ? s : null;
        } catch (_) { return null; }
      }, 6000, '状态损坏时发现本实例遗留备份且主容器缺失：恢复旧容器而非删除最后备份');
      assert.match(st.operation.id, /^recovery-/);
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.strictEqual(st.operation.rolledBack, true, '主容器缺失时应用本实例遗留备份恢复服务');
      assert.match(st.operation.message, /主容器/);
      assert.match(st.operation.message, /遗留备份/);
      assert.match(st.operation.message, /恢复旧容器/);
      assert.strictEqual(st.operation.backupContainer, backupName);
      assert.ok(st.handledRequestIds.includes(st.operation.id));
      assert.ok(Number.isFinite(Date.parse(st.heartbeatAt)));
      assert.strictEqual(st.currentVersion, null);
      assert.strictEqual(st.previousVersion, null);
      const main = docker.state.containers.get('aiwork');
      assert.ok(main && main.old && main.running, '遗留备份应改回主容器名并启动，不能删除最后一份备份');
      assert.ok(!docker.state.containers.has(backupName));
      assert.strictEqual(docker.state.containers.size, 1);
      assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup-/.test(r.path)),
        '主容器缺失时不得删除本实例遗留备份');
      assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')), '遗留旧请求不应再执行');
      assert.strictEqual(source.state.requests.length, 0);
      assert.strictEqual(docker.state.builds.length, 0);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- C：状态 running + 无备份 + 主容器被停止 → 重新启动旧容器 ----
  {
    const dir = tmpDir('aiwork-exec-recC-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    const docker = await startMockDocker();
    const old = docker.state.containers.get('aiwork');
    old.running = false;
    old.inspect.State = { Status: 'exited', Running: false };
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-interrupted-0003', action: 'apply', targetVersion: '1.5.2', status: 'running',
        phase: 'replacing', message: '正在优雅停止并替换网关容器',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false,
      },
    }));
    writeRequest(dataDir, { id: 'req-interrupted-0003', action: 'apply', targetVersion: '1.5.2' });
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 5000, '主容器停止时的恢复');
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.strictEqual(st.operation.rolledBack, true);
      assert.match(st.operation.message, /中断/);
      assert.match(st.operation.message, /已自动回滚|启动|恢复/);
      assert.ok(docker.state.containers.get('aiwork').running, '旧容器应被重新启动');
      assert.strictEqual(docker.state.containers.size, 1);
      assert.ok(st.handledRequestIds.includes('req-interrupted-0003'));
      assert.strictEqual(source.state.requests.length, 0);
      assert.strictEqual(docker.state.builds.length, 0);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- D：状态 running + 无备份 + 主容器仍运行 → 标记中断失败但不谎报回滚 ----
  {
    const dir = tmpDir('aiwork-exec-recD-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    const docker = await startMockDocker();
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-interrupted-0004', action: 'apply', targetVersion: '1.5.3', status: 'running',
        phase: 'building', message: '正在构建 v1.5.3 本地镜像',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false,
      },
    }));
    writeRequest(dataDir, { id: 'req-interrupted-0004', action: 'apply', targetVersion: '1.5.3' });
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 5000, '主容器仍运行时的中断标记');
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.strictEqual(st.operation.rolledBack, false, '未发生替换回滚不得伪报已回滚');
      assert.match(st.operation.message, /中断/);
      assert.match(st.operation.message, /旧容器仍在运行/);
      assert.ok(docker.state.containers.get('aiwork').running);
      assert.strictEqual(docker.state.containers.size, 1);
      assert.ok(st.handledRequestIds.includes('req-interrupted-0004'));
      assert.strictEqual(docker.state.builds.length, 0);
      assert.strictEqual(source.state.requests.length, 0);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- E：遗留备份恢复也失败 → 记录备份标识；故障消除后再次重启仍能恢复 ----
  {
    const dir = tmpDir('aiwork-exec-recE-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    const docker = await startMockDocker();
    const backupName = 'aiwork-update-backup-0badf00d-rece003';
    docker.moveOldToBackup(backupName, { running: false });
    docker.state.startMode = 'fail_old';
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-interrupted-0005', action: 'apply', targetVersion: '1.5.4', status: 'running',
        phase: 'starting', message: '正在创建并启动新版本容器',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false, backupContainer: backupName,
      },
    }));
    writeRequest(dataDir, { id: 'req-interrupted-0005', action: 'apply', targetVersion: '1.5.4' });
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 5000, '备份恢复失败落状态');
      assert.strictEqual(st.operation.rolledBack, false);
      assert.match(st.operation.message, /恢复旧容器失败/);
      assert.ok(st.operation.message.includes(backupName), st.operation.message);
      assert.strictEqual(st.operation.backupContainer, backupName);
      // 旧容器已改回原名但启动失败：保持停止状态（不谎报运行），并记录原备份名供排障
      const stoppedMain = docker.state.containers.get('aiwork');
      assert.ok(stoppedMain && stoppedMain.old && !stoppedMain.running, '旧容器应停在原名等待恢复');
      assert.ok(!docker.state.containers.has(backupName));
    } finally {
      await exe.stop();
    }
    // 故障消除后重启执行器仍能发现遗留备份并恢复
    docker.state.startMode = 'ok';
    const exe2 = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st2 = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.operation.rolledBack === true ? s : null;
        } catch (_) { return null; }
      }, 5000, '再次重启恢复遗留备份');
      assert.strictEqual(st2.operation.phase, 'interrupted');
      assert.match(st2.operation.message, /已自动回滚|恢复旧容器/);
      assert.strictEqual(st2.operation.backupContainer, backupName);
      const main = docker.state.containers.get('aiwork');
      assert.ok(main && main.old && main.running);
      assert.strictEqual(docker.state.containers.size, 1);
      assert.strictEqual(docker.state.builds.length, 0);
      assert.strictEqual(source.state.requests.length, 0);
    } finally {
      await exe2.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // ---- F：上次回退已失败且遗留备份 → 重启恢复仍保留 action=rollback 与目标版本 ----
  {
    const dir = tmpDir('aiwork-exec-recF-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    const docker = await startMockDocker();
    const backupName = 'aiwork-update-backup-fbf00001-recf004';
    docker.moveOldToBackup(backupName, { running: false });
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-rb-failed-0006', action: 'rollback', targetVersion: '1.2.0', status: 'failed',
        phase: 'waiting_healthy', message: '回退到 v1.2.0 失败：恢复回退前容器失败',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: '2026-12-20T08:01:00.000Z',
        rolledBack: false, backupContainer: backupName,
      },
      currentVersion: '1.3.1',
      previousVersion: '1.2.0',
    }));
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.operation.rolledBack === true
            && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 6000, '失败回退遗留备份重启恢复');
      assert.strictEqual(st.operation.action, 'rollback', '恢复失败仍应归类为回退操作');
      assert.strictEqual(st.operation.targetVersion, '1.2.0', '恢复失败应保留原目标版本');
      assert.strictEqual(st.operation.id, 'req-rb-failed-0006');
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.match(st.operation.message, /回退/);
      assert.match(st.operation.message, /已恢复回退前容器/);
      assert.strictEqual(st.operation.backupContainer, backupName);
      const main = docker.state.containers.get('aiwork');
      assert.ok(main && main.old && main.running, '回退前容器应恢复为原名并运行');
      assert.ok(!docker.state.containers.has(backupName));
      assert.strictEqual(docker.state.builds.length, 0);
      assert.strictEqual(source.state.requests.length, 0);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log('  ✓ 遗留备份/失败新容器/主容器停止或仍在运行/恢复失败均正确处理，且重启后恢复旧服务');
}

async function testCorruptFilesAndDockerUnavailable() {
  console.log('[Test 11] 请求/状态文件损坏与 Docker Engine 不可达时的容忍与恢复...');
  // A) 损坏的请求文件可容忍，心跳与后续新请求正常
  {
    const dir = tmpDir('aiwork-exec-corruptreq-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    source.setRelease('1.5.5', 'notes 1.5.5');
    source.setArchive('v1.5.5', makeArchive(sourceEntries('1.5.5')));
    const docker = await startMockDocker();
    fs.writeFileSync(path.join(dataDir, 'update-request.json'), '{broken request json', 'utf8');
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const first = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.heartbeatAt ? s : null;
        } catch (_) { return null; }
      }, 3000, '损坏请求文件下仍写心跳');
      assert.strictEqual(first.operation, null);
      assert.ok(Number.isFinite(Date.parse(first.heartbeatAt)));
      await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.heartbeatAt !== first.heartbeatAt ? s : null;
        } catch (_) { return null; }
      }, 3000, '心跳持续刷新');
      // 之后写入有效请求应正常执行
      writeRequest(dataDir, { id: 'req-after-corrupt-01', action: 'apply', targetVersion: '1.5.5' });
      const ok = await waitOperation(dataDir, 'req-after-corrupt-01', 'succeeded');
      assert.strictEqual(ok.currentVersion, '1.5.5');
      assert.strictEqual(docker.state.builds.length, 1);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // B) Docker Engine 不可达：执行器不崩溃，标记中断失败并继续心跳
  {
    const dir = tmpDir('aiwork-exec-dockerdown-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-docker-down-01', action: 'apply', targetVersion: '1.5.6', status: 'running',
        phase: 'starting', message: '正在创建并启动新版本容器',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false,
      },
    }));
    const exe = startExecutor(dataDir, fastEnv(source.base, 'http://127.0.0.1:1', {
      UPDATE_DOCKER_ENDPOINT: 'http://127.0.0.1:1',
    }));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 5000, 'Docker 不可达时仍落失败状态');
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.strictEqual(st.operation.rolledBack, false);
      assert.match(st.operation.message, /中断/);
      assert.match(st.operation.message, /Docker|无法|人工/, st.operation.message);
      assert.ok(st.handledRequestIds.includes('req-docker-down-01'));
      await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.heartbeatAt !== st.heartbeatAt ? s : null;
        } catch (_) { return null; }
      }, 3000, 'Docker 不可达时心跳持续刷新');
    } finally {
      await exe.stop();
      await source.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log('  ✓ 损坏请求文件可容忍且后续请求可执行；Docker 不可达不崩溃并记录中断失败');
}

async function testStaleBackupAfterSuccessIsCleanedNotRolledBack() {
  console.log('[Test 12] 成功更新后遗留的备份容器：重启时只清理过期备份，不误回滚当前新版本...');
  const dir = tmpDir('aiwork-exec-stalebackup-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.5.7', 'notes 1.5.7');
  source.setArchive('v1.5.7', makeArchive(sourceEntries('1.5.7')));
  const docker = await startMockDocker({ imagesList: [
    { Id: 'sha256:older-managed-cleanupfail', RepoTags: [managedTag('aiwork', '1.2.0', 'deadbeef-old')] },
  ] });
  docker.state.failDelete = true; // 成功清理备份容器时失败，留下过期备份
  docker.state.failImageDelete = true; // 旧镜像清理也失败：只能记日志，不得改判失败
  let snapshotAtBackupDelete = null;
  docker.state.requestHook = (record) => {
    if (snapshotAtBackupDelete) return;
    if (record.method !== 'DELETE') return;
    if (!/update-backup-/.test(record.path) && !/^\/images\//.test(record.path)) return;
    // 心跳可能正在原子替换状态文件：短暂重试读取，避免 Windows 偶发读取失败造成假失败
    for (let i = 0; i < 40 && !snapshotAtBackupDelete; i += 1) {
      try {
        snapshotAtBackupDelete = readExecutorState(dataDir);
      } catch (_) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
  };
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  let exe2 = null;
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');
    writeRequest(dataDir, { id: 'req-stale-backup-01', action: 'apply', targetVersion: '1.5.7' });
    const ok = await waitOperation(dataDir, 'req-stale-backup-01', 'succeeded');
    assert.strictEqual(ok.currentVersion, '1.5.7');
    // 成功状态必须在尝试删除备份容器/清理旧镜像之前已原子落盘（等待清理请求真正到达后再断言）
    await waitFor(() => !!snapshotAtBackupDelete, 4000, '清理阶段观察到已落盘的成功状态');
    assert.strictEqual(snapshotAtBackupDelete.operation.status, 'succeeded', '删除备份前操作状态已为 succeeded');
    assert.strictEqual(snapshotAtBackupDelete.currentVersion, '1.5.7');
    assert.strictEqual(snapshotAtBackupDelete.previousVersion, '1.3.0');
    const backups = [...docker.state.containers.keys()].filter((n) => n.startsWith('aiwork-update-backup-'));
    assert.strictEqual(backups.length, 1, '成功路径删除备份失败后应遗留一个备份容器');
    const backupName = backups[0];
    let main = docker.state.containers.get('aiwork');
    assert.ok(main && !main.old && main.running, '成功更新后主容器为新版本');
    await exe.stop();

    const countOf = (method, re) => docker.requestsOf(method, re).length;
    const before = {
      stop: countOf('POST', /^\/containers\/aiwork\/stop$/),
      rename: countOf('POST', /^\/containers\/aiwork\/rename$/),
      create: countOf('POST', /^\/containers\/create$/),
      start: countOf('POST', /^\/containers\/aiwork\/start$/),
      builds: docker.state.builds.length,
      source: source.state.requests.length,
    };
    const oldPid = ok.pid;
    docker.state.failDelete = false;
    docker.state.failImageDelete = false;
    docker.state.requestHook = null;
    exe2 = startExecutor(dataDir, fastEnv(source.base, docker.base));
    await waitFor(() => {
      try {
        if (!docker.state.containers.has(backupName)) return true;
        const s = readExecutorState(dataDir);
        return s.pid !== oldPid && s.operation && s.operation.status !== 'succeeded' ? s : null;
      } catch (_) { return null; }
    }, 5000, '重启后清理过期备份容器');
    await DELAY(200);
    // 过期备份被清理，但不得回滚当前新版本、不得重做替换
    assert.ok(!docker.state.containers.has(backupName), '过期备份容器应被清理');
    main = docker.state.containers.get('aiwork');
    assert.ok(main && !main.old && main.running, '当前新版本主容器不得被旧备份覆盖');
    const after = readExecutorState(dataDir);
    assert.strictEqual(after.operation.status, 'succeeded', '已完成操作不得被改写成失败');
    assert.strictEqual(after.currentVersion, '1.5.7');
    assert.strictEqual(after.previousVersion, '1.3.0');
    assert.strictEqual(countOf('POST', /^\/containers\/aiwork\/stop$/), before.stop, '不得重启/停止当前容器');
    assert.strictEqual(countOf('POST', /^\/containers\/aiwork\/rename$/), before.rename, '不得重命名当前容器');
    assert.strictEqual(countOf('POST', /^\/containers\/create$/), before.create);
    assert.strictEqual(countOf('POST', /^\/containers\/aiwork\/start$/), before.start);
    assert.strictEqual(docker.state.builds.length, before.builds);
    assert.strictEqual(source.state.requests.length, before.source);
    console.log('  ✓ 成功路径遗留备份只清理不误回滚，当前新版本保持运行');
  } finally {
    if (exe2) await exe2.stop();
    await exe.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRollbackSuccess() {
  console.log('[Test 13] 手动回退到上一版本：用保留镜像按原配置替换 → 健康稳定 → 版本互换/清理更早镜像/可再切回...');
  const dir = tmpDir('aiwork-exec-rb-ok-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.3.1', 'notes 1.3.1');
  source.setArchive('v1.3.1', makeArchive(sourceEntries('1.3.1')));
  const docker = await startMockDocker({
    imagesList: [{ Id: 'sha256:unrelated', RepoTags: ['node:22-bookworm-slim'] }],
  });
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    // 先成功应用到 1.3.1，形成可回退的上一版本 1.3.0
    writeRequest(dataDir, { id: 'req-rb-apply-0001', action: 'apply', targetVersion: '1.3.1' });
    const applied = await waitOperation(dataDir, 'req-rb-apply-0001', 'succeeded', 9000);
    assert.strictEqual(applied.currentVersion, '1.3.1');
    assert.strictEqual(applied.previousVersion, '1.3.0');
    assert.ok(applied.previousImage.startsWith(`${managedImagePrefixFor('aiwork')}v1.3.0-`), '旧镜像应纳管为本实例受管 tag');
    assert.notStrictEqual(applied.previousImage, 'aiwork-gateway:latest');
    assert.strictEqual(applied.previousImageId, 'sha256:old-image-id');
    const builtImage = applied.currentImage;
    const builtImageId = applied.currentImageId;
    const adoptedPrevImage = applied.previousImage;
    const sourceReqsAfterApply = source.state.requests.length;
    const buildsAfterApply = docker.state.builds.length;
    // 放入一个更早的受管镜像，验证回退成功后只保留当前与上一版本镜像
    docker.state.imagesList.push({
      Id: 'sha256:older-managed-rb',
      RepoTags: [managedTag('aiwork', '1.2.0', 'deadbeef-rb-old')],
    });

    // ---- 回退到 1.3.0 ----
    writeRequest(dataDir, { id: 'req-rb-success-0001', action: 'rollback', targetVersion: '1.3.0' });
    const done = await waitOperation(dataDir, 'req-rb-success-0001', 'succeeded', 9000);
    await waitFor(() => ![...docker.state.containers.keys()].some((n) => n.includes('update-backup-'))
      && docker.requestsOf('DELETE', /^\/images\//).length > 0
      && (readExecutorState(dataDir).pendingImageCleanup || []).length === 0, 4000, '回退成功后清理收尾完成');
    assert.strictEqual(done.operation.action, 'rollback');
    assert.strictEqual(done.operation.targetVersion, '1.3.0');
    assert.strictEqual(done.operation.status, 'succeeded');
    assert.strictEqual(done.operation.phase, 'done');
    assert.strictEqual(done.operation.rolledBack, false);
    assert.match(done.operation.message, /已回退到 v1\.3\.0/);
    assert.ok(Number.isFinite(Date.parse(done.operation.finishedAt)));
    assert.ok(done.handledRequestIds.includes('req-rb-success-0001'));

    // 版本记录互换：当前=1.3.0（原上一版本镜像），上一版本=1.3.1（原当前镜像）
    assert.strictEqual(done.currentVersion, '1.3.0', '回退成功后当前版本应为上一版本');
    assert.strictEqual(done.currentImage, adoptedPrevImage);
    assert.strictEqual(done.currentImageId, 'sha256:old-image-id');
    assert.strictEqual(done.previousVersion, '1.3.1', '回退成功后上一版本应为回退前版本');
    assert.strictEqual(done.previousImage, builtImage, '应保留回退前版本镜像标识');
    assert.strictEqual(done.previousImageId, builtImageId, '应记录回退前版本不可变镜像 ID');
    assert.strictEqual(done.whatsNew, null, '回退后不得保留/展示不合当前版本的「本次更新」说明');

    // 回退不重新构建、不访问更新源
    assert.strictEqual(docker.state.builds.length, buildsAfterApply, '回退不得重新构建镜像');
    assert.strictEqual(source.state.requests.length, sourceReqsAfterApply, '回退不得访问更新源');

    // 使用保留的上一版本镜像按原容器配置创建并启动同名容器
    const rbCreate = docker.requestsOf('POST', /^\/containers\/create$/).slice(-1)[0];
    assert.ok(rbCreate, '回退应创建同名容器');
    const cur = docker.state.containers.get('aiwork');
    assert.ok(cur && !cur.old && cur.running, '回退后主容器应运行');
    assert.strictEqual(cur.payload.Image, 'sha256:old-image-id', '回退容器必须使用校验后的不可变上一版本镜像 ID');
    assert.ok(cur.payload.Image !== builtImage && cur.payload.Image !== 'aiwork-gateway:latest', '不得使用可变 tag 或回退前镜像');
    assert.deepStrictEqual(cur.payload.Env, docker.oldInspect.Config.Env, '回退必须保留环境变量');
    assert.deepStrictEqual(cur.payload.Labels, docker.oldInspect.Config.Labels, '回退必须保留标签');
    assert.deepStrictEqual(cur.payload.Entrypoint, docker.oldInspect.Config.Entrypoint, '回退必须保留入口');
    assert.strictEqual(cur.payload.WorkingDir, docker.oldInspect.Config.WorkingDir);
    assert.deepStrictEqual(cur.payload.ExposedPorts, docker.oldInspect.Config.ExposedPorts);
    assert.deepStrictEqual(cur.payload.Volumes, docker.oldInspect.Config.Volumes);
    assert.deepStrictEqual(cur.payload.Healthcheck, docker.oldInspect.Config.Healthcheck);
    assert.deepStrictEqual(cur.payload.HostConfig.Binds, docker.oldInspect.HostConfig.Binds);
    assert.deepStrictEqual(cur.payload.HostConfig.Mounts, docker.oldInspect.HostConfig.Mounts);
    assert.deepStrictEqual(cur.payload.HostConfig.PortBindings, docker.oldInspect.HostConfig.PortBindings);
    assert.deepStrictEqual(cur.payload.HostConfig.RestartPolicy, docker.oldInspect.HostConfig.RestartPolicy);
    assert.strictEqual(cur.payload.HostConfig.NetworkMode, docker.oldInspect.HostConfig.NetworkMode);
    assert.ok(cur.payload.NetworkingConfig && cur.payload.NetworkingConfig.EndpointsConfig
      && cur.payload.NetworkingConfig.EndpointsConfig.aiwork_default, '回退必须保留网络连接');
    assert.strictEqual([...docker.state.containers.values()].length, 1, '回退成功后应清理备份容器');
    const lastBackupRename = docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).slice(-1)[0];
    assert.ok(lastBackupRename && lastBackupRename.query.name.includes('backup'), '回退时应先备份回退前容器');

    // 回退操作顺序：确认镜像存在 → 读取当前容器配置 → 停止 → 备份 → 创建 → 启动
    const reqs = docker.state.requests;
    const lastIdx = (pred) => {
      for (let i = reqs.length - 1; i >= 0; i -= 1) if (pred(reqs[i])) return i;
      return -1;
    };
    const stopIdx = lastIdx((r) => r.method === 'POST' && r.path === '/containers/aiwork/stop');
    const beforeStopIdx = (pred) => {
      for (let i = stopIdx - 1; i >= 0; i -= 1) if (pred(reqs[i])) return i;
      return -1;
    };
    const imgIdx = beforeStopIdx((r) => r.method === 'GET' && r.path.startsWith('/images/')
      && r.path.endsWith('/json'));
    const inspectIdx = beforeStopIdx((r) => r.method === 'GET' && r.path === '/containers/aiwork/json');
    const renameIdx = lastIdx((r) => r.method === 'POST' && r.path === '/containers/aiwork/rename');
    const createIdx = lastIdx((r) => r.method === 'POST' && r.path === '/containers/create');
    const startIdx = lastIdx((r) => r.method === 'POST' && r.path === '/containers/aiwork/start');
    assert.ok(imgIdx >= 0, '回退前应确认上一版本镜像存在');
    assert.ok(imgIdx < stopIdx && inspectIdx >= 0 && inspectIdx < stopIdx, '应先校验镜像并读取配置再停机');
    assert.ok(stopIdx < renameIdx && renameIdx < createIdx && createIdx < startIdx, '回退替换顺序应为停→备份→创建→启动');
    const stopReq = reqs[stopIdx];
    assert.strictEqual(stopReq.query.t, '1', '回退应沿用优雅停机等待配置');

    // 稳定窗口：成功时间必须在启动后满窗口
    const rbStartedAt = cur.startedAt;
    assert.ok(rbStartedAt, '回退容器应已启动');
    assert.ok(Date.parse(done.operation.finishedAt) - rbStartedAt >= 220 - 10, '回退成功应经过稳定观察窗口');

    // 清理更早受管镜像：保留当前 1.3.0 镜像与上一版本 1.3.1 镜像
    const deletedImages = docker.requestsOf('DELETE', /^\/images\/.+/).map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    assert.ok(deletedImages.includes(managedTag('aiwork', '1.2.0', 'deadbeef-rb-old')),
      `回退成功应清理更早的本实例受管镜像：${deletedImages}`);
    assert.ok(!deletedImages.includes(adoptedPrevImage), '不得删除当前版本（上一版本）受管镜像');
    assert.ok(!deletedImages.includes(builtImage), '不得删除上一版本镜像');
    assert.ok(!deletedImages.includes('node:22-bookworm-slim'), '不得删除非本功能管理的镜像');
    assert.ok(docker.state.images.has(adoptedPrevImage));
    assert.ok(docker.state.images.has(builtImage));

    // ---- 再次回退切回 v1.3.1（当前与上一版本再次互换） ----
    writeRequest(dataDir, { id: 'req-rb-back-0002', action: 'rollback', targetVersion: '1.3.1' });
    const back = await waitOperation(dataDir, 'req-rb-back-0002', 'succeeded', 9000);
    await waitFor(() => ![...docker.state.containers.keys()].some((n) => n.includes('update-backup-')), 4000, '再次切回清理收尾完成');
    assert.strictEqual(back.operation.targetVersion, '1.3.1');
    assert.match(back.operation.message, /已回退到 v1\.3\.1/);
    assert.strictEqual(back.currentVersion, '1.3.1');
    assert.strictEqual(back.currentImage, builtImage, '切回后应使用之前保留的 v1.3.1 镜像');
    assert.strictEqual(back.currentImageId, builtImageId);
    assert.strictEqual(back.previousVersion, '1.3.0');
    assert.strictEqual(back.previousImage, adoptedPrevImage);
    assert.strictEqual(back.previousImageId, 'sha256:old-image-id');
    assert.strictEqual(back.whatsNew, null, '回退（即便是切回较新版本）不得残留旧说明');
    assert.strictEqual(docker.state.builds.length, buildsAfterApply, '再次切换仍不重新构建');
    assert.strictEqual(source.state.requests.length, sourceReqsAfterApply);
    const cur2 = docker.state.containers.get('aiwork');
    assert.ok(cur2 && cur2.running && cur2.payload.Image === builtImageId);
    assert.strictEqual([...docker.state.containers.values()].length, 1);

    // ---- 重复请求幂等：同 ID 不再执行，不触碰容器/构建 ----
    const opCountBefore = docker.state.requests.length;
    writeRequest(dataDir, { id: 'req-rb-back-0002', action: 'rollback', targetVersion: '1.3.1' });
    await DELAY(350);
    assert.strictEqual(docker.state.requests.length, opCountBefore, '重复回退请求不得重复操作容器');
    assert.strictEqual(docker.state.builds.length, buildsAfterApply);
    const dupState = readExecutorState(dataDir);
    assert.strictEqual(dupState.operation.id, 'req-rb-back-0002');
    assert.strictEqual(dupState.operation.status, 'succeeded');

    // ---- 执行器重启后保留版本记录且重复请求仍幂等 ----
    await exe.stop();
    const exe2 = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      await waitFor(() => {
        try {
          const st = readExecutorState(dataDir);
          return st.pid !== back.pid && st.heartbeatAt ? st : null;
        } catch (_) { return null; }
      }, 3000, '重启后的执行器写心跳');
      writeRequest(dataDir, { id: 'req-rb-back-0002', action: 'rollback', targetVersion: '1.3.1' });
      await DELAY(300);
      const restartWrites = docker.state.requests.slice(opCountBefore).filter((r) => r.method !== 'GET');
      assert.deepStrictEqual(restartWrites, [], '重启后重复回退请求不得重复执行容器写操作');
      const after = readExecutorState(dataDir);
      assert.strictEqual(after.currentVersion, '1.3.1', '重启后保留回退后的当前版本');
      assert.strictEqual(after.previousVersion, '1.3.0', '重启后保留上一版本记录');
      assert.strictEqual(after.currentImage, builtImage);
      assert.strictEqual(after.currentImageId, builtImageId);
      assert.strictEqual(after.whatsNew, null);
    } finally {
      await exe2.stop();
    }
    console.log('  ✓ 回退成功：镜像校验/原配置保留/停→备份→创建→启动/稳定窗口/版本互换/旧镜像清理/可切回/重复与重启幂等');
  } finally {
    await exe.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRollbackValidationRejects() {
  console.log('[Test 14] 回退校验：无上一版本 / 目标不符 / 镜像元数据缺失或镜像不存在 / 非法版本均拒绝且不触碰当前容器...');
  const source = await startMockSource();
  try {
    // A) 全新部署没有上一版本 → 拒绝，且旧容器完全未触碰
    {
      const dir = tmpDir('aiwork-exec-rb-noprev-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        await waitFor(() => {
          try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
        }, 3000, '心跳就绪');
        await waitFor(
          () => docker.state.requests.some((r) => r.method === 'GET' && r.path === '/containers/aiwork/json'),
          3000,
          '启动恢复完成主容器状态检查',
        );
        const reqCountBefore = docker.state.requests.length;
        writeRequest(dataDir, { id: 'req-rb-noprev-0001', action: 'rollback', targetVersion: '1.3.0' });
        const st = await waitOperation(dataDir, 'req-rb-noprev-0001', 'failed');
        assert.strictEqual(st.operation.action, 'rollback');
        assert.match(st.operation.message, /没有可回退的上一版本/);
        assert.match(st.operation.message, /回退前容器未受影响/);
        assert.strictEqual(st.operation.rolledBack, false);
        assert.strictEqual(st.currentVersion, null);
        assert.strictEqual(st.previousVersion, null);
        assert.strictEqual(st.whatsNew, null);
        assert.strictEqual(docker.state.requests.length, reqCountBefore, '无上一版本不得发起任何容器/镜像操作');
        const cur = docker.state.containers.get('aiwork');
        assert.ok(cur && cur.old && cur.running, '旧容器应保持原样运行');
        assert.strictEqual(docker.state.containers.size, 1);
        assert.strictEqual(docker.state.builds.length, 0);
        assert.strictEqual(source.state.requests.length, 0, '回退不得请求更新源');
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // B) 目标不符 / 非法目标 / 上一版本镜像元数据缺失 / 镜像不存在（在 Docker 中被删除）
    {
      const dir = tmpDir('aiwork-exec-rb-badtarget-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      docker.state.imagesList.push({ Id: 'sha256:old-v120', RepoTags: [managedTag('aiwork', '1.2.0', 'cafe1234-old')] });
      writeExecutorState(dataDir, staleExecutorState({
        currentVersion: '1.3.0',
        currentImage: 'aiwork-gateway:latest',
        currentImageId: 'sha256:old-image-id',
        previousVersion: '1.2.0',
        previousImage: managedTag('aiwork', '1.2.0', 'cafe1234-old'),
        previousImageId: 'sha256:old-v120',
      }));
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
          } catch (_) { return null; }
        }, 3000, '心跳就绪');

        const assertUntouched = (label) => {
          assert.strictEqual(docker.requestsOf('POST', /^\/containers\//).length, 0, `${label}: 不得停止/重命名/创建/启动容器`);
          const cur = docker.state.containers.get('aiwork');
          assert.ok(cur && cur.old && cur.running, `${label}: 当前容器应保持原样运行`);
          assert.strictEqual(docker.state.containers.size, 1);
          assert.strictEqual(docker.state.builds.length, 0);
        };

        // B1) 目标格式非法
        writeRequest(dataDir, { id: 'req-rb-badformat-0001', action: 'rollback', targetVersion: 'v1.2.0' });
        let st = await waitOperation(dataDir, 'req-rb-badformat-0001', 'failed');
        assert.match(st.operation.message, /回退到上一版本 失败：目标版本格式非法/, st.operation.message);
        assert.match(st.operation.message, /回退前容器未受影响/);
        assert.strictEqual(st.operation.rolledBack, false);
        assertUntouched('非法目标');

        // B2) 目标不是执行器记录的上一版本
        writeRequest(dataDir, { id: 'req-rb-mismatch-0002', action: 'rollback', targetVersion: '1.3.1' });
        st = await waitOperation(dataDir, 'req-rb-mismatch-0002', 'failed');
        assert.match(st.operation.message, /只能回退到执行器记录的上一版本 v1\.2\.0/, st.operation.message);
        assert.match(st.operation.message, /回退前容器未受影响/);
        assert.strictEqual(st.operation.rolledBack, false);
        assert.strictEqual(st.currentVersion, '1.3.0', '拒绝不得改写版本记录');
        assert.strictEqual(st.previousVersion, '1.2.0');
        assertUntouched('目标不符');
        assert.strictEqual(docker.requestsOf('GET', /^\/images\/.+\/json$/).length, 0, '目标不符无需检查镜像');

        // B3) 镜像元数据缺失（状态损坏/旧格式）：不改写版本记录
        const savedPrevImage = readExecutorState(dataDir).previousImage;
        await exe.stop();
        const stateB3 = readExecutorState(dataDir);
        delete stateB3.previousImage;
        stateB3.heartbeatAt = '2020-01-01T00:00:00.000Z';
        stateB3.operation = null;
        stateB3.handledRequestIds = [];
        writeExecutorState(dataDir, stateB3);
        const exeB3 = startExecutor(dataDir, fastEnv(source.base, docker.base));
        try {
          await waitFor(() => {
            try {
              const s = readExecutorState(dataDir);
              return s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
            } catch (_) { return null; }
          }, 3000, 'B3 心跳就绪');
          writeRequest(dataDir, { id: 'req-rb-noimage-0003', action: 'rollback', targetVersion: '1.2.0' });
          st = await waitOperation(dataDir, 'req-rb-noimage-0003', 'failed');
          assert.match(st.operation.message, /镜像信息缺失/, st.operation.message);
          assert.match(st.operation.message, /回退前容器未受影响/);
          assert.strictEqual(st.operation.rolledBack, false);
          assert.strictEqual(st.currentVersion, '1.3.0');
          assert.strictEqual(st.previousVersion, '1.2.0');
          assertUntouched('镜像元数据缺失');
          assert.strictEqual(docker.requestsOf('GET', /^\/images\/.+\/json$/).length, 0, '元数据缺失不得检查镜像');

          // B4) 元数据有但 Docker 中镜像已不存在 → 明确失败且不触碰容器
          await exeB3.stop();
          const stateB4 = readExecutorState(dataDir);
          stateB4.previousImage = savedPrevImage;
          stateB4.previousImageId = 'sha256:old-v120';
          stateB4.heartbeatAt = '2020-01-01T00:00:00.000Z';
          stateB4.operation = null;
          stateB4.handledRequestIds = [];
          writeExecutorState(dataDir, stateB4);
          docker.state.imagesList = docker.state.imagesList.filter((x) => x.Id !== 'sha256:old-v120');
          docker.state.images.delete(managedTag('aiwork', '1.2.0', 'cafe1234-old'));
          const exeB4 = startExecutor(dataDir, fastEnv(source.base, docker.base));
          try {
            await waitFor(() => {
              try {
                const s = readExecutorState(dataDir);
                return s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
              } catch (_) { return null; }
            }, 3000, 'B4 心跳就绪');
            writeRequest(dataDir, { id: 'req-rb-imagegone-0004', action: 'rollback', targetVersion: '1.2.0' });
            st = await waitOperation(dataDir, 'req-rb-imagegone-0004', 'failed');
            assert.match(st.operation.message, /镜像 .* 不存在|无法回退/, st.operation.message);
            assert.match(st.operation.message, /回退前容器未受影响/);
            assert.strictEqual(st.operation.rolledBack, false);
            assert.strictEqual(st.currentVersion, '1.3.0', '镜像缺失不得伪报回退成功或改写记录');
            assert.strictEqual(st.previousVersion, '1.2.0');
            assert.strictEqual(st.whatsNew, null);
            assert.strictEqual(docker.requestsOf('POST', /^\/containers\//).length, 0, '镜像不存在不得停机或替换');
            assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0, '失败不得清理镜像');
            const cur = docker.state.containers.get('aiwork');
            assert.ok(cur && cur.old && cur.running, '镜像缺失后当前容器应保持运行');
            assert.strictEqual(docker.state.containers.size, 1);
          } finally {
            await exeB4.stop();
          }
        } finally {
          await exeB3.stop().catch(() => {});
        }
      } finally {
        await exe.stop().catch(() => {});
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    console.log('  ✓ 无上一版本/目标不符/非法版本/镜像元数据缺失/镜像不存在均明确拒绝且当前容器不受影响');
  } finally {
    await source.stop();
  }
}

async function testRollbackFailureRestoresCurrent() {
  console.log('[Test 15] 回退健康/稳定失败与启动/恢复失败：移除回退容器并恢复回退前版本，不伪报成功，可重试...');
  const dir = tmpDir('aiwork-exec-rb-fail-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.3.1', 'notes 1.3.1 本次更新');
  source.setArchive('v1.3.1', makeArchive(sourceEntries('1.3.1')));
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');
    writeRequest(dataDir, { id: 'req-rb-fail-apply-0001', action: 'apply', targetVersion: '1.3.1' });
    const applied = await waitOperation(dataDir, 'req-rb-fail-apply-0001', 'succeeded', 9000);
    const builtImage = applied.currentImage;
    const builtImageId = applied.currentImageId;
    const prevManagedImage = applied.previousImage;
    const appliedNotes = applied.whatsNew.notes;
    const buildsBefore = docker.state.builds.length;

    // ---- 1) 回退容器健康检查不通过 → 移除回退容器、恢复回退前 v1.3.1 容器、记录失败原因与已恢复 ----
    docker.state.behavior = { healthyAfterPolls: 1, exitAfterHealthyPolls: null, unhealthyAfterHealthyPolls: 0 };
    writeRequest(dataDir, { id: 'req-rb-fail-health-0001', action: 'rollback', targetVersion: '1.3.0' });
    let st = await waitOperation(dataDir, 'req-rb-fail-health-0001', 'failed', 9000);
    assert.strictEqual(st.operation.action, 'rollback');
    assert.strictEqual(st.operation.phase, 'waiting_healthy');
    assert.match(st.operation.message, /回退到 v1\.3\.0 失败/);
    assert.match(st.operation.message, /健康检查未通过|unhealthy/);
    assert.match(st.operation.message, /已恢复回退前容器/);
    assert.strictEqual(st.operation.rolledBack, true, '恢复回退前容器成功应标记 rolledBack');
    assert.strictEqual(st.operation.backupContainer, null);
    // 状态保持回退前版本与「本次更新」说明，不得伪报回退成功
    assert.strictEqual(st.currentVersion, '1.3.1');
    assert.strictEqual(st.currentImage, builtImage);
    assert.strictEqual(st.previousVersion, '1.3.0');
    assert.strictEqual(st.previousImage, prevManagedImage);
    assert.strictEqual(st.previousImageId, 'sha256:old-image-id');
    assert.strictEqual(st.whatsNew.version, '1.3.1');
    assert.strictEqual(st.whatsNew.notes, appliedNotes);
    let cur = docker.state.containers.get('aiwork');
    assert.ok(cur && !cur.old && cur.running && cur.payload.Image === builtImage, '应恢复回退前 v1.3.1 容器并运行');
    assert.strictEqual(docker.state.containers.size, 1, '失败的回退容器应被移除、备份名改回原名');
    assert.ok(![...docker.state.containers.keys()].some((n) => n.includes('backup')));
    assert.strictEqual(docker.state.builds.length, buildsBefore, '回退失败不得重新构建镜像');
    assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0, '失败不得清理任何镜像');

    // 故障消除后可重试回退并成功
    docker.state.behavior = { healthyAfterPolls: 2, exitAfterHealthyPolls: null, unhealthyAfterHealthyPolls: null };
    writeRequest(dataDir, { id: 'req-rb-retry-health-0002', action: 'rollback', targetVersion: '1.3.0' });
    const ok1 = await waitOperation(dataDir, 'req-rb-retry-health-0002', 'succeeded', 9000);
    assert.strictEqual(ok1.currentVersion, '1.3.0');
    assert.strictEqual(ok1.previousVersion, '1.3.1');
    assert.strictEqual(ok1.whatsNew, null);
    assert.ok(docker.state.containers.get('aiwork').payload.Image === 'sha256:old-image-id');

    // ---- 2) 回退容器启动失败 → 恢复回退前 v1.3.0 容器，记录失败原因 ----
    docker.state.failStart = (rec) => !!(rec.payload && rec.payload.Image === builtImageId);
    writeRequest(dataDir, { id: 'req-rb-fail-start-0003', action: 'rollback', targetVersion: '1.3.1' });
    st = await waitOperation(dataDir, 'req-rb-fail-start-0003', 'failed', 9000);
    assert.strictEqual(st.operation.phase, 'starting');
    assert.match(st.operation.message, /回退到 v1\.3\.1 失败/);
    assert.match(st.operation.message, /启动新容器失败/);
    assert.match(st.operation.message, /已恢复回退前容器/);
    assert.strictEqual(st.operation.rolledBack, true);
    assert.strictEqual(st.currentVersion, '1.3.0', '启动失败不得改写当前版本');
    assert.strictEqual(st.previousVersion, '1.3.1');
    assert.strictEqual(st.currentImage, prevManagedImage);
    assert.strictEqual(st.previousImage, builtImage);
    assert.strictEqual(st.whatsNew, null);
    cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.running && cur.payload.Image === 'sha256:old-image-id', '启动失败应恢复回退前 v1.3.0 容器运行');
    assert.strictEqual(docker.state.containers.size, 1);
    assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0, '启动失败不得清理任何镜像');

    docker.state.failStart = null;
    writeRequest(dataDir, { id: 'req-rb-retry-start-0004', action: 'rollback', targetVersion: '1.3.1' });
    const ok2 = await waitOperation(dataDir, 'req-rb-retry-start-0004', 'succeeded', 9000);
    assert.strictEqual(ok2.currentVersion, '1.3.1');
    assert.strictEqual(ok2.previousVersion, '1.3.0');

    // ---- 3) 稳定窗口失败且恢复回退前容器也失败 → 不伪报成功，记录备份容器供排障，修复后可重试 ----
    docker.state.behavior = { healthyAfterPolls: 1, exitAfterHealthyPolls: null, unhealthyAfterHealthyPolls: 0 };
    docker.state.failStart = (rec) => !!(rec.payload && rec.payload.Image === builtImageId);
    writeRequest(dataDir, { id: 'req-rb-fail-restore-0005', action: 'rollback', targetVersion: '1.3.0' });
    st = await waitOperation(dataDir, 'req-rb-fail-restore-0005', 'failed', 9000);
    assert.strictEqual(st.operation.phase, 'waiting_healthy');
    assert.match(st.operation.message, /回退到 v1\.3\.0 失败/);
    assert.match(st.operation.message, /恢复回退前容器失败/);
    assert.match(st.operation.message, /启动旧容器失败/);
    assert.match(st.operation.message, /备份容器 aiwork-update-backup-/);
    assert.strictEqual(st.operation.rolledBack, false, '恢复失败不得标记已恢复');
    assert.ok(st.operation.backupContainer && st.operation.backupContainer.startsWith('aiwork-update-backup-'),
      '应记录备份容器标识供排障');
    assert.ok(st.operation.message.includes(st.operation.backupContainer));
    assert.strictEqual(st.currentVersion, '1.3.1', '失败不得伪报回退生效');
    assert.strictEqual(st.previousVersion, '1.3.0');
    assert.strictEqual(st.currentImage, builtImage);
    assert.strictEqual(st.previousImage, prevManagedImage);
    assert.strictEqual(st.whatsNew, null, '回退失败不得产生或保留不合当前版本的本次更新说明');
    // 回退容器已移除；回退前 v1.3.1 容器已改回原名但因启动失败处于停止状态（不谎报运行）
    const stoppedMain = docker.state.containers.get('aiwork');
    assert.ok(stoppedMain && !stoppedMain.running && stoppedMain.payload.Image === builtImageId,
      '回退前容器应改回原名但启动失败处于停止状态');
    assert.strictEqual(docker.state.containers.size, 1);
    assert.ok(!docker.state.containers.has(st.operation.backupContainer));
    assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0);

    // 修复后可重试成功
    docker.state.behavior = { healthyAfterPolls: 2, exitAfterHealthyPolls: null, unhealthyAfterHealthyPolls: null };
    docker.state.failStart = null;
    writeRequest(dataDir, { id: 'req-rb-retry-restore-0006', action: 'rollback', targetVersion: '1.3.0' });
    const ok3 = await waitOperation(dataDir, 'req-rb-retry-restore-0006', 'succeeded', 9000);
    assert.strictEqual(ok3.currentVersion, '1.3.0');
    assert.strictEqual(ok3.previousVersion, '1.3.1');
    assert.strictEqual(ok3.whatsNew, null);
    cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.running && cur.payload.Image === 'sha256:old-image-id');
    assert.strictEqual([...docker.state.containers.values()].length, 1);

    // ---- 4) 停止 / 重命名备份 / 创建容器 / 稳定窗口内退出失败：同样恢复回退前容器并保持版本记录 ----
    const failCases = [
      {
        label: '停止旧容器失败', phase: 'replacing', pattern: /停止旧容器失败/,
        trigger: () => { docker.state.failStop = true; },
        reset: () => { docker.state.failStop = false; },
      },
      {
        label: '备份重命名失败', phase: 'replacing', pattern: /备份旧容器失败/,
        trigger: () => { docker.state.failRename = true; },
        reset: () => { docker.state.failRename = false; },
      },
      {
        label: '创建新容器失败', phase: 'starting', pattern: /创建新容器失败/,
        trigger: () => { docker.state.failCreate = true; },
        reset: () => { docker.state.failCreate = false; },
      },
      {
        label: '稳定窗口内退出', phase: 'waiting_healthy', pattern: /未保持运行|退出/,
        trigger: () => { docker.state.behavior = { healthyAfterPolls: 1, exitAfterHealthyPolls: 1, unhealthyAfterHealthyPolls: null }; },
        reset: () => { docker.state.behavior = { healthyAfterPolls: 2, exitAfterHealthyPolls: null, unhealthyAfterHealthyPolls: null }; },
      },
    ];
    for (let i = 0; i < failCases.length; i += 1) {
      const fc = failCases[i];
      fc.trigger();
      const rid = `req-rb-failmode-0${i + 1}01`;
      writeRequest(dataDir, { id: rid, action: 'rollback', targetVersion: '1.3.1' });
      const fst = await waitOperation(dataDir, rid, 'failed', 9000);
      fc.reset();
      assert.strictEqual(fst.operation.action, 'rollback');
      assert.strictEqual(fst.operation.phase, fc.phase, `${fc.label}: 应记录失败阶段`);
      assert.match(fst.operation.message, /回退到 v1\.3\.1 失败/, `${fc.label}: ${fst.operation.message}`);
      assert.match(fst.operation.message, fc.pattern, `${fc.label}: ${fst.operation.message}`);
      assert.match(fst.operation.message, /已恢复回退前容器/, `${fc.label}: ${fst.operation.message}`);
      assert.strictEqual(fst.operation.rolledBack, true, `${fc.label}: 应恢复回退前容器`);
      assert.strictEqual(fst.operation.backupContainer, null, `${fc.label}: 无遗留备份`);
      assert.strictEqual(fst.currentVersion, '1.3.0', `${fc.label}: 不得改写当前版本`);
      assert.strictEqual(fst.previousVersion, '1.3.1', `${fc.label}: 不得改写上一版本`);
      assert.strictEqual(fst.currentImage, prevManagedImage);
      assert.strictEqual(fst.previousImage, builtImage);
      assert.strictEqual(fst.whatsNew, null);
      const restored = docker.state.containers.get('aiwork');
      assert.ok(restored && restored.running && restored.payload.Image === 'sha256:old-image-id',
        `${fc.label}: 应恢复回退前 v1.3.0 容器运行`);
      assert.strictEqual(docker.state.containers.size, 1, `${fc.label}: 失败容器应移除且不遗留备份`);
      assert.ok(![...docker.state.containers.keys()].some((n) => n.includes('backup')), `${fc.label}: 不应遗留备份名`);
      assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0, `${fc.label}: 失败不得清理镜像`);
    }
    console.log('  ✓ 健康失败/启动失败/停止/重命名/创建/稳定窗口退出均恢复回退前容器并保留版本与说明；恢复失败报告备份标识不伪报；修复后可重试');
  } finally {
    await exe.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRollbackRestartRecovery() {
  console.log('[Test 16] 回退中断与状态损坏恢复：重启恢复回退前容器、保留版本记录、消费旧回退请求且幂等...');
  const source = await startMockSource();
  try {
    // ---- A) 回退进行中（已备份回退前容器、回退容器占名）执行器崩溃重启 → 恢复回退前容器，标记中断失败 ----
    {
      const dir = tmpDir('aiwork-exec-rb-recA-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      // 先让一个 v1.3.1 容器成为主容器（模拟已成功应用到此版本）
      docker.state.containers.delete('aiwork');
      const appliedRec = {
        name: 'aiwork', old: false, running: true, newlyCreated: true,
        id: 'new-container-id-applied', createdAt: Math.floor(Date.now() / 1000),
        payload: {
          Image: 'sha256:built-v1.3.1-id',
          Env: docker.oldInspect.Config.Env,
          Entrypoint: docker.oldInspect.Config.Entrypoint,
          Labels: docker.oldInspect.Config.Labels,
          Healthcheck: docker.oldInspect.Config.Healthcheck,
          HostConfig: docker.oldInspect.HostConfig,
          NetworkingConfig: { EndpointsConfig: { aiwork_default: {} } },
        },
      };
      docker.state.containers.set('aiwork', appliedRec);
      const backupName = 'aiwork-update-backup-ab000001-reca';
      docker.moveMainToBackup(backupName, { running: false });
      docker.addFailedMainContainer('aiwork', { running: true });
      writeExecutorState(dataDir, staleExecutorState({
        currentVersion: '1.3.1',
        currentImage: managedTag('aiwork', '1.3.1', '11223344-abc'),
        currentImageId: 'sha256:newimage',
        previousVersion: '1.3.0',
        previousImage: 'aiwork-gateway:latest',
        previousImageId: 'sha256:old-image-id',
        whatsNew: { version: '1.3.1', notes: 'notes 1.3.1', appliedAt: '2026-12-20T10:00:00.000Z' },
        operation: {
          id: 'req-rb-interrupted-0001', action: 'rollback', targetVersion: '1.3.0', status: 'running',
          phase: 'starting', message: '正在创建并启动新版本容器',
          startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false, backupContainer: backupName,
        },
      }));
      writeRequest(dataDir, { id: 'req-rb-interrupted-0001', action: 'rollback', targetVersion: '1.3.0' });
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        const st = await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
          } catch (_) { return null; }
        }, 6000, '回退中断后重启恢复');
        assert.strictEqual(st.operation.id, 'req-rb-interrupted-0001');
        assert.strictEqual(st.operation.action, 'rollback');
        assert.strictEqual(st.operation.phase, 'interrupted');
        assert.strictEqual(st.operation.rolledBack, true, '恢复回退前容器应标记已恢复');
        assert.match(st.operation.message, /上次回退操作被中断/);
        assert.match(st.operation.message, /已恢复回退前容器/);
        assert.strictEqual(st.operation.backupContainer, backupName);
        assert.ok(st.handledRequestIds.includes('req-rb-interrupted-0001'));
        // 版本记录保持回退前状态，不伪报回退成功也不丢记录
        assert.strictEqual(st.currentVersion, '1.3.1');
        assert.strictEqual(st.previousVersion, '1.3.0');
        assert.strictEqual(st.whatsNew.version, '1.3.1');
        // 回退前 v1.3.1 容器恢复为原名并运行；失败的回退容器被移除
        const main = docker.state.containers.get('aiwork');
        assert.ok(main && main.running && main.payload.Image === 'sha256:built-v1.3.1-id',
          '主容器应恢复为回退前的 v1.3.1 容器并运行');
        assert.ok(!docker.state.containers.has(backupName));
        assert.strictEqual(docker.state.containers.size, 1);
        assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')), '旧回退请求应被消费不重复执行');
        assert.strictEqual(source.state.requests.length, 0, '恢复过程不得请求更新源');
        assert.strictEqual(docker.state.builds.length, 0, '恢复过程不得重新构建');

        // 同一回退请求 ID 重复写入：幂等忽略
        const countBefore = docker.state.requests.length;
        writeRequest(dataDir, { id: 'req-rb-interrupted-0001', action: 'rollback', targetVersion: '1.3.0' });
        await DELAY(300);
        assert.strictEqual(docker.state.requests.length, countBefore, '重复中断回退请求不得再次操作容器');
        assert.strictEqual(source.state.requests.length, 0);
        assert.strictEqual(readExecutorState(dataDir).currentVersion, '1.3.1');
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // ---- B) 执行器状态文件损坏 + 遗留备份 + 旧回退请求：不崩溃、恢复回退前容器、不执行旧回退 ----
    {
      const dir = tmpDir('aiwork-exec-rb-recB-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      docker.moveOldToBackup('aiwork-update-backup-cafebabe-recb', { running: false });
      fs.writeFileSync(path.join(dataDir, 'update-executor.json'), '{"heartbeatAt": broken', 'utf8');
      writeRequest(dataDir, { id: 'req-rb-old-stale-0001', action: 'rollback', targetVersion: '1.3.0' });
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        const st = await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.operation && s.operation.status === 'failed' && s.heartbeatAt ? s : null;
          } catch (_) { return null; }
        }, 6000, '状态损坏时主容器缺失但有本实例遗留备份：恢复旧容器');
        assert.match(st.operation.id, /^recovery-/);
        assert.strictEqual(st.operation.phase, 'interrupted');
        assert.strictEqual(st.operation.rolledBack, true, '主容器缺失时应使用本实例遗留备份恢复服务');
        assert.strictEqual(st.operation.action, 'rollback', '状态损坏时仍应从请求上下文保留回退动作');
        assert.strictEqual(st.operation.targetVersion, '1.3.0', '状态损坏时仍应从请求上下文保留原目标版本');
        assert.match(st.operation.message, /遗留备份/);
        assert.match(st.operation.message, /恢复旧容器/);
        assert.strictEqual(st.operation.backupContainer, 'aiwork-update-backup-cafebabe-recb');
        assert.strictEqual(st.currentVersion, null);
        assert.strictEqual(st.previousVersion, null);
        const main = docker.state.containers.get('aiwork');
        assert.ok(main && main.old && main.running, '遗留备份应改回主容器名并启动');
        assert.ok(!docker.state.containers.has('aiwork-update-backup-cafebabe-recb'));
        assert.strictEqual(docker.state.containers.size, 1);
        assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup-/.test(r.path)),
          '主容器缺失时不得删除本实例遗留备份');
        assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')), '损坏状态下旧回退请求不应执行且应被清理');
        assert.strictEqual(source.state.requests.length, 0);
        assert.strictEqual(docker.state.builds.length, 0);
        assert.strictEqual(docker.requestsOf('GET', /^\/images\/.+\/json$/).length, 0, '不得尝试回退镜像校验');
        assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0, '不得创建新容器');
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    console.log('  ✓ 回退中断/状态损坏重启后恢复回退前容器、保留版本记录、清理旧回退请求且重复幂等');
  } finally {
    await source.stop();
  }
}

async function testCreateTimeoutAndResponseLossRollback() {
  console.log('[Test 17] 创建容器响应丢失/超时但 Docker 已建出新容器：回滚按目标名移除新容器并恢复旧容器...');
  const dir = tmpDir('aiwork-exec-createloss-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  for (const v of ['1.4.7', '1.4.8']) {
    source.setRelease(v, `notes ${v}`);
    source.setArchive(`v${v}`, makeArchive(sourceEntries(v)));
  }
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base, {
    UPDATE_EXECUTOR_CREATE_TIMEOUT_MS: '1000',
  }));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    const assertOldRestored = (label) => {
      const cur = docker.state.containers.get('aiwork');
      assert.ok(cur && cur.old && cur.running, `${label}: 旧容器应恢复原名并运行`);
      assert.strictEqual(docker.state.containers.size, 1, `${label}: 失败的新容器应被移除，且不遗留备份`);
      assert.ok(![...docker.state.containers.keys()].some((n) => n.includes('update-backup-')), `${label}: 不应残留备份名`);
      assert.ok(docker.state.requests.some((r) => r.method === 'DELETE' && r.path === '/containers/aiwork'),
        `${label}: 应按目标容器名检测并移除已创建的新容器`);
      assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup-/.test(r.path)),
        `${label}: 恢复旧容器应通过重命名而非删除备份`);
    };

    // 1) 创建响应丢失（Docker 已按目标名建出新容器）→ 回滚仍必须移除新容器并恢复旧容器
    docker.state.dropCreateResponse = true;
    writeRequest(dataDir, { id: 'req-create-drop-0001', action: 'apply', targetVersion: '1.4.7' });
    let st = await waitOperation(dataDir, 'req-create-drop-0001', 'failed');
    assert.strictEqual(st.operation.phase, 'starting');
    assert.match(st.operation.message, /创建新容器失败/, st.operation.message);
    assert.match(st.operation.message, /已自动回滚并恢复旧容器/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '响应丢失后应成功回滚旧容器');
    assert.strictEqual(st.operation.backupContainer, null);
    assert.strictEqual(st.currentVersion, null, '失败不得写入新版本');
    assert.strictEqual(st.previousVersion, null);
    assert.strictEqual(st.whatsNew, null);
    assertOldRestored('创建响应丢失');
    docker.state.dropCreateResponse = false;

    // 2) 创建请求超时（响应延迟超过超时，但容器实际已创建）→ 同样移除新容器并恢复
    docker.state.createDelayMs = 3000;
    writeRequest(dataDir, { id: 'req-create-timeout-0002', action: 'apply', targetVersion: '1.4.8' });
    st = await waitOperation(dataDir, 'req-create-timeout-0002', 'failed', 9000);
    assert.strictEqual(st.operation.phase, 'starting');
    assert.match(st.operation.message, /创建新容器失败/, st.operation.message);
    assert.match(st.operation.message, /超时|timeout/, st.operation.message);
    assert.match(st.operation.message, /已自动回滚并恢复旧容器/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, true, '创建超时后应成功回滚旧容器');
    assert.strictEqual(st.currentVersion, null);
    assert.strictEqual(st.previousVersion, null);
    assertOldRestored('创建超时');
    // 等延迟响应自然结束，避免影响后续重试
    await DELAY(2200);
    docker.state.createDelayMs = 0;

    // 3) 故障消除后可重试成功
    writeRequest(dataDir, { id: 'req-create-retry-0003', action: 'apply', targetVersion: '1.4.8' });
    const ok = await waitOperation(dataDir, 'req-create-retry-0003', 'succeeded', 9000);
    assert.strictEqual(ok.currentVersion, '1.4.8');
    assert.strictEqual(ok.previousVersion, '1.3.0');
    const cur = docker.state.containers.get('aiwork');
    assert.ok(cur && !cur.old && cur.running, '重试成功后新容器应运行');
    console.log('  ✓ 创建响应丢失/超时均已创建新容器时仍正确移除新容器并恢复旧容器，重试成功');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testSuccessPersistFailureRestoresOldContainer() {
  console.log('[Test 18] 成功状态持久化失败：不得删备份，回滚旧容器，错误说明不误导且可重试...');
  const { UpdateExecutor } = require('../src/update-executor');
  const dir = tmpDir('aiwork-exec-persistfail-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.4.9', 'notes 1.4.9');
  source.setArchive('v1.4.9', makeArchive(sourceEntries('1.4.9')));
  const docker = await startMockDocker();
  const logs = [];
  const exe = new UpdateExecutor({
    dataDir,
    workRoot: path.join(dataDir, 'update-work'),
    containerName: 'aiwork',
    dockerEndpoint: docker.base,
    apiBase: source.base,
    downloadBase: source.base,
    repo: REPO,
    heartbeatMs: 60,
    pollMs: 20,
    stopTimeoutMs: 500,
    stableWindowMs: 100,
    healthPollMs: 20,
    healthTimeoutMs: 2000,
    buildTimeoutMs: 4000,
    downloadTimeoutMs: 3000,
    checkTimeoutMs: 2000,
    log: (...a) => { logs.push(a.join(' ')); },
  });
  const originalPersist = exe._persist.bind(exe);
  let failSuccessPersist = true;
  exe._persist = function patchedPersist() {
    if (failSuccessPersist && this.state.operation && this.state.operation.status === 'succeeded'
      && this.state.currentVersion === '1.4.9') {
      failSuccessPersist = false;
      const err = new Error('simulated disk full');
      err.code = 'ENOSPC';
      throw err;
    }
    return originalPersist();
  };
  try {
    exe.start();
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '执行器心跳就绪');
    writeRequest(dataDir, { id: 'req-persist-fail-0001', action: 'apply', targetVersion: '1.4.9' });
    const st = await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.operation && s.operation.id === 'req-persist-fail-0001' && s.operation.status === 'failed' ? s : null;
      } catch (_) { return null; }
    }, 8000, '成功状态落盘失败后记录失败并回滚');
    assert.match(st.operation.message, /保存更新成功状态失败/, st.operation.message);
    assert.match(st.operation.message, /ENOSPC/, st.operation.message);
    assert.match(st.operation.message, /已自动回滚并恢复旧容器/, st.operation.message);
    assert.ok(!st.operation.message.includes('旧容器未受影响'), '不得误导为旧容器未受影响');
    assert.strictEqual(st.operation.rolledBack, true);
    assert.strictEqual(st.currentVersion, null, '状态未成功落盘不得记录新版本');
    assert.strictEqual(st.previousVersion, null);
    assert.strictEqual(st.currentImage, null);
    assert.strictEqual(st.whatsNew, null);
    assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup-/.test(r.path)),
      '成功状态未落盘前不得删除备份容器');
    const cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '应回滚恢复旧容器运行');
    assert.strictEqual(docker.state.containers.size, 1, '失败的新容器应移除且无遗留备份');
    assert.strictEqual(docker.state.builds.length, 1);
    // 成功状态落盘失败后也应清理本次新建镜像，且不得误删旧镜像
    const failedImageDeletes = docker.requestsOf('DELETE', /^\/images\/.+/)
      .map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    assert.ok(failedImageDeletes.includes(docker.state.builds[0].tag),
      `成功状态落盘失败应删除本次新建镜像：${failedImageDeletes}`);
    assert.ok(!failedImageDeletes.includes('aiwork-gateway:latest'), '不得删除旧镜像可变 tag');
    assert.ok(!failedImageDeletes.includes('sha256:old-image-id'), '不得删除旧容器正在使用的镜像 ID');

    // 修复写盘后重试成功
    writeRequest(dataDir, { id: 'req-persist-retry-0002', action: 'apply', targetVersion: '1.4.9' });
    const ready = await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.operation && s.operation.id === 'req-persist-retry-0002' && s.operation.status === 'succeeded'
          && s.currentVersion === '1.4.9' && ![...docker.state.containers.keys()].some((n) => n.includes('update-backup-'))
          ? s : null;
      } catch (_) { return null; }
    }, 9000, '重试成功并完成清理');
    assert.strictEqual(ready.previousVersion, '1.3.0');
    assert.ok(ready.previousImage.startsWith(`${managedImagePrefixFor('aiwork')}v1.3.0-`));
    assert.strictEqual(ready.previousImageId, 'sha256:old-image-id');
    assert.ok(docker.state.containers.get('aiwork') && !docker.state.containers.get('aiwork').old);
    console.log('  ✓ 成功状态落盘失败保留备份并回滚 / 不误导 / 修复后重试成功');
  } finally {
    exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRollbackImageTrustAndForgeries() {
  console.log('[Test 19] 回退镜像安全：可变 tag 被重新指向仍用记录 ID；伪造未受管/他实例/不存在镜像均拒绝...');
  const source = await startMockSource();
  source.setRelease('1.3.1', 'notes 1.3.1');
  source.setArchive('v1.3.1', makeArchive(sourceEntries('1.3.1')));
  try {
    // A) 应用成功后把 aiwork-gateway:latest 重新指向恶意镜像：回退仍使用记录的不可变镜像 ID
    {
      const dir = tmpDir('aiwork-exec-rb-repoint-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        await waitFor(() => {
          try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
        }, 3000, '心跳就绪');
        writeRequest(dataDir, { id: 'req-repoint-apply-0001', action: 'apply', targetVersion: '1.3.1' });
        const applied = await waitOperation(dataDir, 'req-repoint-apply-0001', 'succeeded', 9000);
        await waitFor(() => ![...docker.state.containers.keys()].some((n) => n.includes('update-backup-')), 4000, 'apply 清理完成');
        assert.ok(applied.previousImage.startsWith(`${managedImagePrefixFor('aiwork')}v1.3.0-`));
        assert.strictEqual(applied.previousImageId, 'sha256:old-image-id');

        // 可变 tag aiwork-gateway:latest 被重新指向另一个（恶意）镜像
        docker.state.images.set('aiwork-gateway:latest', { Id: 'sha256:evil-latest-image' });
        docker.state.imagesList.push({ Id: 'sha256:evil-latest-image', RepoTags: ['aiwork-gateway:latest'] });

        writeRequest(dataDir, { id: 'req-repoint-rb-0002', action: 'rollback', targetVersion: '1.3.0' });
        const done = await waitOperation(dataDir, 'req-repoint-rb-0002', 'succeeded', 9000);
        await waitFor(() => ![...docker.state.containers.keys()].some((n) => n.includes('update-backup-')), 4000, '回退清理完成');
        assert.strictEqual(done.currentVersion, '1.3.0');
        assert.strictEqual(done.currentImageId, 'sha256:old-image-id', '回退后当前镜像 ID 应为记录的不可变 ID');
        assert.strictEqual(done.currentImage, applied.previousImage, '回退后当前镜像标签应为受管 tag，而不是被重指的可变 tag');
        assert.strictEqual(done.previousVersion, '1.3.1');
        assert.strictEqual(done.previousImageId, applied.currentImageId);
        const createReq = docker.requestsOf('POST', /^\/containers\/create$/).slice(-1)[0];
        assert.ok(createReq, '回退应创建容器');
        const cur = docker.state.containers.get('aiwork');
        assert.ok(cur && cur.running && !cur.old);
        assert.strictEqual(cur.payload.Image, 'sha256:old-image-id', '回退容器必须使用记录的不可变镜像 ID');
        assert.notStrictEqual(cur.payload.Image, 'aiwork-gateway:latest', '不得使用已被重指的可变 tag');
        assert.notStrictEqual(cur.payload.Image, 'sha256:evil-latest-image', '不得误用重新指向的恶意镜像');
        assert.strictEqual(docker.state.containers.size, 1);
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // B) 伪造共享状态指向未受管镜像 / 他实例镜像 / 可变 tag / 不存在 ID：明确拒绝且不触碰容器
    const forgeries = [
      {
        label: '未受管本地镜像',
        prevImage: managedTag('aiwork', '1.2.0', 'forged'),
        prevImageId: 'sha256:unmanaged-local',
        imagesList: [{ Id: 'sha256:unmanaged-local', RepoTags: ['other:latest'] }],
        pattern: /不属于本实例|受管|拒绝/,
      },
      {
        label: '其他实例受管镜像',
        prevImage: managedTag('aiwork', '1.2.0', 'forged'),
        prevImageId: 'sha256:other-instance-image',
        imagesList: [{ Id: 'sha256:other-instance-image', RepoTags: [managedTag('otherapp', '1.2.0', 'deadbeef-old')] }],
        pattern: /不属于本实例|受管|拒绝/,
      },
      {
        label: '把可变 tag 记为上一版本镜像',
        prevImage: 'aiwork-gateway:latest',
        prevImageId: 'sha256:old-v120',
        imagesList: [{ Id: 'sha256:old-v120', RepoTags: ['aiwork-gateway:latest'] }],
        pattern: /不属于本实例|受管|拒绝/,
      },
      {
        label: '缺少不可变镜像 ID',
        prevImage: managedTag('aiwork', '1.2.0', 'forged'),
        prevImageId: null,
        imagesList: [],
        pattern: /镜像信息缺失|镜像/,
      },
      {
        label: '镜像 ID 不存在',
        prevImage: managedTag('aiwork', '1.2.0', 'forged'),
        prevImageId: 'sha256:does-not-exist-123',
        imagesList: [],
        pattern: /不存在|无法回退|镜像/,
      },
    ];
    for (let i = 0; i < forgeries.length; i += 1) {
      const fc = forgeries[i];
      const dir = tmpDir(`aiwork-exec-rb-forge${i}-`);
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker({ imagesList: fc.imagesList });
      writeExecutorState(dataDir, staleExecutorState({
        currentVersion: '1.3.1',
        currentImage: managedTag('aiwork', '1.3.1', 'aaaa1111-xyz'),
        currentImageId: 'sha256:current-managed',
        previousVersion: '1.2.0',
        previousImage: fc.prevImage,
        previousImageId: fc.prevImageId,
      }));
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
          } catch (_) { return null; }
        }, 3000, `${fc.label} 心跳就绪`);
        writeRequest(dataDir, { id: `req-rb-forge-000${i + 1}`, action: 'rollback', targetVersion: '1.2.0' });
        const st = await waitOperation(dataDir, `req-rb-forge-000${i + 1}`, 'failed', 8000);
        assert.match(st.operation.message, fc.pattern, `${fc.label}: ${st.operation.message}`);
        assert.match(st.operation.message, /回退到上一版本 失败|回退到 v1\.2\.0 失败/, `${fc.label}: ${st.operation.message}`);
        assert.strictEqual(st.operation.rolledBack, false, `${fc.label}: 未执行替换不应标记已回滚`);
        assert.strictEqual(st.currentVersion, '1.3.1', `${fc.label}: 不得改写当前版本`);
        assert.strictEqual(st.previousVersion, '1.2.0', `${fc.label}: 不得改写上一版本`);
        assert.strictEqual(st.currentImageId, 'sha256:current-managed');
        assert.strictEqual(docker.requestsOf('POST', /^\/containers\//).length, 0, `${fc.label}: 拒绝时不得停止/重命名/创建/启动容器`);
        assert.strictEqual(docker.requestsOf('POST', /^\/images\/.+\/tag$/).length, 0, `${fc.label}: 拒绝时不得纳管镜像`);
        assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0, `${fc.label}: 拒绝时不得清理镜像`);
        assert.strictEqual(docker.state.builds.length, 0);
        const cur = docker.state.containers.get('aiwork');
        assert.ok(cur && cur.old && cur.running, `${fc.label}: 旧容器应保持原样运行`);
        assert.strictEqual(docker.state.containers.size, 1);
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    console.log('  ✓ 可变 tag 重指仍按记录 ID 回退 / 未受管、他实例、可变 tag、缺失或不存在 ID 全部拒绝且不触碰容器');
  } finally {
    await source.stop();
  }
}

async function testTwoInstanceIsolation() {
  console.log('[Test 20] 同机前缀碰撞实例隔离（aiwork 与 aiwork-2）：受管镜像前缀互不包含，A 不删 B 镜像、B 可正常回退...');
  const source = await startMockSource();
  source.setRelease('1.3.1', 'notes 1.3.1');
  source.setArchive('v1.3.1', makeArchive(sourceEntries('1.3.1')));
  const dir = tmpDir('aiwork-exec-dual-');
  const dataDirA = path.join(dir, 'data-a');
  const dataDirB = path.join(dir, 'data-b');
  fs.mkdirSync(dataDirA, { recursive: true });
  fs.mkdirSync(dataDirB, { recursive: true });
  const NAME_A = 'aiwork';
  const NAME_B = 'aiwork-2';
  const PREFIX_A = managedImagePrefixFor(NAME_A);
  const PREFIX_B = managedImagePrefixFor(NAME_B);
  assert.ok(PREFIX_A !== PREFIX_B, '两个实例的受管前缀必须不同');
  assert.ok(!PREFIX_A.startsWith(PREFIX_B) && !PREFIX_B.startsWith(PREFIX_A),
    `互为前缀的容器名不得产生互相包含的受管前缀：${PREFIX_A} / ${PREFIX_B}`);
  const THIRD_TAG = managedTag('otherapp', '1.0.0', 'cafe-old');
  const A_OLDER = managedTag(NAME_A, '1.2.0', 'a-old');
  const B_OLDER = managedTag(NAME_B, '1.2.0', 'b-old');
  const docker = await startMockDocker({
    imagesList: [
      { Id: 'sha256:third-instance-img', RepoTags: [THIRD_TAG] },
      { Id: 'sha256:older-a', RepoTags: [A_OLDER] },
      { Id: 'sha256:older-b', RepoTags: [B_OLDER] },
    ],
  });
  const inspectB = baseOldInspect(NAME_B);
  inspectB.Id = 'old-b-container-id';
  inspectB.Image = 'sha256:old-b-image-id';
  inspectB.Name = `/${NAME_B}`;
  docker.state.containers.set(NAME_B, {
    name: NAME_B, old: true, running: true, newlyCreated: false,
    inspect: inspectB, id: inspectB.Id, createdAt: Math.floor(Date.now() / 1000) - 9000,
  });
  const exeA = startExecutor(dataDirA, fastEnv(source.base, docker.base, { CONTAINER_NAME: NAME_A }));
  const exeB = startExecutor(dataDirB, fastEnv(source.base, docker.base, { CONTAINER_NAME: NAME_B }));
  try {
    await waitFor(() => {
      try {
        return readExecutorState(dataDirA).heartbeatAt && readExecutorState(dataDirB).heartbeatAt;
      } catch (_) { return null; }
    }, 4000, '双实例执行器心跳就绪');

    const imageTagPresent = (tag) => docker.state.images.has(tag)
      || docker.state.imagesList.some((x) => Array.isArray(x.RepoTags) && x.RepoTags.includes(tag));
    writeRequest(dataDirA, { id: 'req-dual-a-0001', action: 'apply', targetVersion: '1.3.1' });
    const stA = await waitOperation(dataDirA, 'req-dual-a-0001', 'succeeded', 9000);
    await waitFor(() => ![...docker.state.containers.keys()].some((n) => n.startsWith(`${NAME_A}-update-backup-`))
      && !imageTagPresent(A_OLDER), 4000, 'A 清理完成（备份与过早镜像）');
    assert.ok(stA.currentImage.startsWith(`${PREFIX_A}v1.3.1-`), 'A 镜像标签应含实例标识与目标版本');
    assert.ok(stA.previousImage.startsWith(`${PREFIX_A}v1.3.0-`), 'A 上一版本受管 tag 应含实例标识');
    assert.strictEqual(stA.previousImageId, 'sha256:old-image-id');
    const aImage = stA.currentImage;
    const aPrevImage = stA.previousImage;
    const aDeleteTags = docker.requestsOf('DELETE', /^\/images\//).map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    assert.ok(aDeleteTags.includes(A_OLDER), `A 应清理自己的过早镜像：${aDeleteTags}`);
    assert.ok(!aDeleteTags.includes(B_OLDER), 'A 不得删除实例 aiwork-2 的镜像');
    assert.ok(!aDeleteTags.includes(THIRD_TAG), 'A 不得删除第三实例镜像');
    assert.ok(imageTagPresent(B_OLDER), '另一实例镜像应保留');
    assert.ok(imageTagPresent(THIRD_TAG), '其他实例镜像应保留');
    assert.ok(docker.state.images.has(aImage) && imageTagPresent(aPrevImage));

    const markB = docker.state.requests.length;
    writeRequest(dataDirB, { id: 'req-dual-b-0001', action: 'apply', targetVersion: '1.3.1' });
    const stB = await waitOperation(dataDirB, 'req-dual-b-0001', 'succeeded', 9000);
    await waitFor(() => ![...docker.state.containers.keys()].some((n) => n.startsWith(`${NAME_B}-update-backup-`))
      && !imageTagPresent(B_OLDER), 4000, 'B 清理完成（备份与过早镜像）');
    assert.ok(stB.currentImage.startsWith(`${PREFIX_B}v1.3.1-`), 'B 镜像标签应含实例标识与目标版本');
    assert.ok(stB.previousImage.startsWith(`${PREFIX_B}v1.3.0-`), 'B 上一版本受管 tag 应含实例标识');
    assert.strictEqual(stB.previousImageId, 'sha256:old-b-image-id');
    assert.notStrictEqual(stA.currentImage, stB.currentImage, '双实例镜像标签不得冲突');
    const bDeletes = docker.state.requests.slice(markB)
      .filter((r) => r.method === 'DELETE' && /^\/images\//.test(r.path))
      .map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    assert.ok(bDeletes.includes(B_OLDER), `B 应清理自己的过早镜像：${bDeletes}`);
    for (const d of bDeletes) {
      assert.ok(d.startsWith(PREFIX_B), `B 只允许清理本实例受管镜像，实际误删：${d}`);
    }
    assert.ok(!bDeletes.includes(A_OLDER), 'B 不得删除实例 aiwork 的过早镜像');
    assert.ok(!bDeletes.includes(aImage) && !bDeletes.includes(aPrevImage), 'B 不得删除实例 aiwork 的当前/上一版本镜像');
    assert.ok(!bDeletes.includes(THIRD_TAG), 'B 不得删除第三实例镜像');
    assert.ok(docker.state.images.has(aImage), 'A 当前镜像应保留');
    assert.ok(imageTagPresent(aPrevImage), 'A 上一版本镜像应保留');
    assert.ok(docker.state.images.has(stB.currentImage));
    assert.ok(docker.state.images.has(stB.previousImage));
    assert.ok(imageTagPresent(THIRD_TAG), '第三实例镜像应保留');
    const curA = docker.state.containers.get(NAME_A);
    const curB = docker.state.containers.get(NAME_B);
    assert.ok(curA && curA.running && !curA.old && curA.payload.Image === aImage);
    assert.ok(curB && curB.running && !curB.old && curB.payload.Image === stB.currentImage);

    // B 可正常回退到自己的上一版本；A 的当前/上一镜像与容器全程不受影响
    const markRollback = docker.state.requests.length;
    writeRequest(dataDirB, { id: 'req-dual-b-rb-0002', action: 'rollback', targetVersion: '1.3.0' });
    const rbB = await waitOperation(dataDirB, 'req-dual-b-rb-0002', 'succeeded', 9000);
    await waitFor(() => ![...docker.state.containers.keys()].some((n) => n.startsWith(`${NAME_B}-update-backup-`)), 4000, 'B 回退清理完成');
    assert.strictEqual(rbB.currentVersion, '1.3.0');
    assert.strictEqual(rbB.previousVersion, '1.3.1');
    assert.ok(rbB.currentImage.startsWith(PREFIX_B), `B 回退后当前镜像仍应为 B 的受管镜像：${rbB.currentImage}`);
    assert.ok(rbB.previousImage.startsWith(PREFIX_B), 'B 回退后上一版本镜像仍应为 B 的受管镜像');
    const rbDeletes = docker.state.requests.slice(markRollback)
      .filter((r) => r.method === 'DELETE' && /^\/images\//.test(r.path))
      .map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    for (const d of rbDeletes) {
      assert.ok(d.startsWith(PREFIX_B), `B 回退清理只允许处理本实例受管镜像，实际误删：${d}`);
    }
    assert.ok(docker.state.images.has(aImage), 'B 回退不得删除 A 当前镜像');
    assert.ok(imageTagPresent(aPrevImage), 'B 回退不得删除 A 上一版本镜像');
    const curAfterA = docker.state.containers.get(NAME_A);
    const curAfterB = docker.state.containers.get(NAME_B);
    assert.ok(curAfterA && curAfterA.running && curAfterA.payload.Image === aImage, 'A 容器应保持当前版本运行');
    assert.ok(curAfterB && curAfterB.running && curAfterB.payload.Image === 'sha256:old-b-image-id', 'B 应回退到旧镜像运行');
    console.log('  ✓ 双实例（aiwork / aiwork-2）标签互不冲突 / 各自只清理本实例旧镜像 / 不误删他实例镜像且 B 回退正常');
  } finally {
    await exeA.stop();
    await exeB.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testStaleBackupNotRestoredOverHealthyNewMain() {
  console.log('[Test 21] 上次成功清理遗留备份 + 新 apply 在替换前崩溃：重启只清理过期备份，不误回滚健康新容器...');
  const dir = tmpDir('aiwork-exec-prerename-crash-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.5.7', 'notes 1.5.7');
  source.setArchive('v1.5.7', makeArchive(sourceEntries('1.5.7')));
  const docker = await startMockDocker();
  docker.state.failDelete = true;
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  let exe2 = null;
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '第一次执行器心跳就绪');
    writeRequest(dataDir, { id: 'req-prerename-first-1', action: 'apply', targetVersion: '1.5.7' });
    const first = await waitOperation(dataDir, 'req-prerename-first-1', 'succeeded', 9000);
    await waitFor(() => [...docker.state.containers.keys()].some((n) => n.startsWith('aiwork-update-backup-')),
      4000, '成功路径留下过期备份容器');
    const staleBackup = [...docker.state.containers.keys()].find((n) => n.startsWith('aiwork-update-backup-'));
    const healthyNewContainer = docker.state.containers.get('aiwork');
    assert.ok(healthyNewContainer && !healthyNewContainer.old && healthyNewContainer.running, '第一次成功后主容器为健康新版本');
    await exe.stop();

    // 模拟第二次 apply 已持久化 running 状态（building/inspecting 等 rename 之前）就崩溃：
    // backupContainer 仍为 null，磁盘上却遗留上次成功清理失败留下的过期备份。
    const crashedState = readExecutorState(dataDir);
    crashedState.heartbeatAt = '2020-01-01T00:00:00.000Z';
    crashedState.operation = {
      id: 'req-prerename-crash-2', action: 'apply', targetVersion: '1.5.7', status: 'running',
      phase: 'building', message: '正在构建 v1.5.7 本地镜像',
      startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false,
      backupContainer: null,
    };
    crashedState.handledRequestIds = [];
    writeExecutorState(dataDir, crashedState);
    writeRequest(dataDir, { id: 'req-prerename-crash-2', action: 'apply', targetVersion: '1.5.7' });

    const before = {
      stop: docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length,
      rename: docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length,
      create: docker.requestsOf('POST', /^\/containers\/create$/).length,
      builds: docker.state.builds.length,
      source: source.state.requests.length,
    };
    docker.state.failDelete = false;
    exe2 = startExecutor(dataDir, fastEnv(source.base, docker.base));
    const st = await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.pid !== first.pid && s.operation && s.operation.id === 'req-prerename-crash-2'
          && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
      } catch (_) { return null; }
    }, 6000, '新 apply 替换前崩溃后的重启恢复');
    await waitFor(() => !docker.state.containers.has(staleBackup), 4000, '过期备份容器应被清理');
    assert.strictEqual(st.operation.phase, 'interrupted');
    assert.strictEqual(st.operation.rolledBack, false, '不得用过期备份回滚健康新容器');
    assert.match(st.operation.message, /中断|旧容器仍在运行|重新启动/);
    const main = docker.state.containers.get('aiwork');
    assert.ok(main && !main.old && main.running, '健康的新版本主容器必须保持运行');
    assert.strictEqual(main.payload.Image, first.currentImage, '主容器不得被旧镜像覆盖');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length, before.stop, '不得停止当前容器');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, before.rename, '不得重命名当前容器');
    assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, before.create, '不得重建容器');
    assert.strictEqual(docker.state.builds.length, before.builds, '恢复过程不得重新构建');
    assert.strictEqual(source.state.requests.length, before.source, '恢复过程不得请求更新源');
    assert.strictEqual(st.currentVersion, '1.5.7', '当前版本记录保持新版本');
    assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')), '崩溃请求应被消费');
    console.log('  ✓ 过期备份只清理不用于回滚，健康新容器与版本记录保持，未重建未重启');
  } finally {
    if (exe2) await exe2.stop();
    await exe.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRecoveryKeepsRequestWrittenAfterStartup() {
  console.log('[Test 22] 启动恢复期间网关新写入的请求文件不被误删，并在恢复完成后正常执行...');
  const dir = tmpDir('aiwork-exec-rec-newreq-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.6.0', 'notes 1.6.0');
  source.setArchive('v1.6.0', makeArchive(sourceEntries('1.6.0')));
  const docker = await startMockDocker();
  const backupName = 'aiwork-update-backup-0adec000-owned1';
  docker.moveOldToBackup(backupName, { running: false });
  writeExecutorState(dataDir, staleExecutorState({
    operation: {
      id: 'req-old-before-start-0001', action: 'apply', targetVersion: '1.6.0', status: 'failed',
      phase: 'waiting_healthy', message: '上次恢复旧容器失败',
      startedAt: '2026-12-20T08:00:00.000Z', finishedAt: '2026-12-20T08:01:00.000Z',
      rolledBack: false, backupContainer: backupName,
    },
  }));
  writeRequest(dataDir, { id: 'req-old-before-start-0001', action: 'apply', targetVersion: '1.6.0' });
  let newRequestWritten = false;
  docker.state.requestHook = (record) => {
    if (newRequestWritten) return;
    if (record.method !== 'DELETE' || record.path !== '/containers/aiwork') return;
    newRequestWritten = true;
    // 恢复仍在进行（尚未走到清理旧请求文件）：网关此时写入新的应用请求
    writeRequest(dataDir, { id: 'req-new-during-recovery-0002', action: 'apply', targetVersion: '1.6.0' });
  };
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    const ok = await waitOperation(dataDir, 'req-new-during-recovery-0002', 'succeeded', 9000);
    assert.ok(newRequestWritten, '恢复过程中应已写入新请求文件');
    assert.strictEqual(ok.currentVersion, '1.6.0');
    assert.strictEqual(ok.previousVersion, '1.3.0');
    assert.ok(ok.handledRequestIds.includes('req-new-during-recovery-0002'));
    assert.ok(ok.handledRequestIds.includes('req-old-before-start-0001'), '被恢复的中断请求仍记入已处理避免重复');
    assert.strictEqual(source.state.requests.filter((r) => r.path.endsWith('/v1.6.0.tar.gz')).length, 1,
      '只应执行恢复后新请求一次，旧请求不得重复下载');
    assert.strictEqual(docker.state.builds.length, 1, '只应构建新请求一次');
    const main = docker.state.containers.get('aiwork');
    assert.ok(main && !main.old && main.running, '新请求应用后主容器应运行新版本');
    console.log('  ✓ 启动后新写请求文件未被恢复误删并成功执行，旧请求未重复执行');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testInstanceBoundaryAndBackupNameIsolation() {
  console.log('[Test 23] 实例标识与备份名精确边界：hash-first 前缀互不包含，aiwork-update-backup-x 不被误认/误删...');
  const oldStyleHash = crypto.createHash('sha256').update('aiwork').digest('hex').slice(0, 10);
  const B_NAME = `aiwork-${oldStyleHash}-2`;
  const PREFIX_A = managedImagePrefixFor('aiwork');
  assert.ok(/^aiwork-gateway:update-[0-9a-f]{10}-/.test(PREFIX_A),
    `受管镜像标签前缀应采用 hash-first 固定前缀，避免被更长实例名包含：${PREFIX_A}`);
  for (const [a, b] of [['aiwork', 'aiwork-2'], ['aiwork', B_NAME], [B_NAME, `${B_NAME}-x`]]) {
    const pa = managedImagePrefixFor(a);
    const pb = managedImagePrefixFor(b);
    assert.ok(pa !== pb && !pa.startsWith(pb) && !pb.startsWith(pa),
      `容器名 ${a} / ${b} 的受管镜像前缀不得不互相包含：${pa} / ${pb}`);
  }

  const dir = tmpDir('aiwork-exec-boundary-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  const docker = await startMockDocker();
  // 主容器健康运行；另放置异常命名的 aiwork-update-backup-x 与实例 B 的合法备份
  docker.addBackupContainer('aiwork-update-backup-x', { createdAt: 9999 });
  const B_BACKUP = `${B_NAME}-update-backup-deadbeef-abc123`;
  docker.addBackupContainer(B_BACKUP, { createdAt: 9998 });
  writeExecutorState(dataDir, staleExecutorState({
    operation: {
      id: 'req-boundary-0001', action: 'apply', targetVersion: '1.5.9', status: 'running',
      phase: 'building', message: '正在构建 v1.5.9 本地镜像',
      startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false, backupContainer: null,
    },
  }));
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
  try {
    const st = await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
      } catch (_) { return null; }
    }, 5000, '边界实例启动恢复完成');
    await DELAY(300);
    const after = readExecutorState(dataDir);
    assert.strictEqual(st.operation.status, 'failed');
    assert.strictEqual(after.operation.backupContainer, null, '无备份的中断恢复不得把主容器名写成 backupContainer');
    assert.ok(docker.state.containers.has('aiwork-update-backup-x'), '名为 aiwork-update-backup-x 的其他容器不得被本实例备份列表命中/清理');
    assert.ok(docker.state.containers.has(B_BACKUP), '其他实例的合法格式备份不得被本实例清理');
    const main = docker.state.containers.get('aiwork');
    assert.ok(main && main.old && main.running, '主容器保持运行');
    assert.strictEqual(docker.requestsOf('POST', /\/rename$/).length, 0, '不得重命名无关容器');
    assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup/.test(r.path)),
      '不得删除任何非本实例精确匹配的备份容器');
    console.log('  ✓ hash-first 前缀互不包含；异常命名/他实例备份不被误认、误删或误恢复');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRecoverySecondRestartNoFalseRollback() {
  console.log('[Test 24] 启动恢复无备份中断操作后二次重启：backupContainer 不写成主容器名，不误报已自动回滚...');
  const dir = tmpDir('aiwork-exec-rec-twice-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  const docker = await startMockDocker();
  writeExecutorState(dataDir, staleExecutorState({
    operation: {
      id: 'req-twice-0001', action: 'apply', targetVersion: '1.5.3', status: 'running',
      phase: 'building', message: '正在构建 v1.5.3 本地镜像',
      startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false,
    },
  }));
  const exe1 = startExecutor(dataDir, fastEnv(source.base, docker.base));
  let exe2 = null;
  try {
    const st1 = await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
      } catch (_) { return null; }
    }, 5000, '首次重启恢复完成');
    assert.strictEqual(st1.operation.phase, 'interrupted');
    assert.strictEqual(st1.operation.rolledBack, false);
    assert.strictEqual(st1.operation.backupContainer, null, '未发生备份/恢复时不得把主容器名记为遗留备份');
    assert.ok(!/已自动回滚/.test(st1.operation.message), st1.operation.message);
    const oldPid = st1.pid;
    await exe1.stop();

    let listCallsAfterRestart = 0;
    docker.state.requestHook = (record) => {
      if (record.method === 'GET' && record.path === '/containers/json') listCallsAfterRestart += 1;
    };
    exe2 = startExecutor(dataDir, fastEnv(source.base, docker.base));
    await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.pid !== oldPid && listCallsAfterRestart > 0;
      } catch (_) { return null; }
    }, 5000, '二次重启恢复检查完成');
    await DELAY(350);
    const st2 = readExecutorState(dataDir);
    assert.strictEqual(st2.operation.status, 'failed', '二次重启不得改写为成功');
    assert.strictEqual(st2.operation.phase, 'interrupted');
    assert.strictEqual(st2.operation.rolledBack, false, '旧容器只是仍在运行，二次重启不得谎报已自动回滚');
    assert.strictEqual(st2.operation.backupContainer, null);
    assert.ok(!/已自动回滚/.test(st2.operation.message), `二次重启不得出现误导性已自动回滚文案：${st2.operation.message}`);
    assert.ok(!/备份 aiwork/.test(st2.operation.message), `不得把主容器名当备份报告：${st2.operation.message}`);
    assert.ok(docker.state.containers.get('aiwork').running, '旧容器保持运行');
    assert.strictEqual(docker.state.containers.size, 1);
    assert.strictEqual(docker.requestsOf('POST', /\/rename$/).length, 0);
    assert.strictEqual(docker.state.builds.length, 0);
    assert.strictEqual(source.state.requests.length, 0);
    console.log('  ✓ backupContainer 置 null，二次重启仍保持 rolledBack=false 且无误导性已回滚文案');
  } finally {
    if (exe2) await exe2.stop();
    await exe1.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testCompletedOutcomeWithMissingMain() {
  console.log('[Test 25] 已完成操作遗留备份 + 主容器缺失：恢复最新备份而非删除/静默保留成功；无可用备份明确需人工处理...');
  // ---- A：上次 succeeded 且主容器缺失，遗留两个合法备份 → 恢复最新备份并记录失败/已恢复，不删除备份 ----
  {
    const dir = tmpDir('aiwork-exec-missing-main-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    const docker = await startMockDocker();
    const OLDER = 'aiwork-update-backup-aaaa1111-older001';
    const NEWER = 'aiwork-update-backup-bbbb2222-newer002';
    docker.moveOldToBackup(OLDER, { running: false });
    docker.state.containers.get(OLDER).createdAt = 1000;
    docker.addBackupContainer(NEWER, { running: false, createdAt: 2000, id: 'old-newer-backup-id' });
    assert.ok(!docker.state.containers.has('aiwork'), '主容器缺失');
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-success-gone-0001', action: 'apply', targetVersion: '1.5.7', status: 'succeeded',
        phase: 'done', message: '已更新到 v1.5.7',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: '2026-12-20T08:02:00.000Z',
        rolledBack: false, backupContainer: null,
      },
      currentVersion: '1.5.7',
      currentImage: 'aiwork-gateway:update-v1.5.7-deadbeef-xyz',
      currentImageId: 'sha256:new-image-id',
      previousVersion: '1.3.0',
      previousImage: managedTag('aiwork', '1.3.0', 'deadbeef-base'),
      previousImageId: 'sha256:old-image-id',
      whatsNew: { version: '1.5.7', notes: 'v1.5.7 更新说明', appliedAt: '2026-12-20T08:02:00.000Z' },
    }));
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 6000, '主容器缺失时恢复遗留备份并落失败状态');
      assert.strictEqual(st.operation.id, 'req-success-gone-0001', '应沿用上次操作记录');
      assert.strictEqual(st.operation.status, 'failed', '不得静默保留 succeeded');
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.strictEqual(st.operation.rolledBack, true, '成功恢复最新遗留备份应标记已回滚/已恢复');
      assert.strictEqual(st.operation.backupContainer, NEWER, '应记录用于恢复的最新备份名');
      assert.match(st.operation.message, /主容器/);
      assert.match(st.operation.message, /恢复/);
      assert.ok(st.operation.message.includes(NEWER), st.operation.message);
      assert.match(st.operation.message, /恢复旧容器/);
      assert.match(st.operation.message, /确认运行|恢复旧容器运行/);
      // 恢复旧容器后版本/镜像记录必须回滚到被恢复版本，不能再显示失败的新版本或「本次更新」
      assert.strictEqual(st.currentVersion, '1.3.0', '当前版本应回滚为被恢复旧容器版本');
      assert.strictEqual(st.previousVersion, '1.5.7', '原失败新版本与上一版本记录交换');
      assert.strictEqual(st.currentImage, managedTag('aiwork', '1.3.0', 'deadbeef-base'));
      assert.strictEqual(st.currentImageId, `sha256:image-${NEWER}`, '当前镜像 ID 应与恢复容器实际镜像一致');
      assert.strictEqual(st.previousImage, 'aiwork-gateway:update-v1.5.7-deadbeef-xyz');
      assert.strictEqual(st.previousImageId, 'sha256:new-image-id');
      assert.strictEqual(st.whatsNew, null, '恢复旧版本后不得保留失败新版本的「本次更新」说明');
      const diskAfterRestore = readExecutorState(dataDir);
      assert.strictEqual(diskAfterRestore.currentVersion, '1.3.0');
      assert.strictEqual(diskAfterRestore.whatsNew, null);
      assert.strictEqual(st.handledRequestIds.includes('req-success-gone-0001'), true);
      const main = docker.state.containers.get('aiwork');
      assert.ok(main && main.running, '主容器应恢复为最新备份并运行');
      assert.strictEqual(main.id, 'old-newer-backup-id', '应恢复最新创建的遗留备份');
      assert.ok(!docker.state.containers.has(NEWER), '被恢复的备份应改回主容器名');
      assert.ok(docker.state.containers.has(OLDER), '主容器缺失恢复时不得顺手删除其他遗留备份');
      assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup-/.test(r.path)),
        '不得删除任何遗留备份容器');
      const renames = docker.requestsOf('POST', /\/rename$/);
      assert.strictEqual(renames.length, 1);
      assert.ok(renames[0].path.includes(NEWER), `应重命名最新备份：${renames[0].path}`);
      assert.strictEqual(renames[0].query.name, 'aiwork');
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/start$/).length, 1, '恢复后应启动旧容器');
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length, 0);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0);
      assert.strictEqual(docker.state.builds.length, 0);
      assert.strictEqual(source.state.requests.length, 0);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- B：上次 succeeded 且主容器缺失、无可用合法备份（仅有异常命名容器）→ 明确失败/需人工处理且不误删 ----
  {
    const dir = tmpDir('aiwork-exec-missing-main-nobk-');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const source = await startMockSource();
    const docker = await startMockDocker();
    docker.state.containers.delete('aiwork');
    docker.addBackupContainer('aiwork-update-backup-x', { running: false, createdAt: 3000, id: 'unrelated-backup-x' });
    writeExecutorState(dataDir, staleExecutorState({
      operation: {
        id: 'req-success-gone-0002', action: 'rollback', targetVersion: '1.2.9', status: 'succeeded',
        phase: 'done', message: '已回退到 v1.2.9',
        startedAt: '2026-12-20T08:00:00.000Z', finishedAt: '2026-12-20T08:02:00.000Z',
        rolledBack: false, backupContainer: null,
      },
      currentVersion: '1.2.9',
      previousVersion: '1.5.8',
      whatsNew: { version: '1.2.9', notes: '保留的说明', appliedAt: '2026-12-20T08:02:00.000Z' },
    }));
    const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
    try {
      const st = await waitFor(() => {
        try {
          const s = readExecutorState(dataDir);
          return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
        } catch (_) { return null; }
      }, 6000, '主容器缺失且无可用备份时记录明确失败');
      assert.strictEqual(st.operation.id, 'req-success-gone-0002');
      assert.strictEqual(st.operation.action, 'rollback', '保留原操作类型');
      assert.strictEqual(st.operation.status, 'failed');
      assert.strictEqual(st.operation.phase, 'interrupted');
      assert.strictEqual(st.operation.rolledBack, false);
      assert.strictEqual(st.operation.backupContainer, null, '无可用备份时不得记录异常容器为备份');
      assert.match(st.operation.message, /主容器/);
      assert.match(st.operation.message, /人工/);
      assert.ok(st.operation.message.includes('aiwork'), st.operation.message);
      assert.strictEqual(st.currentVersion, '1.2.9', '保留可保留的版本记录');
      assert.strictEqual(st.previousVersion, '1.5.8');
      assert.strictEqual(st.whatsNew && st.whatsNew.notes, '保留的说明');
      assert.ok(!docker.state.containers.has('aiwork'), '没有可用备份时不得伪造主容器');
      assert.ok(docker.state.containers.has('aiwork-update-backup-x'), '异常命名的容器不得被误删');
      assert.strictEqual(docker.state.containers.get('aiwork-update-backup-x').name, 'aiwork-update-backup-x');
      assert.strictEqual(docker.requestsOf('POST', /\/rename$/).length, 0);
      assert.strictEqual(docker.requestsOf('POST', /\/start$/).length, 0);
      assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup/.test(r.path)));
      assert.strictEqual(docker.state.builds.length, 0);
      assert.strictEqual(source.state.requests.length, 0);
    } finally {
      await exe.stop();
      await source.stop();
      await docker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log('  ✓ 主容器缺失恢复最新遗留备份（改回原名+启动+确认运行）并记录失败/已恢复；无可用备份明确需人工且不误删');
}

async function testRecoveryOrderingUnrecordedBackupAndDockerDown() {
  console.log('[Test 26] 重启恢复顺序：主容器缺失不删最后备份并恢复；主容器存在才清理陈旧备份；Docker 不可达保留备份名供下次恢复...');
  const source = await startMockSource();
  try {
    // ---- A：rename 后未持久化备份名且主容器缺失 → 不得删除唯一遗留备份，应恢复旧容器 ----
    {
      const dir = tmpDir('aiwork-exec-order-a-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      const backupName = 'aiwork-update-backup-a1a2a3a4-ordr001';
      docker.moveOldToBackup(backupName, { running: false });
      writeExecutorState(dataDir, staleExecutorState({
        operation: {
          id: 'req-unpersisted-bk-0001', action: 'apply', targetVersion: '1.5.0', status: 'running',
          phase: 'replacing', message: '正在优雅停止并替换网关容器',
          startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false, backupContainer: null,
        },
      }));
      writeRequest(dataDir, { id: 'req-unpersisted-bk-0001', action: 'apply', targetVersion: '1.5.0' });
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        const st = await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
          } catch (_) { return null; }
        }, 6000, '未记录备份名但主容器缺失时恢复遗留备份');
        assert.strictEqual(st.operation.id, 'req-unpersisted-bk-0001');
        assert.strictEqual(st.operation.phase, 'interrupted');
        assert.strictEqual(st.operation.rolledBack, true, '恢复遗留备份应标记已恢复');
        assert.strictEqual(st.operation.backupContainer, backupName);
        assert.match(st.operation.message, /主容器/);
        assert.match(st.operation.message, /遗留备份/);
        assert.match(st.operation.message, /恢复旧容器/);
        const main = docker.state.containers.get('aiwork');
        assert.ok(main && main.old && main.running, '唯一遗留备份应恢复为主容器并运行');
        assert.ok(!docker.state.containers.has(backupName));
        assert.strictEqual(docker.state.containers.size, 1);
        assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup-/.test(r.path)),
          '主容器缺失时不得删除本实例遗留备份');
        assert.ok(!fs.existsSync(path.join(dataDir, 'update-request.json')), '崩溃请求应被消费');
        assert.strictEqual(source.state.requests.length, 0);
        assert.strictEqual(docker.state.builds.length, 0);
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // ---- B：主容器存在时才清理本实例陈旧备份，且不影响当前主容器 ----
    {
      const dir = tmpDir('aiwork-exec-order-b-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      const staleName = 'aiwork-update-backup-b1b2b3b4-stale01';
      docker.addBackupContainer(staleName, { running: false, createdAt: 5000 });
      writeExecutorState(dataDir, staleExecutorState({
        operation: {
          id: 'req-stale-clean-0002', action: 'apply', targetVersion: '1.5.1', status: 'running',
          phase: 'building', message: '正在构建 v1.5.1 本地镜像',
          startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false, backupContainer: null,
        },
      }));
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        const st = await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
          } catch (_) { return null; }
        }, 5000, '主容器存在时清理陈旧备份');
        await waitFor(() => !docker.state.containers.has(staleName), 3000, '陈旧备份被清理');
        assert.strictEqual(st.operation.phase, 'interrupted');
        assert.strictEqual(st.operation.rolledBack, false);
        assert.strictEqual(st.operation.backupContainer, null);
        assert.match(st.operation.message, /旧容器仍在运行/);
        const main = docker.state.containers.get('aiwork');
        assert.ok(main && main.old && main.running, '主容器保持运行');
        assert.strictEqual(docker.state.containers.size, 1);
        assert.ok(docker.state.requests.some((r) => r.method === 'DELETE' && r.path.includes(staleName)),
          '主容器存在时应清理本实例陈旧备份');
        assert.strictEqual(source.state.requests.length, 0);
        assert.strictEqual(docker.state.builds.length, 0);
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // ---- C：Docker 不可达时保留已记录备份名；Docker 恢复后下次启动恢复旧容器且不 DELETE 备份 ----
    {
      const dir = tmpDir('aiwork-exec-order-c-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      const backupName = 'aiwork-update-backup-c1c2c3c4-two0001';
      docker.moveOldToBackup(backupName, { running: false });
      writeExecutorState(dataDir, staleExecutorState({
        operation: {
          id: 'req-docker-down-bk-0003', action: 'apply', targetVersion: '1.5.2', status: 'running',
          phase: 'starting', message: '正在创建并启动新版本容器',
          startedAt: '2026-12-20T08:00:00.000Z', finishedAt: null, rolledBack: false, backupContainer: backupName,
        },
      }));
      const exeDown = startExecutor(dataDir, fastEnv(source.base, 'http://127.0.0.1:1'));
      try {
        const st = await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.operation && s.operation.status === 'failed' && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
          } catch (_) { return null; }
        }, 5000, 'Docker 不可达时记录中断但保留备份名');
        assert.strictEqual(st.operation.phase, 'interrupted');
        assert.strictEqual(st.operation.rolledBack, false);
        assert.strictEqual(st.operation.backupContainer, backupName, 'Docker 不可达不得清空已记录备份名');
        assert.match(st.operation.message, /中断/);
        assert.match(st.operation.message, /Docker|无法|人工/);
        assert.ok(docker.state.containers.has(backupName), '备份容器仍在现场等待恢复');
        assert.ok(!docker.state.containers.has('aiwork'));
      } finally {
        await exeDown.stop();
      }
      const exeUp = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        const st2 = await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.operation && s.operation.rolledBack === true && s.heartbeatAt !== '2020-01-01T00:00:00.000Z' ? s : null;
          } catch (_) { return null; }
        }, 6000, 'Docker 恢复后下次启动使用记录的备份恢复旧容器');
        assert.strictEqual(st2.operation.phase, 'interrupted');
        assert.match(st2.operation.message, /已自动回滚|恢复旧容器/);
        assert.strictEqual(st2.operation.backupContainer, backupName);
        const main = docker.state.containers.get('aiwork');
        assert.ok(main && main.old && main.running, '旧容器应恢复为主容器并运行');
        assert.ok(!docker.state.containers.has(backupName));
        assert.strictEqual(docker.state.containers.size, 1);
        assert.ok(!docker.state.requests.some((r) => r.method === 'DELETE' && /update-backup-/.test(r.path)),
          '恢复过程不得 DELETE 备份容器');
        assert.strictEqual(docker.state.builds.length, 0);
        assert.strictEqual(source.state.requests.length, 0);
      } finally {
        await exeUp.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // ---- D：主容器缺失且无可用备份（状态也缺失）→ 记录明确人工处理信息，不吞错误 ----
    {
      const dir = tmpDir('aiwork-exec-order-d-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      docker.state.containers.delete('aiwork');
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        const st = await waitFor(() => {
          try {
            const s = readExecutorState(dataDir);
            return s.operation && s.operation.status === 'failed' && s.heartbeatAt ? s : null;
          } catch (_) { return null; }
        }, 5000, '主容器缺失且无备份时记录人工处理信息');
        assert.strictEqual(st.operation.phase, 'interrupted');
        assert.strictEqual(st.operation.rolledBack, false);
        assert.strictEqual(st.operation.backupContainer, null);
        assert.match(st.operation.message, /缺失/);
        assert.match(st.operation.message, /人工/);
        assert.ok(st.operation.message.includes('aiwork'), st.operation.message);
        assert.strictEqual(docker.state.containers.size, 0);
        assert.strictEqual(source.state.requests.length, 0);
        assert.strictEqual(docker.state.builds.length, 0);
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    await source.stop();
  }
  console.log('  ✓ 主容器缺失先恢复/不删备份，主容器存在才清理陈旧备份，Docker 不可达保留备份名并在恢复后回滚，无备份明确人工处理');
}

async function testApplyRequestValidation() {
  console.log('[Test 27] apply 请求时效/目标校验：陈旧或缺失时间、目标不高于当前版本、staged/latest 不一致、状态缺失或损坏均拒绝且不构建不替换...');
  const dir = tmpDir('aiwork-exec-apply-validate-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.6.3', 'notes 1.6.3');
  source.setArchive('v1.6.3', makeArchive(sourceEntries('1.6.3')));
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base, {
    UPDATE_APPLY_PENDING_TIMEOUT_MS: '60000',
  }));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');

    const assertNoBuildNoTouch = (label) => {
      assert.strictEqual(docker.state.builds.length, 0, `${label}: 不得构建镜像`);
      assert.strictEqual(source.state.requests.length, 0, `${label}: 不得请求更新源`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length, 0, `${label}: 不得停止旧容器`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, 0, `${label}: 不得重命名旧容器`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0, `${label}: 不得创建新容器`);
      assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0, `${label}: 不得删除镜像`);
      const cur = docker.state.containers.get('aiwork');
      assert.ok(cur && cur.old && cur.running, `${label}: 旧容器应保持原样运行`);
    };

    // 1) requestedAt 超龄（执行器重启后遇到陈旧请求文件）→ 拒绝
    writeGatewayState(dataDir, '1.6.3');
    writeRequest(dataDir, {
      id: 'req-stale-timeout-0001', action: 'apply', targetVersion: '1.6.3',
      requestedAt: '2020-01-01T00:00:00.000Z',
    }, { syncGatewayState: false });
    let st = await waitOperation(dataDir, 'req-stale-timeout-0001', 'failed');
    assert.strictEqual(st.operation.phase, 'validating');
    assert.match(st.operation.message, /过期|超时|request_stale/, st.operation.message);
    assert.strictEqual(st.operation.rolledBack, false);
    assertNoBuildNoTouch('陈旧请求');

    // 2) 缺失 requestedAt 按超龄拒绝
    writeJsonAtomic(path.join(dataDir, 'update-request.json'), {
      schemaVersion: 1, id: 'req-missing-time-0002', action: 'apply', targetVersion: '1.6.3',
    });
    st = await waitOperation(dataDir, 'req-missing-time-0002', 'failed');
    assert.match(st.operation.message, /过期|超时|request_stale|时间/, st.operation.message);
    assertNoBuildNoTouch('缺失请求时间');

    // 3) 目标版本等于/低于当前已知版本（网关状态 currentVersion）→ target_not_newer
    writeGatewayState(dataDir, '1.6.3', { currentVersion: '1.6.3' });
    writeRequest(dataDir, { id: 'req-not-newer-equal-0003', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    st = await waitOperation(dataDir, 'req-not-newer-equal-0003', 'failed');
    assert.match(st.operation.message, /target_not_newer|不高于|当前已知版本/, st.operation.message);
    assertNoBuildNoTouch('目标等于当前版本');

    writeGatewayState(dataDir, '1.6.3', { currentVersion: '1.6.4' });
    writeRequest(dataDir, { id: 'req-not-newer-lower-0004', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    st = await waitOperation(dataDir, 'req-not-newer-lower-0004', 'failed');
    assert.match(st.operation.message, /target_not_newer|不高于|当前已知版本/, st.operation.message);
    assertNoBuildNoTouch('目标低于当前版本');

    // 4) 目标与网关 staged/latest 不一致 → target_mismatch
    writeGatewayState(dataDir, '1.6.3', { stagedVersion: '1.6.2' });
    writeRequest(dataDir, { id: 'req-staged-mismatch-0005', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    st = await waitOperation(dataDir, 'req-staged-mismatch-0005', 'failed');
    assert.match(st.operation.message, /target_mismatch|不一致|1\.6\.2/, st.operation.message);
    assertNoBuildNoTouch('staged 不一致');

    writeGatewayState(dataDir, '1.6.3', { latestVersion: '1.6.4' });
    writeRequest(dataDir, { id: 'req-latest-mismatch-0006', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    st = await waitOperation(dataDir, 'req-latest-mismatch-0006', 'failed');
    assert.match(st.operation.message, /target_mismatch|不一致|最新版本/, st.operation.message);
    assertNoBuildNoTouch('latest 不一致');

    writeGatewayState(dataDir, '1.6.3', { staged: false });
    writeRequest(dataDir, { id: 'req-no-staged-0007', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    st = await waitOperation(dataDir, 'req-no-staged-0007', 'failed');
    assert.match(st.operation.message, /target_mismatch|未准备|没有已准备/, st.operation.message);
    assertNoBuildNoTouch('缺少 staged');

    // 5) 网关状态缺失/损坏：安全拒绝并给出明确错误
    fs.rmSync(path.join(dataDir, 'update-state.json'), { force: true });
    writeRequest(dataDir, { id: 'req-state-missing-0008', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    st = await waitOperation(dataDir, 'req-state-missing-0008', 'failed');
    assert.match(st.operation.message, /target_mismatch|缺失|损坏/, st.operation.message);
    assertNoBuildNoTouch('网关状态缺失');

    fs.writeFileSync(path.join(dataDir, 'update-state.json'), '{broken gateway state', 'utf8');
    writeRequest(dataDir, { id: 'req-state-corrupt-0009', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    st = await waitOperation(dataDir, 'req-state-corrupt-0009', 'failed');
    assert.match(st.operation.message, /target_mismatch|缺失|损坏/, st.operation.message);
    assertNoBuildNoTouch('网关状态损坏');

    // 6) 合法状态（staged 匹配且无 latestVersion 字段）可正常应用
    writeGatewayState(dataDir, '1.6.3', { omitLatest: true });
    writeRequest(dataDir, { id: 'req-valid-after-rejects-0010', action: 'apply', targetVersion: '1.6.3' }, { syncGatewayState: false });
    const ok = await waitOperation(dataDir, 'req-valid-after-rejects-0010', 'succeeded', 9000);
    assert.strictEqual(ok.currentVersion, '1.6.3');
    assert.strictEqual(docker.state.builds.length, 1, '仅合法请求执行一次构建');
    assert.strictEqual(source.state.requests.filter((r) => r.path.endsWith('/v1.6.3.tar.gz')).length, 1);
    console.log('  ✓ 陈旧/缺时间/不更新/目标不一致/状态缺失损坏全部拒绝且不构建不替换；合法请求可正常应用');
  } finally {
    await exe.stop();
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testFailedApplyCleansNewImage() {
  console.log('[Test 28] 失败应用清理本次新建镜像：启动失败/健康失败删除新镜像并保留旧镜像；新容器仍引用镜像时保守不删...');
  const source = await startMockSource();
  for (const v of ['1.6.4', '1.6.5', '1.6.6']) {
    source.setRelease(v, `notes ${v}`);
    source.setArchive(`v${v}`, makeArchive(sourceEntries(v)));
  }
  try {
    // A) 启动失败 + 健康检查失败：各自删除本次新建镜像，不删除旧/在用镜像
    {
      const dir = tmpDir('aiwork-exec-failimage-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base, {
        UPDATE_EXECUTOR_HEALTH_TIMEOUT_MS: '1800',
      }));
      try {
        await waitFor(() => {
          try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
        }, 3000, '心跳就绪');
        const deletedImages = () => docker.requestsOf('DELETE', /^\/images\/.+/)
          .map((r) => decodeURIComponent(r.path.slice('/images/'.length)));

        // 启动失败
        docker.state.startMode = 'fail';
        writeRequest(dataDir, { id: 'req-failimage-start-0001', action: 'apply', targetVersion: '1.6.4' });
        let st = await waitOperation(dataDir, 'req-failimage-start-0001', 'failed');
        assert.strictEqual(st.operation.rolledBack, true);
        const startTag = docker.state.builds[0].tag;
        let deleted = deletedImages();
        assert.ok(deleted.includes(startTag), `启动失败应删除本次新建镜像 tag：${deleted}`);
        assert.ok(!deleted.includes('aiwork-gateway:latest'), '不得删除旧镜像可变 tag');
        assert.ok(!deleted.includes('sha256:old-image-id'), '不得删除旧容器正在使用的镜像 ID');
        assert.ok(docker.state.images.has('aiwork-gateway:latest'), '旧镜像应保留');
        assert.ok(!docker.state.images.has(startTag), '失败的新镜像应被清理');
        const cur1 = docker.state.containers.get('aiwork');
        assert.ok(cur1 && cur1.old && cur1.running, '旧容器应恢复运行');

        // 健康检查不通过
        docker.state.startMode = 'ok';
        docker.state.behavior = { healthyAfterPolls: 1, exitAfterHealthyPolls: null, unhealthyAfterHealthyPolls: 0 };
        writeRequest(dataDir, { id: 'req-failimage-health-0002', action: 'apply', targetVersion: '1.6.5' });
        st = await waitOperation(dataDir, 'req-failimage-health-0002', 'failed');
        assert.strictEqual(st.operation.rolledBack, true);
        const healthTag = docker.state.builds[1].tag;
        deleted = deletedImages();
        assert.ok(deleted.includes(healthTag), `健康失败应删除本次新建镜像 tag：${deleted}`);
        assert.ok(!deleted.includes('aiwork-gateway:latest'), '不得删除旧镜像可变 tag');
        assert.ok(!deleted.includes('sha256:old-image-id'), '不得删除旧容器正在使用的镜像 ID');
        assert.ok(!docker.state.images.has(healthTag), '健康失败的新镜像应被清理');
        const cur2 = docker.state.containers.get('aiwork');
        assert.ok(cur2 && cur2.old && cur2.running, '旧容器应恢复运行');
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // B) 恢复失败且新容器仍占用主容器名引用新镜像：保守不删除本次镜像
    {
      const dir = tmpDir('aiwork-exec-failimage-inuse-');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const docker = await startMockDocker();
      docker.state.startMode = 'fail_new';
      docker.state.failDelete = true; // 移除失败新容器失败 → 旧容器无法恢复 → 新容器仍引用新镜像
      const exe = startExecutor(dataDir, fastEnv(source.base, docker.base));
      try {
        await waitFor(() => {
          try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
        }, 3000, '心跳就绪');
        writeRequest(dataDir, { id: 'req-failimage-inuse-0001', action: 'apply', targetVersion: '1.6.6' });
        const st = await waitOperation(dataDir, 'req-failimage-inuse-0001', 'failed');
        assert.strictEqual(st.operation.rolledBack, false);
        assert.ok(st.operation.backupContainer, '恢复失败应记录备份容器供排障');
        const builtTag = docker.state.builds[0].tag;
        const deleted = docker.requestsOf('DELETE', /^\/images\/.+/)
          .map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
        assert.ok(!deleted.includes(builtTag), `新容器仍引用镜像时不得删除：${deleted}`);
        assert.ok(docker.state.images.has(builtTag), '仍在被新容器引用的镜像应保留');
        const main = docker.state.containers.get('aiwork');
        assert.ok(main && !main.old && main.payload.Image === builtTag, '失败新容器仍占用主容器名并引用新镜像');
      } finally {
        await exe.stop();
        await docker.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    console.log('  ✓ 启动/健康失败后清理新建镜像并保留旧镜像；新容器仍引用镜像时保守跳过删除');
  } finally {
    await source.stop();
  }
}

async function testBuildTimeoutAndResponseLossCleanImage() {
  console.log('[Test 29] 构建超时/响应丢失但 Docker 已打标：同样 best-effort 删除本次新建镜像，不动旧容器与旧镜像...');
  const source = await startMockSource();
  for (const v of ['1.6.7', '1.6.8']) {
    source.setRelease(v, `notes ${v}`);
    source.setArchive(`v${v}`, makeArchive(sourceEntries(v)));
  }
  const dir = tmpDir('aiwork-exec-buildcleanup-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const docker = await startMockDocker();
  const exe = startExecutor(dataDir, fastEnv(source.base, docker.base, {
    UPDATE_EXECUTOR_BUILD_TIMEOUT_MS: '700',
  }));
  try {
    await waitFor(() => {
      try { return readExecutorState(dataDir).heartbeatAt; } catch (_) { return null; }
    }, 3000, '心跳就绪');
    const deletedImages = () => docker.requestsOf('DELETE', /^\/images\/.+/)
      .map((r) => decodeURIComponent(r.path.slice('/images/'.length)));
    const assertOldContainerUntouched = (label) => {
      const cur = docker.state.containers.get('aiwork');
      assert.ok(cur && cur.old && cur.running, `${label}: 旧容器应保持原样运行`);
      assert.strictEqual(docker.state.containers.size, 1, `${label}: 不得新建/遗留容器`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/stop$/).length, 0, `${label}: 不得停止旧容器`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/aiwork\/rename$/).length, 0, `${label}: 不得重命名旧容器`);
      assert.strictEqual(docker.requestsOf('POST', /^\/containers\/create$/).length, 0, `${label}: 不得创建新容器`);
    };

    // 1) 构建超时：真实 Docker 在超时后仍继续构建，稍后才打标；执行器需保留待清理标记并补删
    docker.state.buildDelayMs = 1600;
    writeRequest(dataDir, { id: 'req-build-timeout-0001', action: 'apply', targetVersion: '1.6.7' });
    let st = await waitOperation(dataDir, 'req-build-timeout-0001', 'failed', 9000);
    assert.strictEqual(st.operation.phase, 'building');
    assert.match(st.operation.message, /超时|timeout|构建/, st.operation.message);
    assert.strictEqual(docker.state.builds.length, 1);
    const timeoutTag = docker.state.builds[0].tag;
    assert.ok(timeoutTag, '构建请求应携带本次镜像标签');
    await waitFor(() => docker.state.buildCompletedTags.includes(timeoutTag)
      && !docker.state.images.has(timeoutTag)
      && deletedImages().includes(timeoutTag), 7000, '构建超时后延迟打标的新镜像应被补删且无残留');
    let deleted = deletedImages();
    assert.ok(deleted.includes(timeoutTag), `构建超时应删除延迟打标的新镜像：${deleted}`);
    assert.ok(!deleted.includes('aiwork-gateway:latest'), '不得删除旧镜像可变 tag');
    assert.ok(!deleted.includes('sha256:old-image-id'), '不得删除旧容器正在使用的镜像 ID');
    assert.ok(!docker.state.images.has(timeoutTag), '超时构建的新镜像最终应被清理');
    assert.ok(docker.state.images.has('aiwork-gateway:latest'), '旧镜像应保留');
    assertOldContainerUntouched('构建超时');
    docker.state.buildDelayMs = 0;

    // 2) 构建响应丢失（连接被断开）：Docker 断连后仍完成构建并延迟打标，同样应补删
    docker.state.buildDelayMs = 1400;
    docker.state.dropBuildResponse = true;
    writeRequest(dataDir, { id: 'req-build-drop-0002', action: 'apply', targetVersion: '1.6.8' });
    st = await waitOperation(dataDir, 'req-build-drop-0002', 'failed', 9000);
    assert.strictEqual(st.operation.phase, 'building');
    assert.match(st.operation.message, /构建|失败|中断|socket|hang up|连接|ECONNRESET|reset|超时/i, st.operation.message);
    assert.strictEqual(docker.state.builds.length, 2);
    const dropTag = docker.state.builds[1].tag;
    assert.notStrictEqual(dropTag, timeoutTag, '不同请求应使用唯一镜像标签');
    await waitFor(() => docker.state.buildCompletedTags.includes(dropTag)
      && !docker.state.images.has(dropTag)
      && deletedImages().includes(dropTag), 7000, '构建响应丢失后延迟打标的新镜像应被补删且无残留');
    deleted = deletedImages();
    assert.ok(deleted.includes(dropTag), `构建响应丢失应删除延迟打标的新镜像：${deleted}`);
    assert.ok(!deleted.includes('aiwork-gateway:latest'), '不得删除旧镜像可变 tag');
    assert.ok(!deleted.includes('sha256:old-image-id'), '不得删除旧容器正在使用的镜像 ID');
    assert.ok(!docker.state.images.has(dropTag), '响应丢失后延迟打标的新镜像最终应被清理');
    assert.ok(docker.state.images.has('aiwork-gateway:latest'), '旧镜像应保留');
    assertOldContainerUntouched('构建响应丢失');
    docker.state.dropBuildResponse = false;
    docker.state.buildDelayMs = 0;

    // 故障消除后可重试成功
    writeRequest(dataDir, { id: 'req-build-cleanup-retry-0003', action: 'apply', targetVersion: '1.6.8' });
    const ok = await waitOperation(dataDir, 'req-build-cleanup-retry-0003', 'succeeded', 9000);
    assert.strictEqual(ok.currentVersion, '1.6.8');
    assert.strictEqual(ok.previousVersion, '1.3.0');
    assert.ok(docker.state.images.has(ok.currentImage), '重试成功的新镜像应保留');
    console.log('  ✓ 构建超时/响应丢失均按本次标签删除已建镜像并保留旧容器/旧镜像；重试可成功');
  } finally {
    await exe.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testPendingImageCleanupLongGraceAndKillRestart() {
  console.log('[Test 30] 待清理镜像标记：过期仍先检查删除、损坏时间不永续、构建中 SIGTERM 重启后补删...');
  const dir = tmpDir('aiwork-exec-pendingcleanup-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = await startMockSource();
  source.setRelease('1.7.0', 'notes 1.7.0');
  source.setArchive('v1.7.0', makeArchive(sourceEntries('1.7.0')));
  const docker = await startMockDocker();
  const prefix = managedImagePrefixFor('aiwork');
  const agedExistingTag = `${prefix}v1.6.0-aged-0001`;
  const agedAbsentTag = `${prefix}v1.6.0-absent-0002`;
  const invalidDateTag = `${prefix}v1.6.0-invaliddate-0003`;
  docker.state.images.set(agedExistingTag, { Id: 'sha256:aged-existing-image' });
  const stateBase = staleExecutorState({
    heartbeatAt: new Date().toISOString(),
    pendingImageCleanup: [
      { tag: agedExistingTag, imageId: null, createdAt: '2020-01-01T00:00:00.000Z' },
      { tag: agedAbsentTag, imageId: null, createdAt: '2020-01-01T00:00:00.000Z' },
      { tag: invalidDateTag, imageId: null, createdAt: null },
    ],
  });
  writeExecutorState(dataDir, stateBase);
  let exe = startExecutor(dataDir, fastEnv(source.base, docker.base, {
    UPDATE_EXECUTOR_LATE_IMAGE_CLEANUP_MS: '1000',
    UPDATE_EXECUTOR_BUILD_TIMEOUT_MS: '12000',
  }));
  try {
    await waitFor(() => docker.requestsOf('DELETE', /^\/images\/.+/).some((r) => decodeURIComponent(r.path.slice('/images/'.length)) === agedExistingTag),
      5000, '超过宽限期的已存在镜像仍应先检查并删除');
    const st1 = await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.pendingImageCleanup && s.pendingImageCleanup.some((x) => x.tag === agedAbsentTag) === false ? s : null;
      } catch (_) { return null; }
    }, 5000, '不存在的过期标记被清理');
    assert.ok(!(st1.pendingImageCleanup || []).some((x) => x.tag === agedExistingTag), '已删除的过期标记应移除');
    assert.ok(!docker.state.images.has(agedExistingTag), '已存在的超期镜像应被删除而非静默丢弃标记');
    const invalidEntry = (st1.pendingImageCleanup || []).find((x) => x.tag === invalidDateTag);
    assert.ok(invalidEntry && Number.isFinite(Date.parse(invalidEntry.createdAt)),
      'createdAt 损坏的条目应补上可解析时间，不得永久轮询');
    // 宽限 1s：等损坏时间条目按重设时间过期后也被清理（镜像从未出现）
    await waitFor(() => {
      try { return !(readExecutorState(dataDir).pendingImageCleanup || []).some((x) => x.tag === invalidDateTag); } catch (_) { return false; }
    }, 6000, '损坏时间的条目重设时间过期后应被清理');

    // 构建中 SIGTERM：标记在发出 /build 前已落盘，重启后延迟打标的镜像被补删
    let markerSeenAtBuildEntry = false;
    docker.state.requestHook = (rec) => {
      if (rec && rec.method === 'POST' && rec.path === '/build') {
        try {
          const st = readExecutorState(dataDir);
          markerSeenAtBuildEntry = Array.isArray(st.pendingImageCleanup)
            && st.pendingImageCleanup.some((x) => x.tag === rec.query.t);
        } catch (_) {}
      }
    };
    docker.state.buildDelayMs = 2500;
    const reqId = 'req-kill-midbuild-0001';
    writeRequest(dataDir, { id: reqId, action: 'apply', targetVersion: '1.7.0' });
    await waitFor(() => docker.state.builds.length === 1, 6000, '构建请求已发出');
    assert.ok(markerSeenAtBuildEntry, '待清理标记必须在执行器发出 /build 请求前已持久化');
    const buildTag = docker.state.builds[0].tag;
    await waitFor(() => {
      try {
        const s = readExecutorState(dataDir);
        return s.operation && s.operation.id === reqId && s.operation.phase === 'building'
          && Array.isArray(s.pendingImageCleanup) && s.pendingImageCleanup.some((x) => x.tag === buildTag);
      } catch (_) { return false; }
    }, 4000, '发出构建前待清理标记已持久化');
    await exe.stop();
    await waitFor(() => docker.state.buildCompletedTags.includes(buildTag), 7000, 'Docker 在客户端退出后仍完成打标');
    assert.ok(docker.state.images.has(buildTag), '延迟打标后镜像暂时存在');
    // 重启执行器：读取持久化标记并补删
    exe = startExecutor(dataDir, fastEnv(source.base, docker.base, {
      UPDATE_EXECUTOR_LATE_IMAGE_CLEANUP_MS: '600000',
      UPDATE_EXECUTOR_BUILD_TIMEOUT_MS: '12000',
    }));
    await waitFor(() => !docker.state.images.has(buildTag) && docker.requestsOf('DELETE', /^\/images\//)
      .some((r) => decodeURIComponent(r.path.slice('/images/'.length)) === buildTag), 8000, '重启后凭持久化标记删除延迟打标镜像');
    const cur = docker.state.containers.get('aiwork');
    assert.ok(cur && cur.old && cur.running, '构建途中终止不得触碰旧容器');
    console.log('  ✓ 过期先删后清、损坏时间不永续、构建前落盘、构建中 SIGTERM 重启后仍能补删延迟打标镜像');
  } finally {
    await exe.stop().catch(() => {});
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testPendingImageCleanupTransientErrors() {
  console.log('[Test 31] 待清理轮瞬态错误不丢标记：查询镜像/容器列表非 404 失败保留，删除失败保留后重试...');
  const { UpdateExecutor } = require('../src/update-executor');
  const source = await startMockSource();
  const docker = await startMockDocker();
  const dir = tmpDir('aiwork-exec-pendingtransient-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const exe = new UpdateExecutor({
    dataDir,
    workRoot: path.join(dataDir, 'update-work'),
    containerName: 'aiwork',
    dockerEndpoint: docker.base,
    apiBase: source.base,
    downloadBase: source.base,
    repo: REPO,
    log: () => {},
  });
  try {
    const tag = `${managedImagePrefixFor('aiwork')}v1.6.1-transient-0001`;
    docker.state.images.set(tag, { Id: 'sha256:transient-image' });
    exe.state.pendingImageCleanup = [{ tag, imageId: null, createdAt: '2020-01-01T00:00:00.000Z' }];
    exe.lateImageCleanupGraceMs = 1000;

    // 镜像 inspect 500：保留标记，不误删
    docker.state.failImageInspect = true;
    await exe._runPendingImageCleanupPass();
    assert.strictEqual(exe.state.pendingImageCleanup.length, 1, 'inspect 瞬态失败必须保留待清理标记');
    assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0);

    // 容器列表查询 500：无法确认引用关系，保留标记且不删除
    docker.state.failImageInspect = false;
    docker.state.failContainerList = true;
    await exe._runPendingImageCleanupPass();
    assert.strictEqual(exe.state.pendingImageCleanup.length, 1, '容器列表瞬态失败必须保留待清理标记');
    assert.strictEqual(docker.requestsOf('DELETE', /^\/images\//).length, 0);

    // 删除失败：保留标记稍后重试
    docker.state.failContainerList = false;
    docker.state.failImageDelete = true;
    await exe._runPendingImageCleanupPass();
    assert.strictEqual(exe.state.pendingImageCleanup.length, 1, '删除失败必须保留待清理标记重试');
    assert.ok(docker.state.images.has(tag), '删除失败镜像仍在');

    // 恢复后重试成功删除并移除标记
    docker.state.failImageDelete = false;
    await exe._runPendingImageCleanupPass();
    assert.strictEqual(exe.state.pendingImageCleanup.length, 0, '确认删除成功后应移除标记');
    assert.ok(!docker.state.images.has(tag), '瞬态故障恢复后镜像应被删除');
    assert.ok(docker.requestsOf('DELETE', /^\/images\//).some((r) => decodeURIComponent(r.path.slice('/images/'.length)) === tag));
    console.log('  ✓ inspect/容器列表/删除瞬态失败均保留标记，恢复后补删成功');
  } finally {
    await source.stop();
    await docker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testResolveOldVersionFallbackChain() {
  console.log('[Test 32] 旧版本解析回退链：inspect 优先 / 受管标签识别 / 网关状态压过执行器旧记录 / 0.0.0 排除...');
  const { UpdateExecutor } = require('../src/update-executor');
  const dir = tmpDir('aiwork-exec-resolvefallback-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const exe = new UpdateExecutor({
    dataDir,
    containerName: 'aiwork',
    dockerEndpoint: 'http://127.0.0.1:1',
    apiBase: 'http://127.0.0.1:1',
    downloadBase: 'http://127.0.0.1:1',
    repo: REPO,
    log: () => {},
  });
  // 模拟执行器记录的陈旧 currentVersion（手工重建/换镜像后的错标来源）；构造不落盘，直接置于实例状态
  exe.state.currentVersion = '1.2.9';
  const writeGatewayState = (currentVersion) => {
    if (currentVersion === null) {
      fs.rmSync(path.join(dataDir, 'update-state.json'), { force: true });
      return;
    }
    fs.writeFileSync(path.join(dataDir, 'update-state.json'), JSON.stringify({ schemaVersion: 1, currentVersion }), 'utf8');
  };
  const labeledInspect = { Config: { Image: 'aiwork-gateway:latest', Labels: { 'org.opencontainers.image.version': '1.3.0' } } };
  const managedInspect = { Config: { Image: `${managedImagePrefixFor('aiwork')}v1.5.0-deadbeef-abc` } };
  const unlabeledInspect = { Config: { Image: 'aiwork-gateway:latest', Env: ['PATH=/usr/bin'] } };
  try {
    // 1) inspect 的 oci 版本标签优先于一切记录
    writeGatewayState('1.1.0');
    assert.strictEqual(await exe._resolveOldVersion(labeledInspect), '1.3.0');
    // 2) 无标签但受管镜像标签自带版本：直接识别
    writeGatewayState('1.1.0');
    assert.strictEqual(await exe._resolveOldVersion(managedInspect), '1.5.0');
    // 3) inspect 无法识别版本：网关状态文件压过执行器陈旧记录（第 9 轮修复目标）
    writeGatewayState('1.3.0');
    assert.strictEqual(await exe._resolveOldVersion(unlabeledInspect), '1.3.0');
    // 4) 网关状态为受限旧镜像回落值 0.0.0：不得当作真实版本，落到执行器记录
    writeGatewayState('0.0.0');
    assert.strictEqual(await exe._resolveOldVersion(unlabeledInspect), '1.2.9');
    // 5) 网关状态缺失：兜底执行器记录
    writeGatewayState(null);
    assert.strictEqual(await exe._resolveOldVersion(unlabeledInspect), '1.2.9');
    // 6) 全部来源不可识别：返回 null 而不是编造版本
    exe.state.currentVersion = null;
    assert.strictEqual(await exe._resolveOldVersion(unlabeledInspect), null);
    console.log('  ✓ inspect 标签/受管标签/网关状态/执行器记录/0.0.0 排除的回退链全部按序生效');
  } finally {
    exe.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await testDefaults();
  await testHeartbeatAndStateIsolation();
  await testSuccessfulApply();
  await testInvalidRequestsAndUnsafeArchive();
  await testBuildFailureKeepsOldContainer();
  await testFailureAfterReplacementRestoresOldContainer();
  await testDownloadFailureKeepsOldService();
  await testStopAndRenameFailuresRollback();
  await testCreateAndHealthFailuresRollback();
  await testRestoreFailureReportsBackupAndRetry();
  await testStartupRecovery();
  await testCorruptFilesAndDockerUnavailable();
  await testStaleBackupAfterSuccessIsCleanedNotRolledBack();
  await testRollbackSuccess();
  await testRollbackValidationRejects();
  await testRollbackFailureRestoresCurrent();
  await testRollbackRestartRecovery();
  await testCreateTimeoutAndResponseLossRollback();
  await testSuccessPersistFailureRestoresOldContainer();
  await testRollbackImageTrustAndForgeries();
  await testTwoInstanceIsolation();
  await testStaleBackupNotRestoredOverHealthyNewMain();
  await testRecoveryKeepsRequestWrittenAfterStartup();
  await testInstanceBoundaryAndBackupNameIsolation();
  await testRecoverySecondRestartNoFalseRollback();
  await testCompletedOutcomeWithMissingMain();
  await testRecoveryOrderingUnrecordedBackupAndDockerDown();
  await testApplyRequestValidation();
  await testFailedApplyCleansNewImage();
  await testBuildTimeoutAndResponseLossCleanImage();
  await testPendingImageCleanupLongGraceAndKillRestart();
  await testPendingImageCleanupTransientErrors();
  await testResolveOldVersionFallbackChain();
  console.log('✓ [All Passed] 更新执行器：心跳/成功应用/配置保留/幂等/失败自动回滚/回退上一版本/镜像安全与双实例隔离/重启恢复/边界命名与已完成恢复/请求时效与目标校验/失败镜像清理（含构建超时/响应丢失/长宽限与SIGTERM补删/瞬态错误保留/旧版本解析回退链）');
}

main().catch((err) => {
  console.error('测试失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
