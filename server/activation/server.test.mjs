// hint 激活服务端测试（node --test server/activation/）。
// 全部使用临时目录 + 临时密钥 + 随机端口，不接触真实密钥/数据库。
/* global process, Buffer, fetch */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DAY_SECONDS,
  TRIAL_DAYS,
  adminExtendDevice,
  adminGen,
  adminListCodes,
  adminRevokeCode,
  adminRevokeDevice,
  buildCredential,
  generateKeyPairFile,
  loadKeyMaterial,
  nowSeconds,
  normalizeCode,
  readDb,
  verifyCredentialSig,
  writeDb,
} from "./lib.mjs";
import { createActivationServer } from "./server.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_CLI = path.join(MODULE_DIR, "admin.mjs");
const SILENT_LOGGER = { log() {}, warn() {}, error() {} };

function randomDeviceId() {
  return crypto.randomBytes(16).toString("hex");
}

async function makeApp(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hint-act-"));
  const dbFile = path.join(dir, "activation-db.json");
  const keyFile = path.join(dir, "keys", "activation-key.json");
  generateKeyPairFile(keyFile);
  const keys = loadKeyMaterial(keyFile);
  const app = createActivationServer({
    env: {},
    dbFile,
    keyFile,
    ratePerMin: options.ratePerMin ?? 100000,
    rateBurst: options.rateBurst ?? 100000,
    trialIpPerDay: options.trialIpPerDay ?? 100000,
    trustProxy: options.trustProxy ?? false,
    logger: options.logger ?? SILENT_LOGGER,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return {
    dir,
    dbFile,
    keyFile,
    keys,
    base,
    async close() {
      await new Promise((resolve) => app.server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withApp(fn, options) {
  const app = await makeApp(options);
  try {
    return await fn(app);
  } finally {
    await app.close();
  }
}

async function post(base, route, body, extraHeaders = {}) {
  const res = await fetch(`${base}/hint/api/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: parseJson(await res.text()) };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function patchDevice(dbFile, deviceId, patch) {
  const db = readDb(dbFile);
  Object.assign(db.devices[deviceId], patch);
  writeDb(dbFile, db);
}

function patchCode(dbFile, code, patch) {
  const db = readDb(dbFile);
  Object.assign(db.codes[code], patch);
  writeDb(dbFile, db);
}

function runAdmin(env, ...args) {
  return spawnSync(process.execPath, [ADMIN_CLI, ...args], {
    encoding: "utf8",
    env,
    timeout: 30000,
  });
}

/* ------------------------------------------------------------------ */
/* HTTP 接口                                                           */
/* ------------------------------------------------------------------ */

test("health 返回 ok 且带 no-store", () =>
  withApp(async ({ base }) => {
    const res = await fetch(`${base}/hint/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.code, 0);
    assert.equal(body.ok, true);
    assert.ok(Math.abs(body.time - nowSeconds()) <= 5);
  }));

test("激活成功：凭证可用公钥验签，时长按 days", () =>
  withApp(async ({ base, dbFile, keys }) => {
    const [code] = adminGen(dbFile, { days: 10, count: 1 });
    assert.ok(normalizeCode(code));
    const deviceId = randomDeviceId();
    const res = await post(base, "activate_by_code", {
      code,
      device_id: deviceId,
      device_name: "PC-A",
      client_version: "9.9.9",
    });
    assert.equal(res.status, 200);
    const body = res.body;
    assert.equal(body.code, 0);
    assert.equal(body.credential.v, 1);
    assert.equal(body.credential.product, "hint");
    assert.equal(body.credential.device_id, deviceId);
    assert.equal(body.credential.source, "activation_code");
    assert.equal(body.credential.expiry, body.expire_at);
    assert.ok(Math.abs(body.expire_at - (nowSeconds() + 10 * DAY_SECONDS)) <= 5);
    assert.equal(verifyCredentialSig(body.credential, keys.publicKey), true);
    // 签名覆盖各字段：改任一字段都验不过
    assert.equal(verifyCredentialSig({ ...body.credential, device_id: randomDeviceId() }, keys.publicKey), false);
    assert.equal(verifyCredentialSig({ ...body.credential, expiry: body.credential.expiry + 1 }, keys.publicKey), false);
    assert.equal(verifyCredentialSig({ ...body.credential, sig: Buffer.alloc(64).toString("base64") }, keys.publicKey), false);
  }));

test("激活码一次性：同设备/异设备重复激活均返回 code 2", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 3, count: 1 });
    const deviceId = randomDeviceId();
    const first = await post(base, "activate_by_code", { code, device_id: deviceId });
    assert.equal(first.body.code, 0);
    const againSame = await post(base, "activate_by_code", { code, device_id: deviceId });
    assert.equal(againSame.body.code, 2);
    assert.equal(againSame.body.message, "激活码已被使用");
    const againOther = await post(base, "activate_by_code", { code, device_id: randomDeviceId() });
    assert.equal(againOther.body.code, 2);
  }));

test("激活码规范化：小写/无横线可激活，非法格式返回 code 1", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 1, count: 1 });
    const messy = ` ${code.toLowerCase().replace(/-/g, "")} `;
    const ok = await post(base, "activate_by_code", { code: messy, device_id: randomDeviceId() });
    assert.equal(ok.body.code, 0);
    const badChars = await post(base, "activate_by_code", {
      code: "HINT-0000-0000-0000",
      device_id: randomDeviceId(),
    });
    assert.equal(badChars.body.code, 1);
    const unknown = await post(base, "activate_by_code", {
      code: "HINT-ABCD-EFGH-JKLM",
      device_id: randomDeviceId(),
    });
    assert.equal(unknown.body.code, 1);
  }));

test("激活码过期返回 code 3", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 5, count: 1, validDays: 1 });
    patchCode(dbFile, code, { code_expires_at: nowSeconds() - 10 });
    const res = await post(base, "activate_by_code", { code, device_id: randomDeviceId() });
    assert.equal(res.body.code, 3);
    assert.equal(res.body.message, "激活码已过期");
  }));

test("试用每设备一次（3 天），重复领取返回 code 5", () =>
  withApp(async ({ base, keys }) => {
    const deviceId = randomDeviceId();
    const first = await post(base, "trial", { device_id: deviceId, device_name: "T1" });
    assert.equal(first.body.code, 0);
    assert.equal(first.body.credential.source, "trial");
    assert.ok(Math.abs(first.body.expire_at - (nowSeconds() + TRIAL_DAYS * DAY_SECONDS)) <= 5);
    assert.equal(verifyCredentialSig(first.body.credential, keys.publicKey), true);
    const second = await post(base, "trial", { device_id: deviceId });
    assert.equal(second.body.code, 5);
    assert.equal(second.body.message, "该设备已领取过试用");
    const other = await post(base, "trial", { device_id: randomDeviceId() });
    assert.equal(other.body.code, 0);
  }));

test("试用后激活：剩余时长叠加", () =>
  withApp(async ({ base, dbFile }) => {
    const deviceId = randomDeviceId();
    const trialRes = await post(base, "trial", { device_id: deviceId });
    assert.equal(trialRes.body.code, 0);
    const [code] = adminGen(dbFile, { days: 5, count: 1 });
    const act = await post(base, "activate_by_code", { code, device_id: deviceId });
    assert.equal(act.body.code, 0);
    assert.equal(act.body.credential.source, "activation_code");
    assert.equal(act.body.expire_at, trialRes.body.expire_at + 5 * DAY_SECONDS);
  }));

test("两枚激活码依次使用，时长精确叠加", () =>
  withApp(async ({ base, dbFile }) => {
    const [codeA] = adminGen(dbFile, { days: 10, count: 1 });
    const [codeB] = adminGen(dbFile, { days: 5, count: 1 });
    const deviceId = randomDeviceId();
    const first = await post(base, "activate_by_code", { code: codeA, device_id: deviceId });
    assert.equal(first.body.code, 0);
    const second = await post(base, "activate_by_code", { code: codeB, device_id: deviceId });
    assert.equal(second.body.code, 0);
    assert.equal(second.body.expire_at, first.body.expire_at + 5 * DAY_SECONDS);
  }));

test("verify：有效凭证返回 valid=true 并重新签发", () =>
  withApp(async ({ base, dbFile, keys }) => {
    const [code] = adminGen(dbFile, { days: 7, count: 1 });
    const deviceId = randomDeviceId();
    const act = await post(base, "activate_by_code", { code, device_id: deviceId });
    assert.equal(act.body.code, 0);
    const res = await post(base, "verify", { device_id: deviceId, credential: act.body.credential });
    assert.equal(res.body.code, 0);
    assert.equal(res.body.valid, true);
    assert.equal(res.body.expire_at, act.body.expire_at);
    assert.ok(res.body.credential);
    assert.equal(verifyCredentialSig(res.body.credential, keys.publicKey), true);
    assert.ok(res.body.credential.issued_at >= act.body.credential.issued_at);
  }));

test("verify：篡改签名/篡改载荷/设备不匹配", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 2, count: 1 });
    const deviceId = randomDeviceId();
    const act = await post(base, "activate_by_code", { code, device_id: deviceId });
    const credential = act.body.credential;

    const tampered = await post(base, "verify", {
      device_id: deviceId,
      credential: { ...credential, sig: Buffer.alloc(64, 7).toString("base64") },
    });
    assert.equal(tampered.body.valid, false);
    assert.equal(tampered.body.reason, "signature_invalid");

    const tamperedPayload = await post(base, "verify", {
      device_id: deviceId,
      credential: { ...credential, expiry: credential.expiry + 86400 },
    });
    assert.equal(tamperedPayload.body.valid, false);
    assert.equal(tamperedPayload.body.reason, "signature_invalid");

    const mismatch = await post(base, "verify", {
      device_id: randomDeviceId(),
      credential,
    });
    assert.equal(mismatch.body.valid, false);
    assert.equal(mismatch.body.reason, "device_mismatch");
  }));

test("verify：设备被撤销返回 revoked；extend-device 可恢复", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 5, count: 1 });
    const deviceId = randomDeviceId();
    const act = await post(base, "activate_by_code", { code, device_id: deviceId });
    assert.equal(act.body.code, 0);

    adminRevokeDevice(dbFile, deviceId);
    const revoked = await post(base, "verify", { device_id: deviceId, credential: act.body.credential });
    assert.equal(revoked.body.valid, false);
    assert.equal(revoked.body.reason, "revoked");
    const status = await post(base, "device_status", { device_id: deviceId });
    assert.equal(status.body.active, false);
    assert.equal(status.body.status, "unactivated");

    const before = readDb(dbFile).devices[deviceId];
    adminExtendDevice(dbFile, deviceId, { days: 2 });
    const after = readDb(dbFile).devices[deviceId];
    assert.equal(after.revoked, false);
    assert.equal(after.expire_at, before.expire_at + 2 * DAY_SECONDS);
    const restored = await post(base, "verify", { device_id: deviceId, credential: act.body.credential });
    assert.equal(restored.body.valid, true);
  }));

test("verify：过期设备返回 expired，device_status 变为 inactive", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 1, count: 1 });
    const deviceId = randomDeviceId();
    const act = await post(base, "activate_by_code", { code, device_id: deviceId });
    patchDevice(dbFile, deviceId, { expire_at: nowSeconds() - 10 });
    const res = await post(base, "verify", { device_id: deviceId, credential: act.body.credential });
    assert.equal(res.body.valid, false);
    assert.equal(res.body.reason, "expired");
    const status = await post(base, "device_status", { device_id: deviceId });
    assert.equal(status.body.active, false);
    assert.equal(status.body.status, "expired");
    assert.ok(status.body.expire_at < nowSeconds());
  }));

test("verify：无设备记录的合法签名凭证视为 revoked", () =>
  withApp(async ({ base, keys }) => {
    const deviceId = randomDeviceId();
    const t = nowSeconds();
    const credential = buildCredential(
      { deviceId, expiry: t + DAY_SECONDS, source: "activation_code", issuedAt: t },
      keys.privateKey,
    );
    assert.equal(verifyCredentialSig(credential, keys.publicKey), true);
    const res = await post(base, "verify", { device_id: deviceId, credential });
    assert.equal(res.body.valid, false);
    assert.equal(res.body.reason, "revoked");
  }));

test("device_status：已激活设备可恢复凭证（重装场景），且新凭证可 verify", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 30, count: 1 });
    const deviceId = randomDeviceId();
    const act = await post(base, "activate_by_code", { code, device_id: deviceId });
    assert.equal(act.body.code, 0);
    const status = await post(base, "device_status", { device_id: deviceId });
    assert.equal(status.body.code, 0);
    assert.equal(status.body.active, true);
    assert.equal(status.body.status, "active");
    assert.equal(status.body.source, "activation_code");
    assert.equal(status.body.expire_at, act.body.expire_at);
    assert.equal(verifyCredentialSig(status.body.credential, null), false); // 防御：拿不到公钥不给过
    const verified = await post(base, "verify", {
      device_id: deviceId,
      credential: status.body.credential,
    });
    assert.equal(verified.body.valid, true);
  }));

test("撤销激活码后不可激活（code 1）", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 3, count: 1 });
    adminRevokeCode(dbFile, code);
    const res = await post(base, "activate_by_code", { code, device_id: randomDeviceId() });
    assert.equal(res.body.code, 1);
    const listed = adminListCodes(dbFile).find((entry) => entry.code === code);
    assert.equal(listed.revoked, true);
  }));

test("参数与路由错误：非法 JSON/未知路由/错误方法", () =>
  withApp(async ({ base }) => {
    const badJson = await post(base, "trial", "{oops");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.code, 4);

    const unknown = await post(base, "nope", {});
    assert.equal(unknown.status, 404);

    const wrongMethod = await fetch(`${base}/hint/api/trial`);
    assert.equal(wrongMethod.status, 405);
  }));

test("device_id 格式校验：四个业务端点非法设备号均返回 code 7", () =>
  withApp(async ({ base, dbFile }) => {
    const [code] = adminGen(dbFile, { days: 1, count: 1 });
    const invalidIds = [
      "not-a-device",
      "0123456789abcdef0123456789abcde", // 31 位
      "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", // 非 hex
      "0123456789ABCDEF0123456789ABCDEF", // 大写不接受（严格小写）
    ];
    for (const route of ["activate_by_code", "trial", "verify", "device_status"]) {
      for (const deviceId of invalidIds) {
        const payload = { device_id: deviceId };
        if (route === "activate_by_code") payload.code = code;
        if (route === "verify") payload.credential = {};
        const res = await post(base, route, payload);
        assert.equal(res.status, 200, `${route} ${deviceId}`);
        assert.equal(res.body.code, 7, `${route} ${deviceId}`);
        assert.equal(res.body.message, "设备标识无效");
      }
    }
  }));

test("试用 IP 配额：每 IP 每 24h 限额可配，超限 code 7；已试用设备优先 code 5", () =>
  withApp(
    async ({ base, dbFile }) => {
      const xff = (ip) => ({ "x-forwarded-for": ip });
      const firstDevice = randomDeviceId();
      const first = await post(base, "trial", { device_id: firstDevice }, xff("1.1.1.1"));
      const second = await post(base, "trial", { device_id: randomDeviceId() }, xff("1.1.1.1"));
      assert.equal(first.body.code, 0);
      assert.equal(second.body.code, 0);

      const third = await post(base, "trial", { device_id: randomDeviceId() }, xff("1.1.1.1"));
      assert.equal(third.status, 200);
      assert.equal(third.body.code, 7);
      assert.equal(third.body.message, "请求来源异常，请稍后再试或联系客服");

      // 换 IP 不受影响
      const other = await post(base, "trial", { device_id: randomDeviceId() }, xff("2.2.2.2"));
      assert.equal(other.body.code, 0);

      // 已领取过的设备优先返回 code 5，且不消耗配额
      const retry = await post(base, "trial", { device_id: firstDevice }, xff("1.1.1.1"));
      assert.equal(retry.body.code, 5);

      const db = readDb(dbFile);
      assert.equal(db.trial_ips["1.1.1.1"].length, 2);
      assert.equal(db.trial_ips["2.2.2.2"].length, 1);
    },
    { trialIpPerDay: 2, trustProxy: true },
  ));

test("异常标记：同设备 24h 内 >3 个不同 IP 标记 flagged 并告警，unflag-device 可清除", async () => {
  const warnings = [];
  const logger = {
    log() {},
    warn: (...args) => warnings.push(args.join(" ")),
    error() {},
  };
  const app = await makeApp({ trustProxy: true, logger });
  const env = { ...process.env, HINT_DB: app.dbFile, HINT_PRIVATE_KEY_FILE: app.keyFile };
  try {
    const [code] = adminGen(app.dbFile, { days: 5, count: 1 });
    const deviceId = randomDeviceId();
    const act = await post(
      app.base,
      "activate_by_code",
      { code, device_id: deviceId },
      { "x-forwarded-for": "10.0.0.1" },
    );
    assert.equal(act.body.code, 0);
    let device = readDb(app.dbFile).devices[deviceId];
    assert.equal(device.last_ip, "10.0.0.1");
    assert.equal(new Set(device.ip_events.map((event) => event.ip)).size, 1);
    assert.ok(!device.flagged);

    // 累计 3 个不同 IP：不标记
    for (const ip of ["10.0.0.2", "10.0.0.3"]) {
      const res = await post(
        app.base,
        "verify",
        { device_id: deviceId, credential: act.body.credential },
        { "x-forwarded-for": ip },
      );
      assert.equal(res.body.valid, true);
    }
    device = readDb(app.dbFile).devices[deviceId];
    assert.equal(new Set(device.ip_events.map((event) => event.ip)).size, 3);
    assert.ok(!device.flagged);
    assert.equal(warnings.length, 0);

    // 第 4 个不同 IP：>3 → flagged + WARN 日志
    await post(
      app.base,
      "verify",
      { device_id: deviceId, credential: act.body.credential },
      { "x-forwarded-for": "10.0.0.4" },
    );
    device = readDb(app.dbFile).devices[deviceId];
    assert.equal(device.flagged, true);
    assert.equal(device.last_ip, "10.0.0.4");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /flagged/);
    assert.ok(warnings[0].includes(deviceId));

    // 只标记不封禁：verify 仍有效
    const stillValid = await post(
      app.base,
      "verify",
      { device_id: deviceId, credential: act.body.credential },
      { "x-forwarded-for": "10.0.0.4" },
    );
    assert.equal(stillValid.body.valid, true);

    // admin list-devices 展示 last_ip/flagged；unflag-device 清除标记与 IP 窗口
    const listed = JSON.parse(runAdmin(env, "list-devices", "--json").stdout)[0];
    assert.equal(listed.flagged, true);
    assert.equal(listed.last_ip, "10.0.0.4");
    const unflag = runAdmin(env, "unflag-device", deviceId);
    assert.equal(unflag.status, 0, unflag.stderr);
    device = readDb(app.dbFile).devices[deviceId];
    assert.equal(device.flagged, false);
    assert.deepEqual(device.ip_events, []);

    // 同 IP 再请求不会立刻重新标记
    await post(
      app.base,
      "verify",
      { device_id: deviceId, credential: act.body.credential },
      { "x-forwarded-for": "10.0.0.4" },
    );
    assert.equal(readDb(app.dbFile).devices[deviceId].flagged, false);
  } finally {
    await app.close();
  }
});

test("verify 权威化：凭证 expiry 已过但设备记录有效 → 仍有效并按设备记录重签", () =>
  withApp(async ({ base, dbFile, keys }) => {
    const [code] = adminGen(dbFile, { days: 30, count: 1 });
    const deviceId = randomDeviceId();
    const act = await post(base, "activate_by_code", { code, device_id: deviceId });
    assert.equal(act.body.code, 0);

    const t = nowSeconds();
    // 合法签名但 expiry 早已过期的旧凭证：服务端不拿它放行/拦截，只看设备记录
    const stale = buildCredential(
      { deviceId, expiry: t - 100, source: "activation_code", issuedAt: t - 1000 },
      keys.privateKey,
    );
    assert.equal(verifyCredentialSig(stale, keys.publicKey), true);
    const res = await post(base, "verify", { device_id: deviceId, credential: stale });
    assert.equal(res.body.code, 0);
    assert.equal(res.body.valid, true);
    assert.equal(res.body.expire_at, act.body.expire_at);
    assert.ok(res.body.credential.expiry > t);

    // 反向：凭证 expiry 很远但设备记录已过期 → expired（设备记录是唯一权威）
    patchDevice(dbFile, deviceId, { expire_at: t - 10 });
    const expired = await post(base, "verify", { device_id: deviceId, credential: res.body.credential });
    assert.equal(expired.body.valid, false);
    assert.equal(expired.body.reason, "expired");
  }));

test("限流：超配额返回 HTTP 429 + code 6，health 不受限", () =>
  withApp(
    async ({ base }) => {
      const first = await post(base, "trial", { device_id: randomDeviceId() });
      const second = await post(base, "trial", { device_id: randomDeviceId() });
      assert.equal(first.body.code, 0);
      assert.equal(second.body.code, 0);
      const third = await post(base, "trial", { device_id: randomDeviceId() });
      assert.equal(third.status, 429);
      assert.equal(third.body.code, 6);
      assert.equal(third.body.message, "请求过于频繁");
      const health = await fetch(`${base}/hint/api/health`);
      assert.equal(health.status, 200);
    },
    { ratePerMin: 2, rateBurst: 2 },
  ));

/* ------------------------------------------------------------------ */
/* 管理 CLI                                                            */
/* ------------------------------------------------------------------ */

test("admin init：生成密钥、拒绝覆盖、--force 轮换，私钥不出现在输出", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hint-act-cli-"));
  try {
    const keyFile = path.join(dir, "keys", "activation-key.json");
    const dbFile = path.join(dir, "db.json");
    const env = { ...process.env, HINT_DB: dbFile, HINT_PRIVATE_KEY_FILE: keyFile };

    const first = runAdmin(env, "init");
    assert.equal(first.status, 0, first.stderr);
    const record1 = JSON.parse(fs.readFileSync(keyFile, "utf8"));
    assert.equal(Buffer.from(record1.publicKeyB64, "base64").length, 32);
    assert.ok(first.stdout.includes(record1.publicKeyB64));
    assert.ok(!first.stdout.includes(record1.privateKeyPkcs8B64));

    const second = runAdmin(env, "init");
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /已存在/);
    const record2 = JSON.parse(fs.readFileSync(keyFile, "utf8"));
    assert.equal(record2.publicKeyB64, record1.publicKeyB64);

    const forced = runAdmin(env, "init", "--force");
    assert.equal(forced.status, 0, forced.stderr);
    const record3 = JSON.parse(fs.readFileSync(keyFile, "utf8"));
    assert.notEqual(record3.publicKeyB64, record1.publicKeyB64);

    const pub = runAdmin(env, "public-key");
    assert.equal(pub.status, 0, pub.stderr);
    assert.equal(pub.stdout.trim(), record3.publicKeyB64);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("admin gen/list-codes/revoke-code：明文输出、JSON 列表、撤销生效", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hint-act-cli-"));
  try {
    const keyFile = path.join(dir, "keys", "activation-key.json");
    const dbFile = path.join(dir, "db.json");
    const env = { ...process.env, HINT_DB: dbFile, HINT_PRIVATE_KEY_FILE: keyFile };
    assert.equal(runAdmin(env, "init").status, 0);

    const gen = runAdmin(env, "gen", "--days", "7", "--count", "3", "--note", "cli");
    assert.equal(gen.status, 0, gen.stderr);
    const codes = gen.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^HINT-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(line));
    assert.equal(codes.length, 3);
    assert.equal(new Set(codes).size, 3);

    const list = runAdmin(env, "list-codes", "--json");
    assert.equal(list.status, 0, list.stderr);
    const entries = JSON.parse(list.stdout);
    assert.equal(entries.length, 3);
    assert.ok(entries.every((entry) => entry.days === 7 && entry.note === "cli" && entry.used_at === null));

    const revoke = runAdmin(env, "revoke-code", codes[0]);
    assert.equal(revoke.status, 0, revoke.stderr);
    const revokedEntry = JSON.parse(runAdmin(env, "list-codes", "--json").stdout).find(
      (entry) => entry.code === codes[0],
    );
    assert.equal(revokedEntry.revoked, true);

    assert.notEqual(runAdmin(env, "gen", "--days", "0", "--count", "1").status, 0);
    assert.notEqual(runAdmin(env, "gen", "--days", "7", "--count", "1001").status, 0);
    assert.notEqual(runAdmin(env, "revoke-code", "HINT-0000-0000-0000").status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("admin list-devices/revoke-device/extend-device 与运行中服务互通", async () => {
  const app = await makeApp();
  const env = { ...process.env, HINT_DB: app.dbFile, HINT_PRIVATE_KEY_FILE: app.keyFile };
  try {
    const deviceId = randomDeviceId();
    const [code] = adminGen(app.dbFile, { days: 10, count: 1 });
    const act = await post(app.base, "activate_by_code", {
      code,
      device_id: deviceId,
      device_name: "CLI-PC",
      client_version: "1.0.0",
    });
    assert.equal(act.body.code, 0);

    const devices = JSON.parse(runAdmin(env, "list-devices", "--json").stdout);
    assert.equal(devices.length, 1);
    assert.equal(devices[0].device_id, deviceId);
    assert.equal(devices[0].device_name, "CLI-PC");

    const revoke = runAdmin(env, "revoke-device", deviceId);
    assert.equal(revoke.status, 0, revoke.stderr);
    const afterRevoke = await post(app.base, "verify", {
      device_id: deviceId,
      credential: act.body.credential,
    });
    assert.equal(afterRevoke.body.reason, "revoked");

    const oldExpire = JSON.parse(runAdmin(env, "list-devices", "--json").stdout)[0].expire_at;
    const extend = runAdmin(env, "extend-device", deviceId, "--days", "5");
    assert.equal(extend.status, 0, extend.stderr);
    const extended = JSON.parse(runAdmin(env, "list-devices", "--json").stdout)[0];
    assert.equal(extended.revoked, false);
    assert.equal(extended.expire_at, oldExpire + 5 * DAY_SECONDS);
    const afterExtend = await post(app.base, "verify", {
      device_id: deviceId,
      credential: act.body.credential,
    });
    assert.equal(afterExtend.body.valid, true);
  } finally {
    await app.close();
  }
});
