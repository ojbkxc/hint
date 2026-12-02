#!/usr/bin/env node
/**
 * 版本号统一升级（hint 版本单一源方案）。
 *
 * ## 背景
 *
 * 版本号镜像处有 9 个（package.json + package-lock 2 处 + 根 Cargo.toml +
 * 5 个成员 Cargo.toml + tauri.conf.json + Cargo.lock 5 条），手工改必漏。
 * 收敛后只需本脚本一条命令，一致性由 scripts/check-version.mjs 兜底。
 *
 * ## 用法
 *
 *     node scripts/bump-version.mjs 1.1.124
 *
 * ## 步骤
 *
 *   1. 校验 semver；要求 CHANGELOG.md 已有 "## [x.y.z]" 小节（先写日志再改版）
 *   2. 改根 Cargo.toml 的 [workspace.package] version（成员包靠继承自动生效）
 *   3. npm version x.y.z --no-git-tag-version（同步 package.json / package-lock）
 *   4. cargo update --workspace --offline（刷新 Cargo.lock 的 5 条 hint 记录）
 *   5. node scripts/check-version.mjs x.y.z 自检
 *   6. git diff --stat 展示改动
 *
 * 不自动 commit、不自动打 tag。中途失败时按 git diff 手工回退后重跑。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = process.argv[2];

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

if (!version || !SEMVER_RE.test(version)) {
  console.error("用法：node scripts/bump-version.mjs <x.y.z>（semver，例如 1.1.124）");
  process.exit(1);
}

function fail(message) {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}

function run(cmd, args) {
  console.log(`\n$ ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (res.error) fail(`执行失败：${cmd} ${args.join(" ")}（${res.error.message}）`);
  if (res.status !== 0) fail(`命令退出码 ${res.status}：${cmd} ${args.join(" ")}`);
}

/** 替换根 Cargo.toml [workspace.package] 段的 version；找不到返回 null。 */
function replaceWorkspaceVersion(text, next) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inSection = false;
  let replaced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("[")) {
      inSection = trimmed === "[workspace.package]";
      continue;
    }
    if (inSection && !replaced && /^version\s*=\s*"/.test(trimmed)) {
      lines[i] = lines[i].replace(/version\s*=\s*"[^"]*"/, `version = "${next}"`);
      replaced = true;
    }
  }
  return replaced ? lines.join(eol) : null;
}

// ── 1. CHANGELOG 必须先有对应小节 ───────────────────────────────
const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
if (!new RegExp(`^## \\[${escaped}\\]`, "m").test(changelog)) {
  fail(
    `CHANGELOG.md 缺少 "## [${version}]" 小节。请先补写更新日志（建议从 [Unreleased] 整理成新版本小节），再执行改版。`,
  );
}

// ── 2. 根 Cargo.toml [workspace.package] version ────────────────
const cargoPath = path.join(root, "Cargo.toml");
const cargoText = readFileSync(cargoPath, "utf8");
const updatedCargo = replaceWorkspaceVersion(cargoText, version);
if (updatedCargo === null) {
  fail("根 Cargo.toml 中找不到 [workspace.package] 段的 version 行");
}
writeFileSync(cargoPath, updatedCargo);
console.log(`Cargo.toml：[workspace.package] version -> ${version}`);

// ── 3. npm version 同步 package.json / package-lock.json ────────
// Windows 上 npm 是 .cmd，需经 cmd.exe 拉起（不用 shell:true + args 的写法，
// 那会触发 Node 24 的 DEP0190 警告）；version 已过 semver 校验，无注入面。
const npmArgs = ["version", version, "--no-git-tag-version", "--allow-same-version"];
if (process.platform === "win32") {
  run(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "npm", ...npmArgs]);
} else {
  run("npm", npmArgs);
}

// ── 4. cargo update 刷新 Cargo.lock 的 workspace 成员记录 ───────
run("cargo", ["update", "--workspace", "--offline"]);

// ── 5. 自检（带 expected：钉死版本 + 校验 CHANGELOG 小节）──────
run(process.execPath, [path.join(root, "scripts", "check-version.mjs"), version]);

// ── 6. 展示改动 ─────────────────────────────────────────────────
run("git", ["diff", "--stat"]);

console.log(`\n✓ 版本号已统一为 ${version}（未提交、未打 tag）。请检查上面的 diff 后自行 commit。`);
