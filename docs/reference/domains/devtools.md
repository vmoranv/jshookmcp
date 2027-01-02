# DevTools

域名：`devtools`

Chrome DevTools 语义层：可访问性树与 uid 交互、Emulation 矩阵、CSS 检查、screencast 录制、扩展/PWA/WebMCP/WebAuthn、性能洞察、Lighthouse 以及通用 CDP 网关。

## Profile

- workflow
- full

## 典型场景

- 按可访问性树定位并操作元素
- 仿真、CSS 与屏幕录制调试
- 扩展/PWA 管理与性能审计

## 常见组合

- browser + devtools
- debugger + devtools
- network + devtools

## 工具清单（55）

| 工具 | 说明 |
| --- | --- |
| `devtools_cdp_protocol` | 读取活动浏览器实际暴露的 CDP schema（走浏览器 /json/protocol 端点）。不传 domain 时返回支持的域及各自的 command/event 名称；传 domain（如 "Network"、"Runtime"）时返回该域完整的实时定义，包含参数、返回值、事件与类型。用于确认当前浏览器版本真正支持哪些方法，再决定 devtools_cdp_send 能发什么。 |
| `devtools_cdp_send` | 向活动页面发送原始 Chrome DevTools Protocol 命令并返回结果。用于专用工具尚未封装的 CDP 域（Accessibility、CSS、DOMSnapshot、Storage、IndexedDB、LayerTree、Overlay、Media、WebAudio、SystemInfo 等）的逃生通道。命令有白名单：只读方法默认可用，改变状态的方法需要 allowDestructive=true。存在专用 devtools_*/page_*/network_* 工具时优先使用——它们会校验参数并规范化响应。 |
| `devtools_cdp_subscribe` | 在限定时间窗口内采集活动 target 的原始 CDP 事件并原样返回。这是 devtools_cdp_send 的接收侧对应工具：用于观察专用监控器尚未暴露的任意协议事件。多数 CDP 域在 enable 前不发射任何事件，因此可传 enableMethod（如 "Network.enable"）在窗口内开启该域。事件本身只读，不设 destructive 档位，但时间窗口与缓冲条数均有上限。 |
| `devtools_snapshot` | 捕获可访问性树快照，并为每个节点分配 uid，供 click/fill/hover/drag 工具使用。需要已打开页面，会替换此前快照的 uid 映射。 |
| `devtools_dom_snapshot` | 捕获活动页面的序列化 DOM 快照（CDP DOMSnapshot.captureSnapshot）：完整文档树、白名单计算样式、布局盒，可选 paint order 与 DOM rects。比 devtools_snapshot（无障碍树）重得多——需要逐节点的样式/布局事实而非交互目标时用它。大快照由响应管线自动落盘。 |
| `devtools_get_event_listeners` | 枚举 DOM 节点上挂载的事件监听器（CDP DOMDebugger.getEventListeners）：监听器类型、capture/inline 标志、handler 函数对象（includeLocation 时解析 [[FunctionLocation]] 的 scriptId + 行列号）；includeHandlerSource 还会执行 handler.toString() 直接返回监听器源码，无需打开 DevTools。节点可用 accessibility uid（来自 devtools_snapshot）、backendNodeId 或 CSS 选择器寻址。 |
| `devtools_click` | 点击由可访问性 uid 指定的元素，或按视口坐标点击。两者同时提供时以 uid 为准。通过 CDP 派发鼠标按下/释放事件。 |
| `devtools_fill` | 按 uid 设置 input、textarea 或 select（按 value 或文本匹配选项）的值，或替换 contenteditable 文本。派发 input 和 change 事件；不支持的元素返回 ok=false 而不报错。 |
| `devtools_fill_form` | 一次调用填充多个元素，每个元素由可访问性 uid 指定。返回逐元素结果，单个字段失败不会中断其余字段。 |
| `devtools_type_text` | 通过 CDP Input.insertText 向当前聚焦元素输入文本，触发 input 事件并驱动框架状态更新；可选随后按 Enter、Tab 或 Escape。没有可编辑元素聚焦时返回 PREREQUISITE。 |
| `devtools_upload_files` | 通过 CDP DOM.setFileInputFiles 把浏览器本地路径附加到由 accessibility uid 定位的文件输入框。路径由浏览器解析而非服务端；非文件输入节点返回软失败。 |
| `devtools_hover` | 将鼠标指针移到 uid 指定元素的中心，可触发仅悬停可见的 UI。需要来自最近一次快照的 uid。 |
| `devtools_drag` | 将一个元素拖到另一个元素，按住左键并在两者中心之间插值移动鼠标。两个元素必须来自同一次快照。 |
| `devtools_wait_for` | 轮询页面，直到某个给定文本与元素的可访问名称完全匹配或出现在 body 文本中。设置 visible 还要求元素有布局；超过期限时以 TIMEOUT 失败。 |
| `devtools_close_page` | 关闭活动页面，或按 Target.getTargets 顺序中从 0 开始的索引关闭某个页面目标。关闭活动页面会结束当前标签页并使其快照 uid 失效。 |
| `devtools_emulate` | 替换活动页面的模拟覆盖项：配色方案、强制颜色、CPU 节流、地理位置、额外 HTTP 头、时区、区域设置、视觉缺陷、触摸与脚本执行。每次调用都会把未指定的设置重置为浏览器默认值，因此一次调用即完整定义模拟环境。需要活动页面。 |
| `devtools_get_css_styles` | 检查 DOM 节点的匹配规则、内联样式、计算样式和平台字体。节点可用本会话中已见过的可访问性 uid 或 CSS 选择器指定。计算样式截断为 200 条。 |
| `devtools_screencast_start` | 通过持久 CDP 会话开始捕获页面帧并缓存在内存中。达到 maxFrames 或 durationMs 后自动停止；调用 devtools_screencast_stop 将帧持久化为 JSON 产物。需要活动页面。 |
| `devtools_screencast_stop` | 停止一个或全部活动屏幕录制，并将缓存的帧持久化为 artifacts/captures 下的 JSON 产物。不传 recordingId 时停止所有活动录制。未知的录制 id 会被拒绝。 |
| `devtools_set_logpoints` | 在当前页安装不暂停执行的 console 日志点。每个日志点通过带条件的 Debugger 断点在某脚本位置打印表达式，条件始终返回 false 使执行自动继续。调用会替换本工具此前安装的全部日志点；传空数组可仅清除。单条失败会逐条报告，不影响其他条目生效。 |
| `devtools_screenshot` | 将当前页截图保存为 PNG 或 JPEG 产物。可按 devtools_snapshot 的 uid 截取单个节点、截取整页可滚动区域，或截取当前视口（默认）。返回产物路径与像素尺寸；需有活动页面。 |
| `devtools_extensions_list` | 列出浏览器中已加载的解包扩展及其 id、名称、版本、路径和启用状态。使用实验性 Extensions CDP 域；从 Web Store 安装的扩展不包含在内。 |
| `devtools_extensions_install` | 从本地绝对目录安装解包的 Chrome 扩展并返回其 id。扩展会保持加载，直到被卸载或浏览器关闭。 |
| `devtools_extensions_uninstall` | 按 id 卸载已加载的解包扩展。卸载会改变浏览器状态；磁盘上的扩展文件保持不变。 |
| `devtools_extensions_reload` | 按 id 重新加载解包扩展：查找其加载路径，卸载后重新安装。id 当前未加载时以 NOT_FOUND 失败。 |
| `devtools_extensions_trigger_action` | 按 id 触发扩展的默认工具栏操作，等同于用户点击其操作按钮。 |
| `devtools_pwa_install` | 通过实验性 PWA CDP 域按 manifest id 安装渐进式 Web 应用，不弹出安装提示。安装后可应用可选的显示模式；否则 CDP 安装默认为 browser 模式。 |
| `devtools_pwa_launch` | 按 manifest id 使用其保存的显示模式启动已安装的 PWA，并返回创建的目标 id。可选在应用内打开指定 URL。 |
| `devtools_pwa_uninstall` | 按 manifest id 卸载 PWA 并关闭所有已打开的应用窗口。应用未安装时失败。 |
| `devtools_pwa_os_app_state` | 读取已安装 PWA 的操作系统集成状态：徽章计数和已注册的文件处理器，按 manifest id 标识。 |
| `devtools_webmcp_list_tools` | 列出页面当前暴露的 WebMCP 工具及其 id、名称、描述和输入 schema。会启用实验性 WebMCP 域约 500ms，并缓存结果供 devtools_webmcp_execute_tool 使用。 |
| `devtools_webmcp_execute_tool` | 按名称调用 WebMCP 工具并等待其完成，返回状态、输出和错误。先调用 devtools_webmcp_list_tools 以使用缓存的工具 id；调用超过 30 秒会超时。 |
| `devtools_webauthn_configure` | 为页面启用或禁用虚拟 WebAuthn 认证器。启用会安装一个带自动存在模拟的认证器；禁用会移除所有认证器。需要实验性 WebAuthn CDP 域。 |
| `devtools_list_3p_tools` | 列出页面通过 'devtoolstooldiscovery' DOM 事件注册的第三方开发者工具。在页面内运行脚本，返回带 JSON 输入 schema 的工具组（函数已被剥离）。 |
| `devtools_execute_3p_tool` | 执行通过 'devtoolstooldiscovery' 发现的第三方开发者工具并返回其序列化结果。无法序列化的结果回退为字符串表示。页面未暴露该工具时以 NOT_FOUND 失败。 |
| `devtools_get_console_message` | 按 id 获取单条已捕获的控制台消息。id 来自 console_get_logs，在消息捕获时分配；需先用 console_monitor 开启控制台监控。 |
| `devtools_performance_insight` | 将保存的 Chrome trace 归纳为确定性洞察：长任务、布局偏移、渲染阻塞与第三方资源、缓存命中率、LCP 阶段和 DOM 大小。可内联传入 traceEvents，或用 tracePath 指定项目根目录或系统临时目录下的 JSON trace；两者同时存在时 tracePath 优先。 |
| `devtools_lighthouse_audit` | 在独立的无头 Chrome 实例中针对 http(s) URL 运行 Lighthouse 审计，并将 JSON 报告保存到 artifacts/reports。需要可选的 lighthouse 和 chrome-launcher 包；审计不会触碰活动浏览器页面。 |
| `devtools_evaluate_script` | 在目标页面执行 JavaScript：源码可内联或从本地文件读取，支持 function（可传快照 uid 元素参数）与 script 两种格式、对话框自动处理、等待 DOM 稳定，并可将 JSON 结果写入文件。 |
| `devtools_overlay` | 控制当前页面的 DevTools 覆盖层。highlight 可用可访问性快照中的 uid 或数字 backendNodeId 定位节点；grid/flex 接受 uid 与 DOM 节点 id 数组。inspect_mode 启用或关闭元素选择器；source_order 与 scroll_bottlenecks 切换对应可视化。CDP 会话持续存在，覆盖层状态跨调用保留。 |
| `devtools_animation` | 检查并控制当前页面的 CSS/Web Animations。可用 animationIds 指定动画，省略时先观察 animationStarted 事件 durationMs。list 在 durationMs 内收集动画并返回当前时间；播放速率全局生效。动画 CDP 会话保持附着，播放状态不会在调用间被重置。 |
| `devtools_emulation_sensors` | 覆盖当前页面的设备方向与硬件传感器。orientation 需要 alpha/beta/gamma 角度，clear_orientation 恢复默认；sensor 按类型设置 x/y/z 或单值（环境光、接近度），clear_sensor 关闭该传感器。覆盖值保存在持久 emulation 会话中。 |
| `devtools_event_breakpoints` | 管理 DevTools instrumentation 断点。set 在脚本执行前（或带 source map 的脚本执行前）安装断点并返回 breakpointId；remove 接受该 id 或 eventName；list 返回当前持久 event-breakpoint 会话上的断点。 |
| `devtools_media_monitor` | 观察 HTML 媒体播放器活动 durationMs（默认 300）。启用 Media CDP 域，收集播放器属性变化、事件、消息、错误与新播放器，然后禁用。事件按到达顺序返回。 |
| `devtools_storage` | 通过 Storage 域检查和修改按源隔离的浏览器存储。usage 返回配额与分类用量；clear 清除指定 origin 的 storageTypes；shared_list/shared_set/shared_clear 操作 Shared Storage 条目；trust_tokens 列出 Trust Tokens，clear_trust_tokens 按发行方或全部清除。origin 默认取当前页面源。 |
| `devtools_service_worker_lifecycle` | 通过 ServiceWorker 域驱动 Service Worker 生命周期。start/skip_waiting 按 scopeURL 定位注册，stop 按 versionId 停止运行中的 worker，deliver_push/dispatch_sync 按 origin 与 registrationId 注入 push 消息或 sync 事件。Push 数据使用 base64 编码。 |
| `devtools_fedcm` | 控制 FedCM（联合凭据管理）浏览器 UI。enable/disable 在持久会话上保持状态；dialog 回应 FedCm.dialogShown 弹窗，button=confirm/continue 接受 IDP 登录，button=cancel 关闭（可选触发冷却）；reset 清除 FedCM 冷却以便下次登录再次提示。 |
| `devtools_security` | 通过 Security 域调整证书错误策略。ignore_cert_errors 切换是否忽略证书错误；override_cert_errors 切换客户端证书错误事件处理；handle_cert_error 用一个 certificateError 事件作答（certificateAction=continue 或 cancel）。状态保存在持久会话中。 |
| `devtools_preload` | 管理推测规则与 Preload 域。set_rules 用 url/ruleType 条目安装规则集，clear 清除全部规则，enable/disable 切换 Preload。需要暴露 Preload.setRuleSet 的浏览器版本，否则返回 PREREQUISITE。状态保存在持久会话中。 |
| `devtools_bluetooth` | 通过 BluetoothEmulation 模拟 Web Bluetooth 环境。enable 设置中央设备状态与 LE 支持；simulate_central 修改中央状态；simulate_peripheral 注册预连接外设；advertisement 注入扫描条目；gatt_service 添加/移除服务（remove=true 选择 removeService）；gatt_characteristic 添加/移除特征或描述符；gatt_operation 模拟 GATT/特征/描述符操作响应。每个响应都会给出所用 CDP 方法；不支持的版本返回 PREREQUISITE。 |
| `devtools_smart_card` | 回应浏览器的 SmartCardEmulation 请求。enable/disable 切换域；establish/connect/transmit/disconnect/cancel/release 按 requestId 报告对应 PC/SC 调用（SCardEstablishContext、SCardConnect、SCardTransmit、SCardDisconnect、SCardCancel、SCardReleaseContext）的结果。Transmit 数据使用 base64 编码。需要带实验性 SmartCardEmulation 域的 Chrome 版本。 |
| `devtools_device_access` | 处理 DeviceAccess 权限提示。enable/disable 切换域；select_prompt 用指定设备 id 回应 DeviceAccess.deviceRequestPrompted 事件；cancel_prompt 关闭提示。set_preference 会返回 PREREQUISITE，因为当前协议版本没有偏好设置接口。 |
| `devtools_gpu_info` | 通过 CDP SystemInfo 检查浏览器 GPU 设备、图形特性状态、驱动规避项和视频编解码能力，并报告不可用字段与截断字段。 |
| `devtools_resize_page` | 通过浏览器目标（Browser.setWindowBounds）调整真实 Chrome 窗口大小，然后读回窗口边界与布局视口。这不是视口仿真：操作系统窗口会实际改变尺寸。windowState 为 maximized/fullscreen 时 Chrome 会忽略宽高。 |
| `devtools_service_workers` | 将扩展与页面 Service Worker（以及 includeWorkers 时的专用 Worker）作为独立 CDP 目标检查。action=list 返回稳定 id（sw-1、sw-2…）及 target id、类型、URL、标题；attach 打开 worker 会话并开始缓冲 console/network（各最多 500 条）；console/network 读取缓冲区；evaluate 在 worker 全局作用域执行表达式；detach 停止缓冲但保留 id 与历史。除 list 外每个 action 都需要 serviceWorkerId。 |
