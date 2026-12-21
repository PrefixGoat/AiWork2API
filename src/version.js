'use strict';
/**
 * 网关版本与语义化版本工具（src/version.js）
 *
 * 版本口径（ADR-0027「决定 2」）：当前版本取构建时注入的 package.json 版本号，
 * 镜像构建会把它复制到 /app/package.json，src/ 下的本模块从 ../package.json 读取。
 * 更新检查只接受公开仓正式版 tag（vMAJOR.MINOR.PATCH），预发布、草稿与非法 tag 一律忽略。
 */

const fs = require('fs');
const path = require('path');

const PACKAGE_JSON_PATH = path.join(__dirname, '..', 'package.json');

// 严格三段数字，不接受前导零、预发布后缀或构建元数据
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FALLBACK_VERSION = '0.0.0';
// 版本与 tag 有界：总长不超过 32（tag 含前导 v 不超过 33），每段数字最多 9 位，
// 防止超长数字/字符串撑大状态、响应与镜像标签，也拒绝无法安全用于 URL/文件的版本。
const MAX_VERSION_LENGTH = 32;
const MAX_RELEASE_TAG_LENGTH = MAX_VERSION_LENGTH + 1;
const MAX_VERSION_PART_DIGITS = 9;

function semverPartsFromMatch(m) {
  if (!m) return null;
  if (m[1].length > MAX_VERSION_PART_DIGITS
    || m[2].length > MAX_VERSION_PART_DIGITS
    || m[3].length > MAX_VERSION_PART_DIGITS) return null;
  return [m[1], m[2], m[3]];
}

/** 判断是否为严格 "MAJOR.MINOR.PATCH" 版本字符串（无前导零、无 v 前缀或后缀）。 */
function isValidVersion(text) {
  return semverParts(text) != null;
}

/** 解析 "MAJOR.MINOR.PATCH"；非法返回 null。字段为十进制字符串，避免超大数字丢精度。 */
function semverParts(text) {
  if (typeof text !== 'string' || text.length > MAX_VERSION_LENGTH) return null;
  return semverPartsFromMatch(SEMVER_RE.exec(text));
}

function comparePart(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** 比较两个 "MAJOR.MINOR.PATCH" 版本；任一非法返回 null，否则返回 -1 / 0 / 1。 */
function compareSemver(a, b) {
  const pa = semverParts(a);
  const pb = semverParts(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    const c = comparePart(pa[i], pb[i]);
    if (c !== 0) return c;
  }
  return 0;
}

/** 正式 Release tag -> 版本号字符串（去掉前导 v）；不是 vMAJOR.MINOR.PATCH 返回 null。 */
function normalizeReleaseTag(tag) {
  if (typeof tag !== 'string' || tag.length > MAX_RELEASE_TAG_LENGTH) return null;
  const parts = semverPartsFromMatch(RELEASE_TAG_RE.exec(tag));
  return parts ? `${parts[0]}.${parts[1]}.${parts[2]}` : null;
}

/** 读取 package.json 的版本；缺失或损坏时给出明确的回落值，不让进程启动失败。 */
function readPackageVersion(filePath = PACKAGE_JSON_PATH) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const v = parsed && typeof parsed.version === 'string' ? parsed.version.trim() : '';
    return semverParts(v) ? v : FALLBACK_VERSION;
  } catch (_) {
    return FALLBACK_VERSION;
  }
}

const readVersionFromEnv = () => {
  const v = process.env.GATEWAY_VERSION ? String(process.env.GATEWAY_VERSION).trim() : '';
  return v && semverParts(v) ? v : null;
};
const CURRENT_VERSION = readVersionFromEnv() || readPackageVersion();

module.exports = {
  CURRENT_VERSION,
  MAX_VERSION_LENGTH,
  MAX_RELEASE_TAG_LENGTH,
  readPackageVersion,
  isValidVersion,
  compareSemver,
  normalizeReleaseTag,
};
