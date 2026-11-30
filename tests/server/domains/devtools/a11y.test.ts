import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { a11yToolDefinitions } from '@server/domains/devtools/definitions.a11y';
import {
  handleDevtoolsClick,
  handleDevtoolsClosePage,
  handleDevtoolsDrag,
  handleDevtoolsFill,
  handleDevtoolsFillForm,
  handleDevtoolsHover,
  handleDevtoolsSnapshot,
  handleDevtoolsWaitFor,
} from '@server/domains/devtools/handlers/a11y';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

interface SnapshotNodePayload {
  uid: string;
  role: string;
  name: string;
  ignored: boolean;
  backendNodeId?: number;
  properties?: Record<string, string>;
  box?: { x: number; y: number; width: number; height: number };
}

interface FillResultPayload {
  uid: string;
  ok: boolean;
  error?: string;
}

interface Payload {
  success: boolean;
  code?: string;
  error?: string;
  url?: string;
  count?: number;
  truncated?: boolean;
  nodes?: SnapshotNodePayload[];
  filePath?: string;
  sizeBytes?: number;
  clicked?: boolean;
  x?: number;
  y?: number;
  button?: string;
  clickCount?: number;
  uid?: string;
  tagName?: string;
  ok?: boolean;
  reason?: string;
  filled?: number;
  results?: FillResultPayload[];
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  steps?: number;
  hovered?: boolean;
  matched?: string;
  elapsedMs?: number;
  closed?: boolean;
  targetId?: string;
}

type Route = (method: string, params: Record<string, unknown> | undefined) => unknown;

function makeSend(route: Route) {
  return vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> =>
    route(method, params),
  );
}

function setup(route: Route, url = TEST_URLS.root) {
  const send = makeSend(route);
  const session: DevtoolsCdpSession = {
    send,
    on: vi.fn(),
    detach: vi.fn(async () => undefined),
  };
  const page: DevtoolsPage = {
    url: () => url,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
  };
  const ctx: DevtoolsContext = {
    deps: { getPage: async () => page },
    state: createDevtoolsState(),
  };
  return { send, session, page, ctx };
}

async function readPayload(response: Promise<ToolResponse>): Promise<Payload> {
  return parseJson<Payload>(getResponseText(await response));
}

function axNode(options: {
  role: string;
  name?: string;
  backendNodeId?: number;
  ignored?: boolean;
  properties?: unknown[];
}): Record<string, unknown> {
  return {
    nodeId: String(options.backendNodeId ?? options.role),
    ignored: options.ignored ?? false,
    role: { type: 'role', value: options.role },
    name: { type: 'computedString', value: options.name ?? '' },
    ...(options.backendNodeId === undefined ? {} : { backendDOMNodeId: options.backendNodeId }),
    ...(options.properties === undefined ? {} : { properties: options.properties }),
  };
}

interface SendRecorder {
  mock: { calls: unknown[][] };
}

function mouseCalls(send: SendRecorder): unknown[][] {
  return send.mock.calls.filter(([method]) => method === 'Input.dispatchMouseEvent');
}

type EvaluatedFill = (this: unknown, value: string) => Record<string, unknown>;

interface FakeCheckable {
  element: Record<string, unknown>;
  events: string[];
  click: Mock;
}

/** Build a route that executes the real page-side fill function against `element`. */
function fillRoute(target: FakeCheckable) {
  return (method: string, params?: Record<string, unknown>): unknown => {
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
    if (method === 'Runtime.callFunctionOn') {
      const declaration = String(params?.['functionDeclaration']);
      const fn = new Function(`return (${declaration});`)() as EvaluatedFill;
      const args = params?.['arguments'] as { value?: unknown }[] | undefined;
      return { result: { value: fn.call(target.element, String(args?.[0]?.value)) } };
    }
    throw new Error(`unexpected CDP method ${method}`);
  };
}

function fakeCheckable(type: 'checkbox' | 'radio', checked: boolean): FakeCheckable {
  const events: string[] = [];
  const element: Record<string, unknown> = {
    tagName: 'INPUT',
    type,
    checked,
    value: '',
    isContentEditable: false,
    getAttribute: vi.fn(() => null),
    dispatchEvent: vi.fn((event: Event) => {
      events.push(event.type);
      return true;
    }),
  };
  const click = vi.fn(() => {
    element['checked'] = true;
  });
  element['click'] = click;
  return { element, events, click };
}

describe('devtools_snapshot', () => {
  it('shapes the full accessibility tree, maps uids, and caps at maxNodes', async () => {
    const axNodes = [
      axNode({
        role: 'button',
        name: 'Submit',
        backendNodeId: 101,
        properties: [{ name: 'focusable', value: { type: 'boolean', value: true } }],
      }),
      axNode({ role: 'heading', name: 'Title', backendNodeId: 102 }),
      axNode({ role: 'link', name: 'Docs', backendNodeId: 103 }),
    ];
    const { send, page, ctx } = setup((method) => {
      if (method === 'Accessibility.enable') return {};
      if (method === 'Accessibility.getFullAXTree') return { nodes: axNodes };
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsSnapshot(ctx, { maxNodes: 2 }));

    expect(payload.success).toBe(true);
    expect(payload.url).toBe(TEST_URLS.root);
    expect(payload.count).toBe(2);
    expect(payload.truncated).toBe(true);
    expect(payload.nodes).toEqual([
      {
        uid: 'ax-0',
        role: 'button',
        name: 'Submit',
        ignored: false,
        backendNodeId: 101,
        properties: { focusable: 'true' },
      },
      {
        uid: 'ax-1',
        role: 'heading',
        name: 'Title',
        ignored: false,
        backendNodeId: 102,
      },
    ]);
    expect(send).toHaveBeenCalledWith('Accessibility.getFullAXTree', { depth: 20 });

    const uidMap = ctx.state.uidMaps.get(page);
    expect(uidMap?.get('ax-0')).toBe(101);
    expect(uidMap?.get('ax-1')).toBe(102);
    expect(uidMap?.size).toBe(2);
  });

  it('writes the text snapshot to filePath while keeping the inline nodes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jshook-snapshot-'));
    const filePath = join(dir, 'snapshot.txt');
    try {
      const axNodes = [
        axNode({
          role: 'button',
          name: 'Submit',
          backendNodeId: 101,
          properties: [{ name: 'focusable', value: { type: 'boolean', value: true } }],
        }),
        axNode({ role: 'heading', name: 'Title', backendNodeId: 102 }),
      ];
      const { ctx } = setup((method) => {
        if (method === 'Accessibility.enable') return {};
        if (method === 'Accessibility.getFullAXTree') return { nodes: axNodes };
        throw new Error(`unexpected CDP method ${method}`);
      });

      const payload = await readPayload(handleDevtoolsSnapshot(ctx, { filePath }));

      expect(payload.success).toBe(true);
      expect(payload.nodes).toHaveLength(2);
      expect(payload.filePath).toBe(filePath);

      const text = await readFile(filePath, 'utf8');
      expect(payload.sizeBytes).toBe(Buffer.byteLength(text, 'utf8'));
      expect(text).toContain(`url: ${TEST_URLS.root}`);
      expect(text).toContain('count: 2');
      expect(text).toContain('truncated: false');
      expect(text).toContain('- ax-0 button "Submit"');
      expect(text).toContain('backendNodeId: 101');
      expect(text).toContain('focusable: true');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('filters interactive roles and attaches layout boxes', async () => {
    const axNodes = [
      axNode({ role: 'button', name: 'Go', backendNodeId: 11 }),
      axNode({ role: 'heading', name: 'Title', backendNodeId: 12 }),
      axNode({ role: 'link', name: 'Hidden', backendNodeId: 13, ignored: true }),
    ];
    const { send, ctx } = setup((method) => {
      if (method === 'Accessibility.enable') return {};
      if (method === 'Accessibility.getFullAXTree') return { nodes: axNodes };
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60], width: 100, height: 40 } };
      }
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(
      handleDevtoolsSnapshot(ctx, { interactiveOnly: true, includeBox: true }),
    );

    expect(payload.count).toBe(1);
    expect(payload.truncated).toBe(false);
    expect(payload.nodes?.[0]).toEqual({
      uid: 'ax-0',
      role: 'button',
      name: 'Go',
      ignored: false,
      backendNodeId: 11,
      box: { x: 10, y: 20, width: 100, height: 40 },
    });
    expect(send).toHaveBeenCalledWith('DOM.getBoxModel', { backendNodeId: 11 });
  });

  it('snapshots a selector subtree via DOM.querySelector', async () => {
    const { send, ctx } = setup((method, params) => {
      if (method === 'Accessibility.enable') return {};
      if (method === 'DOM.getDocument') return { root: { nodeId: 5 } };
      if (method === 'DOM.querySelector') {
        expect(params).toEqual({ nodeId: 5, selector: '#main' });
        return { nodeId: 9 };
      }
      if (method === 'Accessibility.getPartialAXTree') {
        expect(params).toEqual({ nodeId: 9, fetchRelatives: false });
        return { nodes: [axNode({ role: 'button', name: 'Save', backendNodeId: 77 })] };
      }
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsSnapshot(ctx, { selector: '#main' }));

    expect(payload.success).toBe(true);
    expect(payload.count).toBe(1);
    expect(payload.nodes?.[0]?.uid).toBe('ax-0');
    expect(payload.nodes?.[0]?.backendNodeId).toBe(77);
    expect(send.mock.calls.map(([method]) => method)).not.toContain('Accessibility.getFullAXTree');
  });

  it('reports a selector that matches no element as NOT_FOUND', async () => {
    const { ctx } = setup((method) => {
      if (method === 'Accessibility.enable') return {};
      if (method === 'DOM.getDocument') return { root: { nodeId: 5 } };
      if (method === 'DOM.querySelector') return { nodeId: 0 };
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsSnapshot(ctx, { selector: '#missing' }));

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(payload.error).toContain('#missing');
  });
});

describe('devtools_click', () => {
  it('clicks the center of an element addressed by uid', async () => {
    const { send, page, ctx } = setup((method) => {
      if (method === 'DOM.getBoxModel') {
        return {
          model: { content: [100, 200, 200, 200, 200, 240, 100, 240], width: 100, height: 40 },
        };
      }
      if (method === 'Input.dispatchMouseEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const payload = await readPayload(handleDevtoolsClick(ctx, { uid: 'ax-0' }));

    expect(payload).toMatchObject({
      success: true,
      clicked: true,
      x: 150,
      y: 220,
      button: 'left',
      clickCount: 1,
    });
    expect(send).toHaveBeenCalledWith('DOM.getBoxModel', { backendNodeId: 101 });
    expect(mouseCalls(send)).toEqual([
      [
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: 150, y: 220, button: 'left', buttons: 1, clickCount: 1 },
      ],
      [
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: 150, y: 220, button: 'left', buttons: 1, clickCount: 1 },
      ],
    ]);
  });

  it('honors dblClick and the requested button', async () => {
    const { send, page, ctx } = setup((method) => {
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10], width: 10, height: 10 } };
      }
      if (method === 'Input.dispatchMouseEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 1]]));

    const payload = await readPayload(
      handleDevtoolsClick(ctx, { uid: 'ax-0', dblClick: true, button: 'right' }),
    );

    expect(payload).toMatchObject({ clicked: true, x: 5, y: 5, button: 'right', clickCount: 2 });
    expect(mouseCalls(send)).toEqual([
      [
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: 5, y: 5, button: 'right', buttons: 2, clickCount: 2 },
      ],
      [
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: 5, y: 5, button: 'right', buttons: 2, clickCount: 2 },
      ],
    ]);
  });

  it('clicks viewport coordinates without reading a box model', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Input.dispatchMouseEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsClick(ctx, { x: 5, y: 6 }));

    expect(payload).toMatchObject({ success: true, clicked: true, x: 5, y: 6 });
    expect(send.mock.calls.map(([method]) => method)).not.toContain('DOM.getBoxModel');
    expect(mouseCalls(send)).toEqual([
      [
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: 5, y: 6, button: 'left', buttons: 1, clickCount: 1 },
      ],
      [
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: 5, y: 6, button: 'left', buttons: 1, clickCount: 1 },
      ],
    ]);
  });

  it('rejects a click without uid or coordinates before touching the page', async () => {
    const getPage = vi.fn(async () => {
      throw new Error('should not resolve a page');
    });
    const ctx: DevtoolsContext = { deps: { getPage }, state: createDevtoolsState() };

    const payload = await readPayload(handleDevtoolsClick(ctx, {}));

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(getPage).not.toHaveBeenCalled();
  });

  it('reports an unknown uid as NOT_FOUND with a snapshot hint', async () => {
    const { send, ctx } = setup((method) => {
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsClick(ctx, { uid: 'ax-9' }));

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(payload.error).toContain('devtools_snapshot');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('devtools_fill', () => {
  it('sets input values through Runtime.callFunctionOn', async () => {
    const { send, page, ctx } = setup((method) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: { ok: true, tagName: 'input' } } };
      }
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const payload = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'hello' }));

    expect(payload).toMatchObject({ success: true, uid: 'ax-0', tagName: 'input', ok: true });
    expect(payload.reason).toBeUndefined();
    expect(send).toHaveBeenCalledWith('DOM.resolveNode', { backendNodeId: 101 });

    const callParams = send.mock.calls.find(([method]) => method === 'Runtime.callFunctionOn')?.[1];
    expect(callParams).toMatchObject({
      objectId: 'obj-1',
      arguments: [{ value: 'hello' }],
      returnByValue: true,
      awaitPromise: true,
    });
    expect(callParams?.['functionDeclaration']).toContain('dispatchEvent');
  });

  it('checks a checkbox when the requested state differs', async () => {
    const checkbox = fakeCheckable('checkbox', false);
    const { page, ctx } = setup(fillRoute(checkbox));
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const payload = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'TRUE' }));

    expect(payload).toMatchObject({ success: true, ok: true, checked: true, tagName: 'input' });
    expect(checkbox.element['checked']).toBe(true);
    expect(checkbox.events).toEqual(['input', 'change']);
    expect(checkbox.click).not.toHaveBeenCalled();
  });

  it('unchecks a checked checkbox for "false" and reports the new state', async () => {
    const checkbox = fakeCheckable('checkbox', true);
    const { page, ctx } = setup(fillRoute(checkbox));
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const payload = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'false' }));

    expect(payload).toMatchObject({ success: true, ok: true, checked: false });
    expect(checkbox.element['checked']).toBe(false);
    expect(checkbox.events).toEqual(['input', 'change']);
  });

  it('does not dispatch events when a checkbox already has the requested state', async () => {
    const checkbox = fakeCheckable('checkbox', false);
    const { page, ctx } = setup(fillRoute(checkbox));
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const payload = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'false' }));

    expect(payload).toMatchObject({ success: true, ok: true, checked: false });
    expect(checkbox.element['checked']).toBe(false);
    expect(checkbox.events).toEqual([]);
  });

  it('checks a radio through click() and ignores "false"', async () => {
    const radio = fakeCheckable('radio', false);
    const { page, ctx } = setup(fillRoute(radio));
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const checked = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'true' }));
    expect(checked).toMatchObject({ success: true, ok: true, checked: true });
    expect(radio.click).toHaveBeenCalledTimes(1);

    const unchecked = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'false' }));
    expect(unchecked).toMatchObject({ success: true, ok: true, checked: true });
    expect(radio.click).toHaveBeenCalledTimes(1);
    expect(radio.element['checked']).toBe(true);
  });

  it('toggles an ARIA switch through aria-checked', async () => {
    const events: string[] = [];
    const attributes: Record<string, string> = { role: 'switch', 'aria-checked': 'false' };
    const element: Record<string, unknown> = {
      tagName: 'DIV',
      isContentEditable: false,
      getAttribute: (name: string) => attributes[name] ?? null,
      setAttribute: (name: string, value: string) => {
        attributes[name] = value;
      },
      dispatchEvent: vi.fn((event: Event) => {
        events.push(event.type);
        return true;
      }),
    };
    const { page, ctx } = setup(fillRoute({ element, events, click: vi.fn() }));
    ctx.state.uidMaps.set(page, new Map([['ax-0', 7]]));

    const payload = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'true' }));

    expect(payload).toMatchObject({ success: true, ok: true, checked: true });
    expect(attributes['aria-checked']).toBe('true');
    expect(events).toEqual(['input', 'change']);
  });

  it('returns ok=false with a reason for unsupported elements', async () => {
    const { page, ctx } = setup((method) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-2' } };
      if (method === 'Runtime.callFunctionOn') {
        return {
          result: {
            value: { ok: false, reason: 'Unsupported element <div>; expected input.' },
          },
        };
      }
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 5]]));

    const payload = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0', value: 'x' }));

    expect(payload.success).toBe(true);
    expect(payload.ok).toBe(false);
    expect(payload.reason).toContain('Unsupported element');
  });

  it('rejects an unknown uid without resolving a DOM node', async () => {
    const { send, ctx } = setup((method) => {
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-9', value: 'x' }));

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(payload.error).toContain('devtools_snapshot');
    expect(send).not.toHaveBeenCalled();
  });

  it('requires a string value and a uid', async () => {
    const { ctx } = setup(() => ({}));

    const missingValue = await readPayload(handleDevtoolsFill(ctx, { uid: 'ax-0' }));
    expect(missingValue.code).toBe('VALIDATION');

    const missingUid = await readPayload(handleDevtoolsFill(ctx, { value: 'x' }));
    expect(missingUid.code).toBe('VALIDATION');
  });
});

describe('devtools_fill_form', () => {
  it('fills what it can and reports per-element failures', async () => {
    const { page, ctx } = setup((method) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: { ok: true, tagName: 'input' } } };
      }
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const payload = await readPayload(
      handleDevtoolsFillForm(ctx, {
        elements: [
          { uid: 'ax-0', value: 'first' },
          { uid: 'ax-9', value: 'second' },
        ],
      }),
    );

    expect(payload.success).toBe(true);
    expect(payload.filled).toBe(1);
    expect(payload.results?.[0]).toEqual({ uid: 'ax-0', ok: true });
    expect(payload.results?.[1]).toEqual({
      uid: 'ax-9',
      ok: false,
      error: expect.stringContaining('devtools_snapshot'),
    });
  });

  it('reports the resulting checked state per field', async () => {
    const checkbox = fakeCheckable('checkbox', false);
    const { page, ctx } = setup(fillRoute(checkbox));
    ctx.state.uidMaps.set(page, new Map([['ax-0', 101]]));

    const payload = await readPayload(
      handleDevtoolsFillForm(ctx, { elements: [{ uid: 'ax-0', value: 'true' }] }),
    );

    expect(payload.success).toBe(true);
    expect(payload.filled).toBe(1);
    expect(payload.results).toEqual([{ uid: 'ax-0', ok: true, checked: true }]);
  });

  it('validates the elements array', async () => {
    const { ctx } = setup(() => ({}));

    const empty = await readPayload(handleDevtoolsFillForm(ctx, { elements: [] }));
    expect(empty.code).toBe('VALIDATION');

    const missingValue = await readPayload(
      handleDevtoolsFillForm(ctx, { elements: [{ uid: 'ax-0' }] }),
    );
    expect(missingValue.code).toBe('VALIDATION');
  });
});

describe('devtools_hover', () => {
  it('moves the mouse to the element center', async () => {
    const { send, page, ctx } = setup((method) => {
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [20, 30, 40, 30, 40, 50, 20, 50], width: 20, height: 20 } };
      }
      if (method === 'Input.dispatchMouseEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 8]]));

    const payload = await readPayload(handleDevtoolsHover(ctx, { uid: 'ax-0' }));

    expect(payload).toMatchObject({ success: true, hovered: true, x: 30, y: 40 });
    expect(mouseCalls(send)).toEqual([
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 30, y: 40 }],
    ]);
  });
});

describe('devtools_drag', () => {
  it('interpolates mouse moves between element centers', async () => {
    const { send, page, ctx } = setup((method, params) => {
      if (method === 'DOM.getBoxModel') {
        const backendNodeId = params?.['backendNodeId'];
        if (backendNodeId === 101) {
          return {
            model: { content: [-10, -10, 10, -10, 10, 10, -10, 10], width: 20, height: 20 },
          };
        }
        if (backendNodeId === 102) {
          return {
            model: { content: [90, 90, 110, 90, 110, 110, 90, 110], width: 20, height: 20 },
          };
        }
      }
      if (method === 'Input.dispatchMouseEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(
      page,
      new Map([
        ['ax-0', 101],
        ['ax-1', 102],
      ]),
    );

    const payload = await readPayload(
      handleDevtoolsDrag(ctx, { fromUid: 'ax-0', toUid: 'ax-1', steps: 2 }),
    );

    expect(payload).toMatchObject({
      success: true,
      from: { x: 0, y: 0 },
      to: { x: 100, y: 100 },
      steps: 2,
    });
    expect(mouseCalls(send)).toEqual([
      [
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: 0, y: 0, button: 'left', buttons: 1, clickCount: 1 },
      ],
      [
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: 50, y: 50, button: 'left', buttons: 1 },
      ],
      [
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: 100, y: 100, button: 'left', buttons: 1 },
      ],
      [
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: 100, y: 100, button: 'left', buttons: 0, clickCount: 1 },
      ],
    ]);
  });
});

describe('devtools_wait_for', () => {
  it('returns the first text that matches', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Runtime.evaluate') return { result: { value: 'Sign in' } };
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(
      handleDevtoolsWaitFor(ctx, { text: ['Sign in', 'Log in'], timeoutMs: 500 }),
    );

    expect(payload.success).toBe(true);
    expect(payload.matched).toBe('Sign in');
    expect(typeof payload.elapsedMs).toBe('number');
    expect(payload.url).toBe(TEST_URLS.root);

    const evalParams = send.mock.calls[0]?.[1];
    expect(evalParams).toMatchObject({ awaitPromise: true, returnByValue: true });
    expect(evalParams?.['expression']).toContain('Log in');
    expect(evalParams?.['expression']).toContain('requireVisible = false');
  });

  it('honors the visible flag in the evaluated expression', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Runtime.evaluate') return { result: { value: 'Ready' } };
      throw new Error(`unexpected CDP method ${method}`);
    });

    await handleDevtoolsWaitFor(ctx, { text: ['Ready'], visible: true, timeoutMs: 200 });

    expect(send.mock.calls[0]?.[1]?.['expression']).toContain('requireVisible = true');
  });

  it('fails with TIMEOUT when no text appears before the deadline', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Runtime.evaluate') return { result: { value: null } };
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(
      handleDevtoolsWaitFor(ctx, { text: ['never'], timeoutMs: 20, pollMs: 5 }),
    );

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('TIMEOUT');
    expect(payload.error).toContain('never');
    expect(send).toHaveBeenCalled();
  });

  it('rejects an empty text list', async () => {
    const { ctx } = setup(() => ({}));

    const payload = await readPayload(handleDevtoolsWaitFor(ctx, { text: [] }));

    expect(payload.code).toBe('VALIDATION');
  });
});

describe('devtools_close_page', () => {
  it('closes a page target by 0-based index', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 't1', type: 'iframe' },
            { targetId: 't2', type: 'page' },
            { targetId: 't3', type: 'page' },
          ],
        };
      }
      if (method === 'Target.closeTarget') return { success: true };
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsClosePage(ctx, { pageId: 1 }));

    expect(payload).toEqual({ success: true, closed: true, targetId: 't3' });
    expect(send).toHaveBeenCalledWith('Target.closeTarget', { targetId: 't3' });
  });

  it('reports an out-of-range page index without closing anything', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 't2', type: 'page' }] };
      }
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsClosePage(ctx, { pageId: 5 }));

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(send.mock.calls.map(([method]) => method)).not.toContain('Target.closeTarget');
  });

  it('closes the active page when no pageId is given', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Page.close') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsClosePage(ctx, {}));

    expect(payload).toMatchObject({ success: true, closed: true });
    expect(payload.targetId).toBeUndefined();
    expect(send).toHaveBeenCalledWith('Page.close');
  });

  it('validates a fractional page index', async () => {
    const { ctx } = setup(() => ({}));

    const payload = await readPayload(handleDevtoolsClosePage(ctx, { pageId: 1.5 }));

    expect(payload.code).toBe('VALIDATION');
  });
});

describe('a11y tool definitions', () => {
  it('exports every accessibility tool with the expected hints', () => {
    expect(a11yToolDefinitions.map((definition) => definition.name)).toEqual([
      'devtools_snapshot',
      'devtools_click',
      'devtools_fill',
      'devtools_fill_form',
      'devtools_type_text',
      'devtools_upload_files',
      'devtools_hover',
      'devtools_drag',
      'devtools_wait_for',
      'devtools_close_page',
    ]);

    const snapshot = a11yToolDefinitions.find(
      (definition) => definition.name === 'devtools_snapshot',
    );
    expect(snapshot?.annotations?.readOnlyHint).toBe(true);

    const closePage = a11yToolDefinitions.find(
      (definition) => definition.name === 'devtools_close_page',
    );
    expect(closePage?.annotations?.destructiveHint).toBe(true);
  });
});
