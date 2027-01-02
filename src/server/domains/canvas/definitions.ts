import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const canvasTools: Tool[] = [
  tool('canvas_engine_fingerprint', (t) =>
    t
      .desc('Detect Canvas/WebGL game engines in the page.')
      .string('canvasId', 'Canvas element ID or index to target')
      .query(),
  ),
  tool('canvas_scene_dump', (t) =>
    t
      .desc('Extract the full scene tree / display list from a detected canvas engine.')
      .string('canvasId', 'Canvas element ID or index to target')
      .number('maxDepth', 'Maximum tree traversal depth', { default: 20 })
      .boolean('onlyInteractive', 'Only include interactive (mouseEnabled) nodes', {
        default: false,
      })
      .boolean('onlyVisible', 'Only include visible nodes', { default: false })
      .boolean(
        'includeGPUResources',
        'Include GPU resources (textures/programs/geometries) in the dump (WebGL engines only)',
        { default: false },
      )
      .query(),
  ),
  tool('canvas_pick_object_at_point', (t) =>
    t
      .desc(
        "Pick / hit-test the topmost object at a given screen coordinate using the engine's hit-test system",
      )
      .number('x', 'Screen X coordinate')
      .number('y', 'Screen Y coordinate')
      .string('canvasId', 'Canvas element ID or index to target')
      .boolean('highlight', 'Draw a highlight rectangle on the picked object', { default: false })
      .required('x', 'y')
      .readOnly(),
  ),
  tool('canvas_trace_click_handler', (t) =>
    t
      .desc('Trace a click event from DOM to JS call stack.')
      .number('x', 'Screen X coordinate to click')
      .number('y', 'Screen Y coordinate to click')
      .string('canvasId', 'Canvas element ID or index to target')
      .enum('breakpointType', ['click', 'mousedown', 'pointerdown'], 'Event breakpoint type', {
        default: 'click',
      })
      .number('maxFrames', 'Maximum call stack frames to capture', { default: 50 })
      .requiredOpenWorld('x', 'y'),
  ),
  tool('canvas_scene_search', (t) =>
    t
      .desc(
        'Search a previously-dumped scene tree (canvas_scene_dump output) for nodes by name ' +
          'regex and/or type. Pure-compute — no browser session required. Returns matching ' +
          'nodes with their path from root, depth, and engine-specific properties.',
      )
      .prop('sceneTree', {
        type: 'object',
        description: 'Scene tree JSON (the output of canvas_scene_dump)',
        additionalProperties: true,
      })
      .string('namePattern', 'Optional regex matched against node name (case-insensitive)')
      .string('typeFilter', 'Optional exact node type to match (e.g. "Sprite", "Container")')
      .prop('propertyFilter', {
        type: 'object',
        description:
          'Match nodes whose property at key satisfies op vs value. op: eq (equal), contains (substring), gt (greater-than), lt (less-than). Key may be any node field including x/y/width/height.',
        properties: {
          key: { type: 'string' },
          op: { type: 'string', enum: ['eq', 'contains', 'gt', 'lt'] },
          value: {
            description:
              'Comparison value (string / number / boolean — coerced per op: eq/contains stringify, gt/lt numeric)',
          },
        },
        required: ['key', 'op', 'value'],
        additionalProperties: false,
      })
      .prop('bounds', {
        type: 'object',
        description:
          'Rectangle (x, y, width, height) in scene coordinates; matches nodes whose x/y/width/height intersect it.',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
        },
        required: ['x', 'y', 'width', 'height'],
        additionalProperties: false,
      })
      .number('maxResults', 'Maximum matches to return', {
        default: 100,
        minimum: 1,
        maximum: 1000,
      })
      .required('sceneTree')
      .query(),
  ),
  tool('canvas_inject_draw_hook', (t) =>
    t
      .desc(
        'Intercept Canvas 2D (drawImage/fillText/strokeText) and WebGL (drawArrays/drawElements) draw calls into a ring buffer on the page. ' +
          'Actions: install (wrap prototypes), read (dump captured calls), uninstall (restore). ' +
          'Set timing=true at install to also sample a requestAnimationFrame loop; then includeTiming=true at read to get frame-level stats (avg/p95 frame time, dropped frames, 60fps budget misses).',
      )
      .enum('action', ['install', 'read', 'uninstall'], 'Hook action', { default: 'install' })
      .boolean('persistent', 'Re-inject on every navigation (install only)', { default: false })
      .number('maxEntries', 'Ring-buffer capacity before older entries evict (install only)', {
        default: 1000,
        minimum: 1,
        maximum: 100000,
      })
      .boolean('clear', 'Clear the buffer after reading (read only)', { default: false })
      .boolean(
        'timing',
        'Start a requestAnimationFrame sampler alongside the hook (install only)',
        {
          default: false,
        },
      )
      .number(
        'maxFrames',
        'Frame-timeline ring-buffer cap before sampling self-stops (install + timing only, bounds page-heap growth)',
        {
          default: 1800,
          minimum: 1,
          maximum: 100000,
        },
      )
      .boolean(
        'includeTiming',
        'Include frame timeline + stats (avg/p95 frame time, dropped frames, budget misses) in the read result (read only, requires timing=true at install)',
        { default: false },
      )
      .query(),
  ),
  tool('canvas_dump_shaders', (t) =>
    t
      .desc(
        'Dump the linked shader programs (vertex + fragment source, uniforms) running on the target canvas. ' +
          'Uses engine introspection where available (Three.js renderer.info.programs, BABYLON.Effect.ShadersStore, Laya.Shader registry) and the ' +
          'WEBGL_debug_shaders extension to recover source where the driver allows. Returns programs[] + an honest `reason` ' +
          'when the engine / driver refuses to expose source. Academic basis: WGPULens arXiv 2606.26412 + DarthShader arXiv 2409.01824.',
      )
      .string('canvasId', 'Canvas element ID or index to target')
      .boolean('includeUniforms', 'Include uniform declarations on each program', { default: true })
      .number('maxPrograms', 'Cap on programs returned (after engine enumeration)', {
        default: 200,
        minimum: 1,
        maximum: 5000,
      })
      .string(
        'engine',
        'Skip auto-detect and force a specific engine path (three|babylon|laya|unknown)',
      )
      .query(),
  ),
  tool('canvas_memory_invariants', (t) =>
    t
      .desc(
        'Assert runtime invariants about WebGL context lifetime, engine state consistency, and texture/program leaks. ' +
          'Reports checks[], violations[] (with severity + safe-cleanup fix), and a recommendations[] block. ' +
          'Honest scope: only JS-observable metrics (DOM canvas count vs live WebGL contexts, renderer.info.memory counts, contextLoss events). ' +
          'Full GC sweep / native-heap inspection is out of scope. Academic basis: JSidentify-V2 arXiv 2508.01655.',
      )
      .string('canvasId', 'Canvas element ID or index to target')
      .query(),
  ),
];
