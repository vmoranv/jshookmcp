import { beforeEach, describe, expect, it, vi } from 'vitest';

const { postGraphqlJsonMock } = vi.hoisted(() => ({
  postGraphqlJsonMock: vi.fn(),
}));

vi.mock('@server/domains/graphql/handlers/shared', () => ({
  normalizeHeaders: () => ({}),
  toError: (msg: string) => ({ isError: true, content: [{ type: 'text', text: msg }] }),
  toResponse: (payload: unknown) => ({
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  }),
  validateExternalEndpoint: () => null,
}));

vi.mock('@server/domains/graphql/handlers/schema-enum.helpers', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@server/domains/graphql/handlers/schema-enum.helpers')>();
  return {
    ...actual,
    postGraphqlJson: postGraphqlJsonMock,
  };
});

import { SchemaEnumHandlers } from '@server/domains/graphql/handlers/schema-enum';

describe('SchemaEnumHandlers worker local index & fan-out concurrency', () => {
  beforeEach(() => {
    postGraphqlJsonMock.mockReset();
  });

  it('records each failed worker at its own queue index when earlier probe finishes last', async () => {
    postGraphqlJsonMock.mockImplementation(
      async (_ep: string, _hdrs: unknown, body: { query: string }) => {
        if (
          !body.query.includes('alpha') &&
          !body.query.includes('beta') &&
          !body.query.includes('gamma')
        ) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            errors: [
              {
                message:
                  'Cannot query field "__jshook_probe__" on type "Query". Did you mean "alpha", "beta", or "gamma"?',
              },
            ],
          };
        }
        if (body.query.includes('alpha')) {
          await new Promise((resolve) => {
            setTimeout(resolve, 40);
          });
          return {
            ok: false,
            status: 502,
            statusText: 'Bad Gateway',
            error: 'alpha-first-failure',
            errors: [],
          };
        }
        if (body.query.includes('gamma')) {
          await new Promise((resolve) => {
            setTimeout(resolve, 5);
          });
          return {
            ok: false,
            status: 500,
            statusText: 'Server Error',
            error: 'gamma-later-failure',
            errors: [],
          };
        }
        return { ok: true, status: 200, statusText: 'OK', errors: [] };
      },
    );

    const handler = new SchemaEnumHandlers();
    const res = await handler.handleGraphqlEnumSchema({
      endpoint: 'https://api.example.com/graphql',
      maxDepth: 2,
      concurrency: 3,
    });
    const parsed = JSON.parse(res.content.at(0)?.text ?? '{}') as {
      success: boolean;
      status: number;
      error: string;
    };

    // alpha (queue index 0) fails; its status/error must be reported even
    // though gamma (index 2) settled earlier. Under a shared-cursor scheme
    // both responses land on the same final slot, so gamma's details win.
    expect(parsed.success).toBe(false);
    expect(parsed.status).toBe(502);
    expect(parsed.error).toBe('alpha-first-failure');
  });

  it('reports the same failure when two parents fail out of order and both are recorded', async () => {
    postGraphqlJsonMock.mockImplementation(
      async (_ep: string, _hdrs: unknown, body: { query: string }) => {
        if (
          !body.query.includes('alpha') &&
          !body.query.includes('beta') &&
          !body.query.includes('gamma')
        ) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            errors: [
              {
                message:
                  'Cannot query field "__jshook_probe__" on type "Query". Did you mean "alpha", "beta", or "gamma"?',
              },
            ],
          };
        }
        if (body.query.includes('gamma')) {
          await new Promise((resolve) => {
            setTimeout(resolve, 5);
          });
          return {
            ok: false,
            status: 500,
            statusText: 'Server Error',
            error: 'server-down',
            errors: [],
          };
        }
        if (body.query.includes('alpha')) {
          await new Promise((resolve) => {
            setTimeout(resolve, 40);
          });
          return {
            ok: false,
            status: 503,
            statusText: 'Unavailable',
            error: 'upstream-unavailable',
            errors: [],
          };
        }
        return { ok: true, status: 200, statusText: 'OK', errors: [] };
      },
    );

    const handler = new SchemaEnumHandlers();
    const res = await handler.handleGraphqlEnumSchema({
      endpoint: 'https://api.example.com/graphql',
      maxDepth: 2,
      concurrency: 3,
    });
    const parsed = JSON.parse(res.content.at(0)?.text ?? '{}') as {
      success: boolean;
      status: number;
      error: string;
    };

    // Both failures overwritten into one slot would report gamma's 500/‘server-down’;
    // per-index recording keeps alpha (index 0) stable.
    expect(parsed.success).toBe(false);
    expect(parsed.status).toBe(503);
    expect(parsed.error).toBe('upstream-unavailable');
  });

  it('rethrows only after the rejecting worker has settled', async () => {
    let activeAlpha = 0;
    let settledAlphaAfterReturn: number | null = null;
    postGraphqlJsonMock.mockImplementation(
      async (_ep: string, _hdrs: unknown, body: { query: string }) => {
        if (!body.query.includes('alpha')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            errors: [
              {
                message:
                  'Cannot query field "__jshook_probe__" on type "Query". Did you mean "alpha"?',
              },
            ],
          };
        }
        activeAlpha += 1;
        await new Promise((resolve) => {
          setTimeout(resolve, 40);
        });
        activeAlpha -= 1;
        settledAlphaAfterReturn = activeAlpha;
        // `errors` contains a null entry; extractSuggestions dereferences it
        // and throws inside the worker after the delay above.
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          errors: [null as never],
        };
      },
    );

    const handler = new SchemaEnumHandlers();
    const res = await handler.handleGraphqlEnumSchema({
      endpoint: 'https://api.example.com/graphql',
      maxDepth: 2,
      concurrency: 3,
    });

    // The rejecting worker must have settled before the handler returned:
    // previously Promise.all rejected at the first throw while the other
    // workers were still probing.
    expect(res.isError).toBe(true);
    expect(settledAlphaAfterReturn).toBe(0);
  });

  it('fans out across multiple workers on depth-2 children even when root has a single field', async () => {
    let active = 0;
    let peakActive = 0;

    postGraphqlJsonMock.mockImplementation(
      async (_ep: string, _hdrs: unknown, body: { query: string }) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        try {
          await new Promise((resolve) => {
            setTimeout(resolve, 15);
          });
          if (!body.query.includes('viewer')) {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              errors: [
                {
                  message:
                    'Cannot query field "__jshook_probe__" on type "Query". Did you mean "viewer"?',
                },
              ],
            };
          }
          if (
            body.query.includes('viewer') &&
            !body.query.includes('c1') &&
            !body.query.includes('c2') &&
            !body.query.includes('c3')
          ) {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              errors: [
                {
                  message:
                    'Cannot query field "__jshook_probe__" on type "Viewer". Did you mean "c1", "c2", or "c3"?',
                },
              ],
            };
          }
          return { ok: true, status: 200, statusText: 'OK', errors: [] };
        } finally {
          active -= 1;
        }
      },
    );

    const handler = new SchemaEnumHandlers();
    const res = await handler.handleGraphqlEnumSchema({
      endpoint: 'https://api.example.com/graphql',
      maxDepth: 3,
      concurrency: 3,
    });
    const parsed = JSON.parse(res.content.at(0)?.text ?? '{}') as { success: boolean };

    expect(parsed.success).toBe(true);
    expect(peakActive).toBeGreaterThanOrEqual(2);
  });

  it('rejects non-finite concurrency instead of starting zero workers', async () => {
    postGraphqlJsonMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      errors: [
        {
          message:
            'Cannot query field "__jshook_probe__" on type "Query". Did you mean "alpha", "beta"?',
        },
      ],
    }));

    const handler = new SchemaEnumHandlers();
    const res = await handler.handleGraphqlEnumSchema({
      endpoint: 'https://api.example.com/graphql',
      maxDepth: 2,
      concurrency: Number.NaN,
    });

    expect(res.isError).toBe(true);
    expect(res.content.at(0)?.text ?? '').toMatch(/concurrency/i);
    // Rejected before any probe: NaN never reaches the worker pool.
    expect(postGraphqlJsonMock).not.toHaveBeenCalled();
  });

  it('applies concurrency to the introspection fallback fan-out', async () => {
    // Root probe (namespace-mocked postGraphqlJson) returns a suggestion-less
    // error so the handler falls back to introspection. The fallback helper
    // calls its module-local postGraphqlJson, so drive that leg via fetch.
    postGraphqlJsonMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      record: { errors: [{ message: 'Cannot query field "__jshook_probe__" on type "Query".' }] },
      errors: [{ message: 'Cannot query field "__jshook_probe__" on type "Query".' }],
    });
    const originalFetch = globalThis.fetch;
    let active = 0;
    let peakActive = 0;
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as { variables?: { typeName?: string } };
      const typeName = body.variables?.typeName;
      active += 1;
      peakActive = Math.max(peakActive, active);
      try {
        await new Promise((resolve) => {
          setTimeout(resolve, 15);
        });
        const fields =
          typeName === 'Query'
            ? ['a', 'b', 'c'].map((name) => ({
                name,
                type: { kind: 'OBJECT', name: name.toUpperCase() },
              }))
            : [{ name: 'id', type: { kind: 'SCALAR', name: 'ID' } }];
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({ data: { __type: { name: typeName, fields } } }),
        };
      } finally {
        active -= 1;
      }
    }) as typeof fetch;
    try {
      const handler = new SchemaEnumHandlers();
      const res = await handler.handleGraphqlEnumSchema({
        endpoint: 'https://api.example.com/graphql',
        maxDepth: 2,
        concurrency: 3,
      });
      const parsed = JSON.parse(res.content.at(0)?.text ?? '{}') as {
        success: boolean;
        discoveredTypes: Record<string, string[]>;
      };

      expect(parsed.success).toBe(true);
      expect(parsed.discoveredTypes.Query).toEqual(['a', 'b', 'c']);
      expect(parsed.discoveredTypes.A).toEqual(['id']);
      expect(parsed.discoveredTypes.B).toEqual(['id']);
      expect(parsed.discoveredTypes.C).toEqual(['id']);
      expect(peakActive).toBeGreaterThanOrEqual(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
