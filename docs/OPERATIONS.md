# totoro-panel 运维手册

面向部署与日常运维的完整说明。目录：

1. [部署形态](#1-部署形态)
2. 部署手册
   - [A. 内网机器 Docker 部署（推荐）](#a-内网机器-docker-部署推荐)
   - [B. 裸机直跑（无 Docker 环境）](#b-裸机直跑无-docker-环境)
   - [C. vultr 服务器侧](#c-vultr-服务器侧)
3. [备份与恢复](#2-备份与恢复)
4. [常见故障排查](#3-常见故障排查)
5. [密钥与凭证管理](#4-密钥与凭证管理)
6. [安全检查单](#5-安全检查单)

---

## 1. 部署形态

整套系统分两侧：

| 侧 | 组件 | 部署位置 | 说明 |
|---|---|---|---|
| 管控面 | **totoro-panel**（本仓库） | 内网机器，Docker 单容器 | Web 界面 + API + SQLite，经 SSH 管理代理服务器 |
| 数据面 | sing-box | 各代理服务器（如 vultr）systemd 直跑 | 由面板远程安装/下发配置/重启 |

面板默认只绑定 `127.0.0.1:5800`（loopback），在内网机器上通过本机浏览器访问
`http://127.0.0.1:5800`。如需从其它设备访问，见文末「Tailscale 外网访问」。

## A. 内网机器 Docker 部署（推荐）

### 前置条件

- 机器已安装 Docker（Engine 24+ 或 Docker Desktop）
- 仓库已克隆，且本机 `~/.ssh` 中已配好到代理服务器的免密 SSH（如 `vultr` 别名）

### 首次部署

```bash
cd totoro-panel

# 1. 准备环境变量（deploy/.env 与 deploy/docker-compose.yml 同目录）
cp .env.example deploy/.env
# 编辑 deploy/.env，至少设置：
#   TOTORO_MASTER_KEY=<openssl rand -base64 32 生成>
#   TOTORO_ADMIN_PASSWORD=<首启管理员密码，可选但无头部署建议设置>

# 2. 构建并启动（首次构建约 1-2 分钟）
docker compose -f deploy/docker-compose.yml up -d --build

# 3. 验证
curl http://127.0.0.1:5800/api/auth/status   # => {"needsSetup":...,"authenticated":false}
docker compose -f deploy/docker-compose.yml logs -f panel
```

浏览器打开 `http://127.0.0.1:5800`，用 `admin` + 你设置的管理员密码登录
（若未设 `TOTORO_ADMIN_PASSWORD`，随机密码只打印一次在容器日志里，用
`docker logs totoro-panel` 查看）。

### 管理远端 SSH 服务器（关键步骤）

面板通过 SSH 连接代理服务器。容器内需要能读到你的 SSH 配置与密钥，取消
compose 文件中的挂载注释：

```yaml
    volumes:
      - panel-data:/app/data
      - ${HOME}/.ssh:/root/.ssh:ro     # 取消这一行注释
```

然后 `docker compose -f deploy/docker-compose.yml up -d` 重建容器。服务器页
添加服务器时主机填 SSH 别名（如 `vultr`），「SSH 连接测试」成功即可。

> 注意：如果私钥有口令保护，容器内无法交互输入，请使用无口令的专用密钥，
> 或改用 `ssh-agent` 转发方案（进阶）。

### 重启后一键恢复

数据库与全部状态都在 named volume `panel-data`（容器内 `/app/data`）中：

```bash
docker compose -f deploy/docker-compose.yml up -d   # 已在运行则幂等
```

机器重启后（Docker 服务自启 + `restart: unless-stopped`）面板会自动拉起，
节点/用户/服务器/订阅等全部数据无损。**唯一不能丢的是 `TOTORO_MASTER_KEY`**
——它只存在于 `deploy/.env`，换机器迁移时必须带上（见第 4 节）。

### 升级版本

```bash
git pull
docker compose -f deploy/docker-compose.yml up -d --build
```

### 备选形态（Dockerfile.v1）

`deploy/Dockerfile.v1` 是 Bun 运行时镜像形态（源码进容器、bun 直接跑），
功能等价但镜像更大、启动稍慢，仅在编译形态在目标平台出问题时作为回退：

```bash
docker compose -f deploy/docker-compose.v1.yml up -d --build
```

## B. 裸机直跑（无 Docker 环境）

需要 Bun ≥ 1.2。仓库内提供一键编译脚本，产物是单个可执行文件（前端已内嵌）：

```bash
bun install
bun scripts/precompile.ts        # => dist/totoro-panel（Windows 为 .exe）
```

版本号：编译时会自动把当前 git 短 SHA 烘进二进制，`GET /api/version`
返回 `0.4.0+<sha>`（发布镜像则烘入完整 SHA，与镜像 tag 一致；非 git
目录则只显示 `0.4.0`）。

运行：

```bash
# Linux / macOS
TOTORO_MASTER_KEY=$(openssl rand -base64 32) \
TOTORO_ADMIN_PASSWORD=change-me-123 \
./dist/totoro-panel
# Windows PowerShell
#   $env:TOTORO_MASTER_KEY="..."; $env:TOTORO_ADMIN_PASSWORD="..."; .\dist\totoro-panel.exe
```

数据目录默认 `./data`（可用 `TOTORO_DATA_DIR` 改）。可以注册为 systemd 服务
（`ExecStart=/opt/totoro-panel/dist/totoro-panel`，`Environment=` 行写入密钥，
`WorkingDirectory=/opt/totoro-panel`）实现开机自启。

## C. vultr 服务器侧

代理服务器侧不需要部署面板，只由面板经 SSH 管理。标准初始化流程（面板内操作）：

1. 「服务器」页添加 `vultr`（类型 SSH，主机 `vultr` 或 IP），SSH 连接测试通过
2. 服务器详情页点「一键安装」——幂等脚本自动完成：
   - 下载 sing-box 官方 release（当前 v1.14.9）到 `/usr/local/bin/sing-box`
   - 写入 systemd unit（`sing-box.service`，自动重启 + 开机自启）
   - 创建 `/etc/sing-box/` 配置目录
3. 「节点」页创建入站（VLESS+Reality / Hysteria2），点「应用配置」——
   渲染 → 远端 `sing-box check` 校验 → 原子写入 `/etc/sing-box/config.json`
   → `systemctl restart sing-box` → 健康检查
4. 面板按节点端口自动放行防火墙（ufw / iptables）

服务器侧手工检查（应急时）：

```bash
ssh vultr systemctl status sing-box     # 服务状态
ssh vultr sing-box version              # 版本
ssh vultr cat /etc/sing-box/config.json # 当前生效配置
ssh vultr ss -tlnp                      # 端口监听（Clash API 只应监听 127.0.0.1）
```

> 面板不可用时不影响代理本身：sing-box 是 systemd 服务，配置在服务器本地，
> 面板只是「管控面」。

---

## 2. 备份与恢复

面板有两套互补的备份机制：

| 机制 | 内容 | 触发 | 恢复方式 |
|---|---|---|---|
| **SQLite 快照** | 全部数据库（含加密凭证密文） | 面板内置定时（默认 6h）+ 手动按钮 | 覆盖 `panel.db` 后重启 |
| **JSON 导出** | 服务器/入站/用户/凭证（**明文凭证**） | 手动导出按钮 | 面板内导入（merge/replace） |

### 定时快照（自动）

- 位置：`<数据目录>/backups/panel-<时间戳>.db`（Docker 内为 `/app/data/backups/`，即 volume `panel-data`）
- 频率：`TOTORO_BACKUP_INTERVAL_MS`（默认 6 小时；设为 0 关闭）
- 保留：`TOTORO_BACKUP_KEEP` 份（默认 14，超出自动删除最旧）
- 采用 SQLite `VACUUM INTO`，在线一致性快照，不影响运行中的面板
- 「设置」页可查看最近一次备份状态；API：`GET/POST /api/backup/db[/run|/:file]`

### 手动操作

- 「备份」页 →「导出备份」下载 JSON（含明文凭证，注意保管）
- 「设置 → 数据库备份」→「立即备份」生成 SQLite 快照，可下载或删除

### 恢复演练（已验证）

1. 面板运行中点「立即备份」生成快照（验证：快照文件可下载，体积合理）
2. 停止面板，用快照覆盖数据目录中的 `panel.db`，删除 `panel.db-wal` /
   `panel.db-shm`（如存在）
3. 重启面板 → 登录 → 检查节点/用户/订阅完整
   （本次交付前已在编译产物上完整演练：新增入站+用户 → 快照 → 恢复 → 数据完整可登录）

### 灾难恢复优先级

1. 有 SQLite 快照 → 直接恢复（最完整，含审计/统计/设备台账）
2. 只有 JSON 导出 → 全新库导入（merge 模式），再「应用配置」下发
3. 都没有 → 重建节点/用户（凭证在客户端订阅里仍可用；Reality 密钥对会重新生成，
   客户端需重新订阅）

## 3. 常见故障排查

### 面板本身

| 现象 | 排查 |
|---|---|
| 容器起不来，日志报 `TOTORO_MASTER_KEY is not set` | compose 的环境变量没注入；确认 `deploy/.env` 存在且含 `TOTORO_MASTER_KEY` |
| 登录后一直 401 / 会话过期 | 浏览器时间与服务器时间偏差过大；或换了 `TOTORO_MASTER_KEY`（会话 cookie 本身不依赖密钥，检查系统时间） |
| 忘记管理员密码 | 无找回机制（安全设计）。删库重建不可取时，直接用 SQLite 快照回退到「改密码前」的快照；或临时停面板、用 `bun` 脚本重置 `panel_users.password_hash`（argon2id） |
| 端口 5800 被占 | compose 中改映射，如 `"127.0.0.1:5801:5800"` |

### SSH 连接类

| 现象 | 排查 |
|---|---|
| SSH 连接测试失败 | 服务器页核对别名/host/端口/用户名；容器内 `docker exec -it totoro-panel ssh <别名> uname -a` 直接验证（需挂载 ~/.ssh） |
| `Timed out while waiting for handshake` | 网络抖动或对端 sshd 限速，先重试；持续失败检查本机到 22 端口连通性 |
| 隧道状态一直「重连中」 | 远端 Clash API 未监听（`ssh <srv> ss -tlnp | grep 9090`）；或 SSH 频繁断流（检查服务器负载） |

### 代理服务类（vultr 侧）

| 现象 | 排查 |
|---|---|
| 面板显示配置已应用但客户端连不上 | `ssh vultr systemctl status sing-box` 看服务是否 active；`ssh vultr ss -tlnp` 看端口监听；客户端侧核对分享链接是否与当前凭证一致 |
| 应用配置报 `sing-box check` 失败 | 面板会显示远端 stderr，配置**不会**生效（旧配置继续运行）；按报错修正后重试 |
| 应用配置报「远程部署失败」 | 看面板返回的步骤输出（upload/check/move/restart 哪一步失败）；`ssh vultr cat /etc/sing-box/config.json` 核对远端现状 |
| 客户端能连但无法出网 | vultr 出口被墙/带宽问题：`ssh vultr curl -sI https://www.google.com`；Reality 握手目标站不可达：换 `serverName` |
| 流量统计为 0 | 官方发行版 sing-box 不含 `v2ray_api`（`ssh vultr sing-box version` 的 Tags 里无 `with_v2ray_api`）时面板会自动省略该配置段（应用配置的返回警告里有提示），用户级统计不可用；需要统计则换自编译构建。自编译版则检查远端配置含 `experimental.v2ray_api` 且监听 127.0.0.1；统计采样经 SSH 隧道每 30s 拉取 |
| UFW 拦截新端口 | 面板应用配置时会自动 `ufw allow <端口>/tcp,udp`；放行：`ssh vultr ufw allow <端口>/tcp` |

### 数据类

| 现象 | 排查 |
|---|---|
| 用户被自动禁用 | 「用户」页看配额/到期状态；配额超限或到期会被配额引擎自动禁用并下发 |
| 订阅 404 | token 已重置/撤销；订阅管理页重新生成 |
| 日志页无实时流 | 服务器需在线（SSH 可达）且日志收集器已启动；检查服务器日志级别是否为 `error`（无 info 输出） |

## 4. 密钥与凭证管理

凭证分四层，各有明确归属：

| 凭证 | 存放 | 加密 | 泄露应对 |
|---|---|---|---|
| `TOTORO_MASTER_KEY` | `deploy/.env`（或部署环境变量） | 不入库不进镜像 | 更换后需用 JSON 导出重建库（SQLite 里的密文将无法解密）；**迁移服务器必带** |
| 面板管理员密码 | SQLite（argon2id 哈希） | 单向哈希 | 「设置」页修改 |
| 代理用户凭证（UUID/密码） | SQLite（AES-256-GCM 加密） | `TOTORO_MASTER_KEY` 派生密钥 | 面板重置用户凭证 → 应用配置 |
| SSH 私钥 | 仅本机 `~/.ssh`，不进面板库 | 系统权限保护 | 按常规 SSH 密钥轮换流程 |

原则：

- **任何密钥/密码不进 Git 仓库、不进 issue**；`.env` 已被 gitignore
- 首启随机管理员密码只打印一次；生产部署用 `TOTORO_ADMIN_PASSWORD` 显式设置
- 备份文件含明文凭证（JSON）或密文（SQLite 快照），下载后按敏感文件保管，
  不要长期留在公网可达位置
- 快照/导出/审计中敏感字段以 `***` 脱敏显示；点开明文会记录审计日志

## 5. 安全检查单

交付前逐项核过（2026-12-13）：

- [x] 凭证加密：代理用户凭证 AES-256-GCM（密钥源自 `TOTORO_MASTER_KEY`），管理员口令 argon2id
- [x] 会话安全：HttpOnly + SameSite=Strict cookie，服务端会话表（7 天 TTL），登录失败限速（5 次/分钟），登出即失效
- [x] 审计完整：登录/登出、节点/用户/服务器 CRUD、配置应用/回滚、SSH 安装/下发、备份导出/导入、订阅 token 管理全部落 `audit_logs`
- [x] 公网暴露面：**仅代理端口（443/tcp + 8443/udp）+ SSH 22**，已实测 UFW；面板只绑 `127.0.0.1:5800` 不暴露公网；sing-box Clash/V2Ray API 仅监听 127.0.0.1
- [x] 敏感配置脱敏：快照/导出/审计中密钥密码 `***` 显示，reveal 需登录且记审计
- [x] 配置安全网：所有下发先远端 `sing-box check`，失败不落盘不重启；配置快照可回滚
- [x] 订阅端点：token 为 24 字节随机值仅存哈希、速率限制、访问留痕
- [ ] （可选，待成员确认）Tailscale 组网后面板从外网可管；开启后面板仍建议只对 tailnet 暴露

## Tailscale 外网访问（可选，未启用）

成员确认后再实施，步骤（在内网机器）：

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
# 面板监听不变（127.0.0.1:5800），通过 tailscale serve 暴露到 tailnet：
sudo tailscale serve --bg 5800
```

之后在任何装了 Tailscale 的设备上用 `https://<机器名>.<tailnet>.ts.net` 访问面板，
流量走 WireGuard 加密，不向公网暴露端口。

### 反代后的订阅链接协议（HYPE-114）

面板本体始终是纯 HTTP；订阅链接的协议按以下优先级生成：

1. `TOTORO_PUBLIC_URL` 显式配置（协议保留原样）：
   `TOTORO_PUBLIC_URL=https://sub.example.com` → 签发/展示 `https://sub.example.com/sub/...`；
   不带协议头的值按 `http://` 处理（与旧版行为一致）。
2. 未配置时，取请求的 `X-Forwarded-Proto` 头：值为 `https`（nginx/caddy/
   `tailscale serve` 等终止 TLS 的反代会自动带上）→ 生成 `https://` 链接。
3. 都没有 → `http://<Host>`（旧行为）。

tailscale 场景示例：`sudo tailscale serve --bg 5800` 后无需任何配置，
面板经 `https://<机器名>...` 访问时签发的订阅链接自动是 https。
