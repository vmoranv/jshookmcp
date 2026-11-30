import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const captureTools: Tool[] = [
  tool('network_enable', (t) =>
    t
      .desc(
        'Enable network traffic capture on the browser page via the Chrome DevTools Protocol Network domain: records every HTTP request, response, header, timing, and body for later inspection by network_get_requests and network_get_response_body.',
      )
      .boolean('enableExceptions', 'Also capture uncaught exceptions', { default: true }),
  ),
  tool('network_disable', (t) => t.desc('Disable network request monitoring').destructive()),
  tool('network_get_status', (t) => t.desc('Get network monitoring status.').query()),
  tool('network_monitor', (t) =>
    t
      .desc(
        'Query and filter captured network traffic: filter HTTP requests by URL pattern, resource type, or status code; paginate through results; and incrementally fetch new requests since the last checkpoint. Requires network_enable first.',
      )
      .enum('action', ['enable', 'disable', 'status'], 'Action to perform')
      .boolean('enableExceptions', 'Only for enable action: Also capture uncaught exceptions', {
        default: true,
      })
      .required('action'),
  ),
  tool('network_get_requests', (t) =>
    t
      .desc(
        'Get captured network requests. Each request exposes hopCount and redirectChain ' +
          '(previous URLs with their 3xx status and Location headers) when the request followed ' +
          'redirects; pass includePreservedRequests=true to include archived main-frame ' +
          'documents and their redirect chains.',
      )
      .string('url', 'Filter by URL substring')
      .string('urlRegex', 'Filter by URL regex pattern')
      .string('method', 'Filter by HTTP method (GET, POST, PUT, DELETE)')
      .string(
        'statusCode',
        'Filter by response status code. Exact ("404") or class ("4xx"/"5xx"/"2xx" matches the N00-N99 range). Requests without a captured response status are excluded when this filter is set.',
      )
      .number(
        'sinceTimestamp',
        'Only return requests after this epoch timestamp (milliseconds). Useful for incremental polling.',
      )
      .string(
        'sinceRequestId',
        'Only return requests after this requestId (exclusive). Useful for incremental retrieval.',
      )
      .number('tail', 'Return the last N requests after filtering')
      .number('limit', 'Maximum number of results per page', {
        default: 100,
        minimum: 1,
        maximum: 1000,
      })
      .number('offset', 'Skip results for pagination', { default: 0, minimum: 0 })
      .boolean('autoEnable', 'Auto-enable network monitoring when currently disabled', {
        default: true,
      })
      .boolean(
        'enableExceptions',
        'When autoEnable=true, also enable uncaught exception monitoring',
        { default: true },
      )
      .array(
        'fields',
        { type: 'string' },
        'Only include these fields per request (e.g. ["url","method","status"]). Reduces response size drastically.',
      )
      .boolean(
        'deduplicateUrls',
        'Deduplicate URLs by stripping query params and normalizing path segments (UUIDs/IDs → {id}). Returns unique endpoint patterns with counts instead of individual requests.',
        { default: false },
      )
      .array(
        'resourceTypes',
        { type: 'string' },
        'Only keep these resource types (case-insensitive), e.g. ["xhr","fetch","document"].',
      )
      .number('pageIdx', '0-based page index (alias of offset; wins when both are given)', {
        minimum: 0,
      })
      .number('pageSize', 'Results per page (alias of limit; wins when both are given)', {
        minimum: 1,
        maximum: 1000,
      })
      .boolean(
        'includeStatic',
        'Include static resources (Image/Font/Stylesheet/Media/Manifest/Ping/TextTrack/Other). ' +
          'They are included by default so the request list matches network_get_stats; set false ' +
          'to exclude them.',
        { default: true },
      )
      .boolean(
        'includePreservedRequests',
        'Also return requests preserved from the last 3 main-frame navigations (oldest first, before live requests).',
        { default: false },
      ),
  ),
  tool('network_get_request', (t) =>
    t
      .desc(
        'Get full detail for one captured network request: URL, method, status, mime type, resource type, timing, request/response headers, parsed request cookies (Cookie) and response cookies (Set-Cookie), and optionally the response body. When requestId is omitted, returns the latest captured request (there is no DevTools panel-selection concept). Set requestFilePath/responseFilePath to write the request body and response body to files instead of returning the response body inline.',
      )
      .string(
        'requestId',
        'Request ID (from network_get_requests). Omit to get the latest captured request.',
      )
      .boolean('includeBody', 'Include the response body (bounded by bodyMaxSize)', {
        default: true,
      })
      .number('bodyMaxSize', 'Maximum request/response body size in bytes', {
        default: 100000,
        minimum: 1,
        maximum: 20000000,
      })
      .string(
        'requestFilePath',
        'Write the captured request body (postData) to this file instead of returning it inline. Returns {filePath,sizeBytes}.',
      )
      .string(
        'responseFilePath',
        'Write the response body to this file. Returns {filePath,sizeBytes}. Binary (non-UTF-8) bodies are rejected.',
      ),
  ),
  tool('network_get_response_body', (t) =>
    t
      .desc('Get the response body for a captured request.')
      .string('requestId', 'Request ID (from network_get_requests)')
      .number('maxSize', 'Maximum response size in bytes', {
        default: 100000,
        minimum: 1024,
        maximum: 20000000,
      })
      .boolean('returnSummary', 'Return only size and preview instead of full body', {
        default: false,
      })
      .number('retries', 'Retry count when response body is not yet available', {
        default: 3,
        minimum: 0,
        maximum: 10,
      })
      .number('retryIntervalMs', 'Retry interval in milliseconds', {
        default: 500,
        minimum: 50,
        maximum: 5000,
      })
      .boolean('autoEnable', 'Auto-enable network monitoring when currently disabled', {
        default: false,
      })
      .boolean(
        'enableExceptions',
        'When autoEnable=true, also enable uncaught exception monitoring',
        { default: true },
      )
      .required('requestId'),
  ),
  tool('network_get_stats', (t) =>
    t
      .desc(
        'Get network statistics over live and archived main-frame navigation records. Includes ' +
          'method/status/type distributions plus redirects.requestCount, redirects.totalHops, ' +
          'and redirects.maxHops.',
      )
      .query(),
  ),
  tool('performance_get_metrics', (t) =>
    t
      .desc('Get page performance metrics.')
      .boolean('includeTimeline', 'Include detailed timeline events', { default: false })
      .query(),
  ),
  tool('performance_trace', (t) =>
    t
      .desc('Start or stop a Chrome performance trace.')
      .enum('action', ['start', 'stop'], 'Trace action')
      .array('categories', { type: 'string' }, 'Trace categories to capture')
      .boolean('screenshots', 'Capture screenshots during tracing', {
        default: false,
      })
      .string('artifactPath', 'Custom output path')
      .required('action'),
  ),
  tool('profiler_cpu', (t) =>
    t
      .desc('Start or stop CPU profiling.')
      .enum('action', ['start', 'stop'], 'Profiler action')
      .number(
        'samplingInterval',
        'Sampling interval in microseconds. Default: 1000 (1ms). 30-100 for high-res profiles. Range: 30-10000',
        { minimum: 30, maximum: 10000 },
      )
      .string('artifactPath', 'Custom output path')
      .required('action'),
  ),
];
