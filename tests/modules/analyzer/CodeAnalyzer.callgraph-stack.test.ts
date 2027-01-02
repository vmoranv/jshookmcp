import { describe, expect, it, vi } from 'vitest';

vi.mock('@utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { CodeAnalyzer } from '@modules/analyzer/CodeAnalyzer';

describe('CodeAnalyzer lexical functionStack in buildCallGraph', () => {
  it('restores enclosing caller after exiting nested functions and arrow callbacks', async () => {
    const analyzer = new CodeAnalyzer();
    const code = `
      function helper() {
        return 1;
      }
      function innerTask() {
        return 2;
      }
      function outerFlow() {
        function localNested() {
          innerTask();
        }
        const cb = () => innerTask();
        localNested();
        cb();
        return helper();
      }
    `;

    const result = await analyzer.understand({ code });
    expect(result.structure.callGraph.edges).toContainEqual({
      from: 'localNested',
      to: 'innerTask',
    });
    expect(result.structure.callGraph.edges).toContainEqual({
      from: 'cb',
      to: 'innerTask',
    });
    expect(result.structure.callGraph.edges).toContainEqual({
      from: 'outerFlow',
      to: 'helper',
    });
    expect(result.structure.callGraph.edges).not.toContainEqual({
      from: 'localNested',
      to: 'helper',
    });
  });
});
