# 配置与环境变量

两套配置，改法不同：

- **环境变量**（`.env`）：容器启动时读入，改完要 `docker compose up -d` 重建才生效（`restart` 不会重读 env_file）。其中与设置页同名的那些项只作初始值，页面保存过就以配置文件为准。
- **运行时设置**（控制台「设置」TAB）：写数据卷内的 `gateway-config.json`，保存即生效，不用重建。

完整清单与逐行注释见 [`.env.example`](../.env.example)。下面只列常用项与容易踩的规则。

## 环境要求

| 项目 | 要求 |
|---|---|
| 服务器 | Linux（x86_64 / arm64）或 Windows / macOS + Docker Desktop。Windows 也可以直接跑 Node，不装 Docker |
| Docker | 容器部署需要 20.10+ 和 compose 插件（`docker compose version` 能跑）；裸机部署不需要 |
| Node.js | 仅裸机部署需要，20+ |
| 内存 / 磁盘 | 512MB 可用足够；镜像约 150~200MB（仅桥接层，不含官方 CLI） |
| 账号 | 部署者已在宿主机上用官方 CLI 完成登录 |

- **不使用 Docker**：Linux 可配置 [systemd 用户级服务](#裸机部署systemd)，Windows 可直接运行[原生 Node](#windows-原生-node)（启动脚本见 [README](../README.md#不用-docker)）
- **ARM 服务器**（鲲鹏、Ampere）：官方 CLI 提供 `aarch64` 版本，可直接使用

## 常用环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `API_KEYS` | — | 调用密钥，格式 `sk-xxx:展示名,sk-yyy:展示名2` |
| `ADMIN_PASSWORD` | 空 | 可选的管理口令；留空时管理权限随调用凭据授予（ADR-0012） |
| `HOST_PORT` / `PUBLISH_ADDR` | `8080` / `127.0.0.1` | 宿主侧端口发布；默认只绑回环 |
| `BIND` | 容器 `0.0.0.0`，裸机 `127.0.0.1` | 进程监听地址的**初始值**；设置页保存过 `bind_address` 后以配置文件为准 |
| `ALLOW_OPEN_BIND` | 未设置 | 允许非回环监听且完全没有调用凭据；仅限隔离内网，正常部署不要设 |
| `ALLOW_IPS` | 空 | 来源 IP 白名单，逗号分隔，支持 CIDR；空 = 不限制 |
| `RATE_LIMIT_PER_MIN` | compose 与裸机模板都写 `60`；完全没设时代码默认 `0`（不限） | 每个调用的每分钟请求上限，`0` = 不限 |
| `UPSTREAM` | `direct` | `direct` 直连 / `agent` 本地 CLI 实验模式 |
| `ROUTER_BASE_URL` | 官方地址 | 上游直连地址，自建反代时改 |
| `AIWORK_BILLING_BASE_URL` | 空（= 官方地址） | 只影响控制台「额度看板」的上游额度查询，不影响模型目录、设备授权与 Router Key 交换 |
| `UPSTREAM_ACCOUNTS` | 空 | 多账号只读挂载，格式 `id:路径:ro`；留空读 `AGENTIX_STATE_DIR` |
| `MODEL_ALIASES` | 空 | 逗号分隔的 别名=实际模型 列表，合法本地表优先，包括显式空表。见[管理模型别名](api-reference.md#管理模型别名) |
| `MODEL_CATALOG_TTL_MS` | `60000` | 上游模型目录与账单数据的缓存有效期（毫秒）；默认 60 秒，主要供测试加速「缓存过期」窗口，一般无需设置 |
| `FALLBACK_MODEL` | 空 | 接入配置首选模型的环境变量兜底（优先于 `ANTHROPIC_FALLBACK_MODEL`）；只影响 `/api/fallback`、`/status` 与接入配置默认选择，不参与请求解析；留空=自动 |
| `ANTHROPIC_FALLBACK_MODEL` | 空 | 接入配置首选模型的次选环境变量兜底（`FALLBACK_MODEL` 未设时生效），用途同上 |
| `PROMPT_CACHE_KEY_INJECT` | `1` | 直连模式注入账号隔离的前缀缓存键，设为 `0` 可关闭。见[前缀缓存](api-reference.md#前缀缓存) |
| `MAX_RESPONSE_HISTORY` | `500` | Compose 的内存历史条数上限，映射到 Node 环境变量 `HISTORY_MAX_ENTRIES` |
| `RESPONSE_HISTORY_TTL_SECONDS` | `3600` | Compose 的历史有效期（秒），映射到 Node 环境变量 `HISTORY_TTL_SEC` |
| `MAX_ACCOUNT_ATTEMPTS` | `3` | 单请求最多尝试几个不同账号（含首次） |
| `REQUEST_LOG_ARCHIVE` | `1` | 请求日志 JSONL 归档开关；`0` = 只留内存最近记录 |
| `REQUEST_LOG_RETENTION_DAYS` | `14` | 归档保留天数的初始值（设置页可改，保存即生效） |
| `REQUEST_LOG_MAX_MB` | `200` | 归档总容量上限的初始值（设置页可改） |
| `STATE_PATH` | `/data/usage-state.json` | 本机累计计数器，可被「重置本机统计」清零 |
| `USAGE_BUCKETS_PATH` | 与 `STATE_PATH` 同目录的 `usage-buckets.json` | 用量账本；清空统计不清它（ADR-0017） |
| `TRUST_PROXY` | `0` | 反代后面设为 `1`，按 `X-Forwarded-For` 记录真实来源 |
| `CONTAINER_NAME` | `aiwork` | compose 的容器名（Caddy 容器为 `<CONTAINER_NAME>-caddy`）；同机跑多个实例时改掉，否则会撞名。compose 会把同一个值注入 `aiwork` 与 `updater` 服务，网关与执行器据此派生本实例的受管镜像实例标识（决定更新/回退镜像标签与回退可用性），多实例部署必须保持两边一致；`docker compose exec aiwork` 仍按服务名寻址 |
| `AGENTIX_HOST_STATE_DIR` | `~/.local/share/agentix` | **宿主机**上官方 CLI 登录态目录，只读挂到容器 `/accounts/default`。Windows 上通常填 `C:/Users/你的用户名/.agentix`；`quickstart.sh` 与 `quickstart.ps1` 会按探测结果写入 `.env`。与裸机的 `AGENTIX_STATE_DIR` 不是同一个东西：后者是进程自己读的目录 |

## 监听地址与容器健康检查

- 容器内请保持监听主机为 `0.0.0.0`（镜像默认），对外暴露范围由宿主侧的 `PUBLISH_ADDR` 控制；裸机部署才用 `127.0.0.1` 只放行本机。
- **不要填具体网卡 IP**：Docker healthcheck 打的是容器内的 `127.0.0.1:$PORT/healthz`（见 `Dockerfile` 与 `docker-compose.yml`），回环不再监听时容器会被判 unhealthy。
- 想限制来源，改宿主侧的 `PUBLISH_ADDR`，不要动容器内的监听主机。
- 监听地址接受 **主机[:端口]**：主机是 IPv4 字面量或主机名（如 `127.0.0.1`、`0.0.0.0`、`localhost`），端口省略时用 `PORT`（默认 8080）。IPv6 字面量与 `0` 端口会被 400 拒绝（ADR-0018 及其修订）。
- 监听地址可在设置页热改：先绑新的（换端口时新旧监听并存，没有空窗），成功后才写配置；失败返回 409 并回退到旧地址，不会把网关改到起不来的状态。
- 容器部署里端口是**发布映射的一部分**：只改宿主端口就改 `.env` 的 `HOST_PORT`（`docker compose up -d` 重建即生效）；要连着改容器端口，把 `CONTAINER_PORT` 一起改，否则宿主机访问会断。

## 改端口（容器内外两个）

| 想改的 | 改哪里 | 生效方式 |
|---|---|---|
| 宿主机端口（浏览器地址里那个） | 设置页「容器外端口」旁的复制命令，或 `.env` 的 `HOST_PORT` | `docker compose up -d` 重建容器 |
| 容器内监听端口 | 设置页「容器内端口」，或 `.env` 的 `CONTAINER_PORT` | 设置页保存即重绑；env 需重建 |

设置页把三件事分开：`监听 IP`（只填 IP）、`容器内端口`（保存即换绑）、`容器外端口`（归 compose 管，页面给你一条命令，旁边就是复制按钮）。本机部署没有容器映射，外端口跟着内端口走。

两个端口一起改，用脚本一步到位：

```bash
./scripts/set-port.sh --host 18081                 # 只改宿主机端口
./scripts/set-port.sh --container 9000             # 只改容器内端口
./scripts/set-port.sh --host 18081 --container 9000
./scripts/set-port.sh --host 18081 --dry-run       # 只预览，不动文件
```

脚本会写 `.env`、清掉 `gateway-config.json` 里可能把容器端口钉死的 `bind_address` 端口部分，再 `docker compose up -d`，最后用新端口探活，失败时明确报出来。

> **为什么设置页改不了宿主机端口**：端口映射在容器创建时由 Docker 固定，容器里的进程既看不到也改不了自己的映射表。要让它能改，只能把 `docker.sock` 挂进容器，那等于把整台宿主机交给一个 Web 控制台，不做。所以「外面那个端口」只能在宿主机侧改一次。

## 运行时设置

设置页写入 `gateway-config.json`，保存时按白名单校验类型与范围，**越界整体拒绝**，未知键忽略但在响应里回报 `ignored`。

**账号调度**（保存后立即生效，已在途的请求不受影响；调度参数在下次调度/绑定时读取）

| 设置项 | 键 | 默认 | 生效方式 |
|---|---|---|---|
| 单账号最大在途并发 | `max_concurrency_per_account` | 10 | 立即生效 |
| 会话粘性路由 | `session_binding_enabled` | true | 立即生效 |
| 会话粘性 TTL | `session_binding_ttl_sec` | 3600 | 立即生效（下次绑定读取） |

**超时**（保存后立即生效，已在途的请求沿用旧值）

| 设置项 | 键 | 默认 | 生效方式 |
|---|---|---|---|
| 短请求超时 | `short_request_timeout_sec` | 120 | 立即生效 |
| 聊天首字节超时 | `first_byte_timeout_sec` | 120 | 立即生效 |
| 流空闲超时 | `stream_idle_timeout_sec` | 300 | 立即生效 |

**网络与日志**

| 设置项 | 键 | 默认 | 生效方式 |
|---|---|---|---|
| 监听 IP | `bind_address` | `127.0.0.1`（容器内初始值为 `0.0.0.0`） | **重绑生效**：先绑成功再落盘，失败返回 409 并回退旧地址 |
| 容器内端口 | `bind_address` 的端口部分 | `PORT`（默认 8080） | **重绑生效**，与 IP 一起保存；页面拆成独立输入框 |
| 容器外端口 | 不属于应用配置 | compose 的 `HOST_PORT` | 页面给命令 + 复制按钮，宿主机执行后重建容器 |
| 出站 User-Agent | `outbound_user_agent` | `aiwork-gateway/1.0` | 立即生效 |
| 请求日志保留天数 | `request_log_retention_days` | 14 | 立即生效（每次落盘/清理读取） |
| 请求日志容量上限 | `request_log_max_mb` | 200 | 立即生效（每次落盘/清理读取） |
| 记录来源 IP 与浏览器标识 | `request_log_capture_source` | true | 立即生效（只影响新记录） |

> 页面把监听拆成「监听 IP」「容器内端口」「容器外端口」三行；配置里前两者仍是同一个 `bind_address` 字段（`主机[:端口]`，API 与脚本照旧可用）。容器内不要填具体网卡 IP，改容器端口要把 compose 的 `CONTAINER_PORT` 与发布映射一起改（ADR-0018 的修订）。

### 软件更新

| 设置项 | 键 | 默认 | 生效方式 |
|---|---|---|---|
| 自动检查更新 | `update_check_enabled` | true | 立即生效（关闭只停自动检查、自动下载与提示，手动「立即检查」、手动下载与手动应用仍可用；手动下载只操作数据卷、不要求执行器在线，应用/回退仍要求执行器在线。已展示的新版本徽标是已知状态的记录，不主动推送） |

自动检查在启动稍后首次执行（延迟 5 秒）、之后每 6 小时一次，只对公开仓 `PrefixGoat/AiWork2API` 的正式版 Release（`vMAJOR.MINOR.PATCH`，忽略草稿、预发布与非法 tag）发匿名条件 GET（带 ETag），不携带任何本机信息或凭据；单次超时 15 秒、响应上限 1 MiB，更新说明按 16 KiB 截断保存。手动检查 30 秒内复用上次结果，避免连点触发 GitHub 匿名限流；检查失败只在更新区显示原因与时间，保留上次成功结果，不影响转发与用量。

环境变量覆盖（`.env` 或进程环境，仅作为初始值或用于测试/镜像场景）：

| 变量 | 默认 | 含义 |
|---|---|---|
| `UPDATE_CHECK_ENABLED` | `1` | `update_check_enabled` 的初始默认值；`1` / `true` 为开，其余为关。设置页保存过 `gateway-config.json` 后以配置为准 |
| `UPDATE_SOURCE_API_BASE` | `https://api.github.com` | 公开仓 Releases API 基地址（测试用本地模拟服务覆盖） |
| `UPDATE_SOURCE_DOWNLOAD_BASE` | `https://github.com` | 源码包下载基地址（测试用本地模拟服务覆盖） |
| `UPDATE_SOURCE_REPO` | `PrefixGoat/AiWork2API` | 更新源仓库（`owner/repo`），仅测试或镜像场景覆盖 |
| `GATEWAY_VERSION` | （空） | 覆盖网关上报的当前版本（`MAJOR.MINOR.PATCH`）；默认读取镜像内 `package.json`。仅影响状态展示与更新比较口径，不改变实际运行版本，一般无需设置 |
| `UPDATE_CHECK_INTERVAL_MS` | `21600000` | 自动检查周期（6 小时） |
| `UPDATE_CHECK_STARTUP_DELAY_MS` | `5000` | 启动后首次自动检查的延迟 |
| `UPDATE_CHECK_MIN_INTERVAL_MS` | `30000` | 手动检查节流窗口，窗口内直接复用上次结果 |
| `UPDATE_CHECK_TIMEOUT_MS` | `15000` | 单次检查请求超时 |
| `UPDATE_DOWNLOAD_TIMEOUT_MS` | `60000` | 源码包下载超时 |
| `UPDATE_DOWNLOAD_MAX_BYTES` | `20971520` | 源码包下载大小上限（20 MiB） |
| `UPDATE_ARCHIVE_MAX_UNPACKED_BYTES` | `67108864` | 源码包解压后大小上限（64 MiB） |
| `UPDATE_EXECUTOR_OFFLINE_MS` | `30000` | 心跳超过该时长未刷新视为执行器离线 |
| `UPDATE_APPLY_PENDING_TIMEOUT_MS` | `600000` | 应用/回退请求等待执行器接手的兜底超时（10 分钟） |

更新状态与暂存文件都在数据卷内：`update-state.json`（检查结果与已准备包元数据）、`updates/`（只保留最新一份已校验源码包）、`update-request.json`（应用/回退请求）、`update-executor.json`（执行器心跳与操作状态）。缺失或损坏时按「尚未检查」降级，不阻塞启动；备份或迁移数据卷时随卷复制即可。

### 应用更新（可选更新执行器）

源码包准备完成后，Docker Compose 部署可以启用可选的 `updater` 服务，在控制台二次确认后由它重新校验官方源码包、构建版本镜像并替换网关容器（失败不伪报成功，基础失败会恢复旧容器）：

```bash
docker compose --profile updater up -d --build
```

- 不启用 `updater` 时，默认只启动 `aiwork` 单服务，行为与之前一致；启用后才额外启动 `updater` 容器（名称 `<CONTAINER_NAME>-updater`，随 `CONTAINER_NAME` 变化）。
- `updater` 复用同一个 `aiwork-gateway:latest` 镜像，以 `updater` 命令启动独立执行器进程；只挂载 `gateway-data:/data` 与 `/var/run/docker.sock`，不发布任何端口、不监听网络。`docker-compose.yml` 对该服务显式设置 `healthcheck: disable: true`：镜像内置的 `/healthz` 探活只适用于监听端口的网关，执行器不监听任何端口，禁用后真实 Compose 不会把它误判为 unhealthy。主网关 `aiwork` 服务不挂载 Docker socket，也不调用 git 或 docker CLI。
- 网关与执行器只通过数据卷文件通信：网关写 `update-request.json`，执行器写 `update-executor.json`（心跳 + 操作状态 + 当前/上一版本与本次更新说明），心跳默认每 10 秒刷新、超过 30 秒未刷新视为离线。
- 执行器不信任网关暂存的源码包：处理应用请求时自行按目标版本从公开仓获取 Release 元数据并下载官方源码包（仅 HTTPS，本地回环测试端点除外），校验包内 `package.json` 版本与构建必需文件后安全解包、构建带版本号的唯一镜像，再优雅停机、保留旧容器为备份、以原容器配置（环境变量、数据卷挂载、端口映射、网络、重启策略与标签）创建并启动同名新容器；通过健康检查并稳定运行 30 秒后才认定成功，失败自动回滚到旧容器。成功后保留上一版本镜像，可在控制台二次确认后「回退到 vX」；回退失败自动恢复回退前容器。
- 未启用执行器、心跳离线、systemd 或裸机非 Docker 部署时，更新区不会出现可用的「应用更新/回退」按钮，而是同时列出两种可复制的手动升级命令（未启用 `updater` 与已启用 `updater` 带 `--profile updater` 的版本），并说明当前部署未接入更新执行器。检查与「下载更新」不依赖执行器在线（只读写数据卷文件），离线时仍可手动下载准备；只有应用/回退接口返回明确 `409 executor_unavailable`。
- 执行器配置环境变量：

| 变量 | 默认 | 含义 |
|---|---|---|
| `CONTAINER_NAME` | `aiwork` | 要操作的网关容器名，须与 `aiwork` 服务的容器名一致（compose 会把同一个 `.env` 值注入网关与执行器，用于派生相同的受管镜像实例标识） |
| `GATEWAY_DATA_DIR` | `/data` | 共享数据卷挂载点（与网关一致） |
| `UPDATE_DOCKER_ENDPOINT` | `unix:///var/run/docker.sock` | Docker Engine 端点（未设时回退 `DOCKER_HOST`；测试可覆盖为本地 HTTP 端点） |
| `UPDATE_EXECUTOR_HEARTBEAT_MS` | `10000` | 心跳刷新周期 |
| `UPDATE_EXECUTOR_POLL_MS` | `1000` | 轮询请求文件的间隔 |
| `UPDATE_EXECUTOR_STOP_TIMEOUT_MS` | `15000` | 旧容器优雅停机等待上限 |
| `UPDATE_EXECUTOR_CREATE_TIMEOUT_MS` | `60000` | 创建新容器请求（Docker Engine `POST /containers/create`）超时；响应丢失/超时也会按目标容器名检测并清理已创建的新容器后回滚 |
| `UPDATE_EXECUTOR_STABLE_WINDOW_MS` | `30000` | 健康检查通过后的稳定观察窗口 |
| `UPDATE_EXECUTOR_HEALTH_POLL_MS` | `1000` | 健康检查轮询间隔 |
| `UPDATE_EXECUTOR_HEALTH_TIMEOUT_MS` | `60000` | 等待新容器通过健康检查的上限 |
| `UPDATE_EXECUTOR_BUILD_TIMEOUT_MS` | `900000` | 本地构建新镜像的超时（15 分钟） |
| `UPDATE_EXECUTOR_DOWNLOAD_TIMEOUT_MS` | `120000` | 执行器下载官方源码包的超时 |
| `UPDATE_EXECUTOR_CHECK_TIMEOUT_MS` | `15000` | 执行器查询 Release 元数据的超时 |
| `UPDATE_EXECUTOR_MAX_ARCHIVE_BYTES` | `20971520` | 执行器下载源码包大小上限（20 MiB） |
| `UPDATE_EXECUTOR_MAX_UNPACKED_BYTES` | `67108864` | 执行器解压后大小上限（64 MiB） |
| `UPDATE_EXECUTOR_LATE_IMAGE_CLEANUP_MS` | `max(300000, 构建超时+60000)` | 构建失败/中断后延迟打标镜像的补删宽限；超期且确认已删除或已过宽限才丢弃待清理标记 |
| `UPDATE_EXECUTOR_WORK_DIR` | （空，默认执行器私有临时目录） | 覆盖解包/构建上下文工作目录；默认在执行器私有 `os.tmpdir()` 下按数据目录+容器名隔离（不与网关共享数据卷），仅测试或特殊部署覆盖 |

执行器同样识别 `UPDATE_SOURCE_API_BASE`、`UPDATE_SOURCE_DOWNLOAD_BASE`、`UPDATE_SOURCE_REPO`，默认值与网关一致，仅用于测试或镜像场景。
- 镜像与回退安全：更新/回退镜像标签包含由 `CONTAINER_NAME` 派生的实例标识，历史受管镜像的清理只处理本实例受管标签；首次应用会把旧容器镜像按不可变镜像 ID 纳管为本实例受管标签，回退只接受记录的上一版本、校验镜像属于本实例受管镜像并按不可变 ID 创建容器（不把 `aiwork-gateway:latest` 等可变 tag 当依据）。
- 安全提示：`/var/run/docker.sock` 等价于宿主机 root 权限，只应挂给独立且不对外监听端口的 `updater` 服务；不要把它加到主网关 `aiwork` 服务上，也不要让 `updater` 暴露端口。

### 手动升级路径

控制台的一键「应用更新 / 回退」只适用于启用了 `updater` 的 Docker Compose 部署。其他形态沿用宿主机手工升级，控制台仍显示当前版本与手动升级命令：

| 部署形态 | 手动升级方式 |
|---|---|
| Docker Compose（默认单服务，未启用 `updater`） | 在项目目录执行 `docker compose build --no-cache --pull && docker compose up -d`（更新区列出的未启用 updater 命令） |
| Docker Compose（已启用 `updater`） | 手工升级时连同执行器一起重建：`docker compose --profile updater build --no-cache --pull && docker compose --profile updater up -d`（更新区列出的已启用 updater 命令，避免执行器仍是旧镜像） |
| Linux systemd 裸机 | 用新版本源码替换安装目录的 `src/`、根目录 `package.json`（以及有变化的 `scripts/`），保留 `data/` 与 `~/.config/aiwork-gateway.env`，然后 `systemctl --user restart aiwork-bridge`；`package.json` 必须在 `src/` 上一级供 `src/version.js` 读取版本，缺失会回落 `0.0.0`；控制台只显示当前版本与手动升级说明，不提供应用/回退按钮 |
| Windows 原生 Node | 用新版本源码替换仓库文件（含根目录 `package.json`），保留 `.env.windows` 与 `data-windows\`，重新运行 `powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1`；同样不提供应用/回退按钮 |

> 手工 `docker compose build` 会按宿主机项目目录的本地源码重建镜像，版本按本地 `package.json` 判定；控制台一键应用后的镜像来自公开 Release 源码包。两种方式都可以，但不要在更新进行中同时手工重建容器。
> 发布更新时须同步递增 `package.json` 版本号并创建同版本的 GitHub Release（tag 形如 `v1.3.0`）；只打 tag 不改版本号会让控制台把已发布版本误报为可更新或无法识别。

## 两种上游模式

`UPSTREAM` 切的是两套截然不同的后端，这是全项目最省钱的一个开关。

| | `direct`（默认） | `agent` |
|---|---|---|
| 后端 | 直连上游 Router | 本地 `aiworkcn chat` CLI |
| 单轮固定开销 | **25 tokens** | **19,200 tokens** |
| 工具调用 | 原生 `tool_calls` | 提示词协议模拟 |
| 图片输入 | 原生支持 | 下载落盘后传入 |
| 思考模式 | 有 `reasoning_content` | 无 |
| 前缀缓存 | 有（`prompt_cache_hit_tokens`） | 无 |
| 响应速度 | 快，无中间层 | 慢，有 agent 循环 |
| 技能（Excel/PPT/视频/代码执行/联网） | ❌ 无 | ✅ 有 |

**为什么差这么多**：`coder` 是个完整 agent，每轮都要把系统提示 + 内置工具 schema（约 16~19K）发给模型。你只想要一个 API 转发，用不上这个「大脑」。实测同一句「1+1=?」：

```
UPSTREAM=direct    prompt_tokens: 25
UPSTREAM=agent     prompt_tokens: 19,200
```

工具调用那次带 schema 是 294（含缓存命中），仍然差 60 倍以上。

> 上面这些数字来自早期的一次手工实测，仓库里没有可复现的脚本；上游改过系统提示后可能不再对得上，别把它当基准值。

> 顺带说明：关掉技能**省不了**。实测把 19 个技能全部禁用，仍然是 19,200——技能是按需加载的，不进 prompt。那 19K 是 agent 的系统提示和内置工具定义，没有开关。

### 运行模式严格隔离（ADR-0001）

- **直连模式（`UPSTREAM=direct`，默认）**：只转发模型请求，开销极低。上游报网络异常、超时、401 凭据失效或 5xx 时，网关返回标准错误，绝不自动切到智能体——那会把请求送进一个能执行本地命令的环境（ADR-0001）。
- **智能体模式（`UPSTREAM=agent`，实验）**：必须显式设置，并在独立部署实例里挂载宿主机官方 CLI 可执行文件与工作目录。它能通过 CLI 操作文件和执行命令，只在受信任的沙箱隔离环境中运行。

## 请求日志归档

默认按天写 `<DATA_DIR>/logs/requests-YYYY-MM-DD.jsonl`，保留天数与总容量由设置页控制；`REQUEST_LOG_ARCHIVE=0` 可整体关闭。

某批写失败不会整批丢：没写成功的行放回队首下一轮重试，队列实在放不下的部分计入 `archive.dropped`，日志页会标出来。日志页筛选栏右侧显示归档占用，`GET /api/logs` 的 `archive` 字段是同一份数据。

## 关停与备份

- **关停**：收到 `SIGTERM` / `SIGINT` 后先停掉所有监听（含设置页改地址重绑换下来的旧 server），给在途请求和归档队列各最多 2 秒收尾，然后退出；账本在退出前额外做一次同步落盘。
- **备份**：`.env` 之外，运行时配置（`gateway-config.json`）、用量账本（`usage-buckets.json`）、账号与请求日志归档都在数据卷里，迁移时整个卷一起复制。`docker compose down` 不会删卷。

## 裸机部署（systemd）

`bash scripts/start-systemd.sh` 会把下面这些事一次做完。想自己控制每一步，按这个顺序来。

```bash
# 1) 装官方 CLI 并登录
curl -fsSL https://aiwork-dl.dtagi.cn/releases/install-aiwork.sh | bash -s -- --yes --skip-tui
aiworkcn login

# 2) 装 Node 20+（各发行版不同）
#    Debian/Ubuntu: curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt install -y nodejs

# 3) 放代码（示例用用户目录，免 sudo）
PREFIX="$HOME/.local/share/aiwork-gateway"
mkdir -p "$PREFIX/data" "$PREFIX/src" "$PREFIX/scripts" ~/.config/systemd/user
cp -R src/. "$PREFIX/src/" && cp -R scripts/. "$PREFIX/scripts/"
cp package.json "$PREFIX/package.json"     # src/version.js 从 ../package.json 读取当前版本

# 4) 写配置
cp .env.example ~/.config/aiwork-gateway.env
chmod 600 ~/.config/aiwork-gateway.env     # 里面有调用密钥，别留成 644
vi ~/.config/aiwork-gateway.env
```

**配置里必须改这几处**：`.env.example` 是按容器写的，裸机照抄会去读 `/accounts/default` 和 `/data`，两处都不存在。

| 键 | 改成 |
|---|---|
| `AGENTIX_STATE_DIR` | 宿主机 CLI 状态目录的绝对路径，通常是 `~/.local/share/agentix`，Windows 上常见 `~/.agentix` |
| `GATEWAY_DATA_DIR` | `$PREFIX/data` |
| `STATE_PATH` | `$PREFIX/data/usage-state.json` |
| `DUMP_DIR` | `$PREFIX/data/gw-logs`（只有开抓包时才用到） |
| `API_KEYS` | 换成自己的 key，别留 `sk-change-me-please` |
| `BIND` / `PORT` | 不填就是 `127.0.0.1` / `8080`，只听本机 |

```bash
# 5) 装服务：把单元里的 /opt/aiwork-gateway 换成你的 $PREFIX
mkdir -p ~/.config/systemd/user
cp systemd/aiwork-bridge.service ~/.config/systemd/user/
vi ~/.config/systemd/user/aiwork-bridge.service   # 改 WorkingDirectory 与 ExecStart 两行
systemctl --user daemon-reload
systemctl --user enable --now aiwork-bridge
loginctl enable-linger "$USER"       # SSH 断开也保持运行

# 6) 验证
systemctl --user status aiwork-bridge
curl "http://127.0.0.1:${PORT:-8080}/healthz"
journalctl --user -u aiwork-bridge -f
```

> 别用 `sed -i "s|/opt/aiwork-gateway|$PREFIX|g"` 批量替换：路径里一旦有 `&` 或反斜杠，会被当成反向引用或转义。手工改这两行更稳。

`systemd/aiwork-bridge.service` 的 `EnvironmentFile` 指向 `%h/.config/aiwork-gateway.env`，所以环境变量改完要 `systemctl --user restart aiwork-bridge` 才生效。

裸机部署没有可选的 `updater` 服务，也没有 Docker socket：控制台的「软件更新」只显示当前版本、检查结果与手动升级说明，不会出现一键应用或回退按钮。更新区给的手动命令以 Docker Compose 为例，裸机请按上文「手动升级路径」替换源码并重启服务；`UPDATE_CHECK_ENABLED` 仍可控制是否自动检查公开仓新版本。

## Windows 原生 Node

Windows 上不需要 Docker 和 systemd，装好 Node 20+ 就能直接跑 `src/api-bridge.js`：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1
```

脚本会在仓库里生成两份本地文件，都不会进 git：

| 产物 | 用途 |
|---|---|
| `.env.windows` | 从 `.env.example` 复制，按本机情况改写后作为进程环境变量加载 |
| `data-windows/` | 用量账本、账号配置、调用凭据与日志 |

`.env.example` 是容器向的模板，裸机照抄会去读 `/accounts/default` 和 `/data`。脚本每次运行都会覆盖下面这些键，其余项沿用文件里已有的值（重复键会合并成一个）：

| 键 | 改成 |
|---|---|
| `AGENTIX_STATE_DIR` | 本机 CLI 状态目录，按 `AGENTIX_STATE_DIR` → `~\.agentix` → `%APPDATA%\Agentix` → `%LOCALAPPDATA%\AiWork` → `~\.local\share\agentix` 依次探测 |
| `GATEWAY_DATA_DIR` / `STATE_PATH` / `DUMP_DIR` | 都指向 `data-windows\` 下的路径 |
| `BIND` / `PORT` / `UPSTREAM` | `127.0.0.1` / 脚本的 `-Port`（默认 8080） / `direct` |
| `API_KEYS` | 仍是占位值时换成随机 key |

常用参数：

```powershell
# 8080 被占用时换端口
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1 -Port 18081

# 前台运行，日志直接打到终端，Ctrl+C 停止
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1 -Foreground

# 还没登录、打算用控制台的设备授权加账号
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1 -SkipLoginCheck
```

默认在后台启动，探活成功后打印控制台地址、Base URL、API Key 和 PID。停止执行 `Stop-Process -Id <打印的 PID>`；日志在 `data-windows\gateway.log` 与 `gateway.err.log`。后台进程不随 PowerShell 窗口关闭而退出，需要开机自启就用 Windows 任务计划程序建一个指向该脚本的任务。

两点与 Docker 部署不同：容器用的 `AGENTIX_HOST_STATE_DIR` 在这里没有意义，裸机直接读 `AGENTIX_STATE_DIR`；`data-windows\api-keys.json` 一旦存在，其中保存的调用凭据优先于 `.env.windows` 的 `API_KEYS`，脚本打印的 key 取自该文件。

PowerShell 5.1 的 `Start-Process` 遇到同一变量同时存在大小写两种写法（例如 `HTTP_PROXY` 与 `http_proxy`）会报错，脚本启动前会在当前进程里去掉重复的小写形式，不改系统环境变量。

Windows 原生 Node 部署同样没有更新执行器：控制台只显示当前版本、检查结果与手动升级说明（更新区显示的 Docker 命令仅作参考，裸机请按上文「手动升级路径」替换源码后重新运行 `scripts\start-windows.ps1`），不提供一键应用或回退。
