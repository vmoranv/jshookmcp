import type {
  SearchCjkQueryAliasConfig,
  SearchConfig,
  SearchIntentToolBoostRuleConfig,
  SearchQueryCategoryProfileConfig,
} from '@internal-types/config';

const DEFAULT_QUERY_CATEGORY_PROFILE_CONFIGS = [
  {
    pattern:
      '(?:security|vuln|xss|injection|csrf|exploit|attack|prototype\\s*pollution|漏洞|安全|注入|攻击)',
    flags: 'i',
    domainBoosts: [
      { domain: 'instrumentation', weight: 1.35 },
      { domain: 'debugger', weight: 1.2 },
      { domain: 'core', weight: 1.1 },
    ],
  },
  {
    pattern: '(?:debug|breakpoint|pause|step\\s*over|step\\s*into|stack\\s*trace|断点|调试|单步)',
    flags: 'i',
    domainBoosts: [
      { domain: 'debugger', weight: 1.6 },
      { domain: 'v8-inspector', weight: 1.2 },
    ],
  },
  {
    pattern: '(?:network|request|response|header|cookie|fetch|xhr|网络|请求|抓包)',
    flags: 'i',
    domainBoosts: [
      { domain: 'network', weight: 1.6 },
      { domain: 'browser', weight: 1.1 },
    ],
  },
  {
    pattern: '(?:transform|deobfuscate|beautify|minify|decode|encode|解密|混淆|反混淆|转换)',
    flags: 'i',
    domainBoosts: [
      { domain: 'transform', weight: 1.6 },
      { domain: 'core', weight: 1.2 },
    ],
  },
  {
    pattern: '(?:memory|heap|dump|scan|inject|内存|堆|扫描)',
    flags: 'i',
    domainBoosts: [
      { domain: 'memory', weight: 1.6 },
      { domain: 'process', weight: 1.15 },
      { domain: 'binary-instrument', weight: 1.1 },
    ],
  },
  {
    pattern: '(?:wasm|webassembly)',
    flags: 'i',
    domainBoosts: [{ domain: 'wasm', weight: 1.6 }],
  },
  {
    pattern: '(?:browser|page|\\btab\\b|navigate|click|screenshot|浏览器|页面|标签)',
    flags: 'i',
    domainBoosts: [{ domain: 'browser', weight: 1.4 }],
  },
  {
    pattern: '(?:captcha|人机验证|验证码|图形验证)',
    flags: 'i',
    domainBoosts: [{ domain: 'browser', weight: 1.65 }],
  },
  {
    pattern:
      '(?:reverse|mission|signature|hook|crypto|encrypt|websocket|\\bws\\b|protocol|bundle|webpack|deobfusc|stealth|' +
      'fingerprint|evidence|\\bhar\\b|逆向|签名|加签|协议|反混淆|反检测|指纹|证据|报告)',
    flags: 'i',
    domainBoosts: [
      { domain: 'workflow', weight: 1.8 },
      { domain: 'core', weight: 1.1 },
    ],
  },
  {
    pattern:
      '(?:v8|heap\\s?(?:snapshot|dump|profile)|bytecode|jit|turbofan|ignition|hidden\\s?class)',
    flags: 'i',
    domainBoosts: [
      { domain: 'v8-inspector', weight: 1.6 },
      { domain: 'memory', weight: 1.2 },
    ],
  },
  {
    pattern: '(?:tls|ssl|boringssl|cert(?:ificate)?|pinning|handshake|keylog|nss)',
    flags: 'i',
    domainBoosts: [
      { domain: 'tls-inspector', weight: 1.6 },
      { domain: 'network', weight: 1.1 },
    ],
  },
  {
    pattern: '(?:skia|gpu|render|scenegraph|scene\\s?tree|raster|draw\\s?call|layer)',
    flags: 'i',
    domainBoosts: [
      { domain: 'canvas', weight: 1.6 },
      { domain: 'browser', weight: 1.1 },
    ],
  },
  {
    pattern: '(?:frida|ghidra|ida|unidbg|jadx|disassemble|instrument)',
    flags: 'i',
    domainBoosts: [
      { domain: 'binary-instrument', weight: 1.6 },
      { domain: 'memory', weight: 1.2 },
    ],
  },
  {
    pattern: '(?:adb|android|webview|apk|dalvik|art\\s?(?:runtime)?)',
    flags: 'i',
    domainBoosts: [
      { domain: 'adb-bridge', weight: 1.6 },
      { domain: 'browser', weight: 1.1 },
    ],
  },
  {
    // An emulator query is native-emulator work even when it also says
    // "Android": the Android profile above boosts adb-bridge, and without this
    // the APK/lib pullers outrank nemu_call_* on "run an Android function in
    // an emulator".
    pattern: '(?:\\bemulator\\b|\\bnemu\\b|\\bunidbg\\b)',
    flags: 'i',
    domainBoosts: [{ domain: 'native-emulator', weight: 1.8 }],
  },
  {
    pattern: '(?:mojo|ipc|chromium.*ipc|broker|chromium.*interface)',
    flags: 'i',
    domainBoosts: [
      { domain: 'mojo-ipc', weight: 1.6 },
      { domain: 'debugger', weight: 1.1 },
    ],
  },
  {
    pattern: '(?:syscall|etw|strace|dtrace|kernel.*call|system\\s?call|tracefs)',
    flags: 'i',
    domainBoosts: [
      { domain: 'syscall-hook', weight: 1.6 },
      { domain: 'process', weight: 1.1 },
    ],
  },
  {
    pattern: '(?:protocol.*analy|state\\s?machine|packet.*decode|field.*extract)',
    flags: 'i',
    domainBoosts: [
      { domain: 'protocol-analysis', weight: 1.6 },
      { domain: 'network', weight: 1.1 },
    ],
  },
  {
    pattern:
      '(?:extension.*(?:install|registry|list)|plugin.*(?:install|manage)|addon|webhook.*(?:create|manage))',
    flags: 'i',
    domainBoosts: [
      { domain: 'extension-registry', weight: 1.6 },
      { domain: 'workflow', weight: 1.1 },
    ],
  },
] satisfies SearchQueryCategoryProfileConfig[];

const DEFAULT_CJK_QUERY_ALIAS_CONFIGS = [
  { pattern: '工作流|流程编排|流程自动化|编排', tokens: ['workflow', 'flow', 'orchestration'] },
  { pattern: '抓包|抓取|采集|捕获', tokens: ['capture', 'sniff', 'collect'] },
  { pattern: '接口|端点', tokens: ['api', 'endpoint', 'request'] },
  { pattern: '探测|探针|扫描', tokens: ['probe', 'scan'] },
  { pattern: '账号|账户|用户', tokens: ['account', 'user'] },
  { pattern: '注册|开户|报名', tokens: ['register', 'signup'] },
  { pattern: '验证|校验|激活', tokens: ['verify', 'verification', 'activation'] },
  { pattern: '验证码|图形验证码|人机验证', tokens: ['captcha', 'verify', 'verification'] },
  { pattern: '邮箱|邮件', tokens: ['email', 'mail'] },
  { pattern: 'keygen|密钥|注册码|激活码', tokens: ['keygen', 'key', 'activation'] },
  { pattern: '轮询|监听', tokens: ['poll', 'watch'] },
  { pattern: '批量|并发', tokens: ['batch', 'parallel'] },
  { pattern: '令牌|凭证|鉴权|认证', tokens: ['token', 'auth', 'credential'] },
  { pattern: '提取|抽取|解析', tokens: ['extract', 'parse'] },
  { pattern: '签名|加签|加密', tokens: ['signature', 'crypto', 'hook', 'sign'] },
  { pattern: '协议|消息', tokens: ['websocket', 'protocol', 'ws', 'handler'] },
  { pattern: '帧|数据帧', tokens: ['frame'] },
  { pattern: '打包|webpack|混淆|反混淆', tokens: ['bundle', 'webpack', 'deobfuscate', 'unpack'] },
  { pattern: '反爬|反检测|stealth', tokens: ['antibot', 'stealth', 'detection'] },
  { pattern: '指纹', tokens: ['fingerprint'] },
  { pattern: '证据|取证|导出|报告|快照', tokens: ['evidence', 'export', 'report', 'forensic'] },
  { pattern: '多标签页|多标签|标签页', tokens: ['tab', 'multi'] },
  { pattern: '脚本库|脚本仓库', tokens: ['script', 'library'] },
  { pattern: '脚本', tokens: ['script'] },
  { pattern: '执行|运行', tokens: ['run', 'execute'] },
  { pattern: '导出', tokens: ['export'] },
  { pattern: '回放|重放', tokens: ['replay'] },
  { pattern: '请求', tokens: ['request'] },
  { pattern: '鉴权面|认证面|授权面|凭证枚举', tokens: ['auth', 'surface', 'token', 'credential'] },
  { pattern: '通道|通信|协议注册|协议枚举', tokens: ['protocol', 'channel', 'registry'] },
  { pattern: '人机|挑战|风控|拦截页', tokens: ['challenge', 'captcha', 'cloudflare', 'turnstile'] },
  {
    pattern: '签名谱系|签名链路|加签链路|签名追踪',
    tokens: ['signing', 'lineage', 'signature', 'trace'],
  },
  { pattern: '复现|重发|篡改|参数篡改', tokens: ['replay', 'tamper', 'request'] },
  {
    pattern: '反混淆链|反混淆管道|清洗|还原',
    tokens: ['deobfuscate', 'pipeline', 'transform', 'ast'],
  },
  { pattern: '桌面应用|electron|nwjs|预加载', tokens: ['electron', 'bridge', 'preload', 'ipc'] },
  // ── Debugging ──
  // `断点`/`单步` only ever matched the domain-boost patterns, which re-rank
  // candidates that another token already surfaced; on their own they produced
  // zero candidates because every tool name and description is English.
  { pattern: '断点|下断点|设置断点|断点管理', tokens: ['breakpoint', 'debugger', 'manage'] },
  { pattern: '单步|步进|逐行执行', tokens: ['step', 'debugger'] },
  { pattern: '调用栈|调用堆栈|栈帧|堆栈', tokens: ['call', 'stack'] },
  { pattern: '暂停执行|暂停脚本|中断执行', tokens: ['pause', 'debugger'] },
  { pattern: '局部变量|变量值|作用域|变量查看', tokens: ['variable', 'scope', 'evaluate'] },
  // ── Unpacking / deobfuscation ──
  { pattern: '脱壳|反压缩|解混淆', tokens: ['unpack', 'deobfuscate', 'beautify'] },
  { pattern: '字节码|中间表示', tokens: ['bytecode'] },
  // ── Anti-analysis ──
  { pattern: '反调试|反检测|调试检测|反虚拟机', tokens: ['antidebug', 'detect', 'debugger'] },
  // Packet capture: `sniff` alone pulled electron_ipc_sniff ahead of the network
  // domain, so the group names the domain as well as the action.
  { pattern: '抓包', tokens: ['network', 'intercept', 'request'] },
  // ── Memory ──
  { pattern: '内存|内存漫游|内存读写', tokens: ['memory'] },
  {
    pattern: '内存扫描|扫描内存|扫描(?:进程)?内存|搜索内存|内存搜索|内存字符串',
    tokens: ['memory', 'scan', 'search', 'string'],
  },
  {
    pattern: '修改内存|内存修改|写内存|内存写入|内存补丁',
    tokens: ['memory', 'write', 'patch', 'value', 'number'],
  },
  {
    pattern: '读取内存|读内存|读取进程内存|进程内存读取',
    tokens: ['memory', 'read', 'process'],
  },
  { pattern: '指针链|指针追踪|指针扫描|指针引用', tokens: ['pointer', 'chain', 'scan'] },
  { pattern: '进程内存|远程内存', tokens: ['process', 'memory', 'read'] },
  // ── Screen capture ──
  { pattern: '截图|截屏', tokens: ['screenshot'] },
  { pattern: '网页截图|页面截图|网页截屏|页面截屏', tokens: ['page', 'screenshot'] },
  {
    pattern: '录屏|屏幕录制|手机录屏|录制屏幕|录制手机屏幕',
    tokens: ['screenrecord', 'record', 'screen'],
  },
  // ── Android / adb ──
  { pattern: '安卓', tokens: ['android', 'apk'] },
  {
    pattern: '安卓应用|应用安装|安装应用|安装包|安装安卓',
    tokens: ['android', 'apk', 'install'],
  },
  { pattern: '卸载应用|卸载安卓', tokens: ['android', 'apk', 'uninstall'] },
  {
    pattern: '安卓设备|设备列表|列出设备|设备信息',
    tokens: ['android', 'device', 'list', 'adb'],
  },
  { pattern: '执行命令|系统属性', tokens: ['shell', 'command', 'getprop'] },
  // ── Network mutation ──
  { pattern: '响应体|请求体|响应头|请求头', tokens: ['response', 'request', 'header'] },
  { pattern: '改包|篡改|伪造请求|重写响应', tokens: ['tamper', 'intercept', 'rewrite'] },
  { pattern: '注入', tokens: ['inject', 'hook'] },
  // ── Time travel / tracing ──
  { pattern: '时间旅行|时间线|执行轨迹|录制回放', tokens: ['trace', 'recording', 'timeline'] },
  // ── Kernel ──
  { pattern: '系统调用|内核|内核态|内核调用', tokens: ['syscall', 'kernel'] },
  // ── Performance ──
  { pattern: '性能指标|页面性能|性能采集|性能数据', tokens: ['performance', 'metrics'] },
  {
    pattern: '火焰图|cpu 分析|性能分析|采样分析',
    tokens: ['profile', 'profiler', 'cpu', 'flame'],
  },
  { pattern: '性能|耗时', tokens: ['performance'] },
  // ── Heap ──
  {
    pattern: '堆快照|内存泄漏|保留链|引用链|堆分析',
    tokens: ['heap', 'snapshot', 'leak', 'retainer'],
  },
  // ── Page interaction ──
  { pattern: '元素|选择器|点击|输入框|填表', tokens: ['element', 'selector', 'click', 'input'] },
  { pattern: '上传|文件上传|选择文件|下载', tokens: ['upload', 'download', 'file'] },
  // ── Device / root ──
  { pattern: 'root 检测|提权检测|设备检测|越权检测', tokens: ['root', 'detect', 'adb'] },
  // ── Symbols ──
  { pattern: '符号表|导出表|导入表|符号解析', tokens: ['symbol', 'exports', 'imports'] },
  // ── TLS pinning ──
  { pattern: '证书固定|证书校验|证书绕过|ssl 固定', tokens: ['ssl', 'certificate', 'pinning'] },
  // ── Request inspection ──
  // Keep the aliases below Chinese-only. Bare ASCII alternatives (android,
  // apk, logcat, sourcemap, console) also expand English queries: adding them
  // moved the frontier objective 0.9105 -> 0.8971 and curated 0.9684 -> 0.9600.
  // Chinese-only patterns leave the English eval sets unchanged.
  {
    pattern: '网络请求|请求列表|请求记录|请求历史|获取网络请求|查看网络请求',
    tokens: ['network', 'request', 'requests', 'list', 'captured', 'get'],
  },
  { pattern: '状态码|响应码|http 状态', tokens: ['status', 'code', 'http'] },
  { pattern: '统计|计数|汇总|分布', tokens: ['stats', 'count', 'summary', 'distribution'] },
  {
    pattern: '修改响应|重写响应|改写响应|篡改响应',
    tokens: ['intercept', 'response', 'rewrite', 'tamper'],
  },
  { pattern: '导出 har|har 文件|流量归档|抓包文件', tokens: ['har', 'export', 'network'] },
  { pattern: '解析 http2|http2 帧|http/2 帧', tokens: ['http2', 'frame', 'parse'] },
  {
    pattern: '解析 grpc|grpc 消息|grpc 解码',
    tokens: ['grpc', 'frame', 'parse', 'decode', 'message', 'split'],
  },
  { pattern: 'dns 解析|域名解析|解析域名', tokens: ['dns', 'resolve', 'lookup'] },
  // ── Browser interaction ──
  {
    pattern: '无头浏览器|无头模式|headless 浏览器',
    tokens: ['headless', 'browser', 'launch'],
  },
  { pattern: '启动浏览器|打开浏览器|启动无头', tokens: ['launch', 'browser', 'chrome'] },
  { pattern: '填写|填表|表单|自动填表', tokens: ['fill', 'form', 'input', 'type'] },
  {
    pattern: '等待元素|等待选择器|元素出现|等待加载',
    tokens: ['wait', 'selector', 'element', 'appear'],
  },
  { pattern: '控制台', tokens: ['console'] },
  {
    pattern: '控制台错误|页面报错|控制台异常|页面异常',
    tokens: ['console', 'exception', 'error'],
  },
  // ── Binary formats ──
  { pattern: 'wasm 内存|webassembly 内存|wasm 内存查看', tokens: ['wasm', 'memory', 'inspect'] },
  { pattern: 'wasm 反编译|反编译 wasm|webassembly 反编译', tokens: ['wasm', 'decompile'] },
  { pattern: '格式化压缩代码|美化压缩代码|格式化 javascript', tokens: ['beautify', 'format'] },
  { pattern: '抽象语法树|语法树|ast 分析', tokens: ['ast', 'transform'] },
  // ── Process inspection ──
  { pattern: '进程列表|列出进程|进程枚举', tokens: ['process', 'list'] },
  { pattern: '进程模块|枚举模块|模块枚举|加载模块', tokens: ['process', 'module', 'enumerate'] },
  { pattern: 'tls 指纹|客户端指纹', tokens: ['tls', 'fingerprint', 'ja3', 'ja4'] },
  // ── Source / extensions ──
  { pattern: '源码映射|源映射', tokens: ['sourcemap', 'source', 'map'] },
  { pattern: '搜索代码|代码搜索|查找代码|脚本搜索', tokens: ['search', 'script', 'code'] },
  {
    pattern: '安装扩展|扩展安装|安装插件|插件安装',
    tokens: ['extension', 'install', 'plugin', 'add', 'setup'],
  },
  { pattern: '手机日志|安卓日志|抓取日志', tokens: ['adb', 'logcat', 'log'] },
] satisfies SearchCjkQueryAliasConfig[];

/**
 * Curated intent routing: the queries where the lexical answer is right but the
 * *rank* is wrong, because a generic word in the query matches a name token
 * harder than the specific phrase matches anything.
 *
 * WHY DEFAULTS AND NOT SYNONYMS
 * -----------------------------
 * These three were measured on the 743-tool catalog, not guessed:
 *   - "show me who called this function" ranked the emulator's symbol lister
 *     first (`get_call_stack` never entered the top 10): `called` matches no
 *     posting, and `function` carries the rest of the query alone.
 *   - "open browser for automation" answered with `page_navigate` / `page_back`:
 *     `open` expands to navigate, while nothing in the query matches `launch`.
 *   - "hook every call to this function" answered with `ai_hook` because the
 *     bare token `hook` is a name token (weight 3.0) on a tool that does
 *     something else entirely.
 *
 * The regexes are deliberately narrow (an explicit verb plus its object), and
 * the bonus uses the intent band, which lifts a routed tool above the lexical
 * order instead of nudging it. Widening a pattern here re-ranks every matching
 * query, so each addition needs the same before/after measurement.
 */
const DEFAULT_INTENT_TOOL_BOOST_RULES = [
  {
    pattern:
      '\\bwho\\s+(?:called|is\\s+calling|invokes)|\\bcall(?:ing)?\\s+stack\\b|\\bbacktrace\\b',
    boosts: [
      { tool: 'get_call_stack', bonus: 2 },
      { tool: 'extract_function_tree', bonus: 1 },
    ],
  },
  {
    // Optional words end in `\s` rather than `\s+`: a quantified group whose
    // raw text ends in a quantifier is rejected by compileSafeRegex (ReDoS).
    pattern: '\\b(?:open|launch|start|spawn)\\s+(?:(?:a|the)\\s)?(?:new\\s)?browser\\b',
    boosts: [{ tool: 'browser_launch', bonus: 2 }],
  },
  {
    pattern:
      '\\b(?:hook|instrument)\\s+(?:(?:every|all|each|the)\\s)?(?:call|function|calls|functions|invocation)',
    boosts: [
      { tool: 'manage_hooks', bonus: 2 },
      { tool: 'generate_hooks', bonus: 1 },
    ],
  },
  // "navigate" plus its destination. Intent matching runs on the corrected
  // query text, so the misspelling ("nagivate page") reaches this rule too.
  {
    pattern:
      '\\bnavigate\\s+to\\b|\\bnavigate\\s+(?:(?:a|the|this|that)\\s)?(?:page|url|site|address)\\b',
    boosts: [{ tool: 'page_navigate', bonus: 2 }],
  },
  // Packet field boundaries are protocol analysis, not byte decoding: on
  // `decode`/`binary` alone the decode tools outrank proto_infer_fields.
  {
    pattern: '\\bpacket\\b.*\\bfields?\\b|\\bfields?\\b.*\\bpacket\\b',
    boosts: [{ tool: 'proto_infer_fields', bonus: 2 }],
  },
  // "send the same request again" is a replay; nothing in the query says it.
  {
    pattern:
      '\\b(?:replay|resend)\\b|\\bagain\\b.*\\b(?:requests?|sends?)\\b|\\b(?:requests?|sends?)\\b.*\\bagain\\b',
    boosts: [
      { tool: 'network_replay_request', bonus: 2 },
      { tool: 'http_request_build', bonus: 1 },
    ],
  },
  // The TLS versions a *server accepts* is endpoint probing; the fingerprint
  // tools describe how a client looks, not what the endpoint supports.
  {
    pattern: '\\btls\\b.*\\b(?:versions?|supported|accepts?)\\b',
    boosts: [{ tool: 'tls_probe_endpoint', bonus: 2 }],
  },
  // An evidence question about a URL, script, or node is the evidence graph.
  {
    // `export the evidence graph` belongs to evidence_export, so the export
    // verb opts out of the query routing.
    pattern: '^(?!.*\\bexport\\b).*\\bevidence\\b.*\\b(?:url|script|node|collected|graph)\\b',
    boosts: [
      { tool: 'evidence_query', bonus: 2 },
      { tool: 'evidence_export', bonus: 1 },
    ],
  },
  // A function body or tree is structural extraction; the specialised
  // crypto/standalone extractors win on the bare word `extract`.
  {
    pattern: '\\bfunctions?\\s+(?:bodies|body|tree|trees)\\b|\\bextract\\b.*\\bfunctions?\\b',
    boosts: [
      { tool: 'extract_function_tree', bonus: 2 },
      { tool: 'extract_function_source', bonus: 1 },
    ],
  },
  // Pausing execution is `debugger_pause`; `debugger_evaluate` also mentions
  // pausing because it waits for the pause it triggers.
  {
    pattern: '\\b(?:pause|halt|suspend)\\b.*\\b(?:js|javascript|execution|script|code)\\b',
    boosts: [{ tool: 'debugger_pause', bonus: 2 }],
  },
  // Stepping is one tool with a direction argument; the disassembler describes
  // the same lines but does not move execution.
  {
    pattern: '\\bstep\\s+(?:over|into|out|through|instruction|line|next)\\b',
    boosts: [{ tool: 'debugger_step', bonus: 2 }],
  },
  // Running a workflow by id; listing workflows is a different verb.
  {
    pattern: '\\b(?:run|execute|trigger|start)\\b.*\\bworkflows?\\b',
    boosts: [{ tool: 'run_extension_workflow', bonus: 2 }],
  },
  // Two tools install an extension: the maintenance installer fetches from the
  // remote registry the query names, the extension-registry loader takes a
  // local path; the listing tool claims the word `install` through `installed`.
  {
    pattern: '\\b(?:install|add|register)\\b.*\\b(?:plugins?|extensions?)\\b',
    boosts: [
      { tool: 'install_extension', bonus: 2 },
      { tool: 'extension_install', bonus: 1 },
    ],
  },
  // Editing a request in flight is interception, not reading what was captured.
  {
    pattern: '\\b(?:modify|alter|rewrite|tamper)\\b.*\\b(?:requests?|responses?)\\b',
    boosts: [{ tool: 'network_intercept', bonus: 2 }],
  },
  // The SSN is what `syscall_resolve_ssn` returns; the pattern scanner reads
  // events after the fact.
  {
    pattern: '\\bsyscall\\b.*\\b(?:numbers?|ssns?)\\b|\\bssn\\b',
    boosts: [{ tool: 'syscall_resolve_ssn', bonus: 2 }],
  },
  // Dumping the module beats extracting its strings: the module is the unit
  // the query asks for.
  {
    pattern:
      '\\b(?:dump|extract|capture|save|grab)\\b.*\\bwasm\\s+modules?\\b|\\bwasm\\s+modules?\\b.*\\b(?:dump|extract|capture)\\b',
    boosts: [{ tool: 'wasm_dump', bonus: 2 }],
  },
  // Capturing gRPC traffic starts the monitor; `grpc_get_calls` reads what it captured.
  {
    pattern:
      '\\b(?:capture|monitor|record)\\b.*\\bgrpc\\b|\\bgrpc\\b.*\\b(?:capture|monitor|record)\\b',
    boosts: [{ tool: 'grpc_monitor', bonus: 2 }],
  },
  // "How many syscalls per thread" is the statistics read. The event tools
  // (trace/compare/correlate) all describe individual calls and dominate on
  // the bare word `syscall`, leaving `syscall_get_stats` out of the top 10.
  // The origin map is the sibling read (which JS function made the calls).
  {
    pattern: '\\b(?:summari[sz]e|count|tally)\\b.*\\bsyscalls?\\b',
    boosts: [
      { tool: 'syscall_get_stats', bonus: 2 },
      { tool: 'syscall_origin_map', bonus: 1 },
    ],
  },
  // Chinese "list the captured network requests": the CJK alias table expands
  // 捕获 to capture/collect, which lands on the interception tools; the task is
  // reading the captured list, so route it explicitly.
  {
    pattern: '请求列表|网络请求列表|请求清单',
    boosts: [
      { tool: 'network_get_requests', bonus: 2 },
      { tool: 'network_monitor', bonus: 1 },
    ],
  },
] satisfies SearchIntentToolBoostRuleConfig[];

export const DEFAULT_SEARCH_CONFIG = {
  queryCategoryProfiles: DEFAULT_QUERY_CATEGORY_PROFILE_CONFIGS,
  cjkQueryAliases: DEFAULT_CJK_QUERY_ALIAS_CONFIGS,
  intentToolBoostRules: DEFAULT_INTENT_TOOL_BOOST_RULES,
  // Defaults must stay independent from process.env. Runtime overrides are
  // applied by getConfig(); allowing environment-backed constants here would
  // make an invalid override become its own "fallback" value.
} satisfies SearchConfig;
