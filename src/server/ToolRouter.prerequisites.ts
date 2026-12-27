/**
 * Effective prerequisite resolution over loaded manifests.
 *
 * Split out of `ToolRouter.policy.ts` so `WorkflowPreflight` can consume it
 * without dragging in the router policy graph — the policy module's import
 * chain (probe → registry views → generated-domains → every domain manifest
 * → workflow engine → preflight) closed the largest cycle family in the
 * registry↔workflow audit; this leaf breaks that return edge.
 */
import type { RoutingState } from '@server/ToolRouter.probe';
import { getLoadedManifests, onRegistryInvalidate } from '@server/registry/state';

export interface PrerequisiteEntry {
  condition: string;
  check: (state: RoutingState) => boolean;
  fix: string;
  /** Unknown domain-wide guidance is displayed by the router, not enforced by preflight. */
  advisoryOnly?: boolean;
}

function buildPrerequisiteCheck(condition: string): PrerequisiteEntry['check'] | undefined {
  if (
    condition.includes('Browser must be launched') ||
    condition.includes('Browser must be running')
  ) {
    return (state) => state.hasActivePage;
  }

  if (condition.includes('Network monitoring must be enabled')) {
    return (state) => state.networkEnabled;
  }

  if (condition.includes('Debugger must be enabled')) {
    return (state) => state.hasActivePage;
  }

  if (condition.includes('Debugger must be attached')) {
    return (state) => state.hasActivePage;
  }

  if (condition.includes('Page must be navigated')) {
    return (state) => state.hasActivePage;
  }

  if (condition.includes('WebSocket monitoring')) {
    return (state) => state.hasActivePage;
  }

  return undefined;
}

function toPrerequisite(
  entry: Pick<PrerequisiteEntry, 'condition' | 'fix'>,
  wildcard: boolean,
): PrerequisiteEntry {
  const check = buildPrerequisiteCheck(entry.condition);
  return {
    condition: entry.condition,
    fix: entry.fix,
    check: check ?? (() => false),
    advisoryOnly: wildcard && !check,
  };
}

// ── Prerequisite Cache ──

let cachedPrerequisites: Record<string, PrerequisiteEntry[]> | null = null;

// Manifests are append-only at runtime: `ensureDomainLoaded` adds lazily loaded
// domains (and notifies invalidation) after this cache may already be built.
// Without subscribing, prerequisites from a domain activated mid-session would
// never appear in routes.
onRegistryInvalidate(() => {
  cachedPrerequisites = null;
});

/**
 * Aggregate prerequisite declarations from domain manifests.
 * Cached lazily and reset whenever the registry reports an invalidation.
 */
export function getEffectivePrerequisites(): Record<string, PrerequisiteEntry[]> {
  if (cachedPrerequisites) return cachedPrerequisites;
  const merged = new Map<string, PrerequisiteEntry[]>();
  const append = (name: string, entries: PrerequisiteEntry[]) => {
    merged.set(name, [...(merged.get(name) ?? []), ...entries]);
  };
  for (const m of getLoadedManifests()) {
    if (!m.prerequisites) continue;
    const wildcard = m.prerequisites['*']?.map((entry) => toPrerequisite(entry, true));
    if (wildcard?.length) {
      for (const reg of m.registrations) append(reg.tool.name, wildcard);
    }
    for (const [name, entries] of Object.entries(m.prerequisites)) {
      if (name === '*') continue;
      append(
        name,
        entries.map((entry) => toPrerequisite(entry, false)),
      );
    }
  }
  cachedPrerequisites = Object.fromEntries(merged);
  return cachedPrerequisites;
}
