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

    expect(parsed.success).toBe(false);
    expect(parsed.status).toBe(502);
    expect(parsed.error).toBe('alpha-first-failure');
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
});
