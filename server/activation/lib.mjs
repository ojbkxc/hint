// hint 激活服务端公共逻辑：配置、密钥、签名、存储、激活码、限流、业务与管理操作。
// 约束：仅使用 Node 内置模块（Node >= 22），ESM；数据落单个 JSON 文件，
// 原子写（tmp + rename）+ 进程内串行化所有读改写。
/* global process, Buffer, console */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const PRODUCT = "hint";
export const CODE_PREFIX = "HINT";
export const CODE_CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const DAY_SECONDS = 86400;
export const TRIAL_DAYS = 3;

// 反滥用参数：IP 统计窗口 24h；同一设备窗口内 >3 个不同 IP 标记 flagged（只标记不封禁）。
const IP_WINDOW_SECONDS = 24 * 3600;
const DEVICE_IP_FLAG_THRESHOLD = 3;
const TRIAL_IP_PER_DAY_DEFAULT = 3;

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const DEVICE_ID_RE = /^[0-9a-f]{32}$/;
const CODE_BODY_LEN = 12;

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function intFromEnv(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// 默认路径锚定在 server/activation/ 目录，保证从任意 cwd 启动都能找到既有密钥/数据库；
// 显式设置 env 时按当前工作目录解析相对路径。
export function resolveConfig(env = process.env) {
  const ratePerMin = Math.max(1, intFromEnv(env.HINT_RATE_PER_MIN, 60));
  return {
    dbFile: env.HINT_DB
      ? path.resolve(env.HINT_DB)
      : path.join(MODULE_DIR, "activation-db.json"),
    keyFile: env.HINT_PRIVATE_KEY_FILE
      ? path.resolve(env.HINT_PRIVATE_KEY_FILE)
      : path.join(MODULE_DIR, "keys", "activation-key.json"),
    port: intFromEnv(env.HINT_PORT, 8788),
    host: env.HINT_HOST || "127.0.0.1",
    ratePerMin,
    rateBurst: Math.max(1, intFromEnv(env.HINT_RATE_BURST, ratePerMin)),
    trialIpPerDay: Math.max(1, intFromEnv(env.HINT_TRIAL_IP_PER_DAY, TRIAL_IP_PER_DAY_DEFAULT)),
    trustProxy: /^(1|true|yes)$/i.test(env.HINT_TRUST_PROXY || ""),
  };
}

/* ------------------------------------------------------------------ */
/* 密钥与签名（Ed25519）                                                */
/* ------------------------------------------------------------------ */

// 生成密钥对写入 keyFile；已存在时默认拒绝覆盖（--force 才轮换）。
export function generateKeyPairFile(keyFile, { force = false } = {}) {
  if (!force && fs.existsSync(keyFile)) {
    const err = new Error(`密钥文件已存在，拒绝覆盖: ${keyFile}（如需轮换请加 --force）`);
    err.code = "KEY_EXISTS";
    throw err;
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const rawPub = spki.subarray(spki.length - 32);
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const record = {
    note: "hint activation Ed25519 keypair. KEEP PRIVATE KEY OFF GIT AND OFF THE CLIENT.",
    publicKeyB64: rawPub.toString("base64"),
    privateKeyPkcs8B64: pkcs8.toString("base64"),
    createdAt: new Date().toISOString(),
  };
  atomicWriteFileSync(keyFile, `${JSON.stringify(record, null, 2)}\n`, 0o600);
  return record;
}

// 加载密钥并做公私钥一致性自检（sign+verify 探针）。
export function loadKeyMaterial(keyFile) {
  let raw;
  try {
    raw = fs.readFileSync(keyFile, "utf8");
  } catch (err) {
    const detail = err.code === "ENOENT" ? "（请先运行 node admin.mjs init）" : "";
    const wrapped = new Error(`无法读取密钥文件: ${keyFile}${detail}`);
    wrapped.cause = err;
    throw wrapped;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw new Error(`密钥文件不是合法 JSON: ${keyFile}`);
  }
  const pubRaw = Buffer.from(String(record.publicKeyB64 || ""), "base64");
  const privDer = Buffer.from(String(record.privateKeyPkcs8B64 || ""), "base64");
  if (pubRaw.length !== 32 || privDer.length < 32) {
    throw new Error(`密钥文件内容无效: ${keyFile}`);
  }
  const privateKey = crypto.createPrivateKey({ key: privDer, format: "der", type: "pkcs8" });
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, pubRaw]),
    format: "der",
    type: "spki",
  });
  const probe = Buffer.from("hint-keypair-probe", "utf8");
  const probeSig = crypto.sign(null, probe, privateKey);
  if (!crypto.verify(null, probe, publicKey, probeSig)) {
    throw new Error(`密钥文件公私钥不匹配: ${keyFile}`);
  }
  return { publicKeyB64: String(record.publicKeyB64), publicKey, privateKey };
}

// 签名载荷（UTF-8）: hint|{device_id}|{expiry}|{source}|{issued_at}
function credentialPayload({ deviceId, expiry, source, issuedAt }) {
  return `hint|${deviceId}|${expiry}|${source}|${issuedAt}`;
}

export function buildCredential({ deviceId, expiry, source, issuedAt }, privateKey) {
  const payload = credentialPayload({ deviceId, expiry, source, issuedAt });
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64");
  return {
    v: 1,
    product: PRODUCT,
    device_id: deviceId,
    expiry,
    source,
    issued_at: issuedAt,
    sig,
  };
}

export function verifyCredentialSig(credential, publicKey) {
  if (!credential || typeof credential !== "object") return false;
  const { v, product, device_id, expiry, source, issued_at, sig } = credential;
  if (v !== 1 || product !== PRODUCT) return false;
  if (typeof device_id !== "string" || !DEVICE_ID_RE.test(device_id)) return false;
  if (!Number.isInteger(expiry) || !Number.isInteger(issued_at)) return false;
  if (source !== "activation_code" && source !== "trial") return false;
  if (typeof sig !== "string" || sig.length === 0) return false;
  const payload = credentialPayload({
    deviceId: device_id,
    expiry,
    source,
    issuedAt: issued_at,
  });
  try {
    return crypto.verify(null, Buffer.from(payload, "utf8"), publicKey, Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* JSON 存储（原子写）                                                  */
/* ------------------------------------------------------------------ */

export function emptyDb() {
  return { version: 1, codes: {}, devices: {}, trial_ips: {} };
}

export function readDb(dbFile) {
  let text;
  try {
    text = fs.readFileSync(dbFile, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return emptyDb();
    throw err;
  }
  if (!text.trim()) return emptyDb();
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`数据库格式无效: ${dbFile}`);
  }
  const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
  return {
    version: 1,
    codes: isObject(data.codes) ? data.codes : {},
    devices: isObject(data.devices) ? data.devices : {},
    trial_ips: isObject(data.trial_ips) ? data.trial_ips : {},
  };
}

export function atomicWriteFileSync(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmp, "w", mode);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function writeDb(dbFile, db) {
  atomicWriteFileSync(dbFile, `${JSON.stringify(db, null, 2)}\n`);
}

// 进程内互斥：把并发的异步读改写串行化。
export function createMutex() {
  let tail = Promise.resolve();
  return function withLock(fn) {
    const result = tail.then(() => fn());
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

/* ------------------------------------------------------------------ */
/* 激活码                                                              */
/* ------------------------------------------------------------------ */

export function generateCode() {
  let body = "";
  for (let i = 0; i < CODE_BODY_LEN; i += 1) {
    body += CODE_CHARSET[crypto.randomInt(CODE_CHARSET.length)];
  }
  return `${CODE_PREFIX}-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

// 接受小写 / 无横线 / 带空白输入，规范化为 HINT-XXXX-XXXX-XXXX；非法返回 null。
export function normalizeCode(input) {
  if (typeof input !== "string") return null;
  const compact = input.toUpperCase().replace(/[\s-]+/g, "");
  if (compact.length !== CODE_PREFIX.length + CODE_BODY_LEN) return null;
  if (!compact.startsWith(CODE_PREFIX)) return null;
  for (const ch of compact.slice(CODE_PREFIX.length)) {
    if (!CODE_CHARSET.includes(ch)) return null;
  }
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
}

export function normalizeDeviceId(input) {
  if (typeof input !== "string") return null;
  const id = input.trim();
  return DEVICE_ID_RE.test(id) ? id : null;
}

// 统一 IP 形态：去空白、小写、剥离 IPv4-mapped IPv6 前缀（::ffff:1.2.3.4 → 1.2.3.4）。
export function normalizeIp(input) {
  if (typeof input !== "string") return "";
  let ip = input.trim().toLowerCase();
  if (ip.startsWith("::ffff:")) ip = ip.slice("::ffff:".length);
  return ip;
}

function sanitizeText(value, max = 128) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

export function addCodes(db, { days, count, note = "", validDays = null, now = nowSeconds() }) {
  if (!Number.isInteger(days) || days <= 0) throw new Error("--days 必须是正整数");
  if (!Number.isInteger(count) || count <= 0 || count > 1000) {
    throw new Error("--count 必须是 1..1000 的整数");
  }
  if (validDays !== null && (!Number.isInteger(validDays) || validDays <= 0)) {
    throw new Error("--valid-days 必须是正整数");
  }
  const created = [];
  for (let i = 0; i < count; i += 1) {
    let code = generateCode();
    while (db.codes[code]) code = generateCode();
    db.codes[code] = {
      code,
      days,
      note: sanitizeText(note, 200),
      created_at: now,
      code_expires_at: validDays === null ? null : now + validDays * DAY_SECONDS,
      used_at: null,
      used_by_device: null,
      revoked: false,
    };
    created.push(code);
  }
  return created;
}

/* ------------------------------------------------------------------ */
/* 限流：按 IP 令牌桶                                                   */
/* ------------------------------------------------------------------ */

export function createRateLimiter({ perMinute = 60, burst = perMinute, maxBuckets = 10000 } = {}) {
  const ratePerSec = perMinute / 60;
  const buckets = new Map();

  function prune(nowMs) {
    const cutoff = nowMs - 10 * 60 * 1000;
    for (const [key, bucket] of buckets) {
      if (bucket.last < cutoff) buckets.delete(key);
    }
    if (buckets.size >= maxBuckets) buckets.clear();
  }

  return function take(key, nowMs = Date.now()) {
    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= maxBuckets) prune(nowMs);
      bucket = { tokens: burst, last: nowMs };
      buckets.set(key, bucket);
    }
    const elapsedSec = Math.max(0, (nowMs - bucket.last) / 1000);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsedSec * ratePerSec);
    bucket.last = nowMs;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    return false;
  };
}

/* ------------------------------------------------------------------ */
/* 业务服务                                                            */
/* ------------------------------------------------------------------ */

export function createActivationService({
  dbFile,
  keyFile,
  now = nowSeconds,
  logger = console,
  trialIpPerDay = TRIAL_IP_PER_DAY_DEFAULT,
}) {
  const keys = loadKeyMaterial(keyFile);
  const withLock = createMutex();
  const warn =
    logger && typeof logger.warn === "function" ? (...args) => logger.warn(...args) : () => {};

  function mutate(fn) {
    return withLock(() => {
      const db = readDb(dbFile);
      const result = fn(db);
      writeDb(dbFile, db);
      return result;
    });
  }

  function issue(deviceId, expiry, source, issuedAt) {
    return buildCredential({ deviceId, expiry, source, issuedAt }, keys.privateKey);
  }

  // 设备号非法：新业务码 7（HTTP 200 业务拒绝，message 面向用户）。
  function invalidDevice() {
    return { status: 200, body: { code: 7, message: "设备标识无效" } };
  }

  function invalidParams() {
    return { status: 400, body: { code: 4, message: "请求参数无效" } };
  }

  // 记录设备最近 IP（24h 滚动窗口；同一 IP 只保留一条并刷新时间）。
  // 窗口内不同 IP 数 > 阈值时标记 flagged（只标记不封禁），并打 WARN 日志。
  function touchDeviceIp(db, deviceId, ipInput, t) {
    const device = db.devices[deviceId];
    if (!device) return;
    const ip = normalizeIp(ipInput);
    if (ip) {
      device.last_ip = ip;
      const cutoff = t - IP_WINDOW_SECONDS;
      const events = (Array.isArray(device.ip_events) ? device.ip_events : []).filter(
        (event) => event && typeof event.ip === "string" && Number.isFinite(event.at) && event.at > cutoff,
      );
      const existing = events.find((event) => event.ip === ip);
      if (existing) existing.at = t;
      else events.push({ ip, at: t });
      device.ip_events = events.slice(-50);
    }
    const distinct = new Set((device.ip_events || []).map((event) => event.ip)).size;
    if (distinct > DEVICE_IP_FLAG_THRESHOLD && !device.flagged) {
      device.flagged = true;
      device.flagged_at = t;
      warn(
        `[activation] 异常：设备 ${deviceId} 24h 内出现 ${distinct} 个不同 IP（阈值 ${DEVICE_IP_FLAG_THRESHOLD}），已标记 flagged（last_ip=${device.last_ip || "unknown"}）`,
      );
    }
  }

  // 试用按来源 IP 限额（滚动 24h，默认每 IP 3 次，env HINT_TRIAL_IP_PER_DAY 可调）。
  function takeTrialIpSlot(db, ipInput, t) {
    const key = normalizeIp(ipInput) || "unknown";
    const cutoff = t - IP_WINDOW_SECONDS;
    const stamps = (Array.isArray(db.trial_ips[key]) ? db.trial_ips[key] : []).filter(
      (stamp) => Number.isFinite(stamp) && stamp > cutoff,
    );
    if (stamps.length >= trialIpPerDay) {
      db.trial_ips[key] = stamps;
      return false;
    }
    stamps.push(t);
    db.trial_ips[key] = stamps;
    return true;
  }

  function activateByCode(payload = {}, { ip } = {}) {
    const deviceId = normalizeDeviceId(payload.device_id);
    if (!deviceId) return invalidDevice();
    const code = normalizeCode(payload.code);
    if (!code) return { status: 200, body: { code: 1, message: "激活码无效" } };

    return mutate((db) => {
      const t = now();
      touchDeviceIp(db, deviceId, ip, t);
      const entry = db.codes[code];
      if (!entry || entry.revoked) {
        return { status: 200, body: { code: 1, message: "激活码无效" } };
      }
      if (entry.used_at) {
        return { status: 200, body: { code: 2, message: "激活码已被使用" } };
      }
      if (entry.code_expires_at && entry.code_expires_at <= t) {
        return { status: 200, body: { code: 3, message: "激活码已过期" } };
      }
      const existing = db.devices[deviceId];
      // 叠加续期：expiry = max(now, 当前有效 expire_at) + days
      const base = existing ? Math.max(t, existing.expire_at) : t;
      const expiry = base + entry.days * DAY_SECONDS;
      entry.used_at = t;
      entry.used_by_device = deviceId;
      db.devices[deviceId] = {
        ...(existing || {}),
        device_id: deviceId,
        device_name: sanitizeText(payload.device_name) || (existing ? existing.device_name : "") || "",
        client_version:
          sanitizeText(payload.client_version) || (existing ? existing.client_version : "") || "",
        source: "activation_code",
        trial_used: Boolean(existing && existing.trial_used),
        expire_at: expiry,
        activated_at: existing ? existing.activated_at : t,
        updated_at: t,
        revoked: false,
      };
      // 新设备在上方 touch 时尚无记录，这里补记首个 IP。
      if (!existing) touchDeviceIp(db, deviceId, ip, t);
      const credential = issue(deviceId, expiry, "activation_code", t);
      return { status: 200, body: { code: 0, credential, expire_at: expiry } };
    });
  }

  function trial(payload = {}, { ip } = {}) {
    const deviceId = normalizeDeviceId(payload.device_id);
    if (!deviceId) return invalidDevice();

    return mutate((db) => {
      const t = now();
      if (db.devices[deviceId]) {
        touchDeviceIp(db, deviceId, ip, t);
        return { status: 200, body: { code: 5, message: "该设备已领取过试用" } };
      }
      if (!takeTrialIpSlot(db, ip, t)) {
        return {
          status: 200,
          body: { code: 7, message: "请求来源异常，请稍后再试或联系客服" },
        };
      }
      const expiry = t + TRIAL_DAYS * DAY_SECONDS;
      db.devices[deviceId] = {
        device_id: deviceId,
        device_name: sanitizeText(payload.device_name),
        client_version: sanitizeText(payload.client_version),
        source: "trial",
        trial_used: true,
        expire_at: expiry,
        activated_at: t,
        updated_at: t,
        revoked: false,
      };
      touchDeviceIp(db, deviceId, ip, t);
      const credential = issue(deviceId, expiry, "trial", t);
      return { status: 200, body: { code: 0, credential, expire_at: expiry } };
    });
  }

  function verify(payload = {}, { ip } = {}) {
    const deviceId = normalizeDeviceId(payload.device_id);
    if (!deviceId) return invalidDevice();
    const credential = payload.credential;
    if (!credential || typeof credential !== "object") return invalidParams();
    if (!verifyCredentialSig(credential, keys.publicKey)) {
      return invalidReason("signature_invalid");
    }
    if (credential.device_id !== deviceId) {
      return invalidReason("device_mismatch");
    }
    return mutate((db) => {
      const t = now();
      touchDeviceIp(db, deviceId, ip, t);
      const device = db.devices[deviceId];
      // 权威口径：撤销与有效期只认服务端设备记录；
      // 凭证里的 expiry 不参与放行（仅作客户端展示），有效时总按设备记录重签。
      if (!device || device.revoked) {
        return invalidReason("revoked");
      }
      if (device.expire_at <= t) {
        return invalidReason("expired");
      }
      const fresh = issue(deviceId, device.expire_at, device.source, t);
      return {
        status: 200,
        body: { code: 0, valid: true, expire_at: device.expire_at, credential: fresh },
      };
    });
  }

  // 与客户端 wire 协议对齐的失败形态：reason 与 message 同值（两版契约都满足）。
  function invalidReason(reason) {
    return { status: 200, body: { code: 0, valid: false, reason, message: reason } };
  }

  // 同时输出 active/credential 与 status/source 两种形状（两版客户端契约的超集）。
  function deviceStatus(payload = {}, { ip } = {}) {
    const deviceId = normalizeDeviceId(payload.device_id);
    if (!deviceId) return invalidDevice();
    return mutate((db) => {
      const t = now();
      touchDeviceIp(db, deviceId, ip, t);
      const device = db.devices[deviceId];
      if (!device || device.revoked) {
        return { status: 200, body: { code: 0, active: false, status: "unactivated" } };
      }
      if (device.expire_at <= t) {
        return {
          status: 200,
          body: {
            code: 0,
            active: false,
            status: "expired",
            expire_at: device.expire_at,
            source: device.source,
          },
        };
      }
      const credential = issue(deviceId, device.expire_at, device.source, t);
      return {
        status: 200,
        body: {
          code: 0,
          active: true,
          status: device.source === "trial" ? "trial" : "active",
          credential,
          expire_at: device.expire_at,
          source: device.source,
        },
      };
    });
  }

  return {
    activateByCode,
    trial,
    verify,
    deviceStatus,
    publicKeyB64: keys.publicKeyB64,
    dbFile,
    keyFile,
  };
}

/* ------------------------------------------------------------------ */
/* 管理操作（CLI 与测试共用；每次调用独立读改写）                        */
/* ------------------------------------------------------------------ */

export function adminInit(keyFile, { force = false } = {}) {
  return generateKeyPairFile(keyFile, { force });
}

export function adminGen(dbFile, { days, count, note = "", validDays = null }) {
  const db = readDb(dbFile);
  const codes = addCodes(db, { days, count, note, validDays });
  writeDb(dbFile, db);
  return codes;
}

export function adminListCodes(dbFile) {
  const db = readDb(dbFile);
  return Object.values(db.codes)
    .map((entry) => ({ ...entry }))
    .sort((a, b) => b.created_at - a.created_at || a.code.localeCompare(b.code));
}

export function adminRevokeCode(dbFile, codeInput) {
  const code = normalizeCode(codeInput);
  if (!code) throw new Error("激活码格式无效");
  const db = readDb(dbFile);
  const entry = db.codes[code];
  if (!entry) throw new Error(`未找到激活码: ${code}`);
  entry.revoked = true;
  writeDb(dbFile, db);
  return entry;
}

export function adminListDevices(dbFile) {
  const db = readDb(dbFile);
  return Object.values(db.devices)
    .map((device) => ({ ...device }))
    .sort((a, b) => b.updated_at - a.updated_at || a.device_id.localeCompare(b.device_id));
}

export function adminRevokeDevice(dbFile, deviceInput) {
  const deviceId = normalizeDeviceId(deviceInput);
  if (!deviceId) throw new Error("device_id 必须是 32 位小写十六进制");
  const db = readDb(dbFile);
  const device = db.devices[deviceId];
  if (!device) throw new Error(`未找到设备: ${deviceId}`);
  device.revoked = true;
  device.updated_at = nowSeconds();
  writeDb(dbFile, db);
  return device;
}

// 清除异常标记与 IP 窗口（人工确认误报后使用；不清除撤销状态）。
export function adminUnflagDevice(dbFile, deviceInput) {
  const deviceId = normalizeDeviceId(deviceInput);
  if (!deviceId) throw new Error("device_id 必须是 32 位小写十六进制");
  const db = readDb(dbFile);
  const device = db.devices[deviceId];
  if (!device) throw new Error(`未找到设备: ${deviceId}`);
  device.flagged = false;
  device.ip_events = [];
  device.updated_at = nowSeconds();
  writeDb(dbFile, db);
  return device;
}

// 延长有效期（从 max(now, 当前 expire_at) 顺延）。显式管理操作同时解除撤销状态。
export function adminExtendDevice(dbFile, deviceInput, { days }) {
  const deviceId = normalizeDeviceId(deviceInput);
  if (!deviceId) throw new Error("device_id 必须是 32 位小写十六进制");
  if (!Number.isInteger(days) || days <= 0) throw new Error("--days 必须是正整数");
  const db = readDb(dbFile);
  const device = db.devices[deviceId];
  if (!device) throw new Error(`未找到设备: ${deviceId}`);
  const t = nowSeconds();
  device.expire_at = Math.max(t, device.expire_at) + days * DAY_SECONDS;
  device.revoked = false;
  device.updated_at = t;
  writeDb(dbFile, db);
  return device;
}
