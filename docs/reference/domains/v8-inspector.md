# V8 检查器

域名：`v8-inspector`

V8 检查器域，提供堆快照分析、CPU 分析和内存检查。

## Profile

- workflow
- full

## 典型场景

- 堆快照分析
- CPU 性能分析
- 内存泄漏检测

## 常见组合

- v8-inspector + browser
- v8-inspector + debugger

## 工具清单（35）

| 工具 | 说明 |
| --- | --- |
| `v8_heap_snapshot_capture` | 捕获 V8 堆快照用于离线分析。快照会持久化到 artifacts/heap-snapshots/（数据 + 附属元数据），可在服务器重启后保留；设 persist=false 则仅保存在内存中。 |
| `v8_heap_snapshot_analyze` | 分析堆快照：类直方图（按构造函数统计对象数量/大小）、统计信息（总对象数、分离的 DOM 节点）、可选的支配树，以及泄漏检测。 |
| `v8_heap_diff` | 比较两个堆快照以发现分配变化。 |
| `v8_object_inspect` | 按 objectId 检查一个存活的 JS 对象，含属性枚举。 |
| `v8_heap_object_id` | 把存活 JavaScript 对象映射为原生 V8 堆快照对象 id（HeapProfiler.getHeapObjectId）。推荐传 expression（同会话求值并映射），也可传同一 CDP 会话产生的 objectId；设置 inspect=true 可同时解析该堆对象并返回属性。 |
| `v8_heap_add_inspected_object` | 通过 HeapProfiler.addInspectedHeapObject 把存活对象注册到控制台，随后在页面控制台用 $0 引用。推荐传 expression（在页面求值并在同一 CDP 会话注册），也可传 v8_heap_object_id 返回的 heapObjectId；工具会用 $0 实际求值验证并返回 verification。$0 仅限该 CDP 会话；传 globalName 可同时绑定到 globalThis[name]，并用全新 CDP 会话验证跨会话可见，页面刷新前一直有效。 |
| `v8_heap_collect_garbage` | 通过 HeapProfiler.collectGarbage 触发 V8 原生垃圾回收。可在基线堆快照前或压力测试后清理浮动垃圾，避免影响 retained size 判断。 |
| `v8_heap_stats` | 报告 V8 堆统计信息：已用、总量、外部内存。 |
| `v8_bytecode_extract` | 按 scriptId 提取脚本的 V8 字节码，带源码回退。 |
| `v8_version_detect` | 检测 V8 引擎版本、标志位和运行时能力。 |
| `v8_heap_find_leaks` | 在堆快照中查找疑似内存泄漏。按置信度排序返回泄漏候选，包括分离的 DOM 节点、大数组、闭包泄漏，以及体量异常大的保留对象。 |
| `v8_heap_retainers` | 从疑似泄漏对象追溯持有者链直到 GC 根。对每个 nodeId 遍历直接支配链，生成一条「是什么让它保持存活」的路径：叶子节点 → ... → GC 根。每一步包含 nodeId、name、className、shallowSize、retainedSize，以及与叶子节点的距离。配合 v8_heap_find_leaks 或 v8_heap_snapshot_analyze 使用，理解某个特定对象为何未被回收。 |
| `v8_deopt_trace` | 追踪采集窗口内的 V8 反优化（deopt）事件。通过 natives 语法启用 %TraceDeoptimizations 并捕获 deopt 事件（函数名、原因、bailout 位置）。需要 V8 natives 语法支持，不可用时优雅降级。 |
| `v8_turbofan_inspect` | 检查脚本中各函数的 TurboFan 编译状态。报告优化层级（interpreted/maglev/turbofan）。支持的 action：inspect（默认）、optimize（%OptimizeFunctionOnNextCall）、deoptimize（%DeoptimizeFunction）。需要 V8 natives 语法支持。 |
| `v8_turbofan_graph` | 采集并可视化 V8 TurboFan IR（sea-of-nodes / Turboshaft 图）。两种模式：（1）提供 JS 源码——启动一个独立 V8 子进程并附加 --trace-turbo 生成 IR JSON，然后解析出节点、边、阶段和操作码直方图；（2）提供 traceDir 路径读取已生成的 turbo-*.json 文件（如浏览器以 --trace-turbo 启动产生的文件）。返回按函数汇总的图摘要，含各阶段的节点/边数量、示例节点和操作码分布。 |
| `v8_function_retained` | 查找所有被匹配指定名称模式的函数持有的堆对象。遍历支配树，找出构造函数/类名匹配给定模式的对象，返回每个对象及其持有者链。适合了解某个特定函数/类保持哪些对象存活。 |
| `v8_object_compare` | 按浅层/保留大小、类名和属性数量比较堆对象。同快照模式（仅 objectIds）做全组合比较（n 选 2）。跨快照模式（anotherSnapshotId + anotherObjectIds）做逐对 A[i]↔B[i] 比较。用于追踪对象随时间的增长、查找内存回归候选，或比较同一类别的泄漏对象与健康对象。 |
| `v8_wasm_inspect` | 检查页面中的 WebAssembly 模块及垃圾回收型 WASM 对象。通过 performance.getEntriesByType 发现 .wasm 脚本资源，检测 WASM GC（struct/array/ref-types）可用性，并枚举特性标志（gc/threads/simd）。支持可选的 scriptId 过滤以检查特定 WASM 模块。需要 browser/page CDP 上下文。注：结构化类型枚举（includeStructs）需要 Chrome ≥ M119 并启用 --enable-features=WebAssemblyGC；否则仅返回 gcAvailable 标志和脚本级摘要。 |
| `v8_heap_sampling` | 通过 CDP HeapProfiler 采集 V8 分配采样剖析。在采集窗口（默认 5 秒）内开始采样，返回汇总的分配调用树：每个函数的自身/总计字节数 + 采样次数，按总分配字节数排序。适合在不做完整堆快照的情况下查找热点分配点。需要 browser/page CDP 上下文。 |
| `v8_allocation_track` | 通过 CDP HeapProfiler 对象跟踪捕获活跃的 V8 分配。在采集窗口（默认 3 秒）内开始分配跟踪，返回窗口期间存活对象及其分配调用栈（顶层帧 + 大小）。适合查找特定交互过程中挺过 GC 的对象。需要 browser/page CDP 上下文，完整调用栈解析需要 V8 natives。 |
| `v8_weakrefs_inspect` | 通过 Runtime.evaluate 枚举页面中的 WeakRef 和 FinalizationRegistry 实例。检查已注册的终结回调和存活的 WeakRef 目标，报告有多少 WeakRef 已解引用/已清除，以及哪些 FinalizationRegistry 回调有待处理条目。适合诊断长生命周期页面的清理逻辑。需要 browser/page CDP 上下文。 |
| `v8_heap_snapshot_list` | 列出 V8 堆快照——包括内存中的（当前会话）和已持久化到 artifacts/heap-snapshots/ 的（可在服务器重启后保留）。报告 id、捕获时间、大小、来源（内存/持久化）、模拟标志和过期状态，以及汇总统计。不返回快照负载本身（仅元数据）。 |
| `v8_heap_snapshot_delete` | 删除已持久化的 V8 堆快照产物文件（.heapsnapshot 数据 + .meta.json 附属文件）并丢弃对应的内存缓存条目。使用 deleteAll=true 可删除所有持久化快照。不影响实时 V8 堆。 |
| `v8_heap_snapshot_export` | 将堆快照导出为完整的 .heapsnapshot JSON 文件，存放在 artifacts/heap-snapshots/ 下，可被 Chrome DevTools Memory 面板加载。返回文件路径；快照内容写入磁盘而非注入响应体（因为可能非常大）。 |
| `v8_heap_snapshot_import` | 把外部 .heapsnapshot 文件导入内存快照缓存，使所有堆查询工具（analyze/edges/duplicates/retainers/…）可直接使用返回的 snapshotId，无需 CDP 会话。支持 Chrome DevTools / Node.js 写出的标准单 JSON 文档与 NDJSON 行格式。文件就地读取，不会复制进 artifacts/，上限 512 MB。用完可用 v8_heap_snapshot_release 从内存释放。 |
| `v8_heap_snapshot_release` | 从内存缓存释放一个堆快照（等价于 DevTools 的 close_heapsnapshot）。已持久化的产物仍保留在磁盘，list/export 仍可解析；在重新捕获或导入前，堆查询工具会返回 NOT_FOUND。对未缓存的 id 返回 released:false。 |
| `v8_heap_snapshot_edges` | 列出已捕获堆快照中某个节点的边：出向引用（direction=out，默认）或使其存活的入向引用（direction=in）。出向行以边标签作为 toName、目标节点类名作为 toClassName；入向行包含 fromNodeId/fromName/fromClassName。仅读取内存中的快照缓存——请先在本会话捕获快照。 |
| `v8_heap_snapshot_node` | 检查单个堆快照节点：名称、className、类型、浅层与保留大小、入/出向边计数、前 20 条出向边，以及根据 "(Detached …)" 名称标记推导的 detachedDOMTree 标志。仅读取内存中的快照缓存——请先在本会话捕获快照。 |
| `v8_heap_duplicate_strings` | 查找已捕获堆快照中重复的字符串值。按值分组字符串节点（string、concatenated string、sliced string），保留出现次数至少 minCount 且单个大小至少 minSize 字节的组，并按总浅层大小排序。超过 200 字符的值返回 200 字符前缀及其真实长度。仅读取内存中的快照缓存。 |
| `v8_heap_class_nodes` | 列出某构造函数/类在已捕获堆快照中的节点，按 retained size 降序。每行含 id、名称、类型、浅层大小、保留大小和出边数量。精确匹配；模式匹配请用 v8_heap_query_objects。仅读取内存中的快照缓存。 |
| `v8_heap_dominators` | 沿着某个堆节点的立即支配者链向上遍历：每一步给出直接支配下一层的节点、浅层/保留大小与 chainDepth（查询节点为 0）。链终止于支配树根，用于判断是谁单独持有目标对象。仅读取内存中的快照缓存。 |
| `v8_heap_retaining_paths` | 用反向边 BFS 找出某个堆节点到 GC 根的最短引用路径。路径从查询节点开始（edgeName 为空）并以根结束；后续每一项携带指向前一项的持有者边标签。受 maxDepth 跳数与 maxPaths 结果数限制。仅读取内存中的快照缓存。 |
| `v8_heap_query_objects` | 用组合条件检索堆快照节点：className（大小写不敏感正则）、nameIncludes（子串）、type、minRetainedSize、propertyName（匹配出边标签的子串）与 isDetached。结果分页并按 retainedSize（默认）、selfSize 或 name 排序。仅读取内存中的快照缓存。 |
| `v8_heap_native_context_sizes` | 按 V8 NativeContext 聚合堆自大小，对齐 DevTools Memory 面板的 native-context 细分。每个 context 返回 nodeId/nodeIndex/nodeName、attributedSize、retainedSize 与 selfSize，并给出 sharedSize 与 noAttributionSize；归因与 attributedToSpecificNativeContext 过滤器一致。可读取缓存快照或 .heapsnapshot 文件。 |
| `v8_heap_analyze_contexts` | 分析堆快照中的闭包上下文，找出已无存活闭包可读取的“死”捕获字段，并按这些值的保留大小排序。可读取 .heapsnapshot 文件或缓存快照，支持按 ScopeInfo、死字段分数区间过滤与分页；分数仅作排序启发式，响应中的 limitations 会说明无法精确处理的阶段。 |
