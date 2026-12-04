# hint 激活服务（activation server）

零第三方依赖的 Node.js HTTP 服务 + 管理 CLI，为 hint 客户端签发 **Ed25519 离线可验证凭证**：

- 客户端内置公钥，本地即可验签、判断过期，无需每次联网；
- 服务端负责发码、试用、续期（叠加）、撤销，以及给重装设备恢复凭证；
- 单 JSON 文件存储（原子写 + 进程内串行化），便于备份与迁移。

```
server/activation/
├── server.mjs        HTTP 服务（默认 127.0.0.1:8788）
├── admin.mjs         管理 CLI（发码/撤销/延长/列表/初始化密钥）
├── lib.mjs           存储、签名、校验、限流、业务逻辑（CLI 与测试共用）
├── server.test.mjs   node:test 集成测试
├── .gitignore        keys/、activation-db.json、*.log 不入库
└── keys/             密钥目录（默认，绝不入库）
```

## 运行要求

- Node.js **>= 22**（仓库根 `engines` 要求 >= 22.12），无任何 npm 依赖。
- 测试：仓库根执行 `npm run test:server`（等价 `node --test "server/activation/**/*.test.mjs"`）。

## 快速开始

```bash
cd server/activation

node admin.mjs init                  # 1. 生成密钥对（已存在会拒绝覆盖，--force 才轮换）
node admin.mjs gen --days 30 --count 10 --note "首批"
                                     # 2. 批量发码（明文仅此一次输出，请立即保存）
node server.mjs                      # 3. 启动服务，默认 http://127.0.0.1:8788
```

启动日志会打印公钥，将其内置到客户端（见下文「公钥替换到客户端」）。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HINT_PORT` | `8788` | 监听端口 |
| `HINT_HOST` | `127.0.0.1` | 监听地址；只经 nginx 反代时保持回环地址 |
| `HINT_DB` | `server/activation/activation-db.json` | 数据库 JSON 文件路径 |
| `HINT_PRIVATE_KEY_FILE` | `server/activation/keys/activation-key.json` | 密钥文件路径（含私钥） |
| `HINT_RATE_PER_MIN` | `60` | 每 IP 每分钟请求数（令牌桶速率） |
| `HINT_RATE_BURST` | 同速率 | 令牌桶容量（瞬时突发上限） |
| `HINT_TRIAL_IP_PER_DAY` | `3` | 试用反滥用：同一来源 IP 滚动 24h 内最多成功领取试用次数 |
| `HINT_TRUST_PROXY` | 关闭 | `1/true/yes` 时信任 `X-Forwarded-For` / `X-Real-IP` 取客户端 IP |

> 默认路径锚定在 `server/activation/` 目录（从任意 cwd 启动都能找到既有密钥/数据库）；
> 显式设置 `HINT_DB` / `HINT_PRIVATE_KEY_FILE` 时，相对路径按**当前工作目录**解析，生产环境建议用绝对路径。

## 协议（客户端按此实现）

路径前缀 `/hint/api/`，除 `health` 外全部 `POST` JSON，响应 JSON 且 `Cache-Control: no-store`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/hint/api/health` | `{"code":0,"ok":true,"time":<unix秒>}`，不参与限流 |
| POST | `/hint/api/activate_by_code` | 激活码激活 |
| POST | `/hint/api/trial` | 每设备一次 3 天试用 |
| POST | `/hint/api/verify` | 验签 + 撤销/过期检查，有效时返回新签凭证 |
| POST | `/hint/api/device_status` | 设备当前状态；有效时返回新签凭证（重装恢复用） |

业务码：`0` 成功、`1` 激活码无效（含已撤销）、`2` 激活码已被使用、`3` 激活码已过期、
`5` 该设备已领取过试用、`6` 请求过于频繁（HTTP 429）、
`7` 请求被拒绝（HTTP 200 业务拒绝，message 区分：设备标识无效 / 试用配额用尽）。
扩展错误（客户端按可重试的服务端错误处理）：HTTP 400 参数非法（`code:4`）、HTTP 500 内部错误（`code:-1`）。

所有携带 `device_id` 的端点都校验格式 `^[0-9a-f]{32}$`（32 位**小写**十六进制），
不合法一律返回 `{"code":7,"message":"设备标识无效"}`。

```jsonc
// POST activate_by_code 请求
{"code":"HINT-XXXX-XXXX-XXXX","device_id":"<32位小写hex>","device_name":"<可选>","client_version":"<可选>"}
// 成功响应
{"code":0,"credential":{Credential},"expire_at":<unix秒>}

// POST trial 请求
{"device_id":"...","device_name":"...","client_version":"..."}
// 成功同 activate_by_code；设备已有记录（试用或激活过）返回 {"code":5,...}；
// 同一 IP 滚动 24h 内成功试用超过 HINT_TRIAL_IP_PER_DAY（默认 3）返回 {"code":7,"message":"请求来源异常，请稍后再试或联系客服"}

// POST verify 请求
{"device_id":"...","credential":{Credential}}
// 有效：{"code":0,"valid":true,"expire_at":...,"credential":<新签发Credential>}
// 无效：{"code":0,"valid":false,"reason":"revoked|expired|device_mismatch|signature_invalid","message":"<同 reason>"}
//      （reason 与 message 同值，兼容两版客户端契约）

// POST device_status 请求
{"device_id":"..."}
// 有效：{"code":0,"active":true,"status":"active|trial","credential":{...},"expire_at":...,"source":"activation_code|trial"}
// 无效：{"code":0,"active":false,"status":"expired|unactivated"}
// 过期时附带 expire_at/source；active/credential 与 status/source 两种形状同时输出，兼容两版客户端契约。

// Credential
{"v":1,"product":"hint","device_id":"<32hex>","expiry":<unix秒>,
 "source":"activation_code"|"trial","issued_at":<unix秒>,"sig":"<ed25519 detached base64>"}
```

签名载荷（UTF-8）：`hint|{device_id}|{expiry}|{source}|{issued_at}`，私钥 Ed25519 detached 签名
（Node `crypto.sign(null, payload, privateKey)`）。公钥为 raw 32 字节 base64。

### 业务语义

- 激活码格式 `HINT-XXXX-XXXX-XXXX`，字符集 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`（无 I/O/0/1）；
  接受小写、无横线、带首尾空白的输入，服务端规范化为大写带横线。
- `device_id` 必须是 32 位**小写**十六进制，否则 `code 7`（设备标识无效）。
- 激活码**一次性**：任何已使用码再次激活都返回 `code 2`（同一设备也不行）；重装恢复走 `device_status`。
- 时长叠加：激活时 `expiry = max(now, 该设备当前 expire_at) + days*86400`。
- 试用：每设备一次 3 天；设备已有任何记录（含试用/激活/过期/撤销）即返回 `code 5`。
  另按来源 IP 限额：同一 IP 滚动 24h 内最多成功领取 `HINT_TRIAL_IP_PER_DAY`（默认 3）次，
  超限返回 `code 7`（请求来源异常）。已试用设备重试返回 `code 5`，不消耗 IP 配额。
- `verify` 以**服务端设备记录**为唯一权威：签名仍必须验证，设备号必须匹配，但放行与否只看
  设备记录里的 `revoked` / `expire_at`——**不信任客户端凭证里的 `expiry`**（该字段仅供客户端展示）。
  凭证 `expiry` 已过但设备记录仍有效时，verify 依旧有效并按设备记录重签；反之凭证 `expiry`
  再远，设备记录过期即 `expired`。有效时总是返回新签凭证（客户端应持久化新凭证）。
  设备记录缺失视为 `revoked`。
- 异常检测：同一设备滚动 24h 内出现 **>3 个不同来源 IP** 时，设备记录标记 `flagged=true`
  并打 WARN 日志（只标记、不自动封禁，避免 NAT/移动网络误伤）。`admin list-devices` 可见
  `last_ip`/`flagged`；人工确认误报后用 `unflag-device` 清除标记并重置 IP 窗口。
  `verify` 的来源 IP 统计只针对**签名与设备匹配都通过**的请求，防止伪造 device_id 恶意刷标记。
- 管理操作 `extend-device` 与新的成功激活都会解除设备的撤销状态（即显式重新授权路径）。

## 管理 CLI

```bash
node admin.mjs init [--force]                                  # 生成密钥（拒绝覆盖，--force 轮换）
node admin.mjs public-key                                      # 输出公钥(base64)，供客户端内置
node admin.mjs gen --days N --count N [--note 文本] [--valid-days N]
                                                               # 发码；--valid-days 可选=码本身的有效期
node admin.mjs list-codes [--json]                             # 激活码列表（unused/used/revoked/expired）
node admin.mjs revoke-code <code>                              # 撤销未使用的码（已用码本就不能再激活）
node admin.mjs list-devices [--json]                           # 设备列表（含 last_ip / flagged）
node admin.mjs revoke-device <device_id>                       # 撤销设备授权
node admin.mjs unflag-device <device_id>                       # 清除异常标记与 IP 窗口（不改变撤销状态）
node admin.mjs extend-device <device_id> --days N              # 延长有效期（顺延，并解除撤销）
```

CLI 与服务共用同一 `HINT_DB`；服务每次请求都从磁盘读库，因此 CLI 的发码/撤销**即时生效**，无需重启。
CLI 与服务的读改写为跨进程「最后写入者胜」，文件原子写保证不会写坏；建议在低流量时段执行批量变更。

## systemd 单元示例

```ini
[Unit]
Description=hint activation service
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/hint/server/activation
ExecStart=/usr/bin/node server.mjs
Environment=HINT_PORT=8788
Environment=HINT_HOST=127.0.0.1
Environment=HINT_DB=/var/lib/hint/activation-db.json
Environment=HINT_PRIVATE_KEY_FILE=/etc/hint/activation-key.json
Environment=HINT_TRUST_PROXY=1
Restart=on-failure
User=hint
Group=hint
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/hint

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now hint-activation
journalctl -u hint-activation -f
```

## nginx 反向代理

客户端默认 base 为 `https://activate.lxseek.com/hint`，请求落到 `/hint/api/...`；
`proxy_pass` **不带 URI 部分**以保留 `/hint` 前缀：

```nginx
location /hint/ {
    proxy_pass http://127.0.0.1:8788;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_http_version 1.1;
}
```

- 反代场景设置 `HINT_TRUST_PROXY=1`，否则所有请求共享 `127.0.0.1` 一个令牌桶
  （仍然安全，但限流退化为全局限流）。
- 服务只监听 `127.0.0.1` 时，防火墙仅需放行 `443`（以及 `80` 用于跳转/证书）。
- **务必启用 HTTPS**：凭证虽为离线验签，但激活码与设备号经明文 HTTP 传输会被窃听。
- 可叠加 fail2ban / 云 WAF 对反复触发 `code 6` 的 IP 做封禁。

## 密钥生成与轮换

- `node admin.mjs init` 生成密钥对；密钥文件含私钥，写入权限 `0600`，已被 `server/activation/.gitignore` 忽略。
- **私钥绝不能**提交 git、打进客户端、写进 README/工单/聊天记录。
- 轮换：`node admin.mjs init --force` → 重启服务（服务仅在启动时加载密钥）。
  新公钥需随新版客户端发布：旧客户端内置的旧公钥无法验证新签名，旧凭证在新服务端也会因
  公钥不匹配而被拒绝——轮换等于让所有存量凭证失效，请规划好过渡版本与用户重激活方案，
  轮换前务必安全备份旧密钥文件。
- 建议私钥文件放 `/etc/hint/`（root 或专用用户可读），数据库放 `/var/lib/hint/`。

## 数据库与备份

- 数据库为单个 JSON 文件（`HINT_DB`），结构 `{version, codes:{}, devices:{}, trial_ips:{}}`：
  - `codes`：激活码（含 used/revoked/有效期）；
  - `devices`：设备记录（`expire_at`、`revoked`、`source`、`last_ip`、`ip_events`、`flagged` 等）；
  - `trial_ips`：试用反滥用窗口（IP → 最近 24h 成功试用时间戳）。
  每次写入走「临时文件 + fsync + rename」原子替换，进程崩溃不会留下半截文件。
- 备份（服务运行中执行也安全，rename 原子替换保证读到完整文件）：

```bash
cp /var/lib/hint/activation-db.json /var/backups/hint/activation-$(date +%F).json
# 或 cron: 0 3 * * * cp /var/lib/hint/activation-db.json /var/backups/hint/activation-$(date +\%F).json
```

- 数据库包含激活码使用记录、试用记录与撤销状态：丢失数据库 = 丢失撤销与试用防重能力，
  但已签发凭证仍可按签名离线有效至各自 `expiry`。请与密钥一起纳入备份。
- 迁移/恢复：停服务 → 覆盖 `HINT_DB` 文件 → 启服务。

## 公钥替换到客户端

1. `node admin.mjs public-key`（或 `init` 的输出、服务启动日志）取得 raw 32 字节 base64 公钥。
2. 将公钥作为常量内置到客户端（hint-core 激活模块），用于对 `Credential` 验签：
   - 载荷 `hint|{device_id}|{expiry}|{source}|{issued_at}`，Ed25519 detached 签名；
   - SPKI DER = 前缀 `302a300506032b6570032100` + raw 32 字节；
   - 校验 `product == "hint"`、`device_id` 等于本机、`expiry > now`。
3. 开发/E2E 可用客户端环境变量覆盖（如 `HINT_LICENSE_PUBKEY_B64`），生产包不得内置私钥或可覆盖开关。

## 安全说明

### 威胁模型

- **客户端不可信**：攻击者可以改客户端二进制、伪造请求、重放/篡改凭证、伪造 `device_id`。
- **网络不可信**：激活码与设备号在传输中可能被窃听，必须走 HTTPS。
- **服务端是唯一权威**：是否有效只由服务端数据库决定（`revoked` / `expire_at`），
  客户端本地校验（验签 + expiry）只是离线体验，不是放行依据。
- 主要防护目标：防批量薅试用、防凭证伪造/跨设备复制、防滥用激活接口；
  不追求阻止单机破解（离线软件无法彻底防），重点是把「免费无限使用」的成本抬高。

### 服务端权威与反滥用

- `verify` 始终校验签名与设备匹配，但**放行只看服务端设备记录的 `revoked`/`expire_at`**，
  不信任客户端凭证里的 `expiry`；有效时总是按设备记录重签凭证。
- `device_id` 全端点强制 32 位小写十六进制，非法返回 `code 7`（设备标识无效）。
- 试用按来源 IP 滚动 24h 限额（`HINT_TRIAL_IP_PER_DAY`，默认 3 次），超限 `code 7`（请求来源异常）；
  设备已试用优先 `code 5`，不消耗配额。
- 异常标记：同一设备 24h 内 >3 个不同来源 IP 时设备记录 `flagged=true` 并打 WARN 日志，
  只标记不自动封禁（避免 NAT/移动网络误伤）；`admin list-devices` 查看 `last_ip`/`flagged`，
  确认误报后 `unflag-device` 清除。
- 接口限流：按 IP 令牌桶（默认 60 req/min），超限 `HTTP 429 + {"code":6}`；`health` 不限流。

### 密钥保管

- Ed25519 私钥只存在服务端密钥文件（`0600`，`server/activation/.gitignore` 已忽略 keys/）。
  **私钥绝不能**提交 git、打进客户端、写进 README/工单/聊天记录；公钥才是给客户端内置的。
- 密钥轮换会使全部存量凭证失效（客户端内置的是旧公钥），轮换前备份旧密钥并规划过渡版本。
- 建议：私钥放 `/etc/hint/`（root/专用用户可读），数据库放 `/var/lib/hint/`；
  systemd 开启 `NoNewPrivileges`/`ProtectSystem`，服务只监听回环地址由 nginx 终止 TLS。

### 其它

- 日志对激活码脱敏（最多前 8 位），不打印凭证与私钥；不向客户端透传内部异常（统一 `code:-1`）。
- 所有响应 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；请求体上限 64 KB。
- 本服务无鉴权面（仅激活 API），管理操作只通过本机 CLI 执行；不要把服务直接暴露公网，
  管理 CLI 只在服务器本机运行。
- 反代场景务必设置 `HINT_TRUST_PROXY=1` 且仅信任自家 nginx 传入的 `X-Forwarded-For`，
  否则限流/试用配额/异常标记都会退化为按 `127.0.0.1` 统计；若服务直接暴露公网则不要开启该选项
  （否则客户端可伪造来源 IP）。

## 测试

```bash
npm run test:server        # 仓库根目录；等价 node --test "server/activation/**/*.test.mjs"
```

测试使用临时目录、临时密钥与随机端口，覆盖：health、激活与验签、码一次性、试用一次、
verify 有效/篡改/撤销/过期/权威化、device_status 恢复、双码叠加、撤销码/撤销设备、
限流、device_id 校验（code 7）、试用 IP 配额、异常 IP 标记与 unflag、CLI 全流程。
