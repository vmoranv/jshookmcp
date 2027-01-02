import type { Tool } from '@modelcontextprotocol/server';
import { PAGE_EVAL_MAX_SIZE_BYTES } from '@src/constants/browser';
import { tool } from '@server/registry/tool-builder';

export const browserRuntimeTools: Tool[] = [
  tool('get_detailed_data', (t) =>
    t
      .desc(
        'Retrieve large data by detailId. Supports slicing to prevent context window explosion.',
      )
      .string('detailId', 'Detail ID from previous response')
      .string('path', 'Path to specific nested data')
      .number('offset', 'Optional zero-based slice start offset for arrays/strings/keys')
      .number('limit', 'Optional maximum slice length/count')
      .required('detailId')
      .query(),
  ),
  tool('get_offloaded_data', (t) =>
    t
      .desc(
        'Retrieve the original bytes of a field that was offloaded to disk (see the ' +
          '`_offload.path` in a placeholder). Returns base64 by default for binary blobs ' +
          '(e.g. decoded data: URIs); use encoding="utf8" for text.',
      )
      .string(
        'path',
        'Project-relative path from an _offload placeholder (under artifacts/offloaded/)',
      )
      .enum('encoding', ['base64', 'utf8'], 'Output encoding', { default: 'base64' })
      .required('path')
      .query(),
  ),
  tool('browser_launch', (t) =>
    t
      .desc('Launch Chromium/Camoufox for browser automation, or connect to a running browser.')
      .enum('driver', ['chrome', 'camoufox'], 'Browser driver', { default: 'chrome' })
      .boolean('headless', 'Run headless', { default: false })
      .enum('os', ['windows', 'macos', 'linux'], 'OS fingerprint (camoufox)', {
        default: 'windows',
      })
      .enum('mode', ['launch', 'connect'], 'Launch or connect', { default: 'launch' })
      .string('browserURL', 'Browser debug endpoint URL')
      .string('wsEndpoint', 'WebSocket endpoint')
      .boolean('autoConnect', 'Auto-detect local Chrome debug WebSocket', { default: false })
      .enum('channel', ['stable', 'beta', 'dev', 'canary'], 'Chrome channel', {
        default: 'stable',
      })
      .string('userDataDir', 'Chrome profile directory')
      .string('resumeToken', 'Encrypted token returned when Chrome approval requires a second call')
      .object(
        'resumeResponses',
        {
          approved: { type: 'boolean', description: 'Confirm that Chrome approval was completed' },
        },
        'Responses for a resumed Chrome approval flow',
      )
      .array('args', { type: 'string' }, 'Extra Chrome launch args')
      .string(
        'sslKeyLogFile',
        'Path to write Chrome TLS key log (--ssl-key-log). Chrome emits NSS-format secrets (CLIENT_RANDOM/TRAFFIC_SECRET) here; pair with tls_keylog_parse to decrypt captured traffic. Chrome-only, launch-time.',
      )
      .boolean('enableV8NativesSyntax', 'Enable V8 native syntax for launched Chrome', {
        default: true,
      })
      .boolean('geoip', 'Auto-resolve GeoIP (camoufox)', { default: false })
      .boolean('humanize', 'Humanize cursor (camoufox)', { default: false })
      .string('proxy', 'Proxy URL (camoufox)')
      .boolean('blockImages', 'Block images (camoufox)', { default: false })
      .boolean('blockWebrtc', 'Block WebRTC (camoufox)', { default: false })
      .boolean('blockWebgl', 'Block WebGL (camoufox)', { default: false })
      .string('locale', 'Firefox locale (camoufox)')
      .array('addons', { type: 'string' }, 'Firefox addons (camoufox)')
      .array('fonts', { type: 'string' }, 'Custom fonts (camoufox)')
      .array('excludeAddons', { type: 'string' }, 'Addons to exclude (camoufox)')
      .boolean('customFontsOnly', 'Only use custom fonts (camoufox)', { default: false })
      .object(
        'screen',
        { width: { type: 'number' }, height: { type: 'number' } },
        'Screen resolution (camoufox)',
      )
      .object(
        'window',
        { width: { type: 'number' }, height: { type: 'number' } },
        'Window size (camoufox)',
      )
      .prop('fingerprint', {
        type: 'object',
        description: 'Pre-generated fingerprint (camoufox)',
        additionalProperties: true,
      })
      .prop('webglConfig', {
        type: 'object',
        description: 'WebGL config (camoufox)',
        additionalProperties: true,
      })
      .prop('firefoxUserPrefs', {
        type: 'object',
        description: 'Firefox about:config overrides (camoufox)',
        additionalProperties: true,
      })
      .boolean('mainWorldEval', 'Run page scripts in the main world (camoufox)', { default: true })
      .boolean('enableCache', 'Enable cache (camoufox)', { default: false })
      .openWorld(),
  ),
  tool('camoufox_server', (t) =>
    t
      .desc('Start, close, or check status of a Camoufox anti-detect server.')
      .enum('action', ['launch', 'close', 'status'], 'Action')
      .number('port', 'Listen port (launch)', { minimum: 1, maximum: 65535 })
      .string('ws_path', 'WebSocket path (launch)', { pattern: '^/[A-Za-z0-9_/-]*$' })
      .enum('os', ['windows', 'macos', 'linux'], 'OS fingerprint (launch)', {
        default: 'windows',
      })
      .boolean('headless', 'Headless (launch)', { default: true })
      .boolean('geoip', 'GeoIP (launch)', { default: false })
      .boolean('humanize', 'Humanize cursor (launch)', { default: false })
      .string('proxy', 'Proxy URL (launch)')
      .boolean('blockImages', 'Block images (launch)', { default: false })
      .boolean('blockWebrtc', 'Block WebRTC (launch)', { default: false })
      .boolean('blockWebgl', 'Block WebGL (launch)', { default: false })
      .string('locale', 'Firefox locale (launch)')
      .array('addons', { type: 'string' }, 'Addons (launch)')
      .array('fonts', { type: 'string' }, 'Fonts (launch)')
      .array('excludeAddons', { type: 'string' }, 'Excluded addons (launch)')
      .boolean('customFontsOnly', 'Only custom fonts (launch)', { default: false })
      .object(
        'screen',
        { width: { type: 'number' }, height: { type: 'number' } },
        'Screen resolution (launch)',
      )
      .object(
        'window',
        { width: { type: 'number' }, height: { type: 'number' } },
        'Window size (launch)',
      )
      .prop('fingerprint', {
        type: 'object',
        description: 'Pre-generated fingerprint (launch)',
        additionalProperties: true,
      })
      .prop('webglConfig', {
        type: 'object',
        description: 'WebGL config (launch)',
        additionalProperties: true,
      })
      .prop('firefoxUserPrefs', {
        type: 'object',
        description: 'Firefox about:config overrides (launch)',
        additionalProperties: true,
      })
      .boolean('mainWorldEval', 'Run page scripts in the main world (launch)', { default: true })
      .boolean('enableCache', 'Enable cache (launch)', { default: false })
      .required('action')
      .destructive(),
  ),
  tool('browser_attach', (t) =>
    t
      .desc(
        'Attach to an already-running browser over the Chrome DevTools Protocol (CDP) — ' +
          'via remote debugging URL, WebSocket endpoint, or auto-detected local Chrome debug port. ' +
          'Use instead of browser_launch when the target browser was started outside this server ' +
          '(e.g. a user profile with logged-in sessions or an anti-fingerprint build).',
      )
      .string('browserURL', 'Debug endpoint URL')
      .string('wsEndpoint', 'WebSocket URL')
      .boolean('autoConnect', 'Auto-detect local Chrome debug WebSocket', { default: false })
      .enum('channel', ['stable', 'beta', 'dev', 'canary'], 'Chrome channel', {
        default: 'stable',
      })
      .string('userDataDir', 'Chrome profile directory')
      .number('pageIndex', 'Tab index to activate', { default: 0 })
      .string('resumeToken', 'Encrypted token returned when Chrome approval requires a second call')
      .object(
        'resumeResponses',
        {
          approved: { type: 'boolean', description: 'Confirm that Chrome approval was completed' },
        },
        'Responses for a resumed Chrome approval flow',
      )
      .openWorld(),
  ),
  tool('browser_list_cdp_targets', (t) =>
    t
      .desc('List CDP targets with optional type/URL/title filters.')
      .string('type', 'Target type filter')
      .array('types', { type: 'string' }, 'Target types to include')
      .string('targetId', 'Exact targetId filter')
      .string('urlPattern', 'URL substring filter')
      .string('titlePattern', 'Title substring filter')
      .boolean('attachedOnly', 'Only attached targets', { default: false })
      .boolean('discoverOOPIF', 'Auto-discover cross-origin iframes', { default: true })
      .query()
      .openWorld(),
  ),
  tool('browser_attach_cdp_target', (t) =>
    t
      .desc(
        'Attach to a CDP target by targetId (a page, an out-of-process iframe, or a worker) to drive that ' +
          "target's context — e.g. attach to the target of a specific iframe on the page before running " +
          'expressions inside the frame context.',
      )
      .string('targetId', 'Target ID')
      .required('targetId'),
  ),
  tool('browser_detach_cdp_target', (t) =>
    t.desc('Detach the current CDP target session.').destructive(),
  ),
  tool('browser_evaluate_cdp_target', (t) =>
    t
      .desc('Evaluate JS in the attached CDP target.')
      .string('code', 'JavaScript code')
      .string('script', 'Alias of code')
      .string('expression', 'Alias of code')
      .boolean('returnByValue', 'Return by value', { default: true })
      .boolean('awaitPromise', 'Await promises', { default: true })
      .boolean('autoSummarize', 'Summarize large results', { default: true })
      .number('maxSize', `Max size before summarizing`, { default: PAGE_EVAL_MAX_SIZE_BYTES })
      .array('fieldFilter', { type: 'string' }, 'Field names to strip')
      .boolean('stripBase64', 'Strip base64 payloads', { default: false })
      .openWorld(),
  ),
  tool('browser_list_workers', (t) =>
    t
      .desc(
        'Enumerate Service Worker / Shared Worker / dedicated Web Worker targets via ' +
          'Target.getTargets. Use browser_worker_scripts(targetId=...) afterwards to dump a ' +
          "worker's loaded scripts — essential for inspecting PWA / SW-backed auth code.",
      )
      .string('urlPattern', 'URL substring filter')
      .boolean('includeServiceWorkers', 'Include service_worker targets', { default: true })
      .boolean('includeDedicatedWorkers', 'Include dedicated worker targets', { default: true })
      .boolean('includeSharedWorkers', 'Include shared_worker targets', { default: true })
      .query()
      .openWorld(),
  ),
  tool('browser_worker_scripts', (t) =>
    t
      .desc(
        'Attach a CDP session to a worker target and dump its parsed scripts (equivalent to ' +
          'get_all_scripts, but scoped to a worker). Debugger.scriptParsed is replayed on ' +
          'Debugger.enable, so already-loaded worker scripts are returned.',
      )
      .string('targetId', 'Worker targetId from browser_list_workers')
      .boolean('includeSource', 'Fetch each script body (byte-capped to protect context)', {
        default: false,
      })
      .number('maxScripts', 'Max scripts returned', { default: 200 })
      .required('targetId')
      .query()
      .openWorld(),
  ),
  tool('browser_close', (t) =>
    t.desc('Close the browser and release all resources.').destructive(),
  ),
  tool('browser_status', (t) =>
    t.desc('Report browser status: running, tab count, version.').query(),
  ),
];
