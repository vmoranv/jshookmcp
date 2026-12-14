# 配置参考

jshookmcp 的所有参数都有内建默认值，大多数用户无需额外配置。如需覆盖，根据安装方式选择：

## 配置传入方式

### npx / MCP 用户（无需 `.env` 文件）

在 MCP 客户端配置的 `env` 字段中传入环境变量：

```json
{
  "mcpServers": {
    "jshook": {
      "command": "npx",
      "args": ["-y", "@jshookmcp/jshook@latest"],
      "env": {
        "MCP_TOOL_PROFILE": "workflow",
        "npm_config_omit": "optional",
        "PUPPETEER_HEADLESS": "true"
      }
    }
  }
}
```

需要可选的 ONNX、Z3、Binaryen、Camoufox 或 Playwright 运行时时，移除
`npm_config_omit`。

### 源码开发者

Clone 仓库后，在项目根目录创建 `.env` 文件（参考 `.env.example`）。运行时自动加载，未设置的变量回退到 `src/utils/config.ts` 中的内建默认值。

> `.env.example` 只是模板，不会被运行时加载。实际读取的是仓库根目录的 `.env`。

## 配置项总表

当前运行时配置以 `src/utils/config.ts` 为准。仓库当前不读取 `DEFAULT_LLM_PROVIDER`、`OPENAI_*`、`ANTHROPIC_*` 这些历史文档里出现过的变量。

### 1. 浏览器与 Puppeteer

| 变量                         | 作用                                       | 默认值 / 典型值                                |
| ---------------------------- | ------------------------------------------ | ---------------------------------------------- |
| `PUPPETEER_HEADLESS`         | 是否以无头模式启动浏览器。                 | 代码默认 `false` |
| `PUPPETEER_TIMEOUT`          | Puppeteer 默认超时（毫秒）。               | `30000`                                        |
| `PUPPETEER_EXECUTABLE_PATH`  | 显式指定浏览器可执行文件路径。             | 无默认值                                       |
| `CHROME_PATH`                | 作为浏览器路径的备用变量。                 | 无默认值                                       |
| `BROWSER_EXECUTABLE_PATH`    | 再一个浏览器路径备用变量。                 | 无默认值                                       |
| `BROWSER_IDLE_TIMEOUT_MS`    | 浏览器空闲后关闭 jshook 启动的实例，或断开外部 attach；`0` 表示禁用。 | `300000` |
| `BROWSER_PROTOCOL_TIMEOUT_MS` | CDP 协议层单次调用的超时上限。慢速远程浏览器或高延迟链路上的操作需要调大；进程挂死不走这个超时，由调用侧超时兜底。 | `60000` |
| `CAPTCHA_SCREENSHOT_DIR`     | CAPTCHA 识别失败时的截图落盘目录。         | `./screenshots/captcha`                        |
| `MCP_SCREENSHOT_DIR`         | 常规截图输出根目录（仍受项目根路径约束）。 | `./screenshots`                                |
| `MCP_DEBUGGER_SESSIONS_DIR`  | debugger session 存储目录。                | `./debugger-sessions`                          |
| `MCP_EXTENSION_REGISTRY_DIR` | extension registry 持久化目录。            | `./artifacts/extension-registry`               |
| `MCP_TLS_KEYLOG_DIR`         | TLS key log 文件目录。                     | `./artifacts/tmp`                              |
| `MCP_REGISTRY_CACHE_DIR`     | 远端扩展 registry 的本地缓存目录。         | `~/.jshookmcp/cache`                           |
| `CAPTCHA_PROVIDER`           | 自动验证码求解的默认 provider。            | `manual`                                       |
| `CAPTCHA_API_KEY`            | 自动验证码求解 provider 的 API Key。       | 无默认值                                       |
| `CAPTCHA_SOLVER_BASE_URL`    | 外部验证码求解服务基址。                   | 无默认值                                       |
| `CAPTCHA_2CAPTCHA_BASE_URL`  | 2Captcha 兼容求解服务备用基址。            | 无默认值                                       |
| `CAPTCHA_ANTICAPTCHA_BASE_URL` | Anti-Captcha JSON Task API 基址。        | 无默认值                                       |
| `CAPTCHA_CAPSOLVER_BASE_URL`   | CapSolver JSON Task API 基址。           | 无默认值                                       |
| `CAPTCHA_DEFAULT_TIMEOUT_MS` | CAPTCHA 默认等待超时。                     | `180000`                                       |
| `CAPTCHA_MIN_TIMEOUT_MS`     | CAPTCHA 最小等待超时。                     | `5000`                                         |
| `CAPTCHA_MAX_TIMEOUT_MS`     | CAPTCHA 最大等待超时。                     | `600000`                                       |
| `CAPTCHA_MAX_RETRIES`        | CAPTCHA 最大求解重试次数。                 | `5`                                            |
| `CAPTCHA_DEFAULT_RETRIES`    | CAPTCHA 默认求解重试次数。                 | `2`                                            |

> `captcha_vision_solve` 和 `widget_challenge_solve` 现在采用显式参数模式。自动化调用时应显式提供 `taskKind`、`siteKey`、`imageBase64`、`callbackName`、`responseSelector`，而不是依赖页面特征自动探测。

### 2. 主程序身份与日志

| 变量                      | 作用                             | 默认值 / 典型值   |
| ------------------------- | -------------------------------- | ----------------- |
| `MCP_SERVER_NAME`         | 进程对外公布的服务名。           | `jshookmcp`       |
| `MCP_SERVER_VERSION`      | 进程对外公布的服务版本。         | `0.1.8`（示例值） |
| `LOG_LEVEL`               | 日志级别。                       | `info`            |
| `RUNTIME_ERROR_WINDOW_MS` | 运行时错误恢复窗口长度（毫秒）。 | `60000`           |
| `RUNTIME_ERROR_THRESHOLD` | 恢复窗口内允许的可恢复错误阈值。 | `8`               |
| `SHUTDOWN_TIMEOUT_MS`     | 优雅关闭超时（毫秒）。           | `20000`           |
| `JSHOOK_INSTANCE_WARN_AT` | 检测到多少个存活 jshook 进程时告警。 | `2`            |
| `JSHOOK_MAX_INSTANCES`    | 存活服务进程硬上限；`0` 表示禁用。 | `0`             |

> 该超时仅限制协作式关闭流程；进程被强制终止（如 `SIGKILL`、任务管理器结束进程）或系统掉电时，无法保证异步清理、驱动卸载或内核回调恢复。涉及内核状态的操作应在正常关闭前显式等待恢复完成。

### 3. 档位、搜索与工具选择

| 变量                                      | 作用                                                  | 默认值 / 典型值           |
| ----------------------------------------- | ----------------------------------------------------- | ------------------------- |
| `MCP_TOOL_PROFILE`                        | 选择工具档位：`search` / `workflow` / `full`。`search` 启动时只注册 11 个元工具，其余域通过 `activate_domain` / `call_tool` 按需启用。 | 默认：`search`            |
| `MCP_TOOL_ACTIVATION_BUDGET_TOKENS`       | `search` 档位下动态激活工具（`activate_domain` / `activate_tools`）的工具定义 token 总预算；超出后剩余工具被跳过并返回 partial activation 提示。基础档位自带的工具不计入。调大后一次调用可以激活更大的域，调小则更早出现跳过。 | `30000`                   |
| `MCP_TOOL_MAX_ACTIVE_TOOLS`               | `search` 档位下动态激活工具的数量上限。与 token 预算共同决定单次 `activate_domain` 能激活多少工具；先触顶的一项会截断其余工具。 | `50`                      |
| `MCP_TOOL_DOMAINS`                        | 手动指定启用域；设置后优先级高于 `MCP_TOOL_PROFILE`。 | 无默认值                  |
| `SEARCH_INTENT_TOOL_BOOST_RULES_JSON`     | 用 JSON 自定义”意图 -> 工具”加权规则。                | 无默认值                  |
| `MCP_DEFAULT_PLUGIN_BOOST_TIER`           | plugin 在 boost 时自动注册的默认档位。                | `full`                    |
| `MCP_SKILLS_DIR`                          | Skills 扩展（SEP-2640）目录：空 = 内置 `<projectRoot>/skills` 指南 + 各插件 root 下 `skills/` 目录聚合（同名技能首定义胜出）；`off` = 禁用扩展；其他路径 = 仅服务该自定义目录（每个子目录需含带 name/description frontmatter 的 SKILL.md）。 | 默认：空（内置 + 插件聚合） |
| `SEARCH_AUTO_ACTIVATE_DOMAINS`            | 搜索后按排名预热命中：只取分数 ≥ `SEARCH_WARM_SCORE_RATIO × top-1` 的前 N 个工具，不再整域激活。默认关闭：搜索是读操作；单次请求传 `auto_activate: true` 可覆盖。仍受 `MCP_TOOL_LIST_MUTATION_POLICY` 约束。 | `false`                   |
| `SEARCH_WARM_SCORE_RATIO`                 | 预热分数门槛，相对本次检索 top-1 的分数。0.35 在 766 条标注 query 上覆盖 86% 的期望工具，工具面仅为 top-10 的 5.3 个。 | `0.35`                    |
| `SEARCH_WARM_MAX_TOOLS_PER_QUERY`         | 单次 `auto_activate` 最多预热的工具数（按排名取前 N）。 | `12`                      |
| `SEARCH_WARM_SET_CAPACITY`                | 进程内 warm 集合上限，按最近使用 LRU 淘汰；被淘汰的 warm 工具卸载路由 handler。 | `128`                     |
| `MCP_TOOL_LIST_MUTATION_POLICY`           | 运行期是否把工具注册进 `tools/list`：`never` / `idle-only` / `always`。注册会改变工具定义，使宿主 prompt cache 整条前缀失效。 | `idle-only` |
| `TOOL_LIST_IDLE_WINDOW_MS`                | `idle-only` 的冷窗口阈值：距上次工具调用超过该毫秒数才认为缓存已冷、允许注册。 | `300000`（5 分钟） |
| `MCP_TOOL_INLINE_ADDITIONS`               | 在 `search_tools` 响应中返回完整 `inlineToolDefinition`，供支持 Anthropic `inline-tools-2026-09-15` beta 的宿主以 `tool_addition` 追加。服务器自身无法发送消息。 | `false` |
| `JSHOOK_OBSERVABILITY_EXPORTER`          | 遥测后端：`none`（零开销 no-op）/ `memory`（进程内缓冲）/ `otlp`（标准 OTLP/HTTP 导出，任意 collector 式端点可接）。 | `none` |
| `JSHOOK_OBSERVABILITY_MAX_SPANS`         | `memory` 后端的 span 窗口上限。                          | `500`                   |
| `JSHOOK_OTLP_QUERY_TEXT`                 | `search.query` span 的查询文本采集策略：`off` / `truncated`（前 64 字符+溢出标记）/ `full`（逆向查询可能内嵌敏感信息，慎用 full）。 | `truncated` |

`SEARCH_AUTO_ACTIVATE_DOMAINS` 默认为 `false`，因此 `search_tools` 是纯读操作：只返回候选工具与定义，不改变 `tools/list`。显式传 `auto_activate: true` 时，按排名预热（或按 `MCP_TOOL_LIST_MUTATION_POLICY` 注册）分数达到 `SEARCH_WARM_SCORE_RATIO × top-1` 的前 `SEARCH_WARM_MAX_TOOLS_PER_QUERY` 个命中，**不做域级展开**：整域激活会按目录顺序吃光预算，并驱逐触发这次检索的那条命中（实测 top-1 存活率 17%，期望覆盖率 0.20；按排名预热以约 1/9 的工具量达到 0.86）。预热集合受 `SEARCH_WARM_SET_CAPACITY` 约束，按使用情况 LRU 淘汰并卸载路由 handler。

搜索为纯词法实现：`SEARCH_VECTOR_*` 与 `JSHOOK_EMBEDDING_*` 变量已随 dense 路径移除。

`route_tool` 的 `context.autoActivate` 复用同一预热机制，但**不对推荐结果施加分数门槛**：推荐列表本已由 router 策展并按 `maxRecommendations` 截断（默认 5），逐工具预热最多 `SEARCH_WARM_MAX_TOOLS_PER_QUERY` 个。766 条任务实测：原域级激活每任务 38.7 个工具 / 6,720 token / 18.7 次驱逐，top-1 推荐仅存活 63.8%，53% 的任务丢掉了自己的推荐；逐工具预热为约 5 个推荐 / 978 token，期望覆盖率 0.55（域级 0.45）。

#### 工具面变更与 prompt cache

宿主 prompt cache 的前缀顺序是 `tools → system → messages`：任何工具定义改动（增删、改名、参数变更、重排）都会使**整条前缀**失效（写入按 1.25× 计费，读取按 0.1×）。因此激活遵循 `MCP_TOOL_LIST_MUTATION_POLICY`：`never` 只预热 dispatch 路径，`idle-only` 只在缓存冷窗口内注册，只有 `always` 维持旧行为。未注册的工具仍可经 `call_tool({ name, args })` 调用；`search_tools` / `activate_domain` 的响应回传 `registered` / `warmed` / `mutatedToolList` / `cacheCold`，便于判断这次变更是否付出了缓存代价。

支持 Anthropic `inline-tools-2026-09-15` beta 的宿主可置 `MCP_TOOL_INLINE_ADDITIONS=1`：`search_tools` 会返回 `inlineToolDefinition`，由宿主以 mid-conversation system message 的 `tool_addition` 追加，`tools` 数组保持首轮原样，只有新增消息计入新输入。MCP 协议没有消息级写入能力，服务器只能提供定义载荷，注入由宿主完成。

### 4. 传输、HTTP 与安全

| 变量                              | 作用                                                   | 默认值 / 典型值    |
| --------------------------------- | ------------------------------------------------------ | ------------------ |
| `MCP_TRANSPORT`                   | 选择传输模式：`stdio` 或 `http`。                      | `stdio`            |
| `MCP_HOST`                        | HTTP 模式监听地址。                                    | `127.0.0.1`        |
| `MCP_PORT`                        | HTTP 模式监听端口。                                    | `3000`             |
| `MCP_AUTH_TOKEN`                  | 开启 Bearer Token 认证。                               | 无默认值           |
| `MCP_PROJECT_ROOT`                | 项目根路径：相对输出路径（截图、debugger session、artifact）与输出白名单都以它为基准。设置错误会让输出落到别处，或被 `isInside` 校验拒绝。 | 包根目录；npx 调用时为进程 cwd |
| `MCP_REQUEST_STATE_SECRET`        | requestState token 的密钥材料（≥16 字符，经 SHA-256 派生 AES-256-GCM 密钥；更短的值按未设置处理）。多实例共享 token 或要求重启后仍有效时必须设置同一值。 | 无默认值（每进程随机密钥） |
| `MCP_ALLOW_INSECURE`              | 当绑定非 localhost 时，是否允许无 token 的不安全模式。 | 默认关闭           |
| `MCP_MAX_BODY_BYTES`              | HTTP JSON 请求体大小上限。                             | `10 * 1024 * 1024` |
| `MCP_RATE_LIMIT_WINDOW_MS`        | HTTP 限流窗口时长。                                    | `60000`            |
| `MCP_RATE_LIMIT_MAX`              | HTTP 限流窗口内最大请求数。                            | `60`               |
| `MCP_HTTP_REQUEST_TIMEOUT_MS`     | HTTP 请求超时。                                        | `30000`            |
| `MCP_HTTP_HEADERS_TIMEOUT_MS`     | HTTP headers 超时。                                    | `10000`            |
| `MCP_HTTP_KEEPALIVE_TIMEOUT_MS`   | HTTP keep-alive 超时。                                 | `60000`            |
| `MCP_HTTP_FORCE_CLOSE_TIMEOUT_MS` | 连接强制关闭前的等待时间。                             | `5000`             |
| `MCP_RATE_LIMIT_ENABLED`          | 设为 `false` / `0` 可关闭 HTTP 限流。                  | 默认开启           |
| `MCP_TRUST_PROXY`                 | 设为 `true` / `1` 信任 `X-Forwarded-For` 头。          | 默认关闭           |
| `MCP_HEALTH_VERBOSE`              | 设为 `true` / `1` 启用详细 health-check 输出。         | 默认关闭           |

多个 Agent 共用一个进程时，先运行 `pnpm build && pnpm daemon`，再让所有 MCP 客户端连接
`http://127.0.0.1:3000/mcp`。HTTP transport 会按 `Mcp-Session-Id` 分离请求和响应路由，
同时共享缓存与浏览器运行时。仅在 localhost 使用时可以不设 token；绑定到其他
地址前必须配置 `MCP_AUTH_TOKEN`。

#### 浏览器 session 与 worker

以下配置控制单个 server 进程中的浏览器请求上限：

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `MCP_BROWSER_SESSION_QUEUE_MAX_PENDING` | 当前进程最多排队的浏览器请求数。 | `256` |
| `MCP_BROWSER_SESSION_QUEUE_MAX_PENDING_PER_SESSION` | 单个 session 最多排队的请求数。 | `16` |
| `MCP_BROWSER_SESSION_QUEUE_WAIT_TIMEOUT_MS` | 请求最长排队时间，单位毫秒。 | `180000` |
| `MCP_BROWSER_SESSION_SCHEDULER_QUANTUM_MS` | 调度时间片，单位毫秒。 | `250` |
| `MCP_BROWSER_SESSION_SCHEDULER_AGING_MS` | 排队 session 提升优先级前的等待时间。 | `15000` |
| `MCP_BROWSER_SESSION_EXPECTED_CONCURRENCY` | 预期同时活跃的 session 数。 | `10` |
| `MCP_BROWSER_SESSION_RESERVED_PENDING_PER_SESSION` | 为每个预期 session 保留的排队槽位。 | `1` |
| `MCP_BROWSER_SESSION_COST_EWMA_ALPHA` | 耗时估算更新系数，取值大于 `0` 且不超过 `1`。 | `0.2` |

运行多个 browser worker 时使用以下配置：

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `MCP_BROWSER_FLEET_WORKER_ID` | 当前 worker 的 ID。 | `local` |
| `MCP_BROWSER_FLEET_WORKERS_JSON` | 包含全部 worker 的 JSON 数组。 | `[{"id":"local"}]` |
| `MCP_BROWSER_FLEET_VIRTUAL_NODES` | 每单位 worker 权重使用的路由条目数。 | `128` |
| `MCP_BROWSER_FLEET_LEASE_TTL_MS` | session 分配有效期，必须大于请求最长排队时间。 | `600000` |
| `MCP_BROWSER_FLEET_MAX_LOCAL_LEASES` | 当前 worker 最多保留的 session 与 session 资源数。 | `4096` |

每个进程使用相同的 worker 数组，并分别设置自己的 worker ID：

```dotenv
# worker-a
MCP_BROWSER_FLEET_WORKER_ID=worker-a
MCP_BROWSER_FLEET_WORKERS_JSON=[{"id":"worker-a","endpoint":"http://10.0.0.11:3000"},{"id":"worker-b","endpoint":"http://10.0.0.12:3000"}]
```

需要停止向某个 worker 分配新 session 时，将它的 `accepting` 设为 `false`。多 worker 模式还需要
在 server 启动前通过 `@jshookmcp/jshook/fleet-api` 注册共享 store；单 worker 模式不需要额外配置。

### 5. 扩展目录、签名与 registry

| 变量                            | 作用                                                                       | 默认值 / 典型值                                                                |
| ------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `MCP_PLUGIN_ROOTS`              | 逗号分隔的 plugin 根目录列表。                                             | 常见示例：`./plugins,./dist/plugins`                                           |
| `MCP_WORKFLOW_ROOTS`            | 逗号分隔的 workflow 根目录列表。                                           | 常见示例：`./workflows`                                                        |
| `MCP_PLUGIN_ALLOWED_DIGESTS`    | plugin 预导入 SHA-256 allowlist。                                          | 无默认值                                                                       |
| `MCP_PLUGIN_SIGNATURE_REQUIRED` | 是否强制要求 plugin 签名。                                                 | 生产环境默认趋严                                                               |
| `MCP_PLUGIN_STRICT_LOAD`        | 是否启用严格扩展加载策略。                                                 | 生产环境默认趋严                                                               |
| `EXTENSION_REGISTRY_BASE_URL`   | `browse_extension_registry` / `install_extension` 用的扩展 registry 基址。 | 无默认值；未设置时这两个工具直接报错，须显式配置                               |
| `JSHOOK_ALLOW_DANGEROUS_CAPABILITIES` | 放行宿主代码执行类工具：`install_extension`、`extension_install`、`extension_reload`、`reload_extensions`、`nemu_bind_*` / `nemu_session_load`、`frida_run_script`、`inject_dll` / `inject_shellcode` / `memory_inject_*`。未开启时这些工具返回 `code: PERMISSION`。 | 默认关闭；`install_extension` 必须开启才能用 |

### 6. 外部桥接与平台端点

| 变量                    | 作用                                   | 默认值 / 典型值                     |
| ----------------------- | -------------------------------------- | ----------------------------------- |
| `BURP_MCP_SSE_URL`      | Burp 官方 MCP SSE bridge 地址。        | `http://127.0.0.1:9876/sse`         |
| `GHIDRA_BRIDGE_URL`     | Ghidra REST bridge 端点。              | `http://127.0.0.1:18080`            |
| `GHIDRA_BRIDGE_TCP_PORT` | Ghidra TCP bridge（pip 安装的 ghidra_bridge 监听端口）连接端口，仅连回环地址。bridge 不在默认端口监听时修改。 | `4768` |
| `GHIDRA_BRIDGE_TCP_TIMEOUT_MS` | 单条 Ghidra bridge eval/exec 请求的超时。反编译等慢操作需要调大，否则先于 Ghidra 侧完成而超时。 | `120000` |
| `IDA_BRIDGE_URL`        | IDA Pro bridge 端点。                  | `http://127.0.0.1:18081`            |
| `DEFAULT_DEBUG_PORT`    | 默认调试端口。                         | `9222`                              |

### 7. 缓存、Token 预算与性能

| 变量                                  | 作用                         | 默认值 / 典型值                   |
| ------------------------------------- | ---------------------------- | --------------------------------- |
| `ENABLE_CACHE`                        | 是否启用磁盘缓存。           | 代码默认 `false` |
| `CACHE_DIR`                           | 缓存目录。                   | `.cache`                          |
| `CACHE_TTL`                           | 缓存 TTL（秒）。             | `3600`                            |
| `CACHE_GLOBAL_MAX_SIZE_BYTES`         | 全局缓存大小上限。           | `524288000`                       |
| `TOKEN_BUDGET_MAX_TOKENS`             | Token 预算总上限。           | `200000`                          |
| `DETAILED_DATA_DEFAULT_TTL_MS`        | 详细数据默认 TTL。           | `1800000`                         |
| `DETAILED_DATA_MAX_TTL_MS`            | 详细数据最大 TTL。           | `3600000`                         |
| `DETAILED_DATA_SMART_THRESHOLD_BYTES` | 详细数据自动摘要阈值。       | `51200`                           |
| `MAX_CONCURRENT_ANALYSIS`             | 最大并发分析数。             | `3`                               |
| `MAX_CODE_SIZE_MB`                    | 分析阶段允许的最大代码体积。 | `10`                              |
| `jshook_IO_CONCURRENCY`               | I/O 并发上限。               | `4`                               |
| `jshook_CPU_CONCURRENCY`              | CPU 并发上限。               | `2`                               |
| `jshook_CDP_CONCURRENCY`              | CDP 并发上限。               | `2`                               |

### 8. Worker 池与并发调度

| 变量                             | 作用                      | 默认值 / 典型值 |
| -------------------------------- | ------------------------- | --------------- |
| `WORKER_POOL_MIN_WORKERS`        | Worker 池最小 worker 数。 | `2`             |
| `WORKER_POOL_MAX_WORKERS`        | Worker 池最大 worker 数。 | `4`             |
| `WORKER_POOL_IDLE_TIMEOUT_MS`    | Worker 空闲回收超时。     | `30000`         |
| `WORKER_POOL_JOB_TIMEOUT_MS`     | Worker 单任务超时。       | `15000`         |
| `PARALLEL_DEFAULT_CONCURRENCY`   | 默认并发执行数量。        | `3`             |
| `PARALLEL_DEFAULT_TIMEOUT_MS`    | 默认并发任务超时。        | `60000`         |
| `PARALLEL_DEFAULT_MAX_RETRIES`   | 默认并发重试次数。        | `2`             |
| `PARALLEL_RETRY_BACKOFF_BASE_MS` | 默认并发重试退避基数。    | `1000`          |

### 9. 外部工具 / 沙箱 / 符号执行

| 变量                                | 作用                          | 默认值 / 典型值 |
| ----------------------------------- | ----------------------------- | --------------- |
| `EXTERNAL_TOOL_TIMEOUT_MS`          | 外部工具执行总超时。          | `30000`         |
| `EXTERNAL_TOOL_PROBE_TIMEOUT_MS`    | 外部工具探测超时。            | `5000`          |
| `EXTERNAL_TOOL_PROBE_CACHE_TTL_MS`  | 外部工具探测缓存 TTL。        | `60000`         |
| `EXTERNAL_TOOL_FORCE_KILL_GRACE_MS` | 外部工具强杀前的 grace 时间。 | `2000`          |
| `EXTERNAL_TOOL_MAX_STDOUT_BYTES`    | 外部工具 stdout 最大字节数。  | `10485760`      |
| `EXTERNAL_TOOL_MAX_STDERR_BYTES`    | 外部工具 stderr 最大字节数。  | `1048576`       |
| `SANDBOX_EXEC_TIMEOUT_MS`           | 沙箱执行超时。                | `5000`          |
| `SANDBOX_MEMORY_LIMIT_MB`           | 沙箱内存上限。                | `128`           |
| `SANDBOX_STACK_SIZE_MB`             | 沙箱栈大小。                  | `4`             |
| `SANDBOX_TERMINATE_GRACE_MS`        | 沙箱终止前的 grace 时间。     | `2000`          |
| `SYMBOLIC_EXEC_MAX_PATHS`           | 符号执行最大路径数。          | `100`           |
| `SYMBOLIC_EXEC_MAX_DEPTH`           | 符号执行最大深度。            | `50`            |
| `SYMBOLIC_EXEC_TIMEOUT_MS`          | 符号执行超时。                | `30000`         |
| `PACKER_SANDBOX_TIMEOUT_MS`         | Packer 沙箱超时。             | `3000`          |

### 10. LLM token 与反混淆调优

| 变量                           | 作用                        | 默认值 / 典型值 |
| ------------------------------ | --------------------------- | --------------- |
| `ADV_DEOBF_LLM_MAX_TOKENS`     | 高级反混淆 LLM token 上限。 | `3000`          |
| `VM_DEOBF_LLM_MAX_TOKENS`      | VM 反混淆 LLM token 上限。  | `4000`          |
| `DEOBF_LLM_MAX_TOKENS`         | 通用反混淆 LLM token 上限。 | `2000`          |
| `CRYPTO_DETECT_LLM_MAX_TOKENS` | 加密检测 LLM token 上限。   | `2000`          |

### 11. Workflow 批处理与 bundle 缓存

| 变量                              | 作用                              | 默认值 / 典型值 |
| --------------------------------- | --------------------------------- | --------------- |
| `WORKFLOW_BATCH_MAX_RETRIES`      | workflow 批处理默认最大重试次数。 | `3`             |
| `WORKFLOW_BATCH_MAX_TIMEOUT_MS`   | workflow 批处理默认最大超时。     | `300000`        |
| `WORKFLOW_BUNDLE_CACHE_TTL_MS`    | workflow bundle 缓存 TTL。        | `300000`        |
| `WORKFLOW_BUNDLE_CACHE_MAX_BYTES` | workflow bundle 缓存大小上限。    | `104857600`     |

### 12. 内存操作

| 变量                                 | 作用                          | 默认值 / 典型值 |
| ------------------------------------ | ----------------------------- | --------------- |
| `MEMORY_READ_TIMEOUT_MS`             | 内存读取超时。                | `10000`         |
| `MEMORY_MAX_READ_BYTES`              | 单次内存读取最大字节数。      | `16777216`      |
| `MEMORY_WRITE_TIMEOUT_MS`            | 内存写入超时。                | `10000`         |
| `MEMORY_MAX_WRITE_BYTES`             | 单次内存写入最大字节数。      | `16384`         |
| `MEMORY_DUMP_TIMEOUT_MS`             | 内存 dump 超时。              | `60000`         |
| `MEMORY_SCAN_TIMEOUT_MS`             | 内存扫描超时。                | `120000`        |
| `MEMORY_SCAN_MAX_BUFFER_BYTES`       | 内存扫描时允许的最大缓冲区。  | `52428800`      |
| `MEMORY_SCAN_MAX_RESULTS`            | 内存扫描最大结果数。          | `10000`         |
| `MEMORY_SCAN_MAX_REGIONS`            | 内存扫描最大 region 数。      | `50000`         |
| `MEMORY_SCAN_REGION_MAX_BYTES`       | 单个扫描 region 最大字节数。  | `16777216`      |
| `MEMORY_INJECT_TIMEOUT_MS`           | 注入操作超时。                | `30000`         |
| `MEMORY_MONITOR_INTERVAL_MS`         | 内存监控轮询间隔。            | `1000`          |
| `MEMORY_VMMAP_TIMEOUT_MS`            | 内存映射查询超时。            | `15000`         |
| `MEMORY_PROTECTION_QUERY_TIMEOUT_MS` | 内存保护属性查询超时。        | `15000`         |
| `MEMORY_PROTECTION_PWSH_TIMEOUT_MS`  | PowerShell 保护属性查询超时。 | `30000`         |
| `NATIVE_ADMIN_CHECK_TIMEOUT_MS`      | 管理员权限检查超时。          | `5000`          |
| `NATIVE_SCAN_MAX_RESULTS`            | Native 扫描最大结果数。       | `10000`         |
| `PROCESS_LAUNCH_WAIT_MS`             | 启动调试进程后的等待时间。    | `2000`          |
| `WIN_DEBUG_PORT_POLL_ATTEMPTS`       | Windows 调试端口轮询次数。                | `20`            |
| `WIN_DEBUG_PORT_POLL_INTERVAL_MS`    | Windows 调试端口轮询间隔。                | `500`           |
| `JSHOOK_INJECTION_ENABLE`            | 放行跨进程内存写入类工具。设为 `1` 才允许调用；未开启时这些工具直接返回错误。 | 默认关闭 |

#### `JSHOOK_INJECTION_ENABLE`

以下工具会改写**另一个进程**的内存，因此需要显式开启 `JSHOOK_INJECTION_ENABLE=1`：

| 工具 | 作用 |
| --- | --- |
| `memory_allocate` / `memory_free` | 远程分配 / 释放可执行内存 |
| `memory_inject_shellcode` / `memory_inject_dll` | 远程线程执行 shellcode、LoadLibrary DLL 注入；ManualMapInjector 执行入口当前 fail-closed，PE 解析仍可离线使用 |
| `inject_dll` / `inject_shellcode`（process 域） | 同上，process 域的另一套入口 |
| `memory_patch_bytes` / `memory_patch_nop` / `memory_patch_undo` | 改写 / 还原目标进程已加载代码的字节 |
| `memory_write_value` / `memory_freeze` / `memory_batch_edit` | 写入 / 持续回写 / 批量改写目标进程内存 |
| `memory_write_history(action=undo/redo)` | 撤销或重放目标进程的内存写入 |
| `memory_write` / `memory_batch_write`（process 域） | 按地址写入原始数据 / 一次性写入多处补丁 |
| `memory_assemble`（`action=assemble_at`） | 汇编并直接写入目标进程；`dryRun` 预览不受门控 |
| `memory_speedhack` | 挂钩目标进程时间 API 以缩放时间 |

只读工具（`memory_read_*`、`memory_scan_*`、`memory_dump`、`memory_pe_*` 等）不受影响。调试器断点（`memory_breakpoint`）是**陷入**而非改写，同样不受门控。

> **破坏性变更**：`memory_patch_bytes`、`memory_patch_nop`、`memory_patch_undo`、`memory_write_value`、`memory_write_history(undo/redo)`、`memory_freeze`、`memory_batch_edit`、`memory_write`、`memory_batch_write`、`memory_assemble(assemble_at)`、`memory_speedhack`、`inject_dll`、`inject_shellcode` 此前**无需**该变量即可调用，现统一要求 `JSHOOK_INJECTION_ENABLE=1`。若你的脚本依赖旧行为，请在 MCP 客户端配置的 `env` 字段或 `.env` 中补上 `JSHOOK_INJECTION_ENABLE=1`。
>
> 这四个工具过去只有 `destructiveHint` 注解、没有环境门控，比已门控的 shellcode/DLL 注入更容易被误用；且 `pid` 可省略——附着浏览器会话时会回退到已附加的 Chrome renderer 进程。

### 13. ADB 桥接与二进制插桩

| 变量                            | 作用                                      | 默认值 / 典型值  |
| ------------------------------- | ----------------------------------------- | ---------------- |
| `ADB_PATH`                      | `adb` 可执行文件路径。                    | `adb`（从 PATH） |
| `ADB_DEFAULT_TIMEOUT_MS`        | ADB 命令默认超时。                        | `30000`          |
| `ADB_SHELL_TIMEOUT_MS`          | ADB shell 命令超时。                      | `60000`          |
| `ADB_WEBVIEW_HTTP_TIMEOUT_MS`   | ADB WebView HTTP 超时。                   | `5000`           |
| `ADB_WEBVIEW_WS_TIMEOUT_MS`     | ADB WebSocket 超时。                      | `10000`          |
| `ADB_VERSION_CHECK_TIMEOUT_MS`  | ADB 版本检查超时。                        | `5000`           |
| `UNIDBG_JAR`                    | Unidbg JAR 文件路径。                     | 无默认值         |
| `JAVA_HOME`                     | Java 运行时路径（Unidbg/Ghidra 使用）。   | 无默认值         |
| `FRIDA_TIMEOUT_MS`              | Frida 插桩超时。                          | `15000`          |
| `GHIDRA_TIMEOUT_MS`             | Ghidra 分析超时。                         | `120000`         |
| `UNIDBG_TIMEOUT_MS`             | Unidbg 模拟超时。                         | `60000`          |

### 14. 域专用调优

| 变量                                 | 作用                                  | 默认值 / 典型值 |
| ------------------------------------ | ------------------------------------- | --------------- |
| `GRAPHQL_MAX_PREVIEW_CHARS`          | GraphQL 响应最大预览字符数。          | `4000`          |
| `GRAPHQL_MAX_SCHEMA_CHARS`           | GraphQL introspection 最大 schema。   | `120000`        |
| `GRAPHQL_MAX_QUERY_CHARS`            | GraphQL 最大查询长度。                | `12000`         |
| `NETWORK_REPLAY_TIMEOUT_MS`          | 网络请求重放超时。                    | `30000`         |
| `NETWORK_REPLAY_MAX_BODY_BYTES`      | 重放请求最大 body 大小。              | `512000`        |
| `NETWORK_REPLAY_MAX_REDIRECTS`       | 重放请求最大重定向次数。              | `5`             |
| `NETWORK_BODY_CACHE_MAX_ENTRIES`     | 响应体缓存最大条目数。                 | `200`           |
| `NETWORK_BODY_CACHE_MAX_BODY_BYTES`  | 单个响应体缓存字节上限。               | `1048576`       |
| `NETWORK_BODY_CACHE_MAX_TOTAL_BYTES` | 响应体缓存总字节预算。                 | `67108864`      |
| `WASM_TOOL_TIMEOUT_MS`               | WASM 工具通用超时。                   | `60000`         |
| `WASM_OFFLINE_RUN_TIMEOUT_MS`        | WASM 离线运行超时。                   | `10000`         |
| `WASM_OPTIMIZE_TIMEOUT_MS`           | WASM 优化超时。                       | `120000`        |
| `EMULATOR_FETCH_GOTO_TIMEOUT_MS`     | 模拟器页面导航超时。                  | `30000`         |
| `DEBUGGER_WAIT_FOR_PAUSED_TIMEOUT_MS`| 等待调试器暂停状态的超时。            | `30000`         |
| `WATCH_EVAL_TIMEOUT_MS`              | Watch 表达式求值超时。                | `5000`          |

### 15. 平台、安全与 Schema

| 变量                       | 作用                                              | 默认值 / 典型值       |
| -------------------------- | ------------------------------------------------- | --------------------- |
| `JSHOOK_REGISTRY_PLATFORM` | 覆盖平台检测（`win32`/`linux`/`darwin`）。        | 自动检测              |
| `JSHOOK_REDACTION_LEVEL`   | 输出脱敏级别（`none`/`standard`/`strict`）。      | `standard`            |
| `JSHOOK_ENABLE_MOJO_IPC`   | 启用 Chromium Mojo IPC 监控。                     | 默认关闭              |
| `JSHOOK_FORCE_LINUX_FALLBACK` | 强制 Linux 浏览器回退行为。                     | 默认关闭              |
| `ALLOW_LOCAL_SSRF`         | 允许本地网络 SSRF 目标。                          | 默认关闭              |
| `MCP_COMPACT_SCHEMA`       | 使用紧凑工具 schema 输出。                        | `true`                |
| `DISCOVERY_STRICT`         | 域 manifest 发现的严格模式。                      | 默认关闭              |
| `JSHOOK_CONNECT_TIMEOUT_MS`| 浏览器连接超时。                                  | `60000`               |
