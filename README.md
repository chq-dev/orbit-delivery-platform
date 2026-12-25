# Orbit 研发交付平台

面向 `sme-main` 无线路由、AC/AP 与交换设备管理项目的研发交付平台原型，覆盖「需求解析 → 开发设计报告 → 自动需求编码 → 集成验证报告 → 提交代码 → 编译构建 → 设备升级 → 自动化测试 → 测试报告归档」。

## 业务适配

- 代码仓库：`http://cloudgit.rj.link/sme/sme-main.git`，默认分支 `develop`。
- 被管理项目前端：`web/` 下的 Vue 3 + Ant Design 联邦组件与应用页面。
- 被管理项目后端：`lua/` 下的 LuCI `api → service → middle → utils` 四层模块，通过 RGOS CLI/JSON 与设备交互。
- 示例业务：VLAN/SVI/DHCP、WLAN 黑名单、AP 分组与漫游、PoE 供电诊断、端口镜像和 AC/AP/交换机固件升级。
- 测试场景：无线接入、跨 AP 漫游、VLAN 与端口转发、固件升级与回滚、配置保留和异常恢复。

## 本地运行

```bash
npm install
npm run tls:generate
npm run dev
```

`npm run dev` 会同时启动：

- 前端：`https://localhost:4173`
- 后端 API：`https://localhost:8787`
- SQLite 数据库：`./data/orbit.db`（首次启动自动建表；配置飞书访问凭证后启动即同步真实工作项）

`npm run tls:generate` 会在 `.gitignore` 覆盖的 `data/tls/` 下生成本地自签名证书。浏览器首次访问
需要信任该证书；正式部署请替换为受信证书，或由 Nginx/Caddy 等反向代理终止 TLS，并设置
`TRUST_PROXY=true`。如果暂未生成证书且未显式设置 `HTTPS_ENABLED=true`，本地服务才会回退到 HTTP。

可通过 `.env` 或环境变量覆盖配置，参考 `.env.example`：

```bash
PORT=8787
HTTPS_ENABLED=true
HTTPS_KEY_PATH=./data/tls/orbit-key.pem
HTTPS_CERT_PATH=./data/tls/orbit-cert.pem
HTTP_REDIRECT_PORT=8788
REQUIRE_HTTPS=true
TRUST_PROXY=false
AUTH_REGISTRATION_ENABLED=true
AUTH_SESSION_DAYS=7
AUTH_COOKIE_SECURE=true
DB_PATH=./data/orbit.db
VAULT_KEY=replace-with-at-least-32-random-characters
PIPELINE_STEP_MS=1800
FEISHU_PROJECT_BASE_URL=https://project.feishu.cn
FEISHU_SYNC_INTERVAL_MS=300000
FEISHU_AUTO_SYNC=true
FEISHU_ACCESS_TOKEN=
FEISHU_INGEST_TOKEN=
FEISHU_USER_KEY=
FEISHU_PROJECT_KEY=rjcloud
FEISHU_REQUIREMENT_TYPE_KEY=story
FEISHU_DEFECT_TYPE_KEY=issue
```

`VAULT_KEY` 用于 AES-256-GCM 加密平台账号密码，生产环境必须显式配置且妥善保管；更换密钥后旧凭据将无法解密。

### 登录认证与 HTTPS

平台没有预置默认账号。首次打开页面时通过「注册」创建用户，注册成功后自动登录；后续使用用户名
和密码登录。密码使用 Node.js 内置 `scrypt` 进行随机盐、单向哈希后保存，数据库中没有明文密码，
平台也无法还原原始密码。登录会话使用随机 256-bit Token，数据库仅保存 SHA-256 摘要，浏览器通过
`HttpOnly`、`SameSite=Lax` Cookie 携带；HTTPS 部署时自动增加 `Secure`，默认有效期 7 天。

- `POST /api/auth/register`：注册并创建会话；用户名大小写不敏感。
- `POST /api/auth/login`、`POST /api/auth/logout`：登录与退出。
- `GET /api/auth/session`：查询当前会话。
- 除健康检查、登录注册和飞书回调外，所有业务 API 都要求登录；飞书同步器、本机代理和本地交付
  仅能使用平台同步 Token 访问白名单接口，普通业务接口不接受该 Token。
- `AUTH_REGISTRATION_ENABLED=false` 可关闭新用户注册；`AUTH_SESSION_DAYS` 调整会话有效期。

HTTPS 可直接由 Node.js 提供，也可由反向代理提供：

```bash
# Node.js 直接启用 TLS（端口 8787；配置 HTTP_REDIRECT_PORT=8788 后 HTTP 自动 308 跳转）
npm run tls:generate
HTTPS_ENABLED=true REQUIRE_HTTPS=true npm run start:server

# 反向代理终止 TLS 时，后端可保持 HTTP，但必须由代理写入 X-Forwarded-Proto=https
TRUST_PROXY=true REQUIRE_HTTPS=true npm run start:server
```

生产环境不要关闭 `REQUIRE_HTTPS`。账号密码和会话 Cookie 只应通过 HTTPS 传输。

### 编译系统网络

账号中心的「内部编译」和交付流程中的编译阶段都由平台服务端直接请求 Jenkins，因此运行
`npm run start:server` 的机器必须能访问编译账号里配置的服务地址。若 Jenkins 使用内网域名
（例如 `ops.rj.link` 解析到 `172.30.255.114`），公网部署需要 VPN、内网部署或 HTTP 代理才能访问。

- 平台会先尝试服务端直连；出现 `BUILD_SYSTEM_UNREACHABLE` 时会自动把读取/触发编译下发到页面
  选中的本机执行客户端，由客户端在能访问 Jenkins 的网络中执行。未指定客户端时，只有在线的客户端
  恰好一个才会自动选择；多个在线客户端必须在页面明确选择。
- Jenkins 账号密码只在服务端解密，并通过心跳响应下发给选中的本机代理，不返回浏览器，也不写入
  代理命令表；生产环境应使用 HTTPS 保护平台与代理之间的通道。
- `BUILD_AGENT_TIMEOUT_MS` 可调整等待本机代理返回 Jenkins 触发结果的超时，默认 60000 毫秒。
- 代码仓库的“启动编译”支持两种方式：Jenkins 远程编译；或由在线执行客户端在仓库目录直接运行项目原生命令。
  本地模式需配置远端设备地址（如 `10.52.41.20:4443`）和设备账号（用户名/密码在账号中心加密保存），命令留空时会从
  `web/package.json` 读取 `build`，从 `lua/tools/package.json` 读取 `tar:ac`/`tar:ap`/`tar:switch`
  和 `myac`/`myap`/`mysw`（Web 使用 `myacweb`/`myapweb`/`myswweb`）；项目脚本提供端口和产物路径，
  平台直接调用这些 Yarn 脚本，并在命令末尾追加所选设备类型对应的 IP、端口、用户名和密码参数，覆盖脚本中的默认值。
  本地目录优先使用所选执行客户端的仓库路径映射，未配置映射时回退平台仓库路径。设备目标支持 `AC`、`AP`、
  `SWITCH` 类型；需要完全自定义命令时仍可填写编译/上传指令覆盖。
- `LOCAL_BUILD_TIMEOUT_MS` 控制本地编译超时，默认 1800000 毫秒；`DEVICE_UPLOAD_TIMEOUT_MS`
  控制设备上传超时，默认 600000 毫秒。
- 仅能通过 HTTP(S) 代理访问时，在服务端环境变量配置 `BUILD_PROXY_URL=http://proxy.example.com:8080`
  后重启服务；未配置时保持直连。
- Jenkins 使用自签名证书或私有 CA 时，可通过 `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` 让 Node.js 信任。
- 连接失败时接口会返回底层原因，例如 `ENOTFOUND`、`ECONNREFUSED`、`ETIMEDOUT`、`CERT_HAS_EXPIRED`，
  「内部编译」弹窗会直接展示，便于区分 DNS、路由、代理和 TLS 问题。

### 页面驱动的本机飞书同步（推荐）

平台服务器可以访问不到 `project.feishu.cn`，但用户当前电脑通常可以。此模式不暴露浏览器
Cookie；飞书同步和本机交付任务都通过平台命令队列由代理主动领取。浏览器只访问页面同源 API，
不会直接请求客户端的回环地址，因此页面不会被 Chrome 的 Private Network Access 拦截：

```text
浏览器页面 https://8.145.45.84:8787
  └─ 同源 API /api/integrations/feishu/agent/status
       └─ 平台代理状态与命令队列
            └─ http://127.0.0.1:18787 本机同步代理（主动心跳）
                 ├─ 持有 meegle auth login 的飞书登录态
                 ├─ 拉取实时 story / issue
                 └─ 使用平台同步密钥写入 /api/integrations/feishu/ingest
```

在客户端项目目录安装 Meegle CLI 并完成登录：

```bash
npm install -g @lark-project/meegle@1.0.27
meegle config set host project.feishu.cn
meegle auth login --device-code
```

如果执行 Mac 没有检出 `orbit-delivery-platform`，账号中心的「添加执行客户端」面板提供独立安装命令。该安装器从平台的 `/downloads` 下载代理、同步器和本地交付程序，放入 `~/Library/Application Support/Orbit/feishu-agent` 并安装为登录自启动服务；执行 Mac 只需 Node.js、Meegle CLI、Codex 和目标仓库检出，无需平台源码。

如果执行 Mac 已有本仓库检出，也可使用本地安装脚本：

```bash
./scripts/install-feishu-agent-macos.sh
tail -f /tmp/orbit-feishu-agent.out /tmp/orbit-feishu-agent.err
```

本地安装脚本使用当前仓库路径生成 `~/Library/LaunchAgents/com.orbit.feishu-agent.plist`；
独立安装器则从服务器下载打包后的客户端，不依赖仓库目录。重新运行对应安装器会更新并重启代理。

打开平台「需求与缺陷」或「账号中心」页面，「本机飞书实时同步」卡片会通过同源接口显示代理
是否在线、Meegle 是否已授权以及最近一次同步结果。代理每 10 秒上报一次心跳，超过 90 秒
未上报才会显示离线，因此不会再受 Chrome 本地网络权限或跨来源回环地址限制影响。

首次登记 Mac 时，在账号中心打开「添加执行客户端」。本机代理会主动向平台提交待绑定请求，
浏览器不需要访问 Mac 的 `127.0.0.1`。确认机器名和校验码后，填写该 Mac 上
`basic-component-cloud` 的绝对路径并点击「批准并绑定」；代理领取加密配置后会自行写入凭据并上报
心跳。代理已在运行但尚未实现设备登记时，重新运行账号中心提供的独立安装命令以更新并重启服务，然后在面板刷新申请。

之后页面中的「开始飞书授权」「立即同步」「轮换密钥」都会进入平台命令队列，由在线代理领取执行：

1. `开始飞书授权`：页面显示设备授权链接和用户码；代理轮询授权结果，成功后自动执行首次全量同步。
2. 之后页面每 60 秒检查代理状态；页面初始化或重新可见时，若距上次成功同步超过 10 分钟会自动下发全量同步任务。
3. 浏览器只接触平台状态和任务 ID，不接触飞书登录 Token 或平台同步密钥。

两个凭据的来源不同，均不需要从飞书网页 Cookie 中提取：

- **飞书登录态**：由 `meegle auth login --device-code` 保存在本机 Meegle CLI；页面只驱动授权流程。
- **平台同步凭据**：每个登记客户端有独立凭据，平台只保存哈希；绑定配置使用客户端 RSA 公钥
  加密后交给对应代理。已有 `FEISHU_INGEST_TOKEN` 的部署仍可继续使用全局凭据，设备绑定不需要
  在浏览器查看或复制任何同步密钥。

本机代理默认监听 `127.0.0.1:18787`。飞书同步、密钥轮换和客户端本地交付都通过平台命令队列
执行。每台代理首次启动会生成并持久化唯一的 `clientId`，同时用 hostname 作为页面展示名；平台
页面可从任意终端打开，并在“执行客户端”选择器里切换到真正要执行任务的机器。命令只下发给选定
的 `clientId`，不会由其他在线客户端竞争领取。设备登记完成后，账号中心会在当前浏览器保存本机
客户端 ID；当前终端识别不依赖浏览器访问 Mac 的本地代理端口。代理只接受工作项、仓库和布尔选项，分支从平台仓库
配置读取，本地路径优先使用该客户端的仓库路径映射、未配置时回退到平台仓库路径。代理主动访问
平台并领取自己的命令，同时回传七步执行进度。对于未登记的旧安装，页面仍可尝试探测
`http://127.0.0.1:18787/health`；探测失败时不会猜测其他在线机器，必须由用户在“执行客户端”
下拉框中明确选择。因此要在某台机器上执行代码，该机器必须自行运行代理并配置指向本机检出的 `repoPaths`：

```bash
FEISHU_AGENT_PORT=18787
FEISHU_AGENT_HEARTBEAT_INTERVAL_MS=10000
FEISHU_AGENT_LOGIN_POLL_INTERVAL_MS=3000
# 可选：同一用户目录用独立配置文件和端口运行多个代理，或需要稳定展示名时显式指定
FEISHU_AGENT_CLIENT_ID=client-mac-harvey
FEISHU_AGENT_CLIENT_NAME=交付 Mac
```

代理配置默认写入 `~/.config/orbit/feishu-sync.json`（权限 `0600`），同步凭据不会写入浏览器
`localStorage` 或源码。浏览器只记住当前执行客户端 ID。页面提供“轮换密钥”操作，旧凭据在轮换后
立即失效；非本机 HTTP 配对地址会被拒绝，生产环境应启用登录认证与 HTTPS。

如果平台使用自签名证书或需要固定内部直连入口，可让代理只信任指定证书，而不是关闭 TLS 校验：

```bash
FEISHU_AGENT_TLS_CA_PATH=/absolute/path/platform.crt \
FEISHU_AGENT_TLS_SERVER_NAME=localhost \
FEISHU_AGENT_HEARTBEAT_INTERVAL_MS=10000
```

`FEISHU_AGENT_TLS_SERVER_NAME` 用于证书主机名与连接地址不一致的固定入口；证书到期或链变化后应更新
CA 文件，不能把该配置当作绕过过期证书的永久方案。

`deliver:local`、`sync:feishu` 等独立命令同样会读取上述 TLS 配置（也可使用平台变量
`PLATFORM_TLS_CA_PATH`、`PLATFORM_TLS_SERVER_NAME`，优先级高于代理变量），只信任指定 CA 而不关闭
证书校验；连接超时默认 30000ms，可通过 `PLATFORM_CONNECT_TIMEOUT_MS` 调整。

如果不同客户端上同一仓库的绝对路径不同，不要让平台路径代表所有机器。可在对应客户端的代理
配置 `~/.config/orbit/feishu-sync.json` 中增加 `repoPaths`：

```json
{
  "platformBaseUrl": "https://8.145.45.84:8787",
  "syncToken": "由账号中心设备登记加密下发",
  "projectKey": "rjcloud",
  "clientId": "client-mac-harvey",
  "clientName": "交付 Mac",
  "repoPaths": {
    "repo-1": "/Users/shinya/Documents/workspace/SME/basic-component-cloud"
  }
}
```

也可以用 `FEISHU_AGENT_REPO_PATHS='{"repo-1":"/absolute/path"}'` 覆盖，适合写入 launchd
环境。平台仓库配置仍是默认值；`repoPaths` 只影响当前代理所在客户端，并会作为当前客户端实际
采用路径显示在一键交付弹窗中。`clientId` 和 `clientName` 会随心跳上报；页面同时展示所有在线/
离线客户端，只有在线客户端可以被选为命令目标。

同一仓库在不同客户端上也可能检出了不同分支。平台仓库配置的 `branch` 只作为默认值；本机代理
会在执行前读取当前 Git 工作区的实际分支，并以实际分支完成 Codex 执行、提交、推送和平台回写。
两者不一致时不会中断交付，连通性校验步骤会显示“平台配置 …，已按本机实际分支执行”。如果平台
没有配置默认分支，同样以本机实际分支为准。

### 锐捷 BUG 系统同步

账号中心支持绑定「锐捷 BUG」平台账号，服务地址填写 BUG 系统入口
`http://bugs.ruijie.com.cn/bug_switch/bug/main`，也可留空使用该默认地址。平台服务端会使用
账号密码完成锐捷统一身份认证（CAS）登录，登录会话只保存在本次同步的内存 Cookie 中，不写入
数据库，也不下发浏览器。

在「需求与缺陷」页面点击「同步锐捷 BUG」，选择账号和关联仓库后，可以：

- 填写一个或多个 BUG 编号/URL，批量获取指定 BUG。
- 填写标题关键词，搜索匹配的 BUG。
- 编号和关键词都留空时，读取当前账号在 BUG 系统中的关注列表。

同步结果按 `ruijie:<BUG 编号>` 幂等写入工作项，来源显示为「锐捷 BUG」。运行平台服务端的机器
必须能够访问 `bugs.ruijie.com.cn`；账号中心提供「测试登录」用于检查网络和账号权限。

### 飞书 MCP（Codex 文档/Wiki 接入）

本机代理会在启动 `codex exec` 时自动把飞书官方 OpenAPI MCP
`@larksuiteoapi/lark-mcp` 注入为 Codex 的 `feishu` MCP server。这样交付过程中的 Codex
可以直接读取需求里关联的飞书文档、Wiki、消息和日历等信息，而不需要把 App Secret 暴露给浏览器。

先准备官方 MCP 配置（配置文件包含 App Secret，不要提交到仓库）：

```json
{
  "appId": "cli_xxx",
  "appSecret": "replace-with-app-secret",
  "domain": "https://open.feishu.cn",
  "tools": ["preset.default"],
  "toolNameCase": "snake",
  "language": "zh",
  "tokenMode": "auto",
  "mode": "stdio"
}
```

默认读取 `~/.lark-mcp/config.json`，也可通过 `FEISHU_MCP_CONFIG_PATH` 指向其他位置。
首次使用需要完成 OAuth 登录（飞书应用需配置回调地址 `http://localhost:3000/callback`）：

```bash
npm install
npm run mcp:feishu:status
npm run mcp:feishu:login
npm run mcp:feishu:status
```

`npm run mcp:feishu:status` 只输出脱敏状态。代理和本地交付脚本会自动使用配置，不需要手工修改
`~/.codex/config.toml`；如果配置了 `FEISHU_MCP_REQUIRED=true`，MCP 不可用时会拒绝启动 Codex，
避免在缺少文档上下文的情况下静默继续。`FEISHU_MCP_ENABLED=false` 可临时关闭注入。

飞书 MCP 负责飞书 OpenAPI 能力，**不替代** Meegle 工作项同步：需求和缺陷仍由 Meegle CLI
或平台绑定同步，MCP 返回的文档和截图只是实现输入，不能作为代码、测试或验收成功的证据。

### Meegle MCP（Codex 实时需求/缺陷查询）

飞书项目（Meegle）的工作项不属于飞书官方 `lark-mcp` 的 OpenAPI 工具集。本仓库额外提供
一个只读 Meegle MCP，封装本机已登录的 `meegle` CLI，供 Codex 在平台上下文不完整时实时查询
需求和缺陷：

```bash
npm run mcp:meegle:status
npm run mcp:meegle
```

`mcp:meegle:status` 会检查 `tsx`、MCP 脚本、`meegle` CLI 和本机登录态，只输出脱敏结果。
代理与本地交付脚本可用时自动把该服务注入为 Codex 的 `meegle` MCP server，工具包括
`meegle_list_work_items`、`meegle_get_work_item`、`meegle_search_projects` 和
`meegle_auth_status`；支持标题模糊搜索、状态、负责人和更新时间过滤，不暴露写操作或 Token。

该 MCP 解决的是“按需读取实时飞书项目数据”，不会替代平台数据库中的需求/缺陷列表。列表同步仍由
Meegle CLI 同步器或本机代理心跳完成；MCP 返回内容也不能作为代码、测试或验收成功的证据。
可通过 `MEEGLE_MCP_ENABLED=false` 关闭注入，或设置 `MEEGLE_MCP_REQUIRED=true` 在不可用时拒绝
启动 Codex；`MEEGLE_MCP_TSX_BIN`、`MEEGLE_MCP_SCRIPT` 仅在非默认安装路径时需要。

飞书项目偶尔会返回 `RPCRequestTimeout` / `SERVER_CALL_FAILED`（可重试错误）。同步器默认对这类
错误重试 3 次，页面只展示精简原因和 `LogID`，不再显示整段原始 JSON。可用
`MEEGLE_RETRY_ATTEMPTS`（1–5）和 `MEEGLE_RETRY_DELAY_MS` 调整重试次数与首次等待时间。

### 服务端直连认证（Plugin / OpenAPI Token）

「需求与缺陷」页面的飞书实时同步卡片提供两种服务端直连认证，可在不依赖 Meegle CLI 的情况下
同步 `story` 和 `issue`：

1. **Plugin ID / Secret**：适合长期部署。填写飞书项目开放平台的 Plugin ID、Plugin Secret 和
   OpenAPI User Key，平台会使用 `/open_api/authen/plugin_token` 换取短期 Token 并缓存，
   Secret 只以 AES-256-GCM 加密形式保存在服务端。
2. **OpenAPI 访问 Token**：适合临时排障或已有稳定 Token 的场景。从已登录飞书项目页面的
   `/open_api` 请求头复制 `X-Plugin-Token`，如有 `X-User-Key` 一并填写。抓包 Token 通常会过期，
   过期后需要在页面重新更新。

两种方式都会先用项目详情和工作项类型元数据校验权限，成功后由 `POST /api/integrations/feishu/sync`
同步需求与缺陷。页面会优先使用已配置的服务端认证；未配置时才回退到在线本机代理的 Meegle CLI。
凭证不会回显到浏览器，浏览器只提交一次明文并读取脱敏后的状态。

### 命令行/常驻同步（备选）

如果平台服务器不能直接访问 `project.feishu.cn`，不要在前端直连飞书，也不要把抓包 Token 放到浏览器。请在**能访问飞书的机器**上运行外部同步器：

```bash
# 1. 安装并登录官方 Meegle CLI（首次授权一次，后续无需手工绑定）
npm install -g @lark-project/meegle@1.0.27
meegle config set host project.feishu.cn
meegle auth login --device-code

# 2. 配置平台地址和同步凭证
export FEISHU_PROJECT_KEY=rjcloud
export PLATFORM_BASE_URL=https://8.145.45.84:8787
export PLATFORM_SYNC_TOKEN='与服务器 FEISHU_INGEST_TOKEN 相同的值'

# 3. 拉取真实需求/缺陷并写入平台；watch 模式可常驻轮询
npm run sync:feishu
npm run sync:feishu:watch
```

同步器使用官方 `meegle workitem query` 按 `story` 和 `issue` 拉取数据，默认只查询
`all_participate_persons()` 包含当前 Meegle 登录用户的记录，因此平台只展示当前绑定飞书账号
参与或负责的需求与缺陷，并保留已解决、已关闭等历史工作项。同步仍按外部工作项 ID 幂等更新；
完整同步会对账当前账号的可见工作项，把其他成员或飞书中已删除的记录软归档（保留历史交付记录）。需要全项目管理视图时可显式设置
`FEISHU_SYNC_ONLY_ASSIGNED=false`；需要临时缩短同步范围时可设置 `FEISHU_SYNC_FULL=false`，
此时不会执行删除对账。服务器侧的 `FEISHU_INGEST_TOKEN` 用于保护写入接口；未配置时仅允许本机回环调用。

平台页面会用本机代理上报的飞书账号身份对历史数据再做一次即时过滤；侧边栏徽标和页头“全部”
使用同一统计口径。完成其他飞书账号授权后，页面数据范围会随当前执行客户端切换。

服务器 `.env` 最少需要：

```bash
DB_PATH=./data/orbit.db
VAULT_KEY=<至少 32 位随机字符串>
FEISHU_AUTO_SYNC=false
FEISHU_INGEST_TOKEN=<自行生成的强随机字符串>
```

同步机上的 `PLATFORM_SYNC_TOKEN` 必须与服务器 `FEISHU_INGEST_TOKEN` 完全一致，可用
`openssl rand -hex 32` 生成。`FEISHU_INGEST_TOKEN` 不是从飞书获取的，而是平台内部
用于保护写入接口的共享密钥；飞书侧的凭证是 `meegle auth login` 保存的登录态，
或管理员提供的一次性 `MEEGLE_USER_ACCESS_TOKEN`。

可用健康接口确认配置是否真正生效：

```bash
curl -sS https://8.145.45.84:8787/api/health
```

外部同步成功后应看到 `feishu.ingestTokenConfigured=true`、`feishu.mode="cli"`、
`feishu.connected=true` 和大于 0 的 `feishu.workItemCount`。只有配置了上述凭证，
后续 watch 轮询才能做到无需人工操作；飞书不允许匿名读取，因此无法通过纯前端代码
或写死源码彻底消除首次授权。

### 快照导出与只读接口（非实时）

浏览器不能直接读取 `project.feishu.cn/goapi`：未登录会跳转登录页，已登录时接口也没有
允许平台域名读取的 CORS 响应头。因此不要把 Chrome Cookie、抓包 Token 或 Plugin
Secret 放进前端。正常列表由授权同步器写入平台数据库，浏览器通过登录保护的 API 读取；
JSON 快照仅用于导出与离线检查：

1. 能访问飞书的机器执行一次 `meegle auth login --device-code`。
2. 按需设置 `FEISHU_SNAPSHOT_PATH`，默认写入 `data/feishu-work-items.json`。
3. 运行 `npm run sync:feishu:snapshot:watch`，同步器会原子写入
   `data/feishu-work-items.json`，格式包含 `syncedAt` 和去重后的真实工作项。
4. 该文件仅用于导出、备份和离线检查，不会自动进入页面。页面默认每 60 秒读取
   登录保护的 `/api/feishu/snapshot`，数据来源是平台数据库；要让页面出现新数据，仍需运行
   完整同步（`npm run sync:feishu`）或页面驱动的本机代理。

跨服务器部署时不再需要把 JSON 同步到 Web 静态目录；请让同步器把数据写入平台数据库。
如确有独立只读服务，也可以通过 `VITE_FEISHU_SNAPSHOT_URL` 指向允许 CORS 的受保护快照地址。
前端仅消费 `externalId`、标题、描述、优先级、负责人、飞书状态、项目线和更新时间，
不会接触飞书凭证。项目线默认读取需求字段 `field_c7834f` 和缺陷字段 `field_e1d325`，
可通过 `FEISHU_REQUIREMENT_PROJECT_FIELD`、`FEISHU_DEFECT_PROJECT_FIELD` 覆盖。工作项列表
支持按项目线、飞书状态和关联人筛选；列表同时展示“关联人”和“当前负责人”，关联人包含飞书
全部参与人员，关联人筛选会匹配参与人或当前负责人，负责人和项目线均为飞书多选字段时按“包含所选值”匹配。

前端快照中的新增工作项标记为“仅展示”，发起交付前仍需由后端同步或导入为平台工作项。
页面只显示与当前绑定飞书账号参与人身份匹配的飞书来源记录；未识别到绑定账号时不会回退展示全项目数据。
7 天内生成的快照会覆盖同一条后端飞书记录的标题、状态、负责人和项目线，同时保留平台侧
交付状态与仓库关联；超过 7 天的旧快照仍回退到服务端数据，避免旧快照复活已删除项。

如果当前数据库已经包含真实飞书工作项，可用 `npm run snapshot:from-db` 导出一次
`data/feishu-work-items.json` 作为备份。页面默认通过登录保护的 `/api/feishu/snapshot` 读取，
不会把快照写入公开的 `dist` 静态资源；快照文件和数据库都在 `.gitignore` 中，不会提交真实项目数据。

使用本地自签名证书运行同步器或本机代理时，Node.js 需要信任开发证书：

```bash
NODE_EXTRA_CA_CERTS=./data/tls/orbit-cert.pem npm run sync:feishu
```

首次部署时可选择后端直连飞书，或在另一台能访问飞书的机器上运行外部同步器。两者都会把真实需求和缺陷写入「需求与缺陷」列表；外部同步模式由同步器按 `FEISHU_SYNC_INTERVAL_MS` 轮询。数据库路径仍建议挂载持久卷，避免重新部署后丢失本地状态：

1. 在「平台账号」绑定 Git 账号。
2. 在「代码仓库」接入 Git 仓库并关联账号，填写当前客户端实际检出的绝对路径（例如 `/Users/chenhuaqu/sme/sme-main`）。保存配置不会在服务器校验客户端目录；跨服务器部署时由页面请求本机代理执行。服务端已停用自动推进和模拟交付，不能再把未执行的阶段标记为成功。
3. 在「需求与缺陷」创建或导入工作项，随后发起交付。

导入需求或手工创建需求时可填写可选的「设计稿 / 设计说明」。发起需求交付时，弹窗还会要求提供
需求拆解（至少 20 字）、设计稿链接/本地路径，或当前终端执行时最多 10 张设计截图中的任意一项；
截图会自动压缩到单张 500KB、合计 5MB 以内；支持 PNG/APNG、JPEG、WebP、GIF 和 MP4，动态
WebP 也按动图处理；本地上传的 MP4（上限 100MB）会先在浏览器内抽帧，不上传原视频。
截图只暂存在浏览器 IndexedDB，不写入平台数据库；当前终端执行时由浏览器直接交给本机代理，写入
临时目录并在任务结束后清理。服务端只校验并持久化拆解和设计稿，本机 runner 会把拆解写入 Codex
提示词，并通过 `codex exec --image` 把截图作为真实图像输入传入。缺陷交付不强制要求该上下文；
如需补充复现步骤、期望结果或修复约束，可在交付弹窗填写可选的「缺陷说明」并添加截图，文字会写入
Codex 提示词，截图作为图像输入传入。飞书缺陷实时读取会同时收集描述、评论中的 Markdown/HTML
图片、视频链接和附件；GIF、APNG、动态 WebP 与 MP4 会按时间顺序采样最多 6 帧并合成为静态
帧图，再连同原始静态图片一起传给 Codex，避免模型只看到动图或视频首帧。macOS 默认使用
Swift/AVFoundation 抽帧，其他环境可使用 ffmpeg；两者都不可用时才降级为仅读取首帧。缺陷修复
交付直接执行缺陷分析与编码，不生成或更新业务 LDD，也不要求设计报告。

生产构建并启动全栈服务：

```bash
npm run build
npm run start:server
```

生产服务器不要直接在 SSH 终端前台运行 `npm run start:server`，否则连接断开或进程异常后服务会
长期离线。Linux 服务器可安装 systemd 常驻服务，进程退出后 3 秒自动拉起，并忽略 SSH 会话产生
的 `SIGHUP`：

```bash
sudo bash scripts/install-orbit-server-systemd.sh
sudo systemctl status orbit-delivery
sudo journalctl -u orbit-delivery -f
curl -kfsS https://127.0.0.1:8787/api/health || curl -fsS http://127.0.0.1:8787/api/health
```

脚本会生成 `/etc/systemd/system/orbit-delivery.service`，默认以当前 sudo 用户运行。配置读取顺序是
`ORBIT_ENV_FILE`、仓库根目录 `.env`、`/etc/orbit-delivery.env`；前两者都不存在时会创建
`/etc/orbit-delivery.env`，新数据库使用随机 `VAULT_KEY`。如果已经存在 `data/orbit.db`，脚本会
沿用该数据库和原默认 `VAULT_KEY`，避免常驻化后旧凭据无法解密。安装前请先停掉前台运行的旧服务，
避免 8787 端口冲突。可用 `ORBIT_SERVICE_USER`、`ORBIT_ENV_FILE`、`ORBIT_NPM_BIN`、
`ORBIT_NODE_BIN`、`ORBIT_VAULT_KEY`、`ORBIT_STATE_DIR` 覆盖默认值。Node.js HTTP
`keepAliveTimeout` 已设为 65 秒，高于常见反向代理的 60 秒空闲连接回收时间，避免正常长连接被默认
5 秒超时提前关闭。

后端测试与类型检查：

```bash
npm run test:server
npm run typecheck:server
```

## 已实现能力

- **代码仓库**：录入 Git 地址、默认分支、本地代码路径、语言与认证账号，支持分支和本地路径修改、仓库健康状态和最近交付查看。
- **平台账号**：统一管理 Git、Figma、编译系统、设备端账号；支持增删改、服务地址配置与 CSV/TXT 批量导入。
- **内部编译**：代码仓库卡片的“启动编译”提供两种模式：直接调用 Jenkins，或由在线执行客户端在仓库目录运行项目 package.json 中的编译和上传脚本。Jenkins 模式支持读取 `SERIES`、`PRODUCT`、`TARGET_ROOT`、`BRANCHES` 等任务参数；本地模式需配置远端设备地址和设备账号，自动匹配 `AC`、`AP`、`SWITCH` 的项目脚本，并在下发时解密账号凭据、回传真实退出码和日志。两类编译都会持久化状态，项目卡片显示最近一次结果，关闭页面后可再次打开查看或刷新 Jenkins 队列/构建状态。
- **飞书项目接入**：支持后端直连、官方 Meegle CLI 跨服务器外部同步和页面绑定；同步结果直接更新需求与缺陷列表，支持定时刷新、事件回调和飞书缺陷解决状态回写。
- **飞书 MCP**：本机代理在 Codex 启动时注入官方 `lark-mcp`，可按需读取飞书文档/Wiki/IM；配置、登录态和无 Secret 泄漏的状态展示均可在页面看到。
- **Meegle MCP**：本机代理注入只读 Meegle MCP，Codex 可按标题、状态、负责人和日期实时查询项目需求/缺陷，不向浏览器暴露登录 Token。
- **登录认证**：支持注册、登录和退出；密码使用 scrypt 加盐单向哈希，会话使用 HttpOnly Cookie，业务 API 默认要求认证。
- **HTTPS**：支持 Node.js 直接 TLS、HTTP 自动跳转、反向代理信任和 HSTS；生产环境可强制拒绝明文请求。
- **需求与缺陷**：创建工作项、关联仓库和分支、查看详情；缺陷测试通过后可将飞书缺陷流转为已解决。
- **一键交付**：自动生成开发设计报告与集成报告，在配置的本地路径创建真实 Git 提交，测试验收通过后推送目标分支，推送成功后触发已配置的 Jenkins 内部编译，并完成设备升级和报告归档。
- **实时流水线**：九阶段状态机、执行进度、阶段日志、运行信息、设计/集成/测试报告查看入口和测试结果摘要。
- **测试报告**：用例通过率、套件明细、失败用例分析和 Markdown 报告导出。
- **后端业务层**：Express + SQLite 持久化仓库、加密账号池、工作项、飞书导入队列、交付流水线和测试报告。
- **交付状态机**：服务端事务推进九个阶段，自动生成设计/集成/测试报告，更新工作项交付状态、执行飞书缺陷解决回写并更新仓库最新版本。
- **数据约束**：外键、唯一约束、输入校验、幂等去重、单工作项并发交付拦截与失败回滚。

## 后端架构

```text
server/
  app.ts                    Express 应用、静态资源与统一错误处理
  index.ts                  API 启动、SQLite 初始化、流水线调度器
  routes.ts                 REST 路由
  db/                       schema、迁移版本与业务序列号
  domain/                   领域类型、错误、校验与时间格式化
  security/vault.ts         AES-256-GCM 凭据保险箱
  services/                 账号、仓库、工作项、流水线、报告业务逻辑
  tests/                    业务与持久化测试
```

主要 API：

- `GET /api/bootstrap`：一次返回页面所需的仓库、账号、工作项、流水线、报告和飞书收件箱。
- `POST /api/repositories`、`PATCH /api/repositories/:id`（修改默认分支和本地路径）、`POST /api/accounts`、`POST /api/accounts/import`。
- `POST /api/work-items`、`POST /api/work-items/import`。
- `GET /api/integrations/feishu/status`、`POST /api/integrations/feishu/connect`。
- `POST /api/integrations/feishu/test`、`POST /api/integrations/feishu/sync`。
- `POST /api/integrations/feishu/ingest`：供 Meegle CLI 外部同步器写入工作项，使用 `FEISHU_INGEST_TOKEN` 鉴权。
- `GET /api/integrations/feishu/agent/status?clientId=...`：返回指定客户端状态，并在 `clients` 中返回全部客户端；不返回任何密钥。
- `POST /api/integrations/feishu/agent/heartbeat`：代理携带 `clientId`/`clientName`、同步密钥和运行中命令 ID 上报心跳，只领取自己的待执行命令。
- `POST /api/integrations/feishu/agent/commands`：页面携带目标 `clientId` 下发登录、同步、密钥轮换或交付命令；同类型未完成命令仅在同一个客户端内去重。
- `POST /api/integrations/feishu/agent/commands/:id/result`：代理携带同步密钥上报命令结果。
- `GET /api/integrations/feishu/sync-token`：返回平台同步密钥状态和尾号，不返回明文。
- `POST /api/integrations/feishu/sync-token/bootstrap`：首次生成平台同步密钥，明文仅返回一次。
- `POST /api/integrations/feishu/sync-token/rotate`：携带当前 Bearer 密钥轮换，旧密钥立即失效。
- `POST /api/integrations/feishu/events`、`POST /api/integrations/feishu/disconnect`。
- `POST /api/pipelines`、`GET /api/pipelines/:id`、`POST /api/pipelines/:id/cancel`。
- `GET /api/reports`、`GET /api/reports/:id`、`GET /api/reports/:id/markdown`。
- `GET /api/health`：数据库连通性检查。

## 飞书项目绑定接入

飞书项目页面需要登录，服务端不能匿名抓取 HTML。平台支持两条实时同步路径：

- **跨服务器外部同步（推荐）**：在能访问飞书的机器上运行官方 `meegle` CLI。页面通过平台状态/命令接口控制本机代理，代理主动心跳并从 `/api/integrations/feishu/ingest` 写入平台。后端无需访问飞书，也不需要配置飞书 Token。
- **后端直连**：平台服务器本身能访问 `project.feishu.cn` 时，在部署环境注入访问 Token，启动时自动同步。

后端直连配置示例：

```bash
FEISHU_AUTO_SYNC=true
FEISHU_ACCESS_TOKEN=抓包得到的X-Plugin-Token
FEISHU_USER_KEY=可选的X-User-Key
FEISHU_PROJECT_KEY=rjcloud
FEISHU_REQUIREMENT_TYPE_KEY=story
FEISHU_DEFECT_TYPE_KEY=issue
FEISHU_DEFAULT_REPO_ID=repo-1
```

服务启动时会自动完成绑定校验并同步；同步到的工作项按 `source + external_id` 幂等更新，不会重复插入。若未注入凭证且页面也未绑定，服务端会输出明确的配置提示，列表在运行外部同步器后自动填充。

如需在页面绑定，当前默认使用“抓包 Token”模式，不需要创建开放平台插件：

1. 登录飞书项目，打开浏览器开发者工具 → Network。
2. 筛选 `/open_api/` 请求，选择任意成功请求，复制请求头中的 `X-Plugin-Token`；如果该请求还带有 `X-User-Key`，一并复制。
3. 在「账号中心 → 飞书项目绑定」粘贴访问 Token，填写项目标识、需求类型 Key、缺陷类型 Key 和默认仓库。项目标识可填空间 URL 中的 `simple_name`，也可双击空间名称复制 `project_key`；标准需求和缺陷类型通常为 `story`、`issue`，自定义类型可通过 `GET /open_api/:project_key/work_item/all-types` 查询。
4. 保存时会直接使用该 Token 调用 `GET /open_api/projects/detail` 和两个工作项类型的 `meta` 接口校验权限，不再调用 Plugin Token 交换接口。
5. 绑定成功后点击“同步工作项”，需求/缺陷会写入本地收件箱并直接更新「需求与缺陷」列表。
6. 已解决流转 ID 为可选项；未配置时平台会从工作流中自动识别流转到“已解决”的操作。流程只执行到“已解决”，不会继续流转到“已关闭”；旧配置如果保存的是关闭流转 ID，系统不会执行该关闭流转，而会选择可用的已解决流转。需要固定到指定流转时，可调用 `POST /open_api/:project_key/work_item/:work_item_type_key/:work_item_id/workflow/query`，从返回的 `connections.transition_id` 中获取目标流转 ID。
7. 如需事件推送，在插件构成 → 监听事件中配置回调地址 `/api/integrations/feishu/events` 和回调 Token；生产环境必须是公网 HTTPS。

缺陷交付时勾选“自动解决飞书缺陷”后，不需要在页面手工填写解决表单。Codex 会在代码修复和验证完成后，根据真实代码变更、根因和测试结果生成 `delivery-artifacts/<work-item-id>/feishu-resolution.md`，包含是否遗留BUG、是否修订引入、解决方案、根因分析和影响面分析。本机 runner 会在提交和推送前再次解析并校验该文件；缺失或字段不完整时会单独启动一次 Codex 生成任务，校验仍失败则停止交付，避免代码已推送后平台才因解决信息缺失返回 422。本仓库对应的 `rjcloud/issue` 字段为 `field_880d7e`、`field_e34974`、`field_953b68`、`field_462c75`、`field_b70e69`。

- **后端直连模式**：服务端读取自动生成的解决报告和字段元数据，解析“是/否”选项 ID，通过状态流转请求 `POST /open_api/:project_key/workflow/:work_item_type_key/:work_item_id/node/state_change` 写入五项内容并流转到 `已解决`。随后重新查询工作项详情，只有确认飞书上的实际状态为 `RESOLVED` 才把回写队列标记为成功；如果工作项已处于 `RESOLVED` 或 `CLOSED` 则幂等返回，不再执行任何关闭流转。
- **Meegle CLI 外部授权模式**：只有执行交付的本机持有飞书登录态，因此在平台回写成功前，由本机交付程序读取自动生成的解决报告，调用 `meegle workitem update --fields '[...]'` 写入五项内容，再执行一次 `meegle workflow transition-state` 将 `OPEN → RESOLVED`，随后重新查询确认真实状态为已解决；不会继续执行 `RESOLVED → CLOSED`，也不写入关闭确认字段。已处于 `RESOLVED` 或 `CLOSED` 时只补写五项解决信息并幂等返回。枚举字段的 `field_value` 传纯 `option_id`，不要传 `{label,value}`；状态流转命令不支持 `fields` 参数。服务器临时执行模式无法使用本机登录态，页面会要求改用当前 Mac 执行或取消自动解决。

已交付但尚未回写飞书的历史缺陷，可在持有 Meegle 登录态的机器上执行一次性回填：

```bash
npm run feishu:resolve -- \
  --external-id rjcloud:issue:7184042791 \
  --legacy 否 --introduced 否 \
  --solution "修复问题日志列表缺少根因列" \
  --root-cause "设备健康度维度未配置根因列" \
  --impact "影响 MACC 鹰眼设备健康度问题日志列表"
```

抓包 Token 会过期，通常有效期约 2 小时；长期部署建议改用 `FEISHU_PLUGIN_ID`、`FEISHU_PLUGIN_SECRET`、`FEISHU_USER_KEY` 或页面中的 Plugin 凭据，服务会自动换取并缓存访问 Token。浏览器 Cookie、`goapi` 的 `x-meego-csrf-token` 不能代替 `X-Plugin-Token`；如果 Network 中不存在 `/open_api/` 请求，则当前页面没有可复用的开放接口 Token。Token、Plugin Secret（兼容旧绑定）和回调 Token 均通过 `CredentialVault` 使用 AES-256-GCM 加密保存。

相关官方文档：创建插件 `/b/helpcenter/1p8d7djs/49k1ojm9`、获取访问凭证 `/b/helpcenter/1p8d7djs/4id4bvnf`、搜索租户用户 `/b/helpcenter/1p8d7djs/4cxu45fl`、获取工作项类型 `/b/helpcenter/1p8d7djs/3pjp854w`、获取工作流详情 `/b/helpcenter/1p8d7djs/5hcmcl04`、状态流转 `/b/helpcenter/1p8d7djs/4xve8n8c`、监听事件 `/b/helpcenter/1p8d7djs/lvojfwht`。

## 本地操作与 Codex Skill

- 飞书需求/缺陷通过官方 Meegle CLI 外部同步、部署环境凭证或平台内弹窗同步，不会打开外部项目页面。
- Git 仓库地址只提供本地复制，不跳转代码托管页面。
- 工作项详情可生成 `$rjcloud-local-delivery` 指令并复制到 Codex，由 Codex 在工作区内完成编码、构建、升级与测试。
- Skill 指令要求先产出开发设计报告，再编码并执行集成验证、生成集成报告；Codex 不直接操作 Git，由客户端 runner 在证据检查通过后创建本地提交。平台只在测试验收通过后推送配置分支，生产设备升级等其他外部写入仍需确认。

已安装的 skill 位于 `~/.codex/skills/rjcloud-local-delivery`，后续可直接使用：

```text
Use $rjcloud-local-delivery to deliver REQ-1082 locally.
```

### Mac 本地与服务器临时执行

交付弹窗默认选择“自动”：当前 Mac 已配置该仓库路径时，直接在已有工作区执行；未配置路径时，Mac
代理会按 Git 地址在常用工作区查找现有仓库，并保存找到的路径。Mac 确实没有该仓库时才回退到服务器
临时检出。也可以手动指定“当前 Mac”或“服务器”。服务器不要求预先存在 `basic-component-cloud`
等业务仓库副本，它会从平台仓库 Git 地址临时检出目标分支，任务结束后清理工作区。

Mac 执行需要在目标 Mac 安装登录自启动代理，并在交付弹窗选择对应的执行客户端。浏览器通过平台同源命令
接口定向入队，代理领取后使用已配置的现有本机仓库路径。若账号中心显示“本机代理在线 · 平台未连通”或客户端
仍在等待批准，可点击“一键重连当前 Mac”：页面会立即触发本机心跳，自动批准当前 Mac 的待处理绑定，并持续检测
到客户端重新上线：

```text
浏览器页面 -> POST /api/integrations/feishu/agent/commands
           -> 平台按 clientId 定向队列 -> 目标客户端代理主动心跳领取
           -> 本机代理读取平台 /api/bootstrap
           -> npm run deliver:local -- --path <Mac现有仓库路径> --branch <仓库配置> --run ...
           -> 代理回传步骤进度 -> 页面轮询所选客户端的 /api/integrations/feishu/agent/status
```

服务器临时执行使用登录用户的网页会话启动、查看任务：

```text
浏览器页面 -> POST /api/deliveries/cloud
           -> 服务器从凭据保险库读取仓库关联的 Git 账号
           -> Git 主机白名单校验 -> 临时 clone -> 执行 deliver:local
           -> 推送提交并回写流水线 -> 清理临时工作区和任务凭据
```

服务器临时执行需要服务器安装 Git、Codex CLI 和项目的 `tsx` 运行依赖，并在服务端 `.env` 配置 `CODEX_BIN`、
`CLOUD_DELIVERY_PLATFORM_URL`（服务端可访问且证书可信的 HTTPS 地址）以及精确主机白名单
`CLOUD_DELIVERY_GIT_HOSTS=cloudgit.rj.link`。仓库需关联平台中有效的 Git 账号，且该账号有目标仓库
的读取和推送权限。临时模式强制自动提交和推送；若推送失败，任务会报错，避免把“已完成”误报为成功。

执行弹窗会实时显示“连通性校验 → 需求分析 → 业务 LDD → 业务编码 → 检查证据 → 提交推送 → 回写平台”的步骤状态，并轮询所选 Mac 客户端或服务器临时任务。Codex 将当前阶段写入 `delivery-artifacts/<work-item>/.phase-current`，本机代理也会根据真实工作区变更推断阶段；页面同时显示进程 PID、最近活动时间和 `processAlive`。关闭弹窗只停止页面等待，任务继续在后台运行；需要停止时使用“终止全部操作”，它会终止本机 Codex 进程组并保留未提交代码。交付契约要求 `/api/health` 的 `deliveryContractVersion` 至少为 `4`；旧服务端会在启动 Codex 前明确拒绝。服务器临时执行无需 Mac 代理在线，但要求服务端 Git、Codex、凭据保险库及主机白名单配置完成。

需要手工排障时仍可执行同一脚本：

```bash
npm run deliver:local -- \
  --api https://8.145.45.84:8787 \
  --work-item REQ-1137 \
  --repo repo-1 \
  --path /Users/chenhuaqu/sme/sme-main \
  --branch dev-harvey \
  --run \
  --push
```

脚本会在客户端校验绝对路径、Git 根目录、分支、origin 和干净工作区，生成
`delivery-artifacts/<work-item>/codex-prompt.md`，然后在该目录运行 `codex exec`。
Codex 在 `workspace-write` 沙箱中只负责改代码和生成证据，不执行 Git 提交；
Codex 退出后由 runner 检查非 Markdown 代码变更、设计报告和集成报告，再统一创建本地提交。
只有显式增加 `--push` 才会推送；非交互式推送还需要 `--yes`。项目内 skill 位于
`skills/orbit-local-delivery/SKILL.md`。执行成功后脚本会把真实 commit、路径和分支回写
`POST /api/pipelines/local`，平台会按现有规则更新工作项交付状态并处理飞书缺陷解决回写。
一键执行无论成功、失败，还是因未启用自动提交而没有创建提交，都会写入一条流水线记录；
失败记录保留实际失败阶段和原始错误，便于在「交付流水线」中追溯本次代码修订。

本机代理执行一键交付时，会把连通性校验阶段已经读取的仓库配置与交付上下文（含需求拆解、设计稿、
截图等）以 `0600` 权限写入临时 JSON，并通过 `ORBIT_DELIVERY_BOOTSTRAP_FILE` 传给 `deliver:local`；
子进程读取后立即删除该文件，避免重复请求平台导致瞬时连接超时。手工直接运行 `deliver:local` 时
没有这个变量，脚本仍会自行读取平台，并使用与代理相同的 TLS 配置。

该 skill 强制使用本地命令/API、工作区文件或本地导入队列，并要求在 `web/` 或 `lua/` 下遵守最近的 `AGENTS.md`。
本地编译上传优先直接执行项目原生命令：Web 读取 `web/package.json` 的构建脚本，Lua 读取
`lua/tools/package.json` 的 `tar:*` 与 `my*` 脚本；远端设备地址使用仓库配置，用户名和密码使用账号中心中
平台为“设备”的加密账号，仅在下发给已授权本机代理时解密；自动上传直接调用 `yarn myac`/`yarn myacweb`
等项目脚本，并把配置值追加为脚本参数。平台只在测试验收通过后推送配置分支，生产设备升级等其他外部写入会先请求确认。

### 组织级 coding-skills

已从 `http://cloudgit.rj.link/agentic-coding/coding-skills.git`（`main`）接入 9 个 Skill，安装到 `~/.codex/skills`：

- 流程编排：`sdd`
- 需求到交付：`grill-with-req`、`spec-design`、`task-breakdown`、`task-implement`、`verification-evidence`、`code-review`
- 架构知识：`design-to-l1`、`design-to-l2`

SME 官方说明以《天枢 Forge｜工程 Skill 使用手册》（2026-10-29 基线）为准：
`https://ruijie.feishu.cn/wiki/Z6yYwTkJfiteT0k5vKHcbtPFnad`。正式阶段链为
`clarify-requirements → tech-design + case-design → implementation + Web/Lua 专项 → integration-test → e2e-test → aicr-workflow → aicr-commit/aicr-pr`；
SME 本地入口包含 `i18n-playwright-mcp-screenshot`、`performance-optimization`、
`rule-management-lua`、`sensitive-keyword-management`、`switch-lua-debug-deploy`。
工作项详情生成的指令会同时包含官方阶段链与当前本地已安装链；未安装的 Skill 只能按阶段契约手工执行，不能声称为已调用。`$sdd` 仅作为本地可选编排器，不再作为 SME 权威流程。

提交阶段按 sme-main 的 `/aicr-commit`（Codex 中为 `$aicr-commit`，未暴露时按契约手工执行）
收口：读取 `.claude/skills-overlay/aicr-commit/SKILL.md`、`.claude/skills/aicr-workflow/SKILL.md`
和 `.claude/skills/aicr-pr/references/title-rules.md`，暂存区 AICR 报告必须
`approved: true`，提交文案使用 `【缺陷修复】` / `【需求实现】` / `【工程】` 等统一前缀。
代码仍由客户端 runner 统一提交，Codex 不执行 Git 提交或推送，避免绕过工作区与报告校验。
模式切换类需求的设计基线为 `web/docs/ldd/SME-模式切换-LDD.md`，交付指令会要求先读 LDD，
再沿 `web/components/views/modeSwitch`、`lua/luci/modules/mode_switch`、菜单注册和接口文档核对实现。

新安装的 Skill 从下一轮 Codex 对话开始进入可发现列表。

技能源保留在 `~/.coding-skills/source`，后续更新命令：

```bash
node ~/.coding-skills/source/bin/skill.cjs update \
  --dir ~/.codex/skills \
  --source http://cloudgit.rj.link/agentic-coding/coding-skills.git \
  --ref main
```

## 说明

当前业务数据由 SQLite 持久化，前端通过 `/api` 读取和写入。交付阶段只由客户端 runner 或真实外部适配器回写；服务端不再按计时器自动推进，也不再提供模拟交付入口。构建、设备升级和测试只有在对应证据文件存在时才会成为成功状态。账号密码使用 AES-256-GCM 加密存储，接口只返回掩码提示，不返回明文或密文。

当前 Git 链路会读取仓库配置的客户端路径。跨服务器部署时，页面一键请求本机代理，由代理在代码所在客户端执行路径/分支校验、Codex、提交和可选推送，再把真实 commit 回写平台。没有客户端代码变更、提交或证据文件的运行不会被记为成功；旧版 `triggered_by=系统` 的流水线在页面上会标注“无客户端执行证据”。交付推送成功后会复用账号中心的内部编译能力，通过已配置的编译账号读取 Jenkins 任务参数并触发构建；流水线编译阶段记录的是触发结果，实际构建结果以 Jenkins 为准。未推送代码或未配置编译账号时不会触发内部编译，也不会阻断其余交付阶段。设备升级服务仍为本地交付平台适配层。飞书项目支持官方 Meegle CLI 外部同步、抓包 Token 直连和旧插件凭据兼容，包含真实 Token 校验、工作项同步、事件回调和飞书缺陷解决回写。后续可在 `server/services/` 中继续替换其余外部系统适配器，数据库与 API 契约可保持不变。

本机已有的 `sme-main` 检出位于 `~/sme/sme-main`。客户端路径按仓库配置保存，平台中的 skill 指令会使用该路径执行本地设计、编码、集成验证、构建与测试。

当前默认接入的项目地址：

- Git 仓库：`http://cloudgit.rj.link/sme/sme-main.git`
- 飞书需求平台：`https://project.feishu.cn/rjcloud/story/homepage`
- 飞书缺陷平台：`https://project.feishu.cn/rjcloud/issue/homepage`

后续接入真实系统时，分别对接 Git 服务、飞书开放平台、`sm-web`/RGOS 编译系统、AC/AP 与交换机升级服务和自动化测试平台；前端状态层已经通过 `src/api.ts` 与后端解耦。
