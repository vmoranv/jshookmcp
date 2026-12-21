import { describe, expect, it } from 'vitest';
import { SymbolicExecutor } from '@modules/symbolic/SymbolicExecutor';

describe('SymbolicExecutor else-branch execution & bidirectional contradiction detection', () => {
  it('unwraps nested BlockStatements, executes else blocks, and deduplicates collected symbols', async () => {
    const executor = new SymbolicExecutor();
    const code = `
      let x = 0;
      {
        {
          x = 1;
        }
      }
      if (x > 0) {
        {
          x = 10;
        }
      } else {
        {
          x = 20;
        }
      }
    `;

    const result = await executor.execute({
      code,
      maxPaths: 10,
      maxDepth: 20,
    });

    expect(result.paths).toHaveLength(2);
    const finalXNames = result.paths.map((p) => p.states.at(0)?.memory.get('x')?.name);
    expect(finalXNames).toContain('10');
    expect(finalXNames).toContain('20');

    const uniqueIds = new Set(result.symbolicValues.map((v) => v.id));
    expect(uniqueIds.size).toBe(result.symbolicValues.length);
  });

  it('detects strict === contradictions and bidirectional !(expr) / expr negations', () => {
    const internal = new SymbolicExecutor() as unknown as {
      areContradictory: (a: string, b: string) => boolean;
      checkPathFeasibility: (constraints: Array<{ type: string; expression: string }>) => boolean;
    };

    expect(internal.areContradictory('x === 5', 'x === 3')).toBe(true);
    expect(internal.areContradictory('x === 5', 'x > 10')).toBe(true);
    expect(internal.areContradictory('x === 5', 'x === 5')).toBe(false);

    expect(
      internal.checkPathFeasibility([
        { type: 'custom', expression: 'x > 0' },
        { type: 'custom', expression: '!(x > 0)' },
      ]),
    ).toBe(false);
    expect(
      internal.checkPathFeasibility([
        { type: 'custom', expression: '!(x > 0)' },
        { type: 'custom', expression: 'x > 0' },
      ]),
    ).toBe(false);
  });
});
