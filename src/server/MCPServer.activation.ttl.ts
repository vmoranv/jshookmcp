/**
 * Backward-compatible Two-Way-Door re-export shim for domain activation TTL.
 *
 * Canonical implementation lives in `@server/activation/DomainTtlStore`.
 */
export {
  DomainTtlStore,
  startDomainTtl,
  refreshDomainTtl,
  refreshDomainTtlForTool,
  clearDomainTtl,
  deactivateDomainOnExpiry,
  type DomainTtlEntry,
  type DomainDeactivationResult,
} from '@server/activation/DomainTtlStore';
