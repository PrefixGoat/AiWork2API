'use strict';
/**
 * 官方 Release 源码包校验与安全解包（src/update-archive.js）—— ADR-0027「决定 4 / 决定 10」
 *
 * 共享一次有界 gunzip 与单次 tar 解析遍历（解析 ustar/pax 头、校验 checksum、
 * 拒绝绝对路径/`..` 路径穿越/反斜杠与盘符/符号链接/硬链接/非常规条目、
 * 要求统一顶层目录与构建必需文件、核对 package.json 版本）：
 *   - validateSourceArchive 只返回校验结果，不落盘；
 *   - extractSourceArchive 在通过相同校验后把已解析的普通文件/目录安全写出到指定目录，
 *     不重复解压归档，落盘前仍用 path.resolve 检查不越界。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { DEFAULT_MAX_UNPACKED_BYTES } = require('./update-shared');

const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
const MAX_ARCHIVE_ENTRIES = 20000;
const MAX_DISPLAY_PATH = 120;

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function formatBytes(n) {
  if (n >= 1024 * 1024) {
    const mib = n / (1024 * 1024);
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
  }
  if (n >= 1024) {
    const kib = n / 1024;
    return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`;
  }
  return `${n} 字节`;
}

function shortPath(text) {
  const value = String(text == null ? '' : text).replace(/[\u0000-\u001f]/g, '?');
  return value.length > MAX_DISPLAY_PATH ? `${value.slice(0, MAX_DISPLAY_PATH)}…` : value;
}

/** 有界 gunzip：输出超过 maxBytes 立即停止，避免解压炸弹占满内存。 */
function gunzipBounded(buffer, maxBytes) {
  return new Promise((resolve) => {
    let settled = false;
    let total = 0;
    const chunks = [];
    const gunzip = zlib.createGunzip();

    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    gunzip.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        done(fail('archive_too_large', `源码包解压后超过大小上限（${formatBytes(maxBytes)}）`));
        try { gunzip.destroy(); } catch (_) {}
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on('error', () => {
      done(fail('archive_invalid', '源码包不是有效的 tar.gz 归档'));
    });
    gunzip.on('end', () => {
      done({ ok: true, buffer: Buffer.concat(chunks) });
    });
    try {
      gunzip.end(buffer);
    } catch (_) {
      done(fail('archive_invalid', '源码包不是有效的 tar.gz 归档'));
    }
  });
}

function readCString(buf, offset, length) {
  let end = offset + length;
  for (let i = offset; i < offset + length; i += 1) {
    if (buf[i] === 0) { end = i; break; }
  }
  return buf.subarray(offset, end).toString('utf8');
}

function parseOctal(buf, offset, length) {
  const raw = buf.subarray(offset, offset + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) return null;
  const value = parseInt(raw, 8);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isZeroBlock(buf, offset) {
  for (let i = offset; i < offset + 512; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function verifyChecksum(buf, offset, stored) {
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = (i >= 148 && i < 156) ? 0x20 : buf[offset + i];
    unsigned += b;
    signed += (b > 127 ? b - 256 : b);
  }
  return stored === unsigned || stored === signed;
}

/** 解析 pax 扩展头里的 path/size 记录；格式为 `<len> key=value\n`。 */
function parsePaxRecords(data) {
  const out = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const lenText = data.subarray(i, sp).toString('ascii').trim();
    if (!/^\d+$/.test(lenText)) break;
    const len = Number(lenText);
    if (!Number.isFinite(len) || len <= 0 || i + len > data.length) break;
    const record = data.subarray(sp + 1, i + len).toString('utf8').replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

// Windows 保留设备名（大小写不敏感，带扩展名同样被 Windows 解析为设备）
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * 路径归一化与安全校验：拒绝绝对路径、盘符/反斜杠、NUL/控制字符、`..` 穿越、
 * 以及 Windows 下会被规范化成其他含义的段（尾随点/空格如 `.. `、`foo.`、`foo `，
 * NTFS 备用数据流冒号，保留设备名 CON/PRN/AUX/NUL/COM1…/LPT1… 及带扩展名形式）。
 */
function normalizeEntryPath(name) {
  if (typeof name !== 'string' || !name) return { ok: false, error: '空路径' };
  if (name.includes('\0')) return { ok: false, error: '路径包含非法字符' };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: `路径包含非法字符 ${shortPath(name)}` };
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.includes('\\')) {
    return { ok: false, error: `绝对路径 ${shortPath(name)}` };
  }
  const segments = [];
  for (const part of name.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return { ok: false, error: `路径穿越 ${shortPath(name)}` };
    if (part.includes(':')) return { ok: false, error: `路径包含非法字符 ${shortPath(name)}` };
    if (/[. ]$/.test(part)) {
      return { ok: false, error: `路径段以点或空格结尾（Windows 会改变含义） ${shortPath(name)}` };
    }
    if (WINDOWS_RESERVED_NAME_RE.test(part)) {
      return { ok: false, error: `路径使用 Windows 保留设备名 ${shortPath(name)}` };
    }
    segments.push(part);
  }
  if (!segments.length) return { ok: false, error: `空路径 ${shortPath(name)}` };
  return { ok: true, segments };
}

/**
 * 单次 gunzip + 单次 tar 遍历：完成全部结构与安全校验，并返回可落盘的条目视图。
 * 返回 { ok: true, tar, entries }（entries 只含统一顶层目录下的普通文件/目录，
 * segments 为去掉顶层目录后的相对路径段），或 { ok:false, error }。
 */
async function analyzeArchive(archiveBuffer, targetVersion, options = {}) {
  if (!Buffer.isBuffer(archiveBuffer) || archiveBuffer.length === 0) {
    return fail('archive_invalid', '源码包内容为空或无法读取');
  }
  const maxUnpackedBytes = options.maxUnpackedBytes || DEFAULT_MAX_UNPACKED_BYTES;
  let unpacked;
  try {
    unpacked = await gunzipBounded(archiveBuffer, maxUnpackedBytes);
  } catch (_) {
    return fail('archive_invalid', '源码包不是有效的 tar.gz 归档');
  }
  if (!unpacked.ok) return unpacked;
  const tar = unpacked.buffer;

  let offset = 0;
  let entries = 0;
  let seenEntry = false;
  let topDir = null;
  let pendingLongName = null;
  let pendingPax = null;
  let hasPackageJson = false;
  let packageJsonBuf = null;
  let hasDockerfile = false;
  let hasSrcFile = false;
  let hasScriptsFile = false;
  const files = [];

  while (offset + 512 <= tar.length) {
    if (isZeroBlock(tar, offset)) break;
    entries += 1;
    if (entries > MAX_ARCHIVE_ENTRIES) {
      return fail('archive_too_large', '源码包条目数量超过上限');
    }
    const storedChecksum = parseOctal(tar, offset + 148, 8);
    if (storedChecksum == null || !verifyChecksum(tar, offset, storedChecksum)) {
      return fail('archive_invalid', '源码包 tar 头校验失败，归档可能已损坏');
    }

    let name = readCString(tar, offset, 100);
    const magic = tar.subarray(offset + 257, offset + 262).toString('ascii');
    if (magic.startsWith('ustar')) {
      const prefix = readCString(tar, offset + 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const headerSize = parseOctal(tar, offset + 124, 12);
    if (headerSize == null) return fail('archive_invalid', '源码包条目大小字段非法');
    const type = String.fromCharCode(tar[offset + 156] || 0x30);

    // GNU 长文件名 / pax 扩展头：只影响元数据，本身不是归档文件
    if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
      const dataStart = offset + 512;
      const dataEnd = dataStart + headerSize;
      if (dataEnd > tar.length) return fail('archive_invalid', '源码包归档数据不完整');
      const data = tar.subarray(dataStart, dataEnd);
      if (type === 'L') {
        pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      } else if (type === 'x') {
        const records = parsePaxRecords(data);
        if (records.path) pendingLongName = records.path;
        if (records.size != null) {
          if (!/^\d+$/.test(records.size)) return fail('archive_invalid', '源码包 pax 大小字段非法');
          pendingPax = { size: Number(records.size) };
          if (!Number.isSafeInteger(pendingPax.size) || pendingPax.size < 0) {
            return fail('archive_invalid', '源码包 pax 大小字段非法');
          }
        }
      }
      offset = dataStart + Math.ceil(headerSize / 512) * 512;
      continue;
    }

    const effectiveName = pendingLongName || name;
    let effectiveSize = headerSize;
    if (pendingPax && pendingPax.size != null && (type === '0' || type === '\0' || type === '5')) {
      effectiveSize = pendingPax.size;
    }
    pendingLongName = null;
    pendingPax = null;

    const dataStart = offset + 512;
    const dataEnd = dataStart + effectiveSize;
    if (effectiveSize < 0 || !Number.isSafeInteger(effectiveSize) || dataEnd > tar.length) {
      return fail('archive_invalid', '源码包归档数据不完整');
    }
    offset = dataStart + Math.ceil(effectiveSize / 512) * 512;
    seenEntry = true;

    if (type === '1' || type === '2') {
      return fail('unsafe_archive', `源码包包含符号链接或硬链接条目（${shortPath(effectiveName)}）`);
    }
    if (type !== '0' && type !== '\0' && type !== '5') {
      // 设备节点、FIFO 等非常规条目一律不接受
      return fail('unsafe_archive', `源码包包含不支持的归档条目类型（${shortPath(effectiveName)}）`);
    }

    const normalized = normalizeEntryPath(effectiveName);
    if (!normalized.ok) {
      return fail('unsafe_archive', `源码包包含不安全的路径：${normalized.error}`);
    }
    const segments = normalized.segments;
    if (!topDir) topDir = segments[0];
    else if (segments[0] !== topDir) {
      return fail('archive_invalid', '源码包缺少统一的顶层目录');
    }
    if (type === '5' || segments.length <= 1) continue;

    const rel = segments.slice(1);
    if (rel.length === 1 && rel[0] === 'package.json') {
      hasPackageJson = true;
      if (effectiveSize > MAX_PACKAGE_JSON_BYTES) {
        return fail('archive_too_large', '源码包中的 package.json 超过大小上限');
      }
      packageJsonBuf = tar.subarray(dataStart, dataEnd);
    } else if (rel.length === 1 && rel[0] === 'Dockerfile') {
      hasDockerfile = true;
    } else if (rel[0] === 'src' && rel.length > 1) {
      hasSrcFile = true;
    } else if (rel[0] === 'scripts' && rel.length > 1) {
      hasScriptsFile = true;
    }
    files.push({ type, name: effectiveName, segments: rel, dataStart, dataEnd, size: effectiveSize });
  }

  if (!seenEntry) return fail('archive_invalid', '源码包是空的或不是有效的 tar 归档');

  const missing = [];
  if (!hasPackageJson) missing.push('package.json');
  if (!hasDockerfile) missing.push('Dockerfile');
  if (!hasSrcFile) missing.push('src/');
  if (!hasScriptsFile) missing.push('scripts/');
  if (missing.length) {
    return fail('incomplete_archive', `源码包缺少构建必需文件：${missing.join('、')}`);
  }

  let pkg;
  try {
    pkg = JSON.parse(packageJsonBuf.toString('utf8'));
  } catch (_) {
    return fail('archive_invalid', '源码包中的 package.json 不是合法 JSON');
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    return fail('version_mismatch', `源码包 package.json 缺少有效版本号（目标 ${targetVersion}）`);
  }
  const version = typeof pkg.version === 'string' ? pkg.version : '';
  if (!version || version !== targetVersion) {
    if (version) {
      return fail('version_mismatch', `源码包版本（${version.slice(0, 64)}）与目标版本（${targetVersion}）不一致`);
    }
    return fail('version_mismatch', `源码包 package.json 缺少有效版本号（目标 ${targetVersion}）`);
  }
  return { ok: true, tar, entries: files };
}

async function validateSourceArchive(archiveBuffer, targetVersion, options = {}) {
  const analyzed = await analyzeArchive(archiveBuffer, targetVersion, options);
  return analyzed.ok ? { ok: true } : analyzed;
}

/**
 * 安全解包官方源码包到指定临时目录（供更新执行器构建镜像使用）：
 *   - 与校验共用一次解压与遍历，已拒绝路径穿越/绝对路径/符号链接/硬链接/非常规条目；
 *   - 只写出普通文件与目录，去掉统一顶层目录，落盘前再次用 path.resolve 校验不越界；
 *   - 解包总字节数仍受 maxUnpackedBytes 限制；调用方负责清理临时目录。
 * 返回 { ok: true, files } 或与 validateSourceArchive 相同的 { ok:false, error }。
 */
async function extractSourceArchive(archiveBuffer, destDir, targetVersion, options = {}) {
  const maxUnpackedBytes = options.maxUnpackedBytes || DEFAULT_MAX_UNPACKED_BYTES;
  const analyzed = await analyzeArchive(archiveBuffer, targetVersion, { maxUnpackedBytes });
  if (!analyzed.ok) return analyzed;
  const { tar, entries } = analyzed;

  const root = path.resolve(destDir);
  fs.mkdirSync(root, { recursive: true });
  let totalWritten = 0;
  let files = 0;

  for (const ent of entries) {
    const target = path.resolve(root, ...ent.segments);
    if (target !== root && !target.startsWith(root + path.sep)) {
      return fail('unsafe_archive', `源码包包含不安全的路径：${shortPath(ent.name)}`);
    }
    if (ent.type === '5') {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    totalWritten += ent.size;
    if (totalWritten > maxUnpackedBytes) {
      return fail('archive_too_large', `源码包解压后超过大小上限（${formatBytes(maxUnpackedBytes)}）`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, tar.subarray(ent.dataStart, ent.dataEnd), { mode: 0o644, flag: 'w' });
    files += 1;
  }
  if (!files) return fail('archive_invalid', '源码包是空的或不是有效的 tar 归档');
  return { ok: true, files };
}

module.exports = {
  validateSourceArchive,
  extractSourceArchive,
  formatBytes,
  MAX_PACKAGE_JSON_BYTES,
  MAX_ARCHIVE_ENTRIES,
};
