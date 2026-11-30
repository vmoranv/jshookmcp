import { describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import { handleDevtoolsGetCssStyles } from '@server/domains/devtools/handlers/emulation';
import type { ToolArgs } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

type SendHandler = (method: string, params?: Record<string, unknown>) => unknown;

interface FakeSession {
  readonly session: DevtoolsCdpSession;
  readonly send: ReturnType<typeof vi.fn>;
  emit(event: string, payload: unknown): void;
}

function createFakeSession(handler?: SendHandler): FakeSession {
  const listeners = new Map<string, (payload: unknown) => void>();
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler ? handler(method, params) : {},
  );
  const session: DevtoolsCdpSession = {
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on: (event, listener) => {
      listeners.set(event, listener);
    },
    off: (event, listener) => {
      if (listeners.get(event) === listener) listeners.delete(event);
    },
    detach: async () => undefined,
  };
  return {
    session,
    send,
    emit: (event, payload) => {
      listeners.get(event)?.(payload);
    },
  };
}

function createContext(session: DevtoolsCdpSession): DevtoolsContext {
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
  };
  return { deps: { getPage: async () => page }, state: createDevtoolsState() };
}

async function call(
  ctx: DevtoolsContext,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return parseJson<Record<string, unknown>>(
    getResponseText(await handleDevtoolsGetCssStyles(ctx, args as ToolArgs)),
  );
}

function rule(options: {
  selector: string;
  styleSheetId?: string;
  properties: Array<{ name: string; value: string; important?: boolean }>;
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  layers?: Array<{ text: string }>;
  media?: Array<{ text: string }>;
}): Record<string, unknown> {
  return {
    ...(options.styleSheetId === undefined ? {} : { styleSheetId: options.styleSheetId }),
    origin: 'regular',
    selectorList: { selectors: [{ text: options.selector }] },
    style: {
      cssProperties: options.properties,
      ...(options.range === undefined ? {} : { range: options.range }),
    },
    ...(options.layers === undefined ? {} : { layers: options.layers }),
    ...(options.media === undefined ? {} : { media: options.media }),
  };
}

function matchedStyles(): Record<string, unknown> {
  return {
    matchedCSSRules: [
      {
        rule: rule({
          selector: '.card',
          styleSheetId: 's1',
          properties: [
            { name: 'padding', value: '8px' },
            { name: 'color', value: 'red' },
            { name: 'background', value: 'var(--brand)' },
            { name: '--space', value: '8px' },
          ],
          range: { startLine: 10, startColumn: 2, endLine: 11, endColumn: 3 },
          layers: [{ text: 'theme' }],
          media: [{ text: '(min-width: 600px)' }],
        }),
      },
      {
        rule: rule({
          selector: '.card.strong',
          styleSheetId: 's1',
          properties: [{ name: 'color', value: 'blue', important: true }],
          range: { startLine: 20, startColumn: 4, endLine: 20, endColumn: 10 },
        }),
      },
    ],
    inlineStyle: {
      cssProperties: [{ name: 'padding', value: '4px' }],
    },
    inherited: [
      {
        inlineStyle: { cssProperties: [{ name: 'color', value: 'green' }] },
        matchedCSSRules: [
          {
            rule: rule({
              selector: 'body',
              styleSheetId: 's2',
              properties: [{ name: 'font-size', value: 'var(--size)' }],
            }),
          },
        ],
      },
    ],
    cssPropertyRegistrations: [
      {
        propertyName: '--brand',
        initialValue: { text: '#00aaff' },
        inherits: true,
        syntax: '<color>',
      },
    ],
  };
}

function routes(overrides: Record<string, unknown> = {}): SendHandler {
  const base: Record<string, unknown> = {
    'DOM.querySelector': { nodeId: 42 },
    'DOM.getDocument': { root: { nodeId: 1 } },
    'DOM.describeNode': { node: { nodeName: '#document' } },
    'CSS.enable': {},
    'CSS.getMatchedStylesForNode': matchedStyles(),
    'CSS.getInlineStylesForNode': {
      inlineStyle: { cssProperties: [{ name: 'padding', value: '4px' }] },
    },
    'CSS.getComputedStyleForNode': {
      computedStyle: [
        { name: 'display', value: 'block' },
        { name: 'width', value: '320px' },
        { name: 'height', value: '120px' },
        { name: 'color', value: 'rgb(0, 0, 255)' },
        { name: 'padding', value: '4px' },
        { name: 'background', value: 'rgb(0, 170, 255)' },
        { name: '--brand', value: '#00aaff' },
        { name: '--space', value: '8px' },
        { name: '--size', value: '14px' },
      ],
    },
    'CSS.getPlatformFontsForNode': { fonts: [{ familyName: 'Arial', glyphCount: 3 }] },
    ...overrides,
  };
  return (method, params) => {
    if (method === 'DOM.getDocument') {
      if (params?.depth === -1) {
        return {
          root: {
            nodeId: 40,
            nodeName: '#document',
            children: [
              {
                nodeId: 41,
                nodeName: 'BODY',
                children: [{ nodeId: 42, nodeName: 'DIV' }],
              },
            ],
          },
        };
      }
      return { root: { nodeId: 1 } };
    }
    return base[method] ?? {};
  };
}

interface Declaration {
  property: string;
  value: string;
  important: boolean;
  overloaded: boolean;
  resolvedValue?: string;
}

interface StyleItem {
  origin: 'inline' | 'regular' | 'inherited';
  selector: string;
  source: { url: string; lineNumber: number; columnNumber?: number };
  wrappers: Record<string, string>;
  inheritedFrom?: { nodeId: number; nodeName?: string };
  declarations: Declaration[];
}

interface StylesPayload {
  success: boolean;
  code?: string;
  nodeId: number;
  matched: unknown[];
  inline: Array<{ name: string; value: string }>;
  computed: Record<string, string>;
  platformFonts: Array<{ familyName: string; glyphCount: number }>;
  styles: { pageIdx: number; pageSize: number; total: number; pages: number; items: StyleItem[] };
  customProperties: Array<{ name: string; value?: string; initialValue?: string }>;
  cascade: {
    layers: string[];
    counts: { layer: number; media: number; supports: number; container: number; scope: number };
  };
  inheritedCount: number;
}

describe('devtools_get_css_styles rich view', () => {
  it('paginates cascade entries while keeping the legacy payload', async () => {
    const fake = createFakeSession((method, params) => {
      if (method === 'CSS.enable') {
        fake.emit('CSS.styleSheetAdded', {
          header: { styleSheetId: 's1', sourceURL: '/app.css' },
        });
        fake.emit('CSS.styleSheetAdded', {
          header: { styleSheetId: 's2', sourceURL: '/inherited.css' },
        });
      }
      return routes()(method, params);
    });
    const ctx = createContext(fake.session);

    const payload = (await call(ctx, {
      selector: '.card',
      pageSize: 2,
    })) as unknown as StylesPayload;

    expect(payload.success).toBe(true);
    expect(payload.nodeId).toBe(42);
    expect(payload.matched).toHaveLength(2);
    expect(payload.inline).toEqual([{ name: 'padding', value: '4px' }]);
    expect(payload.platformFonts).toEqual([{ familyName: 'Arial', glyphCount: 3 }]);
    expect(payload.styles.total).toBe(5);
    expect(payload.styles.pages).toBe(3);
    expect(payload.styles.pageIdx).toBe(0);
    expect(payload.styles.pageSize).toBe(2);
    expect(payload.styles.items).toHaveLength(2);
    expect(payload.styles.items[0]?.origin).toBe('inline');
    expect(payload.styles.items[0]?.selector).toBe('[inline]');
    expect(payload.styles.items[1]?.origin).toBe('regular');
    expect(payload.styles.items[1]?.source).toEqual({
      url: '/app.css',
      lineNumber: 10,
      columnNumber: 2,
    });
    expect(payload.styles.items[1]?.wrappers).toEqual({
      layer: 'theme',
      media: '(min-width: 600px)',
    });
    expect(payload.inheritedCount).toBe(2);

    const secondPage = (await call(ctx, {
      selector: '.card',
      pageSize: 2,
      pageIdx: 2,
    })) as unknown as StylesPayload;
    expect(secondPage.styles.items).toHaveLength(1);
    expect(secondPage.styles.items[0]?.origin).toBe('inherited');
    expect(secondPage.styles.items[0]?.inheritedFrom).toEqual({
      nodeId: 41,
      nodeName: 'BODY',
    });
    expect(secondPage.styles.items[0]?.source.url).toBe('/inherited.css');
  });

  it('filters computed properties but keeps display, width and height', async () => {
    const fake = createFakeSession(routes());
    const ctx = createContext(fake.session);

    const payload = (await call(ctx, {
      selector: '.card',
      computedProperties: ['color'],
    })) as unknown as StylesPayload;

    expect(Object.keys(payload.computed).toSorted()).toEqual([
      'color',
      'display',
      'height',
      'width',
    ]);
    expect(payload.computed.color).toBe('rgb(0, 0, 255)');
  });

  it('marks overloaded declarations with important winning the cascade', async () => {
    const fake = createFakeSession(routes());
    const ctx = createContext(fake.session);

    const payload = (await call(ctx, {
      selector: '.card',
      pageSize: 10,
    })) as unknown as StylesPayload;
    const [inline, first, second] = payload.styles.items;

    expect(inline?.declarations.find((decl) => decl.property === 'padding')?.overloaded).toBe(
      false,
    );
    expect(first?.declarations.find((decl) => decl.property === 'padding')?.overloaded).toBe(true);
    expect(first?.declarations.find((decl) => decl.property === 'color')?.overloaded).toBe(true);
    expect(second?.declarations.find((decl) => decl.property === 'color')?.overloaded).toBe(false);
  });

  it('resolves var() values for the target element only', async () => {
    const fake = createFakeSession(routes());
    const ctx = createContext(fake.session);

    const payload = (await call(ctx, {
      selector: '.card',
      pageSize: 10,
    })) as unknown as StylesPayload;
    const target = payload.styles.items.find((item) => item.selector === '.card');
    const inherited = payload.styles.items.find((item) => item.selector === 'body');

    expect(target?.declarations.find((decl) => decl.property === 'background')?.resolvedValue).toBe(
      'rgb(0, 170, 255)',
    );
    expect(
      inherited?.declarations.find((decl) => decl.property === 'font-size')?.resolvedValue,
    ).toBeUndefined();
  });

  it('omits inherited entries when includeInherited is false', async () => {
    const fake = createFakeSession(routes());
    const ctx = createContext(fake.session);

    const payload = (await call(ctx, {
      selector: '.card',
      includeInherited: false,
    })) as unknown as StylesPayload;

    expect(payload.inheritedCount).toBe(0);
    expect(payload.styles.total).toBe(3);
    expect(payload.styles.items.some((item) => item.origin === 'inherited')).toBe(false);
  });

  it('reports registered and declared custom properties plus wrapper counts', async () => {
    const fake = createFakeSession(routes());
    const ctx = createContext(fake.session);

    const payload = (await call(ctx, { selector: '.card' })) as unknown as StylesPayload;

    expect(payload.customProperties.find((prop) => prop.name === '--brand')).toEqual({
      name: '--brand',
      value: '#00aaff',
      initialValue: '#00aaff',
    });
    expect(payload.customProperties.find((prop) => prop.name === '--space')).toEqual({
      name: '--space',
      value: '8px',
    });
    expect(payload.cascade.layers).toEqual(['theme']);
    expect(payload.cascade.counts).toEqual({
      layer: 1,
      media: 1,
      supports: 0,
      container: 0,
      scope: 0,
    });
  });

  it('deduplicates Chrome longhand echoes of inline custom properties', async () => {
    const fake = createFakeSession(
      routes({
        'CSS.getInlineStylesForNode': {
          inlineStyle: {
            cssProperties: [
              { name: 'color', value: 'red' },
              { name: '--accent', value: '7px' },
              { name: 'color', value: 'red' },
              { name: '--accent', value: '7px' },
            ],
          },
        },
        'CSS.getMatchedStylesForNode': { matchedCSSRules: [] },
      }),
    );
    const payload = (await call(createContext(fake.session), {
      selector: '#box',
      includeInherited: false,
    })) as unknown as StylesPayload;

    expect(payload.inline).toEqual([
      { name: 'color', value: 'red' },
      { name: '--accent', value: '7px' },
    ]);
    expect(payload.styles.items[0]?.declarations).toHaveLength(2);
  });

  it('validates pagination before touching CDP', async () => {
    const fake = createFakeSession(routes());
    const ctx = createContext(fake.session);

    const negative = (await call(ctx, {
      selector: '.card',
      pageIdx: -1,
    })) as unknown as StylesPayload;
    expect(negative.success).toBe(false);
    expect(negative.code).toBe('VALIDATION');

    const zero = (await call(ctx, { selector: '.card', pageSize: 0 })) as unknown as StylesPayload;
    expect(zero.success).toBe(false);
    expect(zero.code).toBe('VALIDATION');

    const tooLarge = (await call(ctx, {
      selector: '.card',
      pageSize: 101,
    })) as unknown as StylesPayload;
    expect(tooLarge.success).toBe(false);
    expect(tooLarge.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });
});
