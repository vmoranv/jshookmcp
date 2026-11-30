# 抓包到签名：重建请求签名

Web 与 App 目标很少卡在端点上，几乎总是卡在客户端随请求发出的那个签名。本文给的是能跑通的顺序：**先抓流量，再锁定携带签名的那一个请求，然后找到构造它的代码，最后用服务端来证明你重建对了。**

端点清单不是重点，决策点才是。

## 前置条件

- 目标页面能从浏览器会话打开（`page_navigate`）。
- 你能对真实服务端重放，而不只是对着 mock —— 最后的验收标准就是服务端的回答。
- 如果服务端跑在 `search` 档位，先一次性激活需要的域（通常是 `network`、`browser`、`debugger`、`instrumentation`），或者直接用 `route_tool` 把整个任务描述交给它。

## 第 1 步：抓包，但要抓对时间窗

```text
network_enable            → 开始抓包
page_navigate / page_click → 触发会签名的交互
network_get_requests      → 用 urlRegex + method 过滤，再看最后几条
```

**先过滤再读**。真实应用上一次不过滤的 `network_get_requests` 会返回几百条，签名请求直接淹没在噪声里。用两个问题最快缩小范围：

1. 哪条请求**服务端接受**，但把其中某个字段去掉或用 curl 复制就被拒？去掉就失效的那个字段所在请求，就是目标。
2. 输入看起来完全一样，但某个字段每次调用都变？那是 nonce 或时间戳——两者都属于签名。

用 `network_get_response_body` 读响应体；token 和 cookie 往往来自上一条响应，`network_extract_auth` 是"哪个头才是真凭证"的捷径。

**决策点。** 如果所有抓到的请求都没有可疑字段，说明签名不在请求头/请求体里——而在 URL 段、cookie 或 WebSocket 帧中。先 `network_export_har` 导出会话，把同一动作录两次做 diff，再去调试器里耗时间。

## 第 2 步：冻结构造请求的代码

入口有两条，选错要多花几小时：

| 情况 | 先用 | 原因 |
| --- | --- | --- |
| 你知道 URL 模式 | `breakpoint`（`type: "xhr"` + `urlPattern`），再 `debugger_wait_for_paused` | 正好停在发送前，请求头还没定稿 |
| URL 运行时才算出来 | `search_in_scripts` 搜端点片段，再 `get_script_source` | 静态定位调用点，比暂停整个应用便宜 |

停下后，`debugger_capture_hit` 抓调用栈（需要时连同栈顶作用域变量）。用 `debugger_step`（`out`）往上退，直到某一帧的变量正好是请求的输入——那一帧的函数就是签名函数或它的直接调用方。

然后对暂停帧 `debugger_evaluate`（`context: "frame"`）。这是整个流程里单次价值最高的一步：用暂停时的参数调用候选函数，把输出和真正发出去的值对比。相等即确认；不相等说明你看的是包装层。

**决策点。** 如果调用栈一路都是 `(anonymous)`，代码是打包或运行时生成的（eval、Function 构造器、wasm）。别再戳调试器，改走[反混淆流水线](/guide/deobfuscate-pipeline)。

## 第 3 步：把签名搬到页面外重建

只抽出你确认过的那一个函数，以及它闭包用到的辅助函数，放到确定性的环境里跑：

```json
{
  "toolName": "crypto_test_harness",
  "args": {
    "code": "<抽出的源码，外加一个解析输入的包装函数>",
    "functionName": "signJson",
    "testInputs": ["{\"path\":\"/api/order\",\"ts\":1700000000000}"]
  }
}
```

`testInputs` 是 `array(string)`，每一项都作为函数的**唯一**参数传入。所以包装函数要写进 `code`：`signJson = (raw) => sign(JSON.parse(raw))`。往数组里放对象，签名函数收到的是 `"[object Object]"`——harness 照样跑完，比对的却是垃圾。

harness 在 QuickJS worker 里跑，没有定时器、没有网络、没有 Node API。这个隔离正是它的价值：还能跑通的签名说明它不依赖页面状态，而且同样输入每次输出一致——这才让结果可写进报告。

如果签名里还有二进制步骤（protobuf、XOR、zlib、RC4），用 `transform_workbench` 以 base64 输入可复现地跑同样的变换，而不是手写一遍。

**决策点。** 只能在页面里跑通的签名（依赖 `window`、wasm 实例或 native 桥）不是签名问题，是抽取问题。保留调用链，把验收放到重放那一步。

## 第 4 步：用服务端证明

```text
network_replay_request  → 那条抓到的请求的 requestId
  bodyPatch / headerPatch  → 把签名换成你重建的值
```

先带 `dryRun: true` 看一眼真实要发什么。只有当服务端的回答和真实客户端一致时，重建才算成立——HTTP 200 但响应体里是业务错误同样是拒绝，所以要看响应体，不要只看状态码。

换两组不同输入各重放一次。一次通过可能是运气（比如会话 token 还没过期），两次不会。

## 失败模式（按实际出现频率排序）

| 现象 | 原因 | 下一步 |
| --- | --- | --- |
| 只有你的客户端 401/403 | 缺少页面全局添加的头（origin、referer、client hints） | 先用 `network_get_requests` 把抓包和重放载荷逐字段 diff，再改代码 |
| 签名一分钟后失效 | 时间戳窗口、时钟偏差 | 抓完立即重放；检查签名用的时间源 |
| `debugger_evaluate` 的结果和线上不一致 | 签名读了可变状态（计数器、缓存的密钥） | 暂停两次，对比闭包变量 |
| 服务端什么都接受 | 该路由根本没校验签名 | 不要为一个不存在的检查搭流水线 |

## 不要做什么

- 不要为了"看参数"去 hook 请求——`network_get_requests` 已经给了你参数，且不会改变行为。
- 除非目的就是 mock，否则不要把签名改成常量：常量签名对理解真实签名毫无帮助。
- 不要靠眼睛移植。密钥派生里抄错一个字符，签名看起来完全正常，且永远不会被接受。
