# 反混淆流水线：从压缩到可读，且不改变语义

反混淆不是一步，而是一个**每一级都必须先验证再往下走**的序列——因为任何一级在"变好看"的同时都可能悄悄改变代码。本文给的是顺序、级间的检查点，以及什么时候该停。

## 前置条件

- 拿到的是源码而不是截图：用 `get_script_source` 按 scriptId 或 URL 模式取。如果脚本是从缓存的字节码执行的、原始文本不存在，那输入就是字节码，本文不适用。
- 代码是**混淆过的 JavaScript**。被 JS 包住的打包二进制是另一件事：先 `transform_workbench` 看它是 base64/zlib/XOR，再决定当成代码处理。

## 第 0 级：先分类，再动手

先问这是哪种保护，答案决定哪一级才是关键：

| 特征 | 保护 | 入口 |
| --- | --- | --- |
| 单文件、数千个短模块 | 打包器（webpack/Vite/esbuild/Rollup） | `deobfuscate` + `unpack` |
| `_0x1a2b` 之类标识符、顶部有字符串数组 | 字符串数组混淆 | `deobfuscate` |
| `while(true){switch(...)}` | 控制流平坦化 | `deobfuscate`（这是它的事，不是你的） |
| 一个大 `switch` 解释字节数组 | JSVMP | `js_analyze_vm`，再 `js_deobfuscate_jsvmp` |
| 篡改即重新混淆的自校验 | 自防护 | 先停下来隔离，见下 |

`deobfuscate` 带 `detectOnly: true` 只报告识别结果、不改写任何东西。先跑它：一次调用，避免选错级。

## 第 1 级：只格式化，不改语义

`ast_transform_beautify` 只做格式化：同一棵 AST，不同空白。这是安全的基线——后面哪一级出问题时，你仍然有一个语义等价、可读的版本可以 diff。

别为了省一次调用跳过它。对着 40 KB 压缩代码看结构，比多一次往返慢得多。

## 第 2 级：结构还原

```text
deobfuscate { code, engine: "auto", unpack: true, unminify: true }
```

`engine: "auto"` 会在通用路径与专用路径（`webcrack`、`jscrambler`、`packer`、`vm`）之间选择。已知保护类型时就直接指定引擎——对已经半转换过的文件，自动识别猜得很差。

VM 保护顺序相反：先分析（`js_analyze_vm` 报 dispatch 类型、handler 表、opcode 映射），再抽取（`js_deobfuscate_jsvmp`）。没有 opcode 映射的 VM 只是一团字节；不知道 handler 就抽字节码，产出的是"看起来很有结构"的垃圾。

`js_deobfuscate_pipeline` 是三级便捷封装（preprocess → deobfuscate → humanize），带 `returnStageDetails: true` 时给出每一级的差异——你想要逐级差值时用它，想自己控制每一级时别用。

## 第 3 级：验证输出行为与原版一致

这一级最常被跳过，而它恰恰是让结果可用的唯一一级：

1. 在活页面上取一对观察到的输入/输出（怎么拿到确认过的这一对，见[抓包到签名](/guide/capture-then-sign)）。
2. 用同样输入在 `crypto_test_harness` 里跑转换后的函数。
3. 逐字节比较输出。

如果 harness 跑不了转换后的代码（缺辅助函数、模块体系不同），那是一个发现，不是不便：说明这次转换丢掉了依赖，此后从这个文件得出的一切结论都可疑。

`ast_transform_preview` 给轻量字符串/正则变换的前后 diff；`ast_transform_apply` 对传入的 `code` 或页面脚本源码（按 `scriptId` 取回）执行变换链，返回转换后的文本——`scriptId` 只是省去复制源码这一步，它不会回注页面，也不替代输出比对。

## 第 4 级：只有在必要时才改活脚本

`ast_transform_apply` 不改变页面实际执行的代码，它只返回文本。要让页面跑转换后的版本，用 `script_replace_persist`（`url` + `replacement`，在下次加载时命中，可跨导航）或 `ai_hook` 注入。当问题是行为性的（"改名后还能工作吗"）才这么做；当问题是"这段代码说了什么"时，本地副本就够了，而且不会弄坏会话。

## 停止条件

- **语义已验证，命名仍然差。** 改名是外观问题；控制流可读、输出一致就该停。
- **转换后比输入长 3 倍以上。** 通常是拆开的打包模块图。读你关心的那个模块，不要读整份文件。
- **自防护代码在加载时重新混淆。** 先中和检查器（或改在已保存的副本上），否则每一级都会被下一次页面加载撤销。

## 不要做什么

- 不要在中间没有验证点的情况下串五级变换——改了一个常量的流水线是不可证伪的。
- 不要在没有验证过输入/输出对的情况下让 LLM "顺手清理"文件。
- 不要把控制流平坦化当成手工活，那正是反混淆器 CFF pass 的工作。
