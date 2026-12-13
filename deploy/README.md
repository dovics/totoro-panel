# Deploy

生产部署说明。完整运维文档（备份恢复、故障排查、密钥管理、安全检查单）见
[docs/OPERATIONS.md](../docs/OPERATIONS.md)。

## 本地运行（开发）

```bash
cp .env.example .env        # 填入 TOTORO_MASTER_KEY (openssl rand -base64 32)
bun install
bun run dev                 # panel :5800 + web vite :5173
```

首次启动会在控制台打印随机管理员密码（或用 `TOTORO_ADMIN_PASSWORD` 预设）。

## Docker（推荐，单二进制镜像）

镜像形态：构建阶段用 Bun 把前端产物内嵌进后端，`bun --compile` 成单个可执行文件；
运行时仅含该二进制（debian slim + tini），无 Node/Bun 运行时依赖。

```bash
cp .env.example deploy/.env   # 填 TOTORO_MASTER_KEY；无头部署建议加 TOTORO_ADMIN_PASSWORD
cd deploy
docker compose up -d --build
```

- 面板监听 `127.0.0.1:5800`（建议前面再放一层 nginx/caddy TLS；或用 Tailscale serve）
- SQLite 数据落盘于 named volume `panel-data`（容器内 `/app/data`），含定时快照目录 `/app/data/backups/`
- 管理远端 SSH 服务器需要密钥时，取消 compose 中 `/root/.ssh` 只读挂载的注释
- `TOTORO_MASTER_KEY` 必须设置（compose 里用 `${TOTORO_MASTER_KEY:?...}` 强制），来自 `deploy/.env`

> Windows/macOS 上构建 arm64 目标：在 build 时加 `--platform linux/arm64`。

## 单二进制直跑（无 Docker）

```bash
bun install
bun scripts/precompile.ts     # => dist/totoro-panel(.exe)，前端已内嵌
TOTORO_MASTER_KEY=$(openssl rand -base64 32) ./dist/totoro-panel
```

数据目录默认 `./data`，可用 `TOTORO_DATA_DIR` 改；面板端口 `TOTORO_PORT`（默认 5800）。

## 备选形态（Dockerfile.v1）

`Dockerfile.v1` + `docker-compose.v1.yml` 是 Bun 运行时镜像形态（源码进容器、
bun 直接跑 src），功能等价、体积更大，仅在编译产物在目标平台出问题时退使用：

```bash
docker compose -f docker-compose.v1.yml up -d --build
```

## 安全基线

- `TOTORO_MASTER_KEY` 通过 env 注入，绝不写入镜像或仓库；泄露即视为全部代理凭证泄露，需换钥重建
- 首启随机密码只打印一次；`TOTORO_ADMIN_PASSWORD` 仅用于无头部署预设
- 面板默认只绑定 loopback 出口（compose 中 `127.0.0.1:5800`），对外暴露请加 TLS 反代或 Tailscale
