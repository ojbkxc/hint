#!/usr/bin/env node
/**
 * 版本号一致性自检（hint 版本单一源方案）。
 *
 * ## 背景
 *
 * 版本号此前散布在 9 处（package.json + 5 个 Cargo.toml + tauri.conf.json +
 * Cargo.lock 5 条 + package-lock 2 处），v1.1.122 安装包错版就是漏改导致的。
 * 收敛方案：版本只在根 Cargo.toml 的 [workspace.package] 定义一次，成员包用
 * version.workspace = true 继承，tauri.conf.json 不写 version（Tauri 自动回落
 * Cargo 包版本）。本脚本把「所有镜像处一致」固化成一条命令。
 *
 * ## 用法
 *
 *     node scripts/check-version.mjs             # 只校验各处彼此一致
 *     node scripts/check-version.mjs 1.1.124     # 额外要求全部等于 1.1.124，
 *                                                # 且 CHANGELOG.md 已有对应小节
 *
 * 退出码：0 全过 / 1 有不一致（会列出全部问题）。
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const expected = process.argv[2] ?? null;
const errors = [];

function read(rel) {
  try {
    return readFileSync(path.join(root, rel), "utf8");
  } catch (err) {
    errors.push(`读取失败：${rel}（${err.message}）`);
    return null;
  }
}

function readJson(rel) {
  const text = read(rel);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    errors.push(`JSON 解析失败：${rel}（${err.message}）`);
    return null;
  }
}

/** 取 TOML 中某个 [section] 里 key = "value" 的字符串值（按行解析，避免正则跨节误匹配）。 */
function tomlSectionValue(text, section, key) {
  let inSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inSection = line === `[${section}]`;
      continue;
    }
    if (!inSection) continue;
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/);
    if (m && m[1] === key) return m[2];
  }
  return null;
}

/** 检查 [package] 段：是否 version.workspace = true，是否还残留写死的 version。 */
function packageVersionState(text) {
  let inSection = false;
  let workspaceTrue = false;
  let literal = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inSection = line === "[package]";
      continue;
    }
    if (!inSection) continue;
    if (/^version\.workspace\s*=\s*true$/.test(line)) workspaceTrue = true;
    const m = line.match(/^version\s*=\s*"([^"]*)"/);
    if (m) literal = m[1];
  }
  return { workspaceTrue, literal };
}

// ── 1. package.json ──────────────────────────────────────────────
const pkg = readJson("package.json");
const pkgVersion = pkg?.version ?? null;
if (pkg && !pkgVersion) errors.push("package.json：缺少 version 字段");

// ── 2. package-lock.json 前 2 处 hint 版本 ──────────────────────
const lock = readJson("package-lock.json");
if (lock) {
  if (lock.version !== pkgVersion) {
    errors.push(
      `package-lock.json：顶层 version=${lock.version} 与 package.json=${pkgVersion} 不一致`,
    );
  }
  const lockRootVersion = lock.packages?.[""]?.version;
  if (lockRootVersion !== pkgVersion) {
    errors.push(
      `package-lock.json：packages[""].version=${lockRootVersion} 与 package.json=${pkgVersion} 不一致`,
    );
  }
}

// ── 3. 根 Cargo.toml [workspace.package] version ────────────────
const rootCargo = read("Cargo.toml");
let wsVersion = null;
if (rootCargo !== null) {
  wsVersion = tomlSectionValue(rootCargo, "workspace.package", "version");
  if (!wsVersion) errors.push("Cargo.toml：缺少 [workspace.package] version");
}

if (pkgVersion && wsVersion && pkgVersion !== wsVersion) {
  errors.push(
    `package.json=${pkgVersion} 与 Cargo.toml [workspace.package]=${wsVersion} 不一致`,
  );
}

// ── 4. 5 个成员包必须继承 workspace 版本 ────────────────────────
const MEMBERS = [
  "crates/hint-core/Cargo.toml",
  "crates/hint-audio/Cargo.toml",
  "crates/hint-store/Cargo.toml",
  "crates/hint-stt/Cargo.toml",
  "src-tauri/Cargo.toml",
];
for (const rel of MEMBERS) {
  const text = read(rel);
  if (text === null) continue;
  const { workspaceTrue, literal } = packageVersionState(text);
  if (literal !== null) {
    errors.push(
      `${rel}：[package] 仍写死 version = "${literal}"，应改为 version.workspace = true`,
    );
  } else if (!workspaceTrue) {
    errors.push(`${rel}：[package] 缺少 version.workspace = true`);
  }
}

// ── 5. tauri.conf.json 不得写死 version（应回落 Cargo 包版本）───
const tauriConf = readJson("src-tauri/tauri.conf.json");
if (tauriConf && Object.hasOwn(tauriConf, "version")) {
  errors.push(
    `src-tauri/tauri.conf.json：不应写死 version（现为 "${tauriConf.version}"），省略后 Tauri 会自动回落到 Cargo 包版本`,
  );
}

// ── 6. Cargo.lock 中 5 条 hint* 记录 ────────────────────────────
const cargoLock = read("Cargo.lock");
if (cargoLock !== null) {
  const lockVersions = new Map();
  const re =
    /\[\[package\]\]\r?\nname = "(hint(?:-core|-audio|-store|-stt)?)"\r?\nversion = "([^"]+)"/g;
  for (const m of cargoLock.matchAll(re)) lockVersions.set(m[1], m[2]);
  for (const name of ["hint", "hint-core", "hint-audio", "hint-store", "hint-stt"]) {
    const v = lockVersions.get(name);
    if (v === undefined) {
      errors.push(`Cargo.lock：找不到 ${name} 的包记录`);
    } else if (wsVersion && v !== wsVersion) {
      errors.push(
        `Cargo.lock：${name} version=${v} 与 [workspace.package]=${wsVersion} 不一致（跑 cargo update --workspace --offline）`,
      );
    }
  }
}

// ── 7. 带 expected 时：版本钉死 + CHANGELOG 必须有对应小节 ──────
if (expected !== null) {
  const SEMVER_RE =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
  if (!SEMVER_RE.test(expected)) {
    errors.push(`参数 "${expected}" 不是合法的 semver 版本号`);
  }
  if (pkgVersion && pkgVersion !== expected) {
    errors.push(`package.json：version=${pkgVersion}，期望 ${expected}`);
  }
  if (wsVersion && wsVersion !== expected) {
    errors.push(`Cargo.toml：[workspace.package] version=${wsVersion}，期望 ${expected}`);
  }
  const changelog = read("CHANGELOG.md");
  if (changelog !== null) {
    const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`^## \\[${escaped}\\]`, "m").test(changelog)) {
      errors.push(`CHANGELOG.md：缺少 "## [${expected}]" 小节（改版前先补写更新日志）`);
    }
  }
}

// ── 结果 ────────────────────────────────────────────────────────
if (errors.length > 0) {
  console.error(`版本一致性检查失败（${errors.length} 项）：`);
  for (const e of errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}

const shown = expected ?? wsVersion ?? pkgVersion;
console.log(`版本一致性检查通过：${shown}`);
console.log("  ✓ package.json / package-lock.json（前 2 处 hint 版本）");
console.log("  ✓ Cargo.toml [workspace.package] / 5 个成员 version.workspace = true");
console.log("  ✓ tauri.conf.json 无 version / Cargo.lock 5 条 hint 记录");
if (expected !== null) console.log(`  ✓ CHANGELOG.md 存在 ## [${expected}] 小节`);
