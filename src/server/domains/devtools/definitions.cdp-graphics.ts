import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

const OVERLAY_ACTIONS = [
  'enable',
  'disable',
  'highlight',
  'hide',
  'inspect_mode',
  'grid',
  'flex',
  'scroll_bottlenecks',
  'source_order',
] as const;

const ANIMATION_ACTIONS = [
  'seek',
  'pause',
  'play',
  'replay',
  'set_playback_rate',
  'release',
  'list',
] as const;

const SENSOR_ACTIONS = ['orientation', 'clear_orientation', 'sensor', 'clear_sensor'] as const;

const SENSOR_TYPES = [
  'absolute-orientation',
  'accelerometer',
  'linear-acceleration',
  'gyroscope',
  'magnetometer',
  'ambient-light-sensor',
  'proximity',
] as const;

const EVENT_BREAKPOINT_ACTIONS = ['set', 'remove', 'list'] as const;

const INSTRUMENTATION_EVENTS = [
  'beforeScriptExecution',
  'beforeScriptWithSourceMapExecution',
] as const;

/** Overlay, animation, sensor, event-breakpoint and media tool definitions. */
export const cdpGraphicsToolDefinitions: Tool[] = [
  tool('devtools_overlay', (t) =>
    t
      .desc(
        'Control the DevTools overlay on the active page. Address a node by accessibility uid ' +
          '(from devtools_snapshot) or numeric backendNodeId for highlight; grid and flex overlays ' +
          'accept uid and DOM node id arrays. Inspect mode arms the element picker or disables it. ' +
          'Source order and scroll-bottleneck rects toggle their respective visualizations. The ' +
          'underlying CDP session survives across calls so the overlay state stays applied.',
      )
      .enum('action', OVERLAY_ACTIONS, 'Overlay operation to perform')
      .string('uid', 'Accessibility uid of the node to highlight')
      .integer('backendNodeId', 'Backend node id of the node to highlight', { minimum: 1 })
      .boolean(
        'enabled',
        'Enable (true) or disable (false) inspect mode / source-order highlighting',
      )
      .enum(
        'mode',
        ['searchForNode', 'searchForUAShadowDOM', 'none'],
        'Inspect mode used when enabled is true',
      )
      .array('uids', { type: 'string' }, 'Accessibility uids for grid or flex overlays')
      .array('nodeIds', { type: 'integer', minimum: 1 }, 'DOM node ids for grid or flex overlays')
      .array(
        'rects',
        {
          type: 'object',
          properties: {
            x: { type: 'number', description: 'Left edge in CSS pixels' },
            y: { type: 'number', description: 'Top edge in CSS pixels' },
            width: { type: 'number', description: 'Rect width in CSS pixels' },
            height: { type: 'number', description: 'Rect height in CSS pixels' },
          },
          required: ['x', 'y', 'width', 'height'],
        },
        'Scroll-bottleneck rectangles; omit or pass an empty array to clear them',
      )
      .required('action')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_animation', (t) =>
    t
      .desc(
        'Inspect and control CSS/Web Animations on the active page. Target running animations ' +
          'explicitly with animationIds or omit them to observe animationStarted events for ' +
          'durationMs first. list observes for durationMs and reports each animation with its ' +
          'current time. Playback rate applies globally. The animation CDP session stays attached ' +
          'so playback state is not reverted between calls.',
      )
      .enum('action', ANIMATION_ACTIONS, 'Animation operation to perform')
      .array('animationIds', { type: 'string' }, 'Animation ids to operate on')
      .number('currentTime', 'Seek target in seconds', { minimum: 0 })
      .number('playbackRate', 'Playback rate multiplier (0 pauses playback)', { minimum: 0 })
      .number('durationMs', 'Observation window in milliseconds when collecting animations', {
        default: 100,
        minimum: 50,
        maximum: 200,
      })
      .required('action')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_emulation_sensors', (t) =>
    t
      .desc(
        'Override device orientation and hardware sensors on the active page. Orientation needs ' +
          'alpha, beta and gamma in degrees; clear_orientation restores browser defaults. sensor ' +
          'enables a typed sensor reading with x/y/z axes or a single value (ambient light, ' +
          'proximity); clear_sensor disables that sensor type. Overrides live on the persistent ' +
          'emulation session so they survive later calls.',
      )
      .enum('action', SENSOR_ACTIONS, 'Sensor operation to perform')
      .number('alpha', 'Orientation alpha in degrees (0-360)')
      .number('beta', 'Orientation beta in degrees (-180..180)')
      .number('gamma', 'Orientation gamma in degrees (-90..90)')
      .enum('type', SENSOR_TYPES, 'Sensor type to enable or clear')
      .number('x', 'Sensor reading on the x axis')
      .number('y', 'Sensor reading on the y axis')
      .number('z', 'Sensor reading on the z axis')
      .number('value', 'Single-value sensor reading (ambient light or proximity)')
      .required('action')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_event_breakpoints', (t) =>
    t
      .desc(
        'Manage DevTools instrumentation breakpoints. set installs a breakpoint that pauses before ' +
          'script execution (or before scripts with source maps) and returns its breakpointId. ' +
          'remove accepts either that breakpointId or the eventName. list reports the breakpoints ' +
          'installed on the persistent event-breakpoint session.',
      )
      .enum('action', EVENT_BREAKPOINT_ACTIONS, 'Event-breakpoint operation to perform')
      .enum('eventName', INSTRUMENTATION_EVENTS, 'Instrumentation event to pause on')
      .string('breakpointId', 'Breakpoint id returned by a previous set call')
      .required('action')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_media_monitor', (t) =>
    t
      .desc(
        'Observe HTML media player activity for durationMs (default 300). Enables the Media CDP ' +
          'domain, captures player property changes, events, messages, errors and new players, ' +
          'then disables the domain. Events are returned in arrival order.',
      )
      .number('durationMs', 'Observation window in milliseconds', {
        default: 300,
        minimum: 50,
        maximum: 3000,
      })
      .readOnly()
      .openWorld(),
  ),
];
