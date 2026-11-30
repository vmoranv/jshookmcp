import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/** Emulation matrix, CSS inspection and screencast tool definitions. */
export const emulationToolDefinitions: Tool[] = [
  tool('devtools_emulate', (t) =>
    t
      .desc(
        'Replace the active page emulation overrides: color scheme, forced colors, CPU throttling, ' +
          'geolocation, extra HTTP headers, timezone, locale, vision deficiency, touch and script ' +
          'execution. Every call resets all unspecified settings to browser defaults, so one call ' +
          'fully defines the emulated environment. Requires an active page.',
      )
      .enum('colorScheme', ['dark', 'light', 'auto'], 'Emulated prefers-color-scheme', {
        default: 'auto',
      })
      .enum('forcedColors', ['active', 'none', 'auto'], 'Emulated forced-colors mode', {
        default: 'auto',
      })
      .number('cpuThrottlingRate', 'CPU slowdown multiplier (1 = no throttling)', {
        minimum: 1,
        maximum: 20,
      })
      .prop('geolocation', {
        description:
          'Geolocation override as "latitude,longitude" or an object with latitude, longitude and optional accuracy. Omit to clear.',
        anyOf: [
          { type: 'string' },
          {
            type: 'object',
            properties: {
              latitude: { type: 'number', description: 'Latitude in degrees (-90..90)' },
              longitude: { type: 'number', description: 'Longitude in degrees (-180..180)' },
              accuracy: { type: 'number', description: 'Accuracy in meters' },
            },
            required: ['latitude', 'longitude'],
          },
        ],
      })
      .prop('extraHttpHeaders', {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Extra HTTP headers applied to every request. Omit to clear all overrides.',
      })
      .string('timezone', 'IANA timezone identifier, e.g. "Europe/Paris". Omit to clear.')
      .string('locale', 'Locale identifier, e.g. "fr-FR". Omit to clear.')
      .enum(
        'visionDeficiency',
        [
          'none',
          'blurredVision',
          'reducedContrast',
          'deuteranopia',
          'protanopia',
          'tritanopia',
          'achromatopsia',
        ],
        'Emulated vision deficiency',
        { default: 'none' },
      )
      .boolean('touch', 'Enable touch emulation with 5 touch points', { default: false })
      .boolean('scriptExecutionDisabled', 'Disable JavaScript execution on the page', {
        default: false,
      })
      .prop('viewport', {
        description:
          'Viewport metrics override (width/height required). Omit to clear the override and return to the window size.',
        type: 'object',
        properties: {
          width: { type: 'number', description: 'Viewport width in CSS pixels (1-10000)' },
          height: { type: 'number', description: 'Viewport height in CSS pixels (1-10000)' },
          deviceScaleFactor: { type: 'number', description: 'Device scale factor (default 1)' },
          isMobile: { type: 'boolean', description: 'Emulate mobile metrics (default false)' },
          hasTouch: { type: 'boolean', description: 'Emulate touch support (default false)' },
        },
        required: ['width', 'height'],
      })
      .destructive()
      .openWorld(),
  ),
  tool('devtools_get_css_styles', (t) =>
    t
      .desc(
        'Inspect the matched rules, inline styles, computed style and platform fonts of a DOM node. ' +
          'Address the node either by an accessibility uid already seen in this session or by a CSS ' +
          'selector. The rich "styles" view lists paginated cascade entries (inline, matched and ' +
          'inherited rules) with wrappers, source locations, declaration status and resolved custom ' +
          'properties. The computed style is truncated to 200 entries unless computedProperties ' +
          'filters it; display, width and height are always kept when present.',
      )
      .string('uid', 'Accessibility node uid resolved earlier in this session')
      .string('selector', 'CSS selector for the target element')
      .number('pageIdx', 'Zero-based page of style entries', { default: 0, minimum: 0 })
      .number('pageSize', 'Style entries per page', { default: 10, minimum: 1, maximum: 100 })
      .array(
        'computedProperties',
        { type: 'string' },
        'Computed style properties to return. Omit for the full style (truncated to 200 entries).',
      )
      .boolean('includeInherited', 'Include rules inherited from ancestor elements', {
        default: true,
      })
      .readOnly()
      .openWorld(),
  ),
  tool('devtools_screencast_start', (t) =>
    t
      .desc(
        'Start a screencast over a persistent CDP session. With captureFormat "frames" (default) ' +
          'page frames are buffered in memory and persisted as a JSON artifact by ' +
          'devtools_screencast_stop; frames mode stops automatically after maxFrames or durationMs. ' +
          'With captureFormat "mp4" Chrome records a video (Chrome 137+) and stop writes the MP4 to ' +
          'filePath, defaulting to artifacts/videos/screencast-<recordingId>.mp4. Requires an ' +
          'active page.',
      )
      .enum('captureFormat', ['frames', 'mp4'], 'Screencast output format', {
        default: 'frames',
      })
      .enum('format', ['jpeg', 'png'], 'Frame image format (frames mode)', { default: 'jpeg' })
      .number('frameRate', 'MP4 capture frame rate (mp4 mode)', {
        default: 24,
        minimum: 1,
        maximum: 120,
      })
      .string('filePath', 'MP4 destination path (mp4 mode); defaults under artifacts/videos')
      .number('quality', 'JPEG quality (0-100)', { default: 70, minimum: 0, maximum: 100 })
      .number('maxWidth', 'Maximum frame width in pixels', { minimum: 1 })
      .number('maxHeight', 'Maximum frame height in pixels', { minimum: 1 })
      .number('everyNthFrame', 'Capture every Nth frame', {
        default: 1,
        minimum: 1,
        maximum: 1000,
      })
      .number('maxFrames', 'Stop automatically after this many frames', {
        default: 300,
        minimum: 1,
        maximum: 10000,
      })
      .number('durationMs', 'Stop automatically after this many milliseconds', { minimum: 1 })
      .destructive()
      .openWorld(),
  ),
  tool('devtools_screencast_stop', (t) =>
    t
      .desc(
        'Stop one or all active screencasts and persist their output. Frame recordings are written ' +
          'as JSON under artifacts/captures; MP4 recordings are written to their destination and ' +
          'report filePath, sizeBytes, durationMs and mimeType. Without recordingId every active ' +
          'recording is stopped. Unknown recording ids are rejected.',
      )
      .string('recordingId', 'Recording to stop. Omit to stop every active recording.')
      .destructive()
      .openWorld(),
  ),
];
