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
  if (condition === 'Browser must be running with CDP attached') {
    return (state) => state.hasActivePage && state.cdpSessionActive === true;
  }

  if (condition.includes('Browser must be launched') || condition === 'Browser must be running') {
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
  const manifests = getLoadedManifests();
  // Match registry precedence even when the winning registration has no requirements.
  const owners = new Map<string, (typeof manifests)[number]>();
  for (const manifest of manifests) {
    for (const { tool } of manifest.registrations) {
      if (!owners.has(tool.name)) owners.set(tool.name, manifest);
    }
  }

  const merged = new Map<string, PrerequisiteEntry[]>();
  for (const m of manifests) {
    if (!m.prerequisites) continue;
    const wildcard = m.prerequisites['*']?.map((entry) => toPrerequisite(entry, true));
    if (wildcard?.length) {
      for (const { tool } of m.registrations) {
        if (owners.get(tool.name) === m) merged.set(tool.name, [...wildcard]);
      }
    }
    for (const [name, entries] of Object.entries(m.prerequisites)) {
      if (name === '*' || (owners.has(name) && owners.get(name) !== m)) continue;
      const explicit = entries.map((entry) => toPrerequisite(entry, false));
      merged.set(name, [...(merged.get(name) ?? []), ...explicit]);
    }
  }
  cachedPrerequisites = Object.fromEntries(merged);
  return cachedPrerequisites;
}
