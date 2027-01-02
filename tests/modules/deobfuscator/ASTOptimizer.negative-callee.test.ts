import { parse } from '@babel/parser';
import { describe, expect, it, vi } from 'vitest';
import { ASTOptimizer } from '@modules/deobfuscator/ASTOptimizer';

describe('ASTOptimizer negative literal folding, callee protection, and fixed-point exit', () => {
  it('folds negative arithmetic into valid UnaryExpression AST and does not inline call callees', () => {
    const optimizer = new ASTOptimizer();
    const code = ['const diff = 2 - 10;', 'const neg = -5;', 'const fnRef = 1;', 'fnRef();'].join(
      '\n',
    );

    const optimized = optimizer.optimize(code);
    expect(() => parse(optimized, { sourceType: 'script' })).not.toThrow();
    expect(optimized).toContain('-8');
    expect(optimized).toContain('fnRef()');
    expect(optimized).not.toContain('1()');
  });

  it('stops early once a pass produces no AST mutations and reports final progress', () => {
    const optimizer = new ASTOptimizer();
    const progressCalls: Array<[number, number]> = [];
    const onProgress = vi.fn((step: number, total?: number) => {
      progressCalls.push([step, total ?? 0]);
    });

    const unchanged = 'console.log(input);';
    const result = optimizer.optimize(unchanged, { onProgress });
    expect(result).toContain('console.log(input)');
    const last = progressCalls.at(-1);
    expect(last).toEqual([24, 24]);
    expect(progressCalls.length).toBeLessThan(24);
  });
});
