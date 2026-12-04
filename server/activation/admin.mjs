#!/usr/bin/env node
// hint 激活服务管理 CLI（零第三方依赖）。
/* global process, console */
import {
  DAY_SECONDS,
  adminExtendDevice,
  adminGen,
  adminInit,
  adminListCodes,
  adminListDevices,
  adminRevokeCode,
  adminRevokeDevice,
  adminUnflagDevice,
  loadKeyMaterial,
  nowSeconds,
  resolveConfig,
} from "./lib.mjs";

const USAGE = `用法: node admin.mjs <命令> [参数]

命令:
  init [--force]                         生成 Ed25519 密钥对（默认 keys/activation-key.json）
  public-key                             输出公钥(base64)，供客户端内置
  gen --days N --count N [--note 文本] [--valid-days N]
                                         批量生成一次性激活码（明文仅此一次输出）
  list-codes [--json]                    列出激活码
  revoke-code <code>                     撤销未使用的激活码（已使用码无需撤销）
  list-devices [--json]                  列出设备（含 last_ip / flagged）
  revoke-device <device_id>              撤销设备授权
  unflag-device <device_id>              清除异常标记与 IP 窗口（不改变撤销状态）
  extend-device <device_id> --days N     延长有效期（从 max(now, 当前到期) 顺延，并解除撤销）

环境变量:
  HINT_DB                 数据库文件（默认 server/activation/activation-db.json）
  HINT_PRIVATE_KEY_FILE   密钥文件（默认 server/activation/keys/activation-key.json）
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (key === "force" || key === "json") {
      flags[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`缺少参数值: --${key}`);
    flags[key] = value;
    i += 1;
  }
  return { positional, flags };
}

function parseIntArg(value, name) {
  if (value === undefined) throw new Error(`缺少必填参数 --${name}`);
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || String(parsed) !== String(value).trim()) {
    throw new Error(`--${name} 必须是整数`);
  }
  return parsed;
}

function formatTime(seconds) {
  if (!seconds) return "-";
  return new Date(seconds * 1000).toISOString();
}

function pad(text, width) {
  return String(text).padEnd(width);
}

function printTable(headers, rows) {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => String(row[index]).length)),
  );
  console.log(headers.map((header, index) => pad(header, widths[index])).join("  "));
  for (const row of rows) {
    console.log(row.map((cell, index) => pad(cell, widths[index])).join("  "));
  }
}

function cmdInit(config, flags) {
  const record = adminInit(config.keyFile, { force: Boolean(flags.force) });
  console.log(`已生成 Ed25519 密钥对`);
  console.log(`密钥文件: ${config.keyFile}`);
  console.log(`公钥(base64): ${record.publicKeyB64}`);
  console.log("请将公钥内置到客户端；私钥仅留在服务端，切勿入库/分发。");
}

function cmdPublicKey(config) {
  const keys = loadKeyMaterial(config.keyFile);
  console.log(keys.publicKeyB64);
}

function cmdGen(config, flags) {
  const days = parseIntArg(flags.days, "days");
  const count = parseIntArg(flags.count, "count");
  const validDays = flags["valid-days"] === undefined ? null : parseIntArg(flags["valid-days"], "valid-days");
  const codes = adminGen(config.dbFile, {
    days,
    count,
    note: typeof flags.note === "string" ? flags.note : "",
    validDays,
  });
  console.error(
    `已生成 ${codes.length} 个激活码（有效时长 ${days} 天${validDays ? `，激活码本身 ${validDays} 天内有效` : ""}），明文仅此一次展示，请立即保存。`,
  );
  for (const code of codes) console.log(code);
}

function codeStatus(entry, now) {
  if (entry.revoked) return "revoked";
  if (entry.used_at) return "used";
  if (entry.code_expires_at && entry.code_expires_at <= now) return "expired";
  return "unused";
}

function cmdListCodes(config, flags) {
  const entries = adminListCodes(config.dbFile);
  if (flags.json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  if (entries.length === 0) {
    console.log("（无激活码）");
    return;
  }
  const now = nowSeconds();
  printTable(
    ["CODE", "STATUS", "DAYS", "CREATED", "USED_BY", "NOTE"],
    entries.map((entry) => [
      entry.code,
      codeStatus(entry, now),
      String(entry.days),
      formatTime(entry.created_at),
      entry.used_by_device || "-",
      entry.note || "",
    ]),
  );
}

function cmdRevokeCode(config, positional) {
  const code = positional[0];
  if (!code) throw new Error("缺少激活码参数");
  const entry = adminRevokeCode(config.dbFile, code);
  console.log(`已撤销激活码: ${entry.code}${entry.used_at ? "（该码已被使用，激活本就不会成功）" : ""}`);
}

function deviceStatus(device, now) {
  if (device.revoked) return "revoked";
  if (device.expire_at <= now) return "expired";
  const remaining = Math.ceil((device.expire_at - now) / DAY_SECONDS);
  return `active(${remaining}d)`;
}

function cmdListDevices(config, flags) {
  const devices = adminListDevices(config.dbFile);
  if (flags.json) {
    console.log(JSON.stringify(devices, null, 2));
    return;
  }
  if (devices.length === 0) {
    console.log("（无设备）");
    return;
  }
  const now = nowSeconds();
  printTable(
    ["DEVICE_ID", "STATUS", "SOURCE", "EXPIRE_AT", "LAST_IP", "FLAGGED", "NAME", "CLIENT_VERSION"],
    devices.map((device) => [
      device.device_id,
      deviceStatus(device, now),
      device.source,
      formatTime(device.expire_at),
      device.last_ip || "-",
      device.flagged ? "yes" : "no",
      device.device_name || "-",
      device.client_version || "-",
    ]),
  );
}

function cmdRevokeDevice(config, positional) {
  const deviceId = positional[0];
  if (!deviceId) throw new Error("缺少 device_id 参数");
  const device = adminRevokeDevice(config.dbFile, deviceId);
  console.log(`已撤销设备: ${device.device_id}`);
}

function cmdUnflagDevice(config, positional) {
  const deviceId = positional[0];
  if (!deviceId) throw new Error("缺少 device_id 参数");
  const device = adminUnflagDevice(config.dbFile, deviceId);
  console.log(`已清除异常标记: ${device.device_id}（IP 窗口已重置，撤销状态不变）`);
}

function cmdExtendDevice(config, positional, flags) {
  const deviceId = positional[0];
  if (!deviceId) throw new Error("缺少 device_id 参数");
  const days = parseIntArg(flags.days, "days");
  const device = adminExtendDevice(config.dbFile, deviceId, { days });
  console.log(`已延长设备有效期: ${device.device_id} -> ${formatTime(device.expire_at)}（${days} 天）`);
}

function main() {
  const config = resolveConfig(process.env);
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional.shift();

  switch (command) {
    case "init":
      return cmdInit(config, flags);
    case "public-key":
      return cmdPublicKey(config);
    case "gen":
      return cmdGen(config, flags);
    case "list-codes":
      return cmdListCodes(config, flags);
    case "revoke-code":
      return cmdRevokeCode(config, positional);
    case "list-devices":
      return cmdListDevices(config, flags);
    case "revoke-device":
      return cmdRevokeDevice(config, positional);
    case "unflag-device":
      return cmdUnflagDevice(config, positional);
    case "extend-device":
      return cmdExtendDevice(config, positional, flags);
    case undefined:
      console.error(USAGE);
      process.exitCode = 1;
      return undefined;
    default:
      throw new Error(`未知命令: ${command}`);
  }
}

try {
  main();
} catch (err) {
  console.error(`错误: ${err.message}`);
  process.exitCode = 1;
}
