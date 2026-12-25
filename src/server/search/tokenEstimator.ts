/**
 * Pure leaf token estimator for MCP tool definitions.
 *
 * Kept dependency-free under `src/server/search/` so `ToolPlanBuilder` and
 * `MCPServer.search.helpers` share one implementation without forming a
 * `server/search <-> MCPServer.search.helpers` cycle.
 */

/** Minimal definition shape needed for token estimation (structural subset of Tool). */
export type ToolTokenEstimateInput = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

/**
 * Rough token estimate of a tool definition as it would appear in a
 * `tools/list` payload: `ceil((name + description + JSON input schema) / 4)`.
 *
 * @param def Tool definition (or structural subset) to estimate.
 * @returns Estimated non-negative token count.
 */
export function estimateToolTokens(def: ToolTokenEstimateInput): number {
  const schemaJson = def.inputSchema === undefined ? '' : JSON.stringify(def.inputSchema);
  return Math.ceil(`${def.name}${def.description ?? ''}${schemaJson}`.length / 4);
}
