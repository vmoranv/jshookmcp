import type { Tool } from '@modelcontextprotocol/server';
import { PAGE_EVAL_MAX_SIZE_BYTES } from '@src/constants/browser';
import { tool } from '@server/registry/tool-builder';
import { PAGE_NAVIGATION_WAIT_UNTIL_VALUES } from '@modules/browser/navigation-wait-until';

export const browserPageCoreTools: Tool[] = [
  tool('page_navigate', (t) =>
    t
      .desc(
        'Navigate the page: type="url" (default) loads url, while type="back"|"forward"|"reload" ' +
          'move through history or reload and do not need url. ignoreCache bypasses the HTTP cache ' +
          'for url/reload navigations, initScript runs once on the new document and is removed ' +
          'afterwards, and handleBeforeUnload answers beforeunload dialogs (accept = leave the page).',
      )
      .enum('type', ['url', 'back', 'forward', 'reload'], 'Navigation type', { default: 'url' })
      .string('url', 'Target URL (required when type="url")')
      .enum(
        'waitUntil',
        PAGE_NAVIGATION_WAIT_UNTIL_VALUES,
        'When to consider navigation succeeded',
        { default: 'networkidle' },
      )
      .number('timeout', 'Navigation timeout in ms', {
        default: 30000,
        minimum: 1000,
        maximum: 120000,
      })
      .boolean('enableNetworkMonitoring', 'Enable network monitoring before navigation', {
        default: false,
      })
      .boolean('ignoreCache', 'Bypass the HTTP cache for url/reload navigations', {
        default: false,
      })
      .string(
        'initScript',
        'JavaScript to evaluate on the new document once; removed after this navigation',
      )
      .enum('handleBeforeUnload', ['accept', 'decline'], 'Answer beforeunload dialogs', {
        default: 'accept',
      })
      .idempotent()
      .openWorld(),
  ),
  tool('page_reload', (t) => t.desc('Reload the current page.').idempotent().openWorld()),
  tool('page_back', (t) => t.desc('Navigate back in browser history.').openWorld()),
  tool('page_forward', (t) => t.desc('Navigate forward in browser history.').openWorld()),
  tool('page_list_frames', (t) =>
    t
      .desc(
        'List page frames with their URL, name, parent and cross-origin flag. ' +
          'frameId is an opaque identifier for display only — no tool accepts it. ' +
          'To target a frame, pass frameUrl (URL substring) or frameSelector (iframe CSS selector) ' +
          'to the page_* interaction tools instead.',
      )
      .query(),
  ),
  tool('page_click', (t) =>
    t
      .desc('Click a page element by CSS selector.')
      .string('selector', 'CSS selector')
      .enum('button', ['left', 'right', 'middle'], 'Mouse button', { default: 'left' })
      .number('clickCount', 'Number of clicks', {
        default: 1,
        minimum: 1,
        maximum: 10,
      })
      .number('delay', 'Delay between mousedown and mouseup in ms', {
        minimum: 0,
        maximum: 10000,
      })
      .number('timeout', 'Click timeout in ms', {
        default: 10000,
        minimum: 1000,
        maximum: 120000,
      })
      .string('frameUrl', 'iframe URL substring')
      .string('frameSelector', 'iframe CSS selector')
      .requiredOpenWorld('selector'),
  ),
  tool('page_type', (t) =>
    t
      .desc('Type text into an element.')
      .string('selector', 'CSS selector')
      .string('text', 'Text to type')
      .number('delay', 'Delay between key presses in ms', { minimum: 0, maximum: 1000 })
      .string('frameUrl', 'iframe URL substring')
      .string('frameSelector', 'iframe CSS selector')
      .requiredOpenWorld('selector', 'text'),
  ),
  tool('page_upload_files', (t) =>
    t
      .desc('Upload one or more local files into an <input type="file"> element.')
      .string('selector', 'CSS selector for the file input')
      .array('paths', { type: 'string' }, 'Project-relative file paths to upload')
      .string('frameUrl', 'iframe URL substring')
      .string('frameSelector', 'iframe CSS selector')
      .required('selector', 'paths')
      .openWorld(),
  ),
  tool('page_select', (t) =>
    t
      .desc('Select option(s) in a <select> element.')
      .string('selector', 'CSS selector')
      .array('values', { type: 'string' }, 'Values to select')
      .string('frameUrl', 'iframe URL substring')
      .string('frameSelector', 'iframe CSS selector')
      .required('selector', 'values')
      .idempotent()
      .openWorld(),
  ),
  tool('page_hover', (t) =>
    t
      .desc('Hover over an element by CSS selector.')
      .string('selector', 'CSS selector')
      .string('frameUrl', 'iframe URL substring')
      .string('frameSelector', 'iframe CSS selector')
      .required('selector')
      .idempotent()
      .openWorld(),
  ),
  tool('page_scroll', (t) =>
    t
      .desc('Scroll to absolute or relative coordinates.')
      .number('x', 'Horizontal position', { default: 0 })
      .number('y', 'Vertical position', { default: 0 })
      .idempotent(),
  ),
  tool('page_wait_for_selector', (t) =>
    t
      .desc('Wait for an element to appear.')
      .string('selector', 'CSS selector')
      .number('timeout', 'Timeout in ms', {
        default: 30000,
        minimum: 1000,
        maximum: 120000,
      })
      .required('selector')
      .query(),
  ),
  tool('page_evaluate', (t) =>
    t
      .desc('Execute JavaScript in page context.')
      .string('code', 'JavaScript code')
      .string('script', 'Alias of code')
      .string('expression', 'Alias of code')
      .boolean('autoSummarize', 'Auto-summarize large results', { default: true })
      .number('maxSize', 'Max result size in bytes before summarizing', {
        default: PAGE_EVAL_MAX_SIZE_BYTES,
        minimum: 1024,
        maximum: 10485760,
      })
      .array('fieldFilter', { type: 'string' }, 'Field names to strip from result (recursive)')
      .boolean('stripBase64', 'Strip base64 strings from result', { default: false })
      .string('frameUrl', 'iframe URL substring')
      .string('frameSelector', 'iframe CSS selector')
      .openWorld(),
  ),
  tool('page_screenshot', (t) =>
    t
      .desc('Capture a page or element screenshot.')
      .prop('selector', {
        oneOf: [
          { type: 'string', description: 'CSS selector' },
          {
            type: 'array',
            items: { type: 'string' },
            description: 'Multiple CSS selectors',
          },
        ],
        description: 'Element selector(s). Omit for full page viewport.',
      })
      .object(
        'clip',
        {
          x: { type: 'number', description: 'Left offset' },
          y: { type: 'number', description: 'Top offset' },
          width: { type: 'number', description: 'Width' },
          height: { type: 'number', description: 'Height' },
        },
        'Pixel region to capture',
        { required: ['x', 'y', 'width', 'height'] },
      )
      .string('path', 'File path to save screenshot')
      .enum('type', ['png', 'jpeg'], 'Image format', { default: 'png' })
      .number('quality', 'Image quality 0-100 (jpeg only)', { minimum: 1, maximum: 100 })
      .boolean('fullPage', 'Capture full scrollable page', { default: false })
      .query(),
  ),
  tool('get_all_scripts', (t) =>
    t
      .desc('List all scripts loaded by the page with optional source.')
      .boolean('includeSource', 'Include source code', { default: false })
      .query(),
  ),
  tool('get_script_source', (t) =>
    t
      .desc(
        'Retrieve source code of a script by ID or URL pattern — works for any script loaded on the page; ' +
          'the original source text is returned even when the script was executed from cached V8 bytecode ' +
          '(use v8_bytecode_decompile to decompile bytecode when no source exists).',
      )
      .string('scriptId', 'Script ID')
      .string('url', 'Script URL (supports wildcards)')
      .boolean('preview', 'Preview only (first N lines + metadata)', { default: false })
      .number('maxLines', 'Max lines in preview', {
        default: 100,
        minimum: 1,
        maximum: 10000,
      })
      .number('startLine', 'Start line (1-based)', { minimum: 1 })
      .number('endLine', 'End line (1-based)', { minimum: 1 })
      .query(),
  ),
];
