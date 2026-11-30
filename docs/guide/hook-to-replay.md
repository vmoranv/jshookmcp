# Hook 到重放：不改应用改行为

Hook 的目的只有一个：**快速回答"这个调用，换成这些值，会不会得到我想要的结果"**。本文给的是这个循环——在网络层埋钩子、只改一处、重放、读结果——以及它骗你的两种方式。

## 前置条件

- 注入任何 preset 之前必须有会话（`instrumentation_session`，`action: "create"`）；preset 是会话级的。
- 页面已经处于你想测的状态。在 `about:blank` 上埋的钩子只有在作为持久脚本注入时才可能跨导航存活。
- 服务端若跑在 `search` 档位，先激活 `instrumentation`、`network`、`browser`，或从 `route_tool` 起步。

## 选层

| 层 | 什么时候用 | 代价 |
| --- | --- | --- |
| 网络拦截（`network_intercept`） | 想改应用**看到的响应**，而不是发请求的代码 | 最低；页面里不跑 JS，也没有东西要拆 |
| 页面内 JS 钩子（`ai_hook` 自带代码，或 `console_inject` 的 `type: "fetch"`/`"xhr"`） | 需要在参数被序列化**之前**拿到，或要改页面内部算出来的值 | 中等；钩子写坏了后续每一步都受影响 |
| 持久替换脚本（`script_replace_persist`） | 同一个 bundle 每次导航都加载，你在验证一处固定修改 | 最高；它改变了整个会话里的应用 |

从上往下选。"我需要 hook fetch"的直觉，多数其实是改响应的问题，而 `network_intercept` 配一条 `interceptAction: "fulfill"` 规则就是一行答案，还不会污染页面。

## 第 1 步：埋钩子，并先证明它真的触发了

```text
instrumentation_session     { action: "create" }
hook_preset                 { listPresets: true }
instrumentation_hook_preset { sessionId, preset: "eval" }
```

`preset` 用内置钩子 id（`hook_preset` 加 `listPresets: true` 会连同描述一起列出，例如 `eval`、`settimeout`、`proxy`、`anti-debug-bypass`）。**没有** `fetch`/`xhr` 预设：这两类调用要么用 `ai_hook` 注入自己的钩子代码，要么用 `console_inject` 的 `type: "fetch"`/`"xhr"` 观察。写错的 id 不会静默——返回 `success: false` 并附 `availablePresets`；`customTemplate` 是用来安装自己的可复用钩子体的，不是用来探列表的。

`captureStack: true` 与 `logToConsole: true` 就是为会话头五分钟准备的：确认钩子活着、以及从哪儿被调用。之后就关掉；在热路径上抓栈能把 3 秒的加载拖成 30 秒。

**决策点。** 预期动作之后没有任何命中？应用没用 fetch/xhr 发这个请求——可能是 `sendBeacon`、WebSocket 帧或 Service Worker。先用 `network_get_requests` 确认这条请求到底存在，再怀疑钩子。

## 第 2 步：只改一处

钩子的职责是改参数，改动要小到能归因：

- 每次只改一个查询参数或一个请求体字段。
- 把原值先记下来（或先抓一份），免得"改后"让你意外之后再找不回"改前"。
- 不要在钩子里改一次、后面重放又改一次——否则你无法说清是哪次改动起了作用。

## 第 3 步：重放并读结果

重放有两种，回答的是不同问题：

| 问题 | 工具 | 说明 |
| --- | --- | --- |
| 服务端会不会接受这个请求 | `network_replay_request` | 完全绕过页面，证明的是线格式 |
| 应用拿到这份数据后行为是否正确 | 让页面自己发，钩子保持武装 | 证明的是客户端路径；钩子此刻必须还活着 |

`network_replay_request` 支持 `bodyPatch` / `headerPatch` / `urlOverride`，先带 `dryRun: true`。注意重放不执行页面代码，所以钩子对它没有影响——上面两行是两个独立实验，不是先后步骤。

## 第 4 步：拆钩子，或留下记录

销毁会话（`instrumentation_session`，`action: "destroy"`），并移除任何持久替换。留着的钩子不是中性的：下一个人调试这个页面时，会怀疑自己看到的一切。

如果这次钩子产出了值得保留的结果，就导出——`export_hook_script` 写出可运行脚本，证据图里保留脚本、端点与结果之间的关联（先 `evidence_query`，再 `evidence_chain`）。

## 这个循环骗你的两种方式

1. **钩子没跑，但什么都没报错。** preset 挂到了别的会话，或脚本注入后页面导航走了——既无错误也无效果。任何结果解读之前，先确认第一次命中。
2. **重放过了，应用还是失败。** 重放不带页面自身的加工（cookie、Service Worker 改写、重试包装）。重放通过只证明服务端接受这个载荷，不证明客户端能产出它。

## 不要做什么

- 不要一边 hook `fetch` 一边又用 `network_intercept` 改响应，那是在同时调两层。
- 不要在压测或长爬虫上留着 `captureStack`。
- 不要把带钩子的运行当成生产行为的证据——明确写出这次运行装了哪个钩子。
