/**
 * Shared CDP CPU profile types, type guards, and hot-function aggregation.
 *
 * Consumed by both the browser domain (browser_cpu_profile_*) and the network
 * domain (profiler_cpu) so neither domain imports runtime code from the other.
 */

export interface CpuProfileCallFramePayload {
  functionName?: string;
  url?: string;
  lineNumber?: number;
}

export interface CpuProfileNodePayload {
  id?: number;
  hitCount?: number;
  callFrame?: CpuProfileCallFramePayload;
  children?: number[];
}

export interface CpuProfilePayload {
  nodes: CpuProfileNodePayload[];
  samples?: number[];
  startTime: number;
  endTime: number;
}

export interface HotFunctionSummary {
  functionName: string;
  url?: string;
  line?: number;
  hitCount: number;
}

export interface HotFunctionsResult {
  hotFunctions: HotFunctionSummary[];
  /** Present when no hot data could be derived (samples absent + hitCount all zero). */
  message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Validate that an unknown value matches the shape of a CDP CPU profile node.
 *
 * @param value - Candidate value parsed from a CDP profiler response.
 * @returns True when optional fields have valid primitive/object types.
 */
export const isCpuProfileNodePayload = (value: unknown): value is CpuProfileNodePayload => {
  if (!isRecord(value)) {
    return false;
  }

  if (value.hitCount !== undefined && typeof value.hitCount !== 'number') {
    return false;
  }

  if (value.callFrame !== undefined && !isRecord(value.callFrame)) {
    return false;
  }
  if (isRecord(value.callFrame)) {
    if (
      value.callFrame.functionName !== undefined &&
      typeof value.callFrame.functionName !== 'string'
    ) {
      return false;
    }
    if (value.callFrame.url !== undefined && typeof value.callFrame.url !== 'string') {
      return false;
    }
    if (
      value.callFrame.lineNumber !== undefined &&
      typeof value.callFrame.lineNumber !== 'number'
    ) {
      return false;
    }
  }

  return true;
};

/**
 * Narrow an unknown CDP CPU profiler response into a validated `CpuProfilePayload`.
 *
 * @param value - Raw value returned by `PerformanceMonitor.stopCPUProfiling()`.
 * @returns Validated CPU profile payload, or `null` when required fields are invalid.
 */
export const toCpuProfilePayload = (value: unknown): CpuProfilePayload | null => {
  if (!isRecord(value)) {
    return null;
  }
  if (!Array.isArray(value.nodes)) {
    return null;
  }
  if (typeof value.startTime !== 'number' || typeof value.endTime !== 'number') {
    return null;
  }
  if (!value.nodes.every((node) => isCpuProfileNodePayload(node))) {
    return null;
  }

  return {
    nodes: value.nodes,
    samples: Array.isArray(value.samples)
      ? (value.samples as unknown[]).filter((s): s is number => typeof s === 'number')
      : undefined,
    startTime: value.startTime,
    endTime: value.endTime,
  };
};

/**
 * Aggregate the hottest functions of a CDP CPU profile.
 *
 * Modern Chrome profiles are samples + timeDeltas shaped — `hitCount` is
 * deprecated and always 0/undefined, so hot functions are derived by counting
 * how often each node id appears in `samples`, walking bottom-up so every
 * ancestor accumulates its descendants' samples. Falls back to `hitCount`
 * when `samples` is unavailable or yields no nodes.
 *
 * @param profile - Validated CDP CPU profile payload.
 * @returns Up to 20 ranked hot functions and an optional diagnostic message.
 */
export function buildHotFunctions(profile: CpuProfilePayload): HotFunctionsResult {
  const samples = profile.samples;
  if (samples && samples.length > 0) {
    const nodeById = new Map<number, CpuProfileNodePayload>();
    const parentByChildId = new Map<number, number>();
    for (const node of profile.nodes) {
      if (node.id === undefined) continue;
      nodeById.set(node.id, node);
      for (const childId of node.children ?? []) {
        if (childId !== undefined) parentByChildId.set(childId, node.id);
      }
    }

    const counts = new Map<number, number>();
    for (const sampleId of samples) {
      let nodeId: number | undefined = sampleId;
      while (nodeId !== undefined && nodeById.has(nodeId)) {
        counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
        nodeId = parentByChildId.get(nodeId);
      }
    }

    if (counts.size > 0) {
      return {
        hotFunctions: [...counts.entries()]
          .toSorted((a, b) => b[1] - a[1])
          .slice(0, 20)
          .map(([nodeId, count]) => {
            const node = nodeById.get(nodeId);
            return {
              functionName: node?.callFrame?.functionName || '(anonymous)',
              url: node?.callFrame?.url,
              line: node?.callFrame?.lineNumber,
              hitCount: count,
            };
          }),
      };
    }
  }

  const hotFunctions = profile.nodes
    .filter((n) => (n.hitCount || 0) > 0)
    .toSorted((a, b) => (b.hitCount || 0) - (a.hitCount || 0))
    .slice(0, 20)
    .map((n) => ({
      functionName: n.callFrame?.functionName || '(anonymous)',
      url: n.callFrame?.url,
      line: n.callFrame?.lineNumber,
      hitCount: n.hitCount || 0,
    }));

  if (hotFunctions.length === 0) {
    return {
      hotFunctions,
      message: 'CPU profile uses samples-based format; no hitCount available',
    };
  }
  return { hotFunctions };
}
