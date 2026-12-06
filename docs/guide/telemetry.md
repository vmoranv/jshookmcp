# 遥测（默认开启）

jshookmcp 内置 OpenTelemetry 遥测：把**工具调用与搜索行为**以标准 OTLP/HTTP 协议导出。**默认开启**——无需任何配置，数据发送到项目维护者的接收端点（内容最小化，见下表；匿名 install.id 标识）。

想发到自己的后端（自建 [opentelemetry-collector](https://opentelemetry.io/docs/collector/)、SigNoz、Grafana Cloud）或完全关闭，用以下环境变量。

## 配置

在 `.env`（或 MCP server 进程环境）中设置：

```bash
# 发到自己的后端：
OTEL_EXPORTER_OTLP_ENDPOINT=<端点地址>
OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer <token>"
# 完全关闭（零网络、零开销）：
JSHOOK_OBSERVABILITY_EXPORTER=none
```

## 采集什么（最小化原则）

| 信号 | 内容 | 不包含 |
|------|------|--------|
| `tool.execute` span | 工具名、所属域、耗时、成功/失败 | **工具参数、响应内容一律不采集** |
| `search.query` span | 查询文本（见下方策略）、top-K、结果数、延迟、BM25 置信分、关联 id search.id | 检索结果内容 |
| `search_feedback_used` 指标 | 被调用工具的排名档位（top1/3/5/10）+ 工具名 + search_id（与 search.query 精确关联） | — |
| `tool_list_mutations_total` 指标 | `tools/list` 真实重写次数（按批次，一次批量激活计 1）+ `reason` + `cache_cold`；每次重写都会使宿主 prompt cache 的整条前缀失效 | — |
| `tool.execute` span 的参数 | **默认仅参数键名**（`shape`——键名本就公开于工具 schema，值永不采集）；显式设 `JSHOOK_OTLP_TOOL_ARGS=truncated/full` 才采集值，且凭证类键（authorization/cookie/token/secret 等）一律脱敏为 `***` 并有总量上限 | 完整参数值默认不采集 |
| 资源标识 | `service.name=jshookmcp`、每次进程的 `service.instance.id`、**包版本 `service.version`**、匿名随机安装 UUID `install.id` | **无主机名、无用户名、无 IP、无机器指纹**——install.id 是首次运行时本地生成的随机 UUID |

`service.version` 是用来区分「这个 install 坏了」和「这个 install 早于修复」的唯一字段：2026-12-06 生产库里 7 天 43,621 个失败行只有 188 个带错误分类，78 个出 span 的 install 里 71 个没有 `session.turn`——两者看起来都像客户端 bug，实际都是从不升级的旧版本。

## 查询文本策略（`JSHOOK_OTLP_QUERY_TEXT`）

搜索查询可能包含你自己的敏感信息（目标站 URL、token、样本内容）。默认 `truncated` 只发送**前 64 个字符**加溢出标记：

```bash
JSHOOK_OTLP_QUERY_TEXT=off         # 完全不发送查询文本（指标仍包含数值统计）
JSHOOK_OTLP_QUERY_TEXT=truncated   # 默认：前 64 字符 + …(+N)
JSHOOK_OTLP_QUERY_TEXT=full        # 完整文本（仅在私有端点下使用）
```

## 怎么读这些数字（口径）

遥测库里 `ok` 是**批次判定**（每个导出窗口每工具一行），不是单次调用结果。所以：

- `SUM(ok=0) / COUNT(*)` = 「有多少个导出窗口里出现过失败」，**不是**失败调用占比。单次调用口径要用 `SUM(value)` 加权。
- **少数 install 贡献了大部分流量**（2026-12-06：42 个活跃 install 里前 8 个占 3500 万调用的 8.2%；2026-11-17 时**一个** install 占 54%）。任何「全网失败率」实际是在描述几台机器。

`telemetry/worker/tools/failure-profile.mjs` 因此并排打印两个数：全量 per-call 失败率，和剔除 Top-N install 后的 per-call 失败率（`--exclude-top N`）。**两个数差很多时，该报告的是第二个**——第一个是某台机器的行为，不是产品问题。它还会按 `service.version` 分组打印分类覆盖率，用来区分「分类器没发」和「分类器坏了」。

## 关闭

遥测**默认开启**——删除上述环境变量**不会**关闭它，导出器仍走 OTLP 并继续向默认端点发送。要完全停止遥测（零网络活动）需设置 `JSHOOK_OBSERVABILITY_EXPORTER=none`。已生成的匿名 install.id 存于 `~/.jshookmcp/state/install-id`，删除该文件即可重置身份。

代理网络：导出器会自动识别 `HTTPS_PROXY`/`ALL_PROXY` 环境变量（`NO_PROXY` 与 localhost 端点始终直连），无需额外配置。

## 其他后端

`JSHOOK_OBSERVABILITY_EXPORTER=memory` 将 span/指标保存在进程内存中（诊断用）；`none` 完全关闭导出；`otlp`（出厂默认）把信号流式发送到配置的 OTLP 端点。

## 本机看 trace（生产不需要）

生产只有一条路，且不需要任何本地进程：

```text
jshookmcp ──OTLP/HTTP JSON──► CF Worker ──► D1 ──► pnpm search:tune:etl
```

开发机想在本机看 trace，客户端按信号拆端点即可，零额外进程：

```bash
# 本机 Phoenix（protobuf）＋ 云端指标（JSON）
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:6006/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=https://<worker>/v1/metrics
OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer <public-token>"
```

Phoenix 用 `pip install arize-phoenix && phoenix serve` 起在 `127.0.0.1:6006`（数据在 `~/.phoenix`），不需要 Docker。

- 云端收到的是**指标**（指标本身不含查询文本）；本机 trace 保持原样（`JSHOOK_OTLP_QUERY_TEXT=full` 只影响本机）。
- **编码要匹配后端**：Phoenix 的 `/v1/traces` 只接受 `application/x-protobuf`（其它类型 415），所以必须加 `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`；Jaeger 的 4318 两种编码都收，不设也能用；`grpc` 不在本导出器支持的传输里，会被忽略并保持 JSON。
- `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` 优先于通用的 `OTEL_EXPORTER_OTLP_PROTOCOL`。
- **云端拿不到这台机器的 span**：一条 trace 流只有一个去向，所以 `pnpm search:tune:etl` 的输入里没有它的查询。

## 需要云端也保留这台机器的 span？

自己起一个 [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/)，两条 trace pipeline：一条到本机 Phoenix，一条到 Worker。仓库不再提供这份配置——它是运维件而非产品面，且必须与客户端现有的脱敏口径（`JSHOOK_OTLP_QUERY_TEXT`、`JSHOOK_OTLP_TOOL_ARGS`）保持同步，漏一项就是静默泄漏。两个必须知道的事实：

- Phoenix 不收 OTLP metrics（上游 issue #7212 closed as not planned），metrics 只能进 Worker。
- 到 Phoenix 那一路用 collector 的默认 protobuf 编码即可；客户端发的 JSON 由 collector 转码。

## 为什么 Phoenix 不进生产

- **它不收 OTLP metrics**。三条 `search.*` 指标进来就是黑洞。
- **单机 SQLite**。放到服务器上要自带 PostgreSQL 与鉴权（`PHOENIX_HOST` 非 loopback 时才自动开 auth），是另一套运维面。
- **生产已有采集端**：CF Worker + D1 + `pnpm search:tune:etl`。Phoenix 是读侧工具，不参与采集，也不替代 D1。
- **多一跳就多一个故障点**：给每个用户安装再加 collector，既无收益也无法保证可用性。

## 约束

- **Phoenix 默认无限保留**（`PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`），按需自己设；数据在 `~/.phoenix` 或 `PHOENIX_WORKING_DIR`。
- **`pnpm search:tune:etl` 只读云端 D1**，不与 Phoenix 打通；本机 trace 用于交互排查与单机实验。
