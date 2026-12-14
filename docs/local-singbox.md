# 本地 sing-box 二进制

面板在本机运行 sing-box 的两个场景：

1. **apply 管线**：每次应用配置前跑 `sing-box check` 校验候选配置
2. **本机代理（mixed 端口）**：supervisor 直接 spawn `sing-box run` 作为子进程

## 二进制解析顺序（`panel/src/singbox/binary.ts`）

1. `TOTORO_SINGBOX_BIN` 环境变量（绝对路径）
2. `tools/sing-box/sing-box(.exe)` — 相对 cwd（panel/）、仓库根、仓库父目录依次查找

二进制不进仓库（`.gitignore` 排除 `tools/`），需自行放置。

## 本机开发（Windows/Linux/macOS）

从 [SagerNet/sing-box releases](https://github.com/SagerNet/sing-box/releases)
下载对应平台的 `sing-box-<ver>-<os>-<arch>.tar.gz` / `.zip`，解压出二进制放到
`tools/sing-box/`（或任意路径后设 `TOTORO_SINGBOX_BIN`）。

```bash
# 示例（Windows, PowerShell），版本与 remote-deploy.ts 的 SINGBOX_VERSION 一致
mkdir -p tools/sing-box
curl -fSL -o sb.zip "https://github.com/SagerNet/sing-box/releases/download/v1.14.9/sing-box-1.14.9-windows-amd64.zip"
unzip sb.zip && cp sing-box-*/sing-box.exe tools/sing-box/
```

跑集成测试（check/apply 用例需要真实二进制）：

```bash
bun run test:local   # 等价于 TOTORO_SINGBOX_BIN=../tools/sing-box/sing-box.exe bun test
```

不带 `TOTORO_SINGBOX_BIN` 且找不到 `tools/sing-box` 时，相关用例自动跳过，
其余测试仍可运行（CI 中则下载 Linux 版并指向 `/usr/local/bin/sing-box`）。

## Docker 部署

镜像自带 sing-box：`deploy/Dockerfile` 在构建期下载官方 release（固定版本 +
sha256 校验）到 `/usr/local/bin/sing-box`，并把 `TOTORO_SINGBOX_BIN` 指向它。
容器内无需额外配置。

从宿主机使用本机代理（mixed 端口）时注意：

- 容器内的 `127.0.0.1` 是容器自己，宿主机脚本连不到；在面板设置里把
  listenHost 改为 `0.0.0.0`
- 在 `deploy/docker-compose.yml` 发布端口（建议只绑宿主机 loopback）：
  `- "127.0.0.1:2080:2080"`
- 宿主机侧 `export http_proxy=http://127.0.0.1:2080 https_proxy=http://127.0.0.1:2080`

## 版本对齐

改 sing-box 版本时同步三处：

- `panel/src/singbox/remote-deploy.ts` 的 `SINGBOX_VERSION`（远端安装的默认版本）
- `deploy/Dockerfile` 的 `SINGBOX_VERSION` ARG 与 `SINGBOX_SHA256_*` 校验和
- `.github/workflows/ci.yml` / `ci-main.yml` 中 CI 下载的版本

## 构建 tag 与流量统计

官方发行版不含 `with_v2ray_api`（用户级流量统计需要）。本地/容器实例缺少该
tag 时，面板在应用配置时会自动省略 `experimental.v2ray_api` 段并给出警告；
需要本机实例的统计功能时，用该 tag 自编译并经 `TOTORO_SINGBOX_BIN` 指入。
