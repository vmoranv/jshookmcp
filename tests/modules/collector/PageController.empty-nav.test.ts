import { describe, expect, it, vi } from 'vitest';
import type { CodeCollector } from '@modules/collector/CodeCollector';
import { PageController } from '@modules/collector/PageController';

describe('PageController.getPerformanceMetrics empty navigation entry guard', () => {
  it('returns zeroed timing metrics instead of throwing when navigation entries are empty', async () => {
    const fakePage = {
      createCDPSession: vi.fn(async () => ({
        send: vi.fn(async () => ({})),
        detach: vi.fn(async () => undefined),
      })),
      evaluate: vi.fn(async (fn: () => unknown) => {
        const origPerformance = globalThis.performance;
        Object.defineProperty(globalThis, 'performance', {
          configurable: true,
          value: {
            getEntriesByType: (type: string) => (type === 'resource' ? [{}, {}, {}] : []),
          },
        });
        try {
          return fn();
        } finally {
          Object.defineProperty(globalThis, 'performance', {
            configurable: true,
            value: origPerformance,
          });
        }
      }),
    };

    const collector = {
      getActivePage: vi.fn(async () => fakePage),
    } as unknown as CodeCollector;

    const controller = new PageController(collector);
    const metrics = await controller.getPerformanceMetrics();
    expect(metrics).toEqual({
      domContentLoaded: 0,
      loadComplete: 0,
      dns: 0,
      tcp: 0,
      request: 0,
      response: 0,
      total: 0,
      resources: 3,
    });
  });
});
