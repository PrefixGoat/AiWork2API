<p align="center">
  <img src="assets/brand/aiwork-icon-512.png" width="104" alt="AiWork2API">
</p>

<h1 align="center">AiWork2API</h1>

<p align="center">
  <b>把 AiWork 账号变成 OpenAI / Anthropic 兼容的 API</b><br>
  三种接入协议 · 多账号池 · 用量账本 · 自带管理控制台
</p>

<p align="center">
  <a href="https://github.com/PrefixGoat/AiWork2API/releases"><img alt="Release" src="https://img.shields.io/github/v/release/PrefixGoat/AiWork2API?style=flat-square&label=Release"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white&style=flat-square">
  <img alt="API" src="https://img.shields.io/badge/API-OpenAI%20%2F%20Anthropic-412991?style=flat-square">
  <img alt="Deploy" src="https://img.shields.io/badge/Deploy-Docker%20%2F%20Node-2496ED?logo=docker&logoColor=white&style=flat-square">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-green?style=flat-square">
</p>

<p align="center"><sub>非官方社区项目，与 AiWork／Agentix 及其厂商无隶属、代理或背书关系 · 仅限个人自托管</sub></p>

- **三协议归一**：原生支持 OpenAI Chat Completions、OpenAI Responses（含 WebSocket）与 Anthropic Messages，统一处理思考强度档位、上游前缀缓存与工具调用。
- **多账号池与防误配**：支持只读挂载账号与控制台设备授权动态账号同池轮询，内容交付前自动有限换号；未知模型严格 404，首选模型自动标注并拒绝账号池不支持项。
- **内置管理控制台**：开箱提供对话、账号池、用量账本与趋势、模型倍率、设置与日志六个标签页，不同调用凭据的会话与历史严格隔离。
- **默认回环与受控更新**：服务默认仅监听本机回环地址；支持可选独立更新执行器在二次确认后一键应用更新与失败自动回滚。

---

## 快速开始

前置条件：容器部署需 Docker 20.10+（含 Compose 插件），裸机部署需 Node 20+。完整环境要求见 [docs/configuration.md](docs/configuration.md#环境要求)。

### 账号接入方式（二选一）

| 方式 | 适用人群 | 做法 |
|---|---|---|
| **方式一：官方 CLI 只读挂载** | 宿主机已装或准备装官方 CLI | 先运行 `aiworkcn login`，部署脚本自动探测状态目录并以只读方式（`:ro`）挂载 |
| **方式二：控制台设备授权（零 CLI）** | 不想在宿主机安装官方 CLI | 启动脚本附加 `--skip-login-check`（PowerShell 用 `-SkipLoginCheck`），起服务后在控制台「账号池」扫码或输码添加动态上游账号 |

<details>
<summary><b>方式一前置：安装并登录 AiWork CLI（已登录或选方式二可跳过）</b></summary>

```bash
# Linux / macOS
curl -fsSL https://aiwork-dl.dtagi.cn/releases/install-aiwork.sh | bash -s -- --yes --skip-tui

# Windows（PowerShell）
irm https://aiwork-dl.dtagi.cn/releases/install-aiwork.ps1 | iex
```

```bash
aiworkcn login                  # 按提示在浏览器完成授权
aiworkcn auth status --json     # 确认已登录
```

凭据默认落在 `~/.local/share/agentix`（Linux / macOS）或 `~/.agentix`（Windows），一键脚本会自动探测。

</details>

### Docker 一键启动（推荐）

Linux / macOS：

```bash
git clone https://github.com/PrefixGoat/AiWork2API.git && cd AiWork2API
bash scripts/quickstart.sh                      # 方式一：自动探测官方 CLI 登录态
# bash scripts/quickstart.sh --skip-login-check # 方式二：跳过检测，稍后在控制台设备授权
```

Windows（PowerShell 5.1 不支持 `&&`，分两行执行）：

```powershell
git clone https://github.com/PrefixGoat/AiWork2API.git
cd AiWork2API
powershell -ExecutionPolicy Bypass -File scripts\quickstart.ps1
# 方式二（不装 CLI，起服务后在控制台设备授权）：
# powershell -ExecutionPolicy Bypass -File scripts\quickstart.ps1 -SkipLoginCheck
```

脚本会自动生成 `.env` 并替换占位密钥、配置只读挂载（若存在）、构建启动容器并探活，完成后输出控制台地址、Base URL 与随机生成的 API Key。

<details>
<summary><b>不用脚本：手工三步</b></summary>

**1. 准备配置**

```bash
cp .env.example .env
```

`AGENTIX_HOST_STATE_DIR` 留空时默认挂载 `~/.local/share/agentix`；Windows 或自定义路径请在 `.env` 中使用正斜杠填写（如 `C:/Users/你的用户名/.agentix`）。对外使用前请替换 `API_KEYS` 中的占位密钥（`openssl rand -hex 24`）。

**2. 启动服务**

```bash
docker compose up -d --build
```

**3. 最小验证**

```bash
curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer sk-change-me-please" \
  -H "Content-Type: application/json" \
  -d '{"model":"automodel","messages":[{"role":"user","content":"你好"}]}'
```

收到回复即验证通过，浏览器打开 `http://127.0.0.1:8080/` 可进入管理控制台。

</details>

### 不用 Docker（裸机部署）

- **Linux（systemd，无需 root）**：`bash scripts/start-systemd.sh`（默认装至 `~/.local/share/aiwork-gateway`，零 CLI 加 `--skip-login-check`，自定义路径用 `--prefix`）。
- **Windows（原生 Node 20+）**：`powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1`（自动生成已被 git 忽略的 `.env.windows` 与 `data-windows\` 并后台启动；支持 `-SkipLoginCheck`、`-Port 18081`、`-Foreground`）。

详细参数与手工配置步骤见 [docs/configuration.md（systemd）](docs/configuration.md#裸机部署systemd) 与 [Windows 原生 Node](docs/configuration.md#windows-原生-node)。

---

## 架构与客户端接入

### 工作原理

```mermaid
flowchart LR
  C["客户端<br/>Chat Completions · Responses/WS · Messages"] -->|HTTP / WS + Bearer Key| G["api-bridge.js<br/>鉴权 · 账号池调度 · 协议适配 · 用量账本"]
  G -->|统一上游协议| R["AiWork Router → 上游模型"]
  UI["管理控制台 (/)<br/>对话 · 账号池 · 用量 · 模型 · 设置 · 日志"] <--> G
  ACC["账号来源<br/>CLI 只读挂载 (:ro) / 设备授权动态账号"] --> G
  UPD["可选 updater 执行器<br/>仅挂 docker.sock · 不监听端口"] -.->|数据卷协同| G
```

默认运行在 `UPSTREAM=direct` 直连模式，单轮固定开销极低且禁止自动跨模式回落；实验性的 `agent` 模式需显式开启并在隔离环境运行，两者对比见 [docs/configuration.md#两种上游模式](docs/configuration.md#两种上游模式)。

### 客户端接入

网关遵循标准 OpenAI / Anthropic 协议，无需为特定客户端打补丁：

| 客户端 | 接入协议 | 详细说明 |
|---|---|---|
| Cline / Roo / Kilo / Continue / Cursor | Chat Completions | 填 Base URL + Key，开箱即用 |
| OpenWebUI / LibreChat / LobeChat / Dify / FastGPT / n8n | Chat Completions | 勾选「函数调用 / 工具」开关 |
| OpenAI 官方 SDK（Python / Node） | Chat Completions | 覆盖 `base_url` 即可 |
| **Codex CLI** | `/v1/responses`（含 WS） | [docs/clients/codex.md](docs/clients/codex.md) |
| **Claude Code / CC Switch** | `/v1/messages` | [docs/clients/claude-code.md](docs/clients/claude-code.md) |

基础接入参数：

- **Base URL**：`http://127.0.0.1:8080/v1`（Claude Code 填 `http://127.0.0.1:8080`，**不带 `/v1`**）
- **API Key**：`.env` 的 `API_KEYS` 或控制台签发的调用凭据（控制台每条凭据均支持一键复制 JSON / ENV / curl 接入配置）
- **模型名与首选模型**：`model` 填 `/v1/models` 中的真实模型 ID，或填 `automodel` 走自动路由。三套协议对未知模型统一返回 404，不静默替换；专有模型名（如 `claude-*`）可在[模型别名](docs/api-reference.md#管理模型别名)中映射。控制台「设置」页的首选模型仅用于接入配置默认展示，会按启用账号声明自动标注不支持项并拒绝保存不支持的模型。

### 管理控制台

浏览器访问 `http://127.0.0.1:8080/`，左侧提供 **对话 / 账号池 / 用量 / 模型 / 设置 / 日志** 六个标签页，可完成设备授权加号、账号启停与暂停选号、API Key 签发与账号访问范围限制、用量趋势与积分查看、模型倍率对账及运行时设置调整。

未设置 `ADMIN_PASSWORD` 时，持有任意有效调用凭据即可获得管理权限（ADR-0012）；设置 `ADMIN_PASSWORD` 后，管理操作需额外通过口令校验。不同调用凭据的会话绑定与服务端历史相互隔离，相同 Session ID 不跨凭据互通。

---

## 部署与运维

### 对外部署与 HTTPS

**有域名**：解析 A 记录、放行 80/443，修改 `.env` 后启动内置 Caddy（自动申请并续期证书，约 10~30 秒）：

```diff
- PUBLISH_ADDR=0.0.0.0
+ PUBLISH_ADDR=127.0.0.1     # 仅允许本机 Caddy 反向代理，不直接暴露端口
- TRUST_PROXY=0
+ TRUST_PROXY=1              # 记录真实客户端 IP
- DOMAIN=
+ DOMAIN=aiwork.你的域名.com
```

```bash
docker compose --profile tls up -d --build
```

**无自有域名**备选方案：

| 路线 | 做法 | 注意事项 |
|---|---|---|
| 免费通配域名（推荐） | `DOMAIN=1-2-3-4.sslip.io`（`nip.io` 同理） | 需公网 IP 且 80/443 可达 |
| IP + 非标端口 | `HOST_PORT=18080` + `ALLOW_IPS=你的出口IP` | **明文 HTTP**，IP 白名单必配 |
| 不暴露公网 | 内网地址 / Tailscale / `cloudflared tunnel` | 调用方需接入同一网络 |

> **中国大陆服务器注意**：未备案域名解析至大陆机房 80/443 端口通常会被拦截（`sslip.io` 同理），请改用已备案域名或非标端口。自签证书不建议用于外部调用方，多数平台与 SDK 默认拒绝连接。

<details>
<summary><b>安全要点（对外部署前检查项，6 条）</b></summary>

1. **未配置密钥禁止非回环监听**：进程监听非回环地址且未配置调用密钥时拒绝启动；确需内网无鉴权运行须显式设置 `ALLOW_OPEN_BIND=1`。宿主机发布地址另由 `PUBLISH_ADDR` 控制。
2. **登录态只读挂载（`:ro`）**：容器不会修改或覆盖宿主机官方凭据目录。
3. **管理权限加固**：公网部署请设置 `ADMIN_PASSWORD`；未设置时，任何有效调用凭据均具备管理权限。
4. **默认不持久化请求正文**：仅保存累计计数、用量账本与请求元数据归档；排障开启 `DEBUG_DUMP=1` 后请及时关闭。
5. **禁止跨模式自动回落**：直连失败直接返回错误，不会自动切换至具备本地命令执行能力的智能体模式。
6. **启用 HTTPS 与限流**：按上文配置 TLS，并通过 `RATE_LIMIT_PER_MIN` 限制单调用凭据的每分钟请求频率。

</details>

### 日常运维与备份

```bash
docker compose logs -f aiwork                  # 实时日志
docker compose logs aiwork | grep '\[access\]' # 仅看访问日志（JSON 行）
curl -s http://127.0.0.1:8080/status           # 状态 / 登录态 / 模型数
docker compose up -d                           # 修改 .env 后重建生效（restart 不重读 env）
```

**备份**：运行时配置、用量账本、动态账号、调用凭据与刷新令牌均保存在 `gateway-data` 数据卷内，迁移整卷复制即可。`docker compose down` 保留数据卷，`down -v` 会删除数据卷；宿主机 CLI 登录态通过绑定挂载接入，不在数据卷内。

### 软件更新

控制台「设置」页默认定期检查公开仓正式版 Release 并自动下载校验源码包（纯匿名读取，不上传本机信息，可随时关闭自动检查并保留手动检查/下载）。

- **一键应用与自动回滚（Docker Compose 可选）**：显式启用独立且不监听端口的 `updater` 执行器（仅它挂载 `/var/run/docker.sock`，主网关 `aiwork` 不持有 Docker 权限），在控制台二次确认后自动构建替换，健康稳定校验失败自动回滚并保留上一版本供手动回退：
  ```bash
  docker compose --profile updater up -d --build
  ```
- **手动升级**（未启用 `updater`、执行器离线或裸机部署）：
  ```bash
  # 未启用 updater（默认单服务）
  docker compose build --no-cache --pull && docker compose up -d

  # 已启用 updater（连同执行器一起重建）
  docker compose --profile updater build --no-cache --pull && docker compose --profile updater up -d
  ```

完整更新机制、执行器环境变量、裸机升级步骤与排障见 [docs/configuration.md#软件更新](docs/configuration.md#软件更新)、[手动升级路径](docs/configuration.md#手动升级路径) 与 [docs/troubleshooting.md#软件更新](docs/troubleshooting.md#软件更新)。

---

## 参考与声明

### 已知限制

完整限制与说明见 [docs/troubleshooting.md#已知限制](docs/troubleshooting.md#已知限制)：

- **`automodel` 不能用于多轮工具调用**：上游会返回 409 `provider_state_unavailable`，客户端请指定具体模型名。
- **`/v1/responses/compact` 返回 501**：上下文压缩依赖 OpenAI 服务端专有格式，网关不支持生成。
- **单账号并发有限**：直连模式默认每账号 10 个在途请求（可于设置页调整）；`agent` 模式单实例串行排队，建议并发 2~4。

### 文档索引

| 我想…… | 看哪里 |
|---|---|
| 接 Codex CLI | [docs/clients/codex.md](docs/clients/codex.md) |
| 接 Claude Code / CC Switch | [docs/clients/claude-code.md](docs/clients/claude-code.md) |
| 查接口清单、模型别名、会话与前缀缓存语义 | [docs/api-reference.md](docs/api-reference.md) |
| 配环境变量、运行时设置、软件更新与裸机部署 | [docs/configuration.md](docs/configuration.md) |
| 排查启动、流式、登录态或更新故障 | [docs/troubleshooting.md](docs/troubleshooting.md) |
| 了解关键架构取舍（ADR 决策摘要） | [docs/adr/INDEX.md](docs/adr/INDEX.md) |
| 对齐项目术语 | [GLOSSARY.md](GLOSSARY.md) |

<details>
<summary><b>项目目录结构</b></summary>

```
AiWork2API/
├── assets/brand/            # 项目标识
├── src/
│   ├── api-bridge.js        # 网关核心：鉴权 / 账号池调度 / 记账 / 访问日志
│   ├── account-pool.js      # 账号池与声明模型管理
│   ├── responses-adapter.js # /v1/responses ↔ 上游协议（Codex）
│   ├── messages-adapter.js  # /v1/messages ↔ 上游协议（Claude Code）
│   ├── ws-responses.js      # Responses WebSocket 传输
│   ├── update-*.js          # 软件更新检查、源码包校验与可选执行器（ADR-0027）
│   └── index.html           # 管理控制台
├── scripts/                 # quickstart / start-systemd / start-windows / set-port / issue-key / smoke-test
├── tests/                   # 三协议兼容性与离线回归测试套件
├── docs/                    # 客户端接入、配置、排障、ADR 摘要与条款核查
├── systemd/                 # Linux 裸机服务单元
├── docker-compose.yml       # aiwork 主服务 + 可选 updater / caddy
├── Dockerfile               # 纯桥接层镜像，不捆绑官方 CLI
└── .env.example             # 环境变量模板
```

</details>

### 友情链接

[LINUX DO 社区](https://linux.do/) · 中文技术社区

此链接表达对该社区的致谢与认可，为单向友链，不代表该社区对本项目的背书或隶属关系。

### 免责与使用边界

本项目是独立的社区协议转换工具，与 AiWork、Agentix 及其他兼容客户端厂商无隶属、代理或背书关系，亦非其官方产品。项目名称、文档中的协议兼容性表述与测试结果，均不构成任何形式的授权、许可或官方认可。README 中使用的产品图标版权归其权利人所有，仅用于标识本网关所接入的服务，不代表任何形式的授权或背书。

**本项目不提供、也不代为获取上游账号。** 发布的镜像严格为桥接层（Bridge-Only，ADR-0005）：不含官方 CLI 可执行文件，不含任何登录凭据、智能体初始化种子或账号数据；部署者须自行使用官方客户端登录本人合法持有的账号，并以只读方式（`:ro`）将状态目录挂载给网关。本项目不提供账号代登录、批量注册、多租户账号交易或额度转售能力。

**使用边界。** 使用者应持有合法授权的上游账号，遵守上游服务条款与所在地法律法规，并自行判断其接入方式、共享范围与调用规模是否被上游允许。请勿将本项目用于绕过访问控制、规避地域或配额限制、干扰上游服务、窃取他人数据或商业秘密，以及任何其他违法违规用途。

**自托管不等于免责。** 部署者将本网关向他人提供服务时（无论是否收费），其经营资质、备案登记、内容安全、数据出境、税务与用户告知等义务，均由该部署者独立承担；本项目维护者不参与、不介入，亦不承担由此产生的任何责任。上游条款的查证范围与结论见[上游条款核查记录](docs/research/upstream-terms-review.md)。

本项目依据 [MIT License](LICENSE) 按「现状」提供，不附带任何明示或默示担保。因使用或无法使用本项目导致的账号限制、数据丢失、服务中断、纠纷或损失，由使用者自行承担。基于本项目的修改、二次分发与商业利用均系第三方自发行为，与本项目无关；上游接口、官方 CLI 与兼容客户端的行为可能随时变更，本项目不承诺持续可用。

使用前请一并阅读 [合规与授权说明](COMPLIANCE.md)、[数据处理说明](PRIVACY.md)、[安全说明](SECURITY.md) 与[第三方归属](THIRD-PARTY-NOTICES.md)。

项目远程仓库：<https://github.com/PrefixGoat/AiWork2API>。
