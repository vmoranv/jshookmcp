# 工具路由与生命周期

`jshookmcp` 实现了声明式的动态工具路由架构，采用命名空间与按需激活隔离。严禁在调度方硬编码工具签名预期，一切关联依赖和预热必须通过路由总线动态解析。

## 核心路由协议

### 元工具全貌

服务器常驻 11 个元工具，在任何 profile 下都可见。业务工具的发现、激活与执行都经由这一层；下表只解决“该问哪个元工具”，完整协议见相邻小节。

| 元工具              | 回答的问题                                     | 何时调用                                                                                     |
| ------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `search_tools`      | 哪些工具匹配这组关键词？                       | 还不知道工具名，或想按关键词取候选；top_k 默认 10、上限 30，返回条数会按最终相关性截断（可能少于 top_k，默认至少 3 条）；搜索只读，auto_activate 默认关闭 |
| `route_tool`        | 这类任务该按什么顺序用哪些工具？               | 未命中缓存的任务的首个调用；需要带示例参数的推荐                                             |
| `describe_tool`     | 这个工具要什么入参？                           | 已拿到工具名，调用前核对参数                                                                 |
| `activate_tools`    | 这几个指定工具能进当前工具面吗？               | 已知确切工具名，且只需少量工具                                                               |
| `activate_domain`   | 这个域到底有多少工具可用？                     | 需要一整个能力域；大域可能只部分激活，见下节                                                 |
| `deactivate_tools`  | 哪些工具可以从上下文里撤掉？                   | 预算紧张，或切换任务时释放已激活工具                                                         |
| `call_tool`         | 怎么直接执行一个工具？                         | 工具未激活、客户端工具列表没刷新，或只调用一两次不值得激活                                   |
| `coverage_report`   | 本次会话调用过哪些、还有哪些没调用？           | 评估覆盖度、找出没碰过的域；会先加载全部域，并给出目录摘要供跨会话比对                       |
| `list_skills`       | 服务器自带哪些操作指南？                       | 不确定该走哪套流程，或客户端读不了 MCP resources；可用 filter 过滤                            |
| `get_skill`         | 某份指南的全文是什么？                         | 任务命中某份指南（工具选择、配置、遥测、排障）；path 可读技能内的附属文件                    |
| `plan`              | 前 3 步的具体调用是什么？                      | 任务需要多个工具，且想要可以直接执行的步骤（见“一次规划”）                                   |

其中 `coverage_report`、`list_skills`、`get_skill` 不解决“调哪个业务工具”，而是回答服务器的自身状态：运行覆盖度、操作指南索引，以及单份指南的全文。`list_skills` / `get_skill` 不进入可检索目录，只作引导与自检入口。

`search_tools` 返回的 `results[].score` 是 **0–1 的最终相关性分**：完整检索为 blended re-rank 分，精确工具名快路径为按首条归一化的检索分；内部原始检索分不下发。列表内分数单调不增（MMR 为多样性选中的后续结果会与上一条同分）。`top_k` 只是候选预算，返回条数会按该分数截断，可能少于 `top_k`（默认至少 3 条）。

完整检索还会检测分数悬崖：在满足最少条数后，若相邻分差达到首条分数的 0.3 倍、且下一跳已处于弱尾（≤ 首条的 35%），就在该处截断。设 `SEARCH_RESULT_CLIFF_GAP=0` 可关闭动态截断。

域外请求（例如 `book a flight to Tokyo`）返回 `results: []`，而不是名字最接近的逆向工具。只命中通用任务动词（`send`、`create`、`summarize`）或仅出现在描述里的词，不足以建立相关性；查询还必须命中某个工具名、domain、参数，或经同义词关联的能力。少于三个内容词的短查询不启用该门控，因此 `nagivate page` 这类拼写纠正仍然可用。

`route_tool` 的 `recommendations[].score` 使用同一 0–1 口径：检索命中沿用其 blended 分，结构化路由提升的工具置为 `1`，列表内同样单调不增。

`plan` 的 `candidates[].score` 也在 0–1 的 blended 尺度上：seed 直接使用 blended 分，闭包候选按 hop / transition edge 从 seed 分衰减；若传入旧版原始检索分（>1），planner 会按最大 seed 归一化后再计算。`steps[].score` 与对应 candidate 同值，便于直接按步骤展示置信度。

### 一次规划

任务需要**多个**工具时，用一次调用规划，而不是逐跳发现：

```yaml
Tool: plan
Args: { task: '抓取登录请求并找到签名它的函数' }
```

`plan` 返回前 3 步，每步都是可直接执行的 `call_tool` 调用：种子取检索 top-12，沿策展的转移图展开两跳，再按激活预算剪枝。它**不激活任何工具**——`call_tool` 本身不需要激活。某一步失败时，带 `failure: { tool, error }` 再调一次：失败的工具被剔除，它的替代分支与前置步骤会重新进入候选池。

### 标准解析流

所有非缓存命中场景的第一顺位调用必须为 `route_tool`，而非组合调用搜索协议。

```yaml
Tool: route_tool
Args:
  task: '劫持并拦截当前页面 /api/login 的 POST 口令'
  context: { autoActivate: true }
```

> `context.autoActivate` 默认为 `false`（防提权的安全默认）：此时 route_tool 仅返回推荐结果，推荐工具**不会**被预热或登记，调用方需再显式调用 `activate_tools`。显式传 `true` 时按推荐排名**逐工具**预热（最多 12 个，不展开整个域）：预热后可经 `call_tool` 直接派发；是否同时进入 `tools/list` 仍由 `MCP_TOOL_LIST_MUTATION_POLICY` 决定。

调用侧抛出意图后，Server 将代理执行：语义匹配 → 依赖树解析 → 按排名逐工具预热（可选登记，受 `MCP_TOOL_LIST_MUTATION_POLICY` 约束）→ 下发附带最佳实践的上下文响应。

::: danger 反模式 (Anti-Pattern)
手动链式调度 `search_tools` → `describe_tool` → `activate_tools` 是未优化的降级链路，将导致极高的 RTT (Round-Trip Time) 延迟和 Token 损耗。仅在探查模式或路由失效时使用。
:::

### 运行时基线模式

全局可用工具面由 `MCP_TOOL_PROFILE` 环境变量映射的内存驻留策略决定。

| Profile 标识      | 驻留域 (Domains)                                                                           | 行为特征                                                           | RTT 损耗 |
| ----------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ | -------- |
| `search`          | （0 域；仅元工具）                                                                                | 极简模式，仅暴露元工具，所有业务域全量依赖 `route_tool` 动态懒加载 | 最高     |
| `workflow` (推荐) | core, browser, canvas, coordination, debugger, encoding, graphql, maintenance, native-emulator, network, session, streaming, tasks, tls-inspector, v8-inspector, webgpu, workflow | 覆盖 90% Web/逆向工作流，核心套件常驻内存                          | 较低     |
| `full`            | 全域静态预载                                                                               | 全量挂载所有工具，抹平按需加载延迟，适于重型静态分析与全栈审计     | 零       |

### 域级激活的部分语义

`activate_domain` 的响应里 `success` 只是个粗粒度布尔（只在 `rejected` 时为 false），真正说清“这个域你到底拿到了多少”的是 `status`：

| `status`   | 含义                                       | 附带字段                                                        |
| ---------- | ------------------------------------------ | --------------------------------------------------------------- |
| `full`     | 域内工具全部可用，`activationRatio` 为 1   | `skipped` 为空数组；`recommendedSubset` 与 `nextAction` 不出现  |
| `partial`  | 一部分工具落地，其余放不进预算             | `skipped`、`recommendedSubset`、`nextAction` 均在               |
| `rejected` | 一个都没能激活                             | 同上；`success` 为 false                                        |

- `success` 仍保留，但只在 `rejected` 时为 false——`partial` 同样是 `true`。
- `activationRatio` 是“已覆盖 / 域内工具总数”，保留 4 位小数。
- `skipped` 的每一项形如 `{ tool, reason: 'budget' }`：放不进预算的工具名，目前唯一的原因是预算。
- `recommendedSubset` 是按清单顺序、能放进当前预算的前缀工具名列表，可直接交给 `activate_tools`。
- `nextAction` 是一句话：跳过了多少个、为什么，以及两条出路——用 `call_tool` 直接跑被跳过的工具，或调高预算（见配置页的 `MCP_TOOL_ACTIVATION_BUDGET_TOKENS` / `MCP_TOOL_MAX_ACTIVE_TOOLS`）。

默认 `search` profile 下的实测：`activate_domain("browser")` 返回 `status: partial`、`activationRatio: 0.5882`（激活 50/85）、`skipped` 35 项、`recommendedSubset` 50 个工具名。

拿到 `partial` 时不要把该域当成全部可用：缺口用带工具名的 `call_tool` 补（它不需要激活），或先用 `deactivate_tools` 腾出预算、再按 `recommendedSubset` 激活。想先看代价而不改状态，传 `precheck: true`：返回 `wouldActivate` / `wouldEvict` 与预算投影。

---

## 编排与防重入规约

调度多工具执行时，必须遵守浏览器的状态一致性抽象边界：

- **并发读取准入**：状态无关探针（如 `page_local_storage(action=get)`, `page_cookies(action=get)`, `network_get_requests`）支持安全的大规模并行调用。
- **副作用硬互斥**：DOM 突变（`page_click`, `page_type`）、认证状态转移（例如验证码滑动、SSO 重定向）具备强副作用，并发下发会导致竞争冒险与幽灵触发，必须同步阻塞调用。
- **持久化上下文隔离**：优先使用 `run_extension_workflow` 调度当前可用的抓包型外部 workflow，或直接组合 `network_export_har` 与请求采集工具完成归档。目标是把 HAR 与请求上下文落盘，便于断开连接后重建 Context，而不是把某个历史 workflow ID 写死在调度侧。
