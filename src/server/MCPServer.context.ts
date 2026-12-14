import type { McpServer, RegisteredTool, Tool } from '@modelcontextprotocol/server';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Config } from '@internal-types/index';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { ToolProfile } from '@server/ToolCatalog';
import type { ToolExecutionRouter } from '@server/ToolExecutionRouter';
import type { ToolHandlerDeps } from '@server/registry/contracts';
import type { TokenBudgetManager } from '@utils/TokenBudgetManager';
import type { ToolListMutationReason } from '@src/constants';
import type { UnifiedCacheManager } from '@utils/UnifiedCacheManager';
import type { DetailedDataManager } from '@utils/DetailedDataManager';
import type { ADBBridgeHandlers } from '@server/domains/adb-bridge/handlers';
import type { ApkPackerHandlers } from '@server/domains/binary-instrument/apk-packer/handlers';
import type { BinaryInstrumentHandlers } from '@server/domains/binary-instrument/handlers';
import type { BinarySecretsHandlers } from '@server/domains/binary-instrument/secrets/handlers';
import type { TlsInspectorHandlers } from '@server/domains/tls-inspector/handlers';
import type { CrossDomainHandlers } from '@server/domains/cross-domain/handlers';
import type { DartInspectorHandlers } from '@server/domains/dart-inspector/handlers';
import type { ExtensionRegistryHandlers } from '@server/domains/extension-registry/handlers';
import type { MojoIPCHandlers } from '@server/domains/mojo-ipc/handlers';
import type { NativeEmulatorHandlers } from '@server/domains/native-emulator/handlers';
import type { ProtocolAnalysisHandlers } from '@server/domains/protocol-analysis/handlers';
import type { SkiaCaptureHandlers } from '@server/domains/canvas/skia';
import type { SyscallHookHandlers } from '@server/domains/syscall-hook/handlers';
import type { V8InspectorHandlers } from '@server/domains/v8-inspector/handlers';
import type {
  ExtensionListResult,
  ExtensionPluginRecord,
  ExtensionPluginRuntimeRecord,
  ExtensionReloadResult,
  ExtensionToolRecord,
  ExtensionWorkflowRecord,
  ExtensionWorkflowRuntimeRecord,
} from '@server/extensions/types';

// ── Sub-interfaces ──

/** Core server infrastructure: MCP SDK instance, config, global managers. */
export interface ServerCore {
  /**
   * The skills catalog and the adapter it reads through, kicked off in the
   * constructor. `list_skills` / `get_skill` read this SAME source, so the
   * tools and the `skill://` resources cannot disagree about what a skill
   * contains. `undefined` only in partial test contexts.
   */
  skillsSourcePromise?: Promise<
    import('@server/skills/skills-extension').LoadedJshookSkills | null
  >;
  config: Config;
  server: McpServer;
  tokenBudget: TokenBudgetManager;
  unifiedCache: UnifiedCacheManager;
  detailedData: DetailedDataManager;
  eventBus: import('@server/EventBus').EventBus<import('@server/EventBus').ServerEventMap>;
  /** Releases this server's notification subscriptions without clearing a shared bus. */
  eventSubscriptionsStop?: (() => void) | null;
  /** Sampling delegation bridge — allows tools to request LLM inference from the client */
  samplingBridge: import('@server/LLMSamplingBridge').LLMSamplingBridge;
  /** Elicitation bridge — allows tools to request interactive user input from the client */
  elicitationBridge: import('@server/ElicitationBridge').ElicitationBridge;
  /** MCP 2.0 Tasks protocol scheduler — runs long operations (frida scan, pcapng parse) in background tasks */
  taskManager: import('@server/tasks/TaskManager').TaskManager;
  /** Structured log transport for MCP `notifications/message` */
  mcpLog: import('@server/transport/McpLogTransport').McpLogTransport;
}

/** Tool selection and routing state. */
export interface ToolRegistryState {
  selectedTools: Tool[];
  enabledDomains: Set<string>;
  router: ToolExecutionRouter;
  handlerDeps: ToolHandlerDeps;
  toolAutocompleteHandlers: Map<
    string,
    Record<string, (value: string) => string[] | Promise<string[]>>
  >;
  /** Context guard for consecutive call detection and response enrichment */
  contextGuard: import('@server/ToolCallContextGuard').ToolCallContextGuard;
  /** Circuit breaker for failing tools */
  circuitBreaker: import('@server/security/ToolCircuitBreaker').ToolCircuitBreaker;
  /** Offloads large response data (>512KB) to disk / DetailedDataManager to keep context lean */
  largeDataOffloader: import('@server/ToolResponseOffloader').LargeDataOffloader;
}

/** Minimal info stored for meta-tools so describe_tool can look them up. */
export interface MetaToolInfo {
  name: string;
  description: string;
  inputSchema: Tool['inputSchema'];
}

/** Domain-level activation state with TTL support. */
export interface ActivationState {
  baseTier: ToolProfile;
  activatedToolNames: Set<string>;
  activatedRegisteredTools: Map<string, RegisteredTool>;
  /** Per-domain TTL entries for auto-expiry of activated domains. */
  domainTtlEntries: Map<string, import('@server/MCPServer.activation.ttl').DomainTtlEntry>;
  /** Meta-tool schemas for describe_tool lookups (search_tools, activate_domain, etc.). */
  metaToolsByName: Map<string, MetaToolInfo>;
  /** Whether the connected client supports tools/list_changed notifications. */
  clientSupportsListChanged: boolean;
  /**
   * Epoch ms of the outermost tool call (`0` = no call yet in this process).
   * Used to detect that the host prompt cache went cold between requests.
   */
  lastInboundAt: number;
  /** Cache-cold verdict captured when the current request started. */
  cacheColdAtRequestStart: boolean;
  /**
   * Tools whose handler is installed in the router but whose definition is not
   * registered on the MCP server — reachable through `call_tool`, invisible in
   * `tools/list`. Populated when the mutation policy forbids registration.
   */
  warmedToolNames: Set<string>;
  /**
   * Cause attributed to the tool-surface mutation currently in flight. Set only
   * around synchronous SDK calls (see `withToolListCause`) and read when the
   * `sendToolListChanged` wrapper folds a notification into its batch.
   */
  toolListCause?: ToolListMutationReason;
}

/** Transport-level (HTTP / stdio) state. */
export interface TransportState {
  httpServer?: Server;
  httpSockets: Set<Socket>;
  shutdownStarted?: boolean;
  shutdownPromise?: Promise<void>;
  /**
   * Stop handle for the artifact retention sweep, wired in MCPServer.start()
   * and released in closeServer() — explicit lifecycle wiring instead of a
   * module-level side effect (architecture hygiene, 2026-08-18).
   */
  artifactRetentionStop?: (() => void) | null;
  /**
   * Event-loop lag sampler, wired in MCPServer.start() and released in
   * closeServer(). Exposes p50/p90/p99 + sample count through the /health
   * verbose branch (r1-1, 2026-08-18).
   */
  loopLagSampler?: import('@utils/loopLag').LoopLagSampler | null;
  /** Stop handle for the loop lag sampler (returned by `enable()`). */
  loopLagStop?: (() => void) | null;
  /**
   * Per-tool latency tracker, wired in MCPServer.start() via an eventBus
   * 'tool:called' subscription and released in closeServer(). Exposes top-N
   * slow tools (p50/p90/p99 + sample count) through the /health verbose branch
   * (r1-2, 2026-08-18).
   */
  toolLatencyTracker?: import('@utils/toolLatency').ToolLatencyTracker | null;
  /** Unsubscribe handle for the tool-latency eventBus subscription. */
  toolLatencyStop?: (() => void) | null;
  /**
   * Ordered tool-call trace recorder (P2 — action-layer audit), wired in
   * start() and flushed to `.ccg/traces/` in closeServer(). Optional so
   * deployments that never wire it (tests, minimal profiles) stay untouched.
   */
  toolTraceRecorder?:
    | import('@server/observability/ToolCallTraceRecorder').ToolCallTraceRecorder
    | null;
  /** Unsubscribe handle for the trace-recorder eventBus subscription. */
  toolTraceStop?: (() => void) | null;
  /**
   * Unsubscribe handle for the process-global `logger.onLog` listener that
   * forwards structured logs to the MCP client. Released in closeServer() so
   * embedded/test servers do not leave listeners behind.
   */
  logForwardStop?: (() => void) | null;
}

/** Runtime-loaded plugins/workflows/tools from external directories. */
export interface ExtensionState {
  extensionToolsByName: Map<string, ExtensionToolRecord>;
  extensionPluginsById: Map<string, ExtensionPluginRecord>;
  extensionPluginRuntimeById: Map<string, ExtensionPluginRuntimeRecord>;
  extensionWorkflowsById: Map<string, ExtensionWorkflowRecord>;
  extensionWorkflowRuntimeById: Map<string, ExtensionWorkflowRuntimeRecord>;
  lastExtensionReloadAt?: string;
}

/**
 * Typed key → instance map for infrastructure services that are shared across
 * domains. Domain handler slots stay on the dynamic map; this table removes the
 * stringly-typed `getDomainInstance<WrongType>('key')` hazard on the hot paths
 * that every tool call uses.
 */
export interface DomainMap {
  serverRuntimeState: import('@server/runtime/ServerRuntimeState').ServerRuntimeState;
  browserFleetRouter: import('@server/runtime/BrowserFleetRouter').BrowserFleetRouter;
  browserSessionCoordinator: import('@server/runtime/BrowserSessionCoordinator').BrowserSessionCoordinator;
  evidenceGraph: import('@server/evidence/ReverseEvidenceGraph').ReverseEvidenceGraph;
  searchQualityTracker: import('@server/search/SearchQualityTracker').SearchQualityTracker;
  searchEngine: import('@server/search/ToolSearchEngine').ToolSearchEngine;
  instrumentationSessionManager: import('@server/instrumentation/InstrumentationSession').InstrumentationSessionManager;
  snapshotScheduler: import('@server/persistence/RuntimeSnapshotScheduler').RuntimeSnapshotScheduler;
  snapshotStateDir: string;
  httpMultiplexTransport: import('@server/transport/MultiplexedStreamableHttpTransport').MultiplexedStreamableHttpTransport;
  modernHttpHandler: { close: () => Promise<void> };
}

/**
 * Centralized domain instance store.
 *
 * Replaces the old 35-property typed interface. New domains no longer
 * need to modify this file — just call `setDomainInstance(key, handler)`
 * in their manifest ensure() function.
 *
 * For backward compatibility, the MCPServer class exposes typed getters
 * (e.g. `get collector()`) that delegate to the map.
 */
export interface DomainInstances {
  /** Centralized store for lazy-initialised domain handler instances. */
  readonly domainInstanceMap: Map<string, unknown>;
  /** Typed read accessor. */
  getDomainInstance<T>(key: string): T | undefined;
  /** Typed write accessor. */
  setDomainInstance(key: string, value: unknown): void;
  /** Key-checked accessor for shared infrastructure instances. */
  getTypedDomainInstance?<K extends keyof DomainMap>(key: K): DomainMap[K] | undefined;
  /** Key-checked write accessor for shared infrastructure instances. */
  setTypedDomainInstance?<K extends keyof DomainMap>(key: K, value: DomainMap[K]): void;

  // ── Backward-compatible named accessors (STS2 P4) ──

  collector?: import('@modules/collector/CodeCollector').CodeCollector;
  pageController?: import('@modules/collector/PageController').PageController;
  domInspector?: import('@modules/collector/DOMInspector').DOMInspector;
  scriptManager?: import('@modules/debugger/ScriptManager').ScriptManager;
  debuggerManager?: import('@modules/debugger/DebuggerManager').DebuggerManager;
  runtimeInspector?: import('@modules/debugger/RuntimeInspector').RuntimeInspector;
  consoleMonitor?: import('@modules/monitor/ConsoleMonitor').ConsoleMonitor;
  browserHandlers?: import('@server/domains/browser/index').BrowserToolHandlers;
  devtoolsHandlers?: import('@server/domains/devtools/index').DevtoolsToolHandlers;
  v8InspectorHandlers?: V8InspectorHandlers;
  tlsInspectorHandlers?: TlsInspectorHandlers;
  skiaCaptureHandlers?: SkiaCaptureHandlers;
  binaryInstrumentHandlers?: BinaryInstrumentHandlers;
  nativeEmulatorHandlers?: NativeEmulatorHandlers;
  binarySecretsHandlers?: BinarySecretsHandlers;
  adbBridgeHandlers?: ADBBridgeHandlers;
  apkPackerHandlers?: ApkPackerHandlers;
  mojoIpcHandlers?: MojoIPCHandlers;
  syscallHookHandlers?: SyscallHookHandlers;
  protocolAnalysisHandlers?: ProtocolAnalysisHandlers;
  extensionRegistryHandlers?: ExtensionRegistryHandlers;
  crossDomainHandlers?: CrossDomainHandlers;
  dartInspectorHandlers?: DartInspectorHandlers;
  webgpuHandlers?: import('@server/domains/webgpu/index').WebGPUHandlers;
  debuggerHandlers?: import('@server/domains/debugger/index').DebuggerToolHandlers;
  advancedHandlers?: import('@server/domains/network/index').AdvancedToolHandlers;
  aiHookHandlers?: import('@server/domains/instrumentation/hooks/ai-handlers').AIHookToolHandlers;
  hookPresetHandlers?: import('@server/domains/instrumentation/hooks/preset-handlers').HookPresetToolHandlers;
  deobfuscator?: import('@modules/deobfuscator/Deobfuscator').Deobfuscator;
  advancedDeobfuscator?: import('@modules/deobfuscator/AdvancedDeobfuscator').AdvancedDeobfuscator;
  astOptimizer?: import('@modules/deobfuscator/ASTOptimizer').ASTOptimizer;
  obfuscationDetector?: import('@modules/detector/ObfuscationDetector').ObfuscationDetector;
  analyzer?: import('@modules/analyzer/CodeAnalyzer').CodeAnalyzer;
  cryptoDetector?: import('@modules/crypto/CryptoDetector').CryptoDetector;
  hookManager?: import('@modules/hook/HookManager').HookManager;
  coreAnalysisHandlers?: import('@server/domains/analysis/index').CoreAnalysisHandlers;
  coreMaintenanceHandlers?: import('@server/domains/maintenance/index').CoreMaintenanceHandlers;
  extensionManagementHandlers?: import('@server/domains/maintenance/index').ExtensionManagementHandlers;
  sandboxHandlers?: import('@server/domains/maintenance/handlers.sandbox').SandboxToolHandlers;
  processHandlers?: import('@server/domains/process/index').ProcessToolHandlers;
  workflowHandlers?: import('@server/domains/workflow/index').WorkflowHandlers;
  macroHandlers?: import('@server/domains/workflow/macro').MacroToolHandlers;
  wasmHandlers?: import('@server/domains/wasm/index').WasmToolHandlers;
  streamingHandlers?: import('@server/domains/streaming/index').StreamingToolHandlers;
  encodingHandlers?: import('@server/domains/encoding/index').EncodingToolHandlers;
  antidebugHandlers?: import('@server/domains/debugger/antidebug/index').AntiDebugToolHandlers;
  graphqlHandlers?: import('@server/domains/graphql/index').GraphQLToolHandlers;
  platformHandlers?: import('@server/domains/platform/index').PlatformToolHandlers;
  sourcemapHandlers?: import('@server/domains/sourcemap/index').SourcemapToolHandlers;
  transformHandlers?: import('@server/domains/transform/index').TransformToolHandlers;
  coordinationHandlers?: import('@server/domains/coordination/index').CoordinationHandlers;
  traceRecorder?: import('@modules/trace/TraceRecorder').TraceRecorder;
  traceHandlers?: import('@server/domains/trace/index').TraceToolHandlers;
  evidenceHandlers?: import('@server/domains/instrumentation/evidence/handlers').EvidenceHandlers;
  instrumentationHandlers?:
    | import('@server/domains/instrumentation/index').InstrumentationHandlers
    | undefined;
  sharedStateBoardHandlers?: import('@server/domains/coordination/state-board').SharedStateBoardHandlers;
  proxyHandlers?: import('@server/domains/proxy/index').ProxyHandlers;
}

/** Methods exposed by the server context for cross-module use. */
export interface ServerMethods {
  registerCaches(): Promise<void>;
  resolveEnabledDomains(tools: Tool[]): Set<string>;
  registerSingleTool(toolDef: Tool): RegisteredTool;
  reloadExtensions(): Promise<ExtensionReloadResult>;
  listExtensions(): ExtensionListResult;
  executeToolWithTracking(name: string, args: ToolArgs): Promise<ToolResponse>;
}

// ── Composed context ──

export interface MCPServerContext
  extends
    ServerCore,
    ToolRegistryState,
    ActivationState,
    TransportState,
    ExtensionState,
    DomainInstances,
    ServerMethods {}

/**
 * Read a shared infrastructure instance with key/type checking.
 *
 * Falls back to `getDomainInstance` for partial test/recovery contexts that
 * predate the typed accessor, so adopting the typed API never breaks a host
 * that only implements the dynamic map.
 */
export function getTypedDomain<K extends keyof DomainMap>(
  ctx: MCPServerContext,
  key: K,
): DomainMap[K] | undefined {
  if (typeof ctx.getTypedDomainInstance === 'function') {
    return ctx.getTypedDomainInstance(key);
  }
  return ctx.getDomainInstance<DomainMap[K]>(key);
}
