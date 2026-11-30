# 从二进制到 JS：找到应用背后的 JavaScript 入口

装到设备上的应用，通常是包着 WebView 的原生外壳，或运行时才加载脚本的原生应用。协议、签名、业务逻辑都在 JS 里——但 JS 里没有任何东西告诉你它是被哪条原生路径加载的。本文是从二进制走到 JS 入口的顺序，目标是跑通的会话，而不是一堆反编译文件。

## 先选对入口

| 手上有什么 | 第一步 | 原因 |
| --- | --- | --- |
| 一个 APK | `apk_static_triage`，再对持有 WebView 的包 `jadx_decompile` | 静态优先：assets 与配置里往往直接写着 URL |
| 运行中的应用 | `adb_webview_list` → `adb_webview_attach` → `browser_attach` | 到真实 JS 最快的路，完全跳过反编译 |
| 纯原生、签名在 native 层 | `frida_attach`，再做符号 | 没有 JS；见 native 分支 |
| 协议复现不出来 | 对发送调用做 `frida_stalker_trace` | 记录真实调用序列 |

最常见的错误是先反编译，因为它"感觉像在推进"。如果应用在跑且可调试，`adb_webview_list` 一次调用就能回答 jadx 要一小时的问题。

## 分支 A：能挂上的 WebView

```text
adb_device_list            → serial
adb_webview_list           → 可调试 WebView 的 targetId
adb_webview_attach         → WebSocket 调试地址（转发到本地端口）
browser_attach             → 挂到这个端点
```

此后目标就是一个普通浏览器会话：`get_all_scripts`、`search_in_scripts`、`breakpoint`、`network_get_requests` 都能用，后续指南原样适用（[抓包到签名](/guide/capture-then-sign)、[Hook 到重放](/guide/hook-to-replay)）。

**决策点。** release 包上 `adb_webview_list` 返回空——除非应用自己开了 WebView 调试，或设备已 root 并翻开了开关。不要在 ADB 参数上耗时间，转分支 B。

## 分支 B：从 APK 到加载器

```text
apk_static_triage   → 包名、native 库、assets、签名方案
apk_manifest_dump   → activity/service，以及 WebView 的宿主
jadx_decompile      → 创建或加载 WebView 的那个类
jadx_search_code    → 查询："loadUrl"、"evaluateJavascript"、"addJavascriptInterface"、"shouldInterceptRequest"
```

这四个查询几乎覆盖所有桥接形态：

| 命中 | 含义 | 下一步 |
| --- | --- | --- |
| `loadUrl("https://…")` / `file:///android_asset/…` | JS 入口是远程页面或内置资源 | 用 `adb_file_pull` 拉资源，或直接抓 URL |
| `evaluateJavascript(...)` | 原生在运行时注入 JS | 把这个类完整反编译；注入的字符串可能是动态拼的 |
| `addJavascriptInterface(obj, "name")` | 向 JS 暴露了原生桥对象 | 在 JS 里搜 `name.`——每个桥调用点都是值得检查的原生边界 |
| `shouldInterceptRequest` | 原生自己提供脚本字节（打包或加密） | 用 `frida_attach_interceptor` 抓真实字节 |

`jadx_search_code` 配 `literal: true` 与 `contextLines`，能在不完整反编译每个类的情况下拿到周边代码——用它**选出**文件，再用 `jadx_decompile` 反编译那一个类。

## 分支 C：逻辑在原生，UI 在 JS

当 JS 只负责渲染、签名来自 native 库时：

```text
frida_attach              → 按 pid（避开 Android 上 App Label 与包名不一致）
frida_enumerate_modules   → 找应用自己的 .so（isSystem=false）
frida_find_symbols        → 模式：sign|jni|encrypt|crypto
frida_breakpoint_address  → module + offset，配 keepAliveMs
frida_backtrace           → 调用进库的 Java/JNI 帧
```

原生签名调用几乎都经 JNI。`frida_backtrace` 给出调用它的 Java 方法；再对这个方法名 `jadx_search_code`，就能看出它服务的是哪个对 JS 暴露的桥方法，闭环成立。

要更深，用 `ghidra_analyze` → `ghidra_decompile`。`binary_find_xrefs` 只回答"谁引用了这个字符串/表"这种窄问题，不需要开完整分析会话。

## 把两侧接起来

证据图为这条边界而存在：`cross_domain_evidence_query` 把堆地址、函数或脚本与另一侧的节点连起来。当你同时拿到 `frida_breakpoint_address` 的原生地址和 `search_in_scripts` 的 JS 调用点时，两边都记进图里再查链——否则两个半条链会停在互不相认的笔记里。

## 失败模式

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `frida_attach` 按进程名失败 | Android 报的是 App Label，不是包名 | `frida_list_processes`，改用 `pid` 挂 |
| 钩子没有任何输出 | Frida CLI 加载后立刻退出 | 传 `keepAliveMs`，或 `async: true` + `keepAlive: true` |
| WebView 挂上了但没有脚本 | 脚本在导航时才加载 | 在挂上的会话里导航，再 `get_all_scripts` |
| jadx 输出里找不到 WebView 类 | WebView 由框架或动态 feature 模块创建 | 搜 `WebViewFactory`，或运行时用 Frida dump 已加载类 |

## 不要做什么

- 不要在不知道哪个包持有 WebView 之前反编译整个 APK。
- 不要把原生签名当成 JS 侧不可达：总有人调用它，回溯链会给出调用方。
- 不要把原生与 JS 证据分开存放而不在图里连起来——两条永不汇合的半条链，就是这套流程随意进行时的典型产物。
