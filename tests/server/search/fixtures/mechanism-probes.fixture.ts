/**
 * Capability probes for the mechanism ablation.
 *
 * These cases exist for one purpose: give a ranking stage something to act on,
 * so that "the ablation moved nothing" cannot be confused with "the mechanism
 * is useless". They are NOT a quality benchmark and must never feed the frozen
 * gate or the tuning loop — every case is authored around the mechanism it
 * probes, so scoring them as quality would be circular.
 *
 * Rules for adding a probe:
 *   - one mechanism per case id prefix (`probe-<mechanism>-…`);
 *   - the case must fail (or lose rank) when that mechanism is neutralised,
 *     otherwise it is not a probe;
 *   - carry the session context the stage needs (`recentTools`, `rerankState`,
 *     `profile` + `visibleDomains`) instead of assuming a stateless session.
 *
 * Every case below was selected by diffing the gold's rank with the mechanism
 * on and off (see the ablation table); none is hand-guessed.
 */
import { buildSearchQualityFixture } from './search-quality.fixture';
import type { SearchEvalCase } from './search-quality.fixture';

export interface ProbeCase extends SearchEvalCase {
  /** Mechanism this probe exists for; must name a descriptor in the ablation. */
  readonly mechanism: string;
  /** Tools invoked before the query, oldest first. Scored on a per-case engine. */
  readonly recentTools?: readonly string[];
  /** Router state for the policy rerank stage. */
  readonly rerankState?: {
    readonly hasActivePage: boolean;
    readonly networkEnabled: boolean;
    readonly capturedRequestCount: number;
  };
}

export interface MechanismProbeFixture {
  readonly cases: readonly ProbeCase[];
}

const PROBE_CASES: readonly ProbeCase[] = [
  // ── tier-penalty: the gold is in-tier, the lexically stronger tool is not.
  //    Measured with profile=search + visibleDomains=[gold domain]; without the
  //    penalty the out-of-tier tool wins.
  {
    id: 'probe-tier-cert',
    mechanism: 'tier-penalty',
    title: 'tier penalty keeps the in-domain TLS tool on top',
    query: 'read the certificate the server presented',
    topK: 10,
    expectations: [{ tool: 'tls_parse_certificate', gain: 3 }],
    profile: 'search',
    visibleDomains: ['tls-inspector'],
    tags: ['tls-inspector'],
  },
  {
    id: 'probe-tier-syscall',
    mechanism: 'tier-penalty',
    title: 'tier penalty keeps the in-domain syscall tool on top',
    query: 'capture and filter the syscalls the process makes',
    topK: 10,
    expectations: [{ tool: 'syscall_capture_events', gain: 3 }],
    profile: 'search',
    visibleDomains: ['syscall-hook'],
    tags: ['syscall-hook'],
  },
  {
    id: 'probe-tier-hooks',
    mechanism: 'tier-penalty',
    title: 'tier penalty keeps the in-domain hook manager above the noise',
    query: 'hook every call to this function',
    topK: 10,
    expectations: [{ tool: 'extract_function_tree', gain: 3 }],
    profile: 'search',
    visibleDomains: ['analysis'],
    tags: ['analysis'],
  },

  // ── recency: the tool the session just used is the answer.
  {
    id: 'probe-recency-extension',
    mechanism: 'recency',
    title: 'recently installed extension tool is lifted',
    query: 'install a plugin from the registry',
    topK: 10,
    expectations: [{ tool: 'install_extension', gain: 3 }],
    recentTools: ['install_extension'],
    tags: ['extension'],
  },
  {
    id: 'probe-recency-workflow',
    mechanism: 'recency',
    title: 'recently used workflow runner is lifted',
    query: 'show the extension workflows then execute the selected workflow',
    topK: 10,
    expectations: [{ tool: 'run_extension_workflow', gain: 3 }],
    recentTools: ['run_extension_workflow'],
    tags: ['workflow'],
  },
  {
    id: 'probe-recency-interceptor',
    mechanism: 'recency',
    title: 'recently injected interceptor is lifted',
    query: 'add a fetch interceptor',
    topK: 10,
    expectations: [{ tool: 'console_inject_fetch_interceptor', gain: 3 }],
    recentTools: ['console_inject_fetch_interceptor'],
    tags: ['browser'],
  },
  {
    id: 'probe-recency-mojo',
    mechanism: 'recency',
    title: 'recently used Mojo tool is lifted',
    query: 'craft and send a Mojo IPC message to the browser',
    topK: 10,
    expectations: [{ tool: 'mojo_encode_message', gain: 3 }],
    recentTools: ['mojo_encode_message'],
    tags: ['mojo-ipc'],
  },

  // ── explicit-mention: the query names the tool; without the lift the tool
  //    falls to rank 3 behind lexically richer siblings.
  {
    id: 'probe-mention-watch',
    mechanism: 'explicit-mention',
    title: 'named tool outranks brief siblings',
    // The bare name is not enough: the lift is only measurable while a lexically
    // richer sibling still outranks the tool the user named.
    query: 'use watch alongside the stepper and print local variables',
    topK: 10,
    expectations: [{ tool: 'watch', gain: 3 }],
    tags: ['debugger'],
  },
  {
    id: 'probe-mention-deobfuscate',
    mechanism: 'explicit-mention',
    title: 'named deobfuscator outranks the unpacker family',
    // Longer query: the deobfuscator shares its name tokens with the unpacker
    // family, so a bare name does not prove the lift.
    query: 'use deobfuscate after the unpacker runs on this file',
    topK: 10,
    expectations: [{ tool: 'deobfuscate', gain: 3 }],
    tags: ['analysis'],
  },

  // ── intent-bands: needs rules, which the ablation injects into BOTH arms
  //    (see `referenceSearchConfig` on the descriptor); the rule lifts a tool
  //    that the lexical stage ranks second.
  {
    id: 'probe-intent-interceptor',
    mechanism: 'intent-bands',
    title: 'intent rule lifts request interception',
    query: 'modify a request before it is sent',
    topK: 10,
    expectations: [{ tool: 'network_intercept', gain: 3 }],
    tags: ['browser'],
  },
  {
    id: 'probe-intent-workflow',
    mechanism: 'intent-bands',
    title: 'intent rule lifts the workflow runner',
    query: 'show the extension workflows then execute the selected workflow',
    topK: 10,
    expectations: [{ tool: 'run_extension_workflow', gain: 3 }],
    tags: ['workflow'],
  },

  // ── confidence-floor: a verbose but answerable query. With the floor off the
  //    right tool ranks first; the floor suppresses the whole result set, so the
  //    measured contribution is the cost of a false suppression. Whether that
  //    trade is worth it needs negative labels, which the corpus lacks.
  {
    id: 'probe-confidence-verbose',
    mechanism: 'confidence-floor',
    title: 'verbose but answerable query is suppressed by the floor',
    query:
      'i am working in the browser and i need to enumerate every type and field in the GraphQL ' +
      'schema so which tool should i use for that',
    topK: 10,
    expectations: [{ tool: 'graphql_enum_schema', gain: 3 }],
    tags: ['graphql'],
  },
];

export function buildMechanismProbeFixture(): MechanismProbeFixture {
  const quality = buildSearchQualityFixture();
  const known = new Set(quality.tools.map((tool) => tool.name));
  for (const probe of PROBE_CASES) {
    for (const expectation of probe.expectations) {
      if (!known.has(expectation.tool)) {
        throw new Error(`probe ${probe.id} expects unknown tool ${expectation.tool}`);
      }
    }
  }
  return { cases: PROBE_CASES };
}
