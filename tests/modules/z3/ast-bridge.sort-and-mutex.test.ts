import { afterEach, describe, expect, it, vi } from 'vitest';
import { AstBridgeError, jsExprToZ3, type Z3ContextLike } from '@modules/z3/ast-bridge';

function createSortTrackingCtx(): {
  ctx: Z3ContextLike;
  created: string[];
  calls: Array<{ receiver: string; op: string; arg: string }>;
} {
  const created: string[] = [];
  const calls: Array<{ receiver: string; op: string; arg: string }> = [];

  const cmpMethods = new Set(['lt', 'gt', 'le', 'ge', 'eq', 'neq', 'slt', 'sgt', 'sle', 'sge']);
  const boolMethods = ['and', 'or', 'not', 'eq', 'neq'];
  const makeExpr = (label: string, methods: readonly string[]): Record<string, unknown> => {
    const obj: Record<string, unknown> = { label };
    for (const method of methods) {
      Reflect.set(obj, method, (other?: { label?: string }) => {
        calls.push({ receiver: label, op: method, arg: other?.label ?? '' });
        const nextMethods = cmpMethods.has(method) ? boolMethods : methods;
        return makeExpr(`${label}.${method}(${other?.label ?? ''})`, nextMethods);
      });
    }
    return obj;
  };

  const arithMethods = [
    'add',
    'sub',
    'mul',
    'div',
    'mod',
    'pow',
    'lt',
    'gt',
    'le',
    'ge',
    'eq',
    'neq',
    'neg',
  ];
  const bvMethods = [
    'add',
    'sub',
    'mul',
    'sdiv',
    'smod',
    'slt',
    'sgt',
    'sle',
    'sge',
    'eq',
    'neq',
    'neg',
  ];

  const ctx: Z3ContextLike = {
    Int: {
      const: (name) => {
        const tag = `Int.const(${name})`;
        created.push(tag);
        return makeExpr(tag, arithMethods);
      },
      val: (value) => {
        const tag = `Int.val(${String(value)})`;
        created.push(tag);
        return makeExpr(tag, arithMethods);
      },
    },
    Real: {
      const: (name) => {
        const tag = `Real.const(${name})`;
        created.push(tag);
        return makeExpr(tag, arithMethods);
      },
      val: (value) => {
        const tag = `Real.val(${String(value)})`;
        created.push(tag);
        return makeExpr(tag, arithMethods);
      },
    },
    Bool: {
      const: (name) => {
        const tag = `Bool.const(${name})`;
        created.push(tag);
        return makeExpr(tag, boolMethods);
      },
      val: (value) => {
        const tag = `Bool.val(${String(value)})`;
        created.push(tag);
        return makeExpr(tag, boolMethods);
      },
    },
    BitVec: {
      const: (name, bits) => {
        const tag = `BitVec.const(${name},${bits})`;
        created.push(tag);
        return makeExpr(tag, bvMethods);
      },
      val: (value, bits) => {
        const tag = `BitVec.val(${String(value)},${bits})`;
        created.push(tag);
        return makeExpr(tag, bvMethods);
      },
    },
  };

  return { ctx, created, calls };
}

describe('Z3 ast-bridge sort inference and withZ3 timeout mutex', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('infers BitVec and Real literal sorts and dispatches BitVec signed operators', () => {
    const bv = createSortTrackingCtx();
    jsExprToZ3('x < 100', {} as never, bv.ctx, [{ name: 'x', type: 'bitvec', bits: 32 }]);
    expect(bv.created).toContain('BitVec.val(100,32)');
    expect(bv.calls.some((c) => c.op === 'slt' && c.arg === 'BitVec.val(100,32)')).toBe(true);

    const real = createSortTrackingCtx();
    jsExprToZ3('r >= 2 && r < 3.5', {} as never, real.ctx, [{ name: 'r', type: 'real' }]);
    expect(real.created).toContain('Real.val(2)');
    expect(real.created).toContain('Real.val(3.5)');

    expect(() =>
      jsExprToZ3('x < 1.5', {} as never, bv.ctx, [{ name: 'x', type: 'bitvec', bits: 32 }]),
    ).toThrow(AstBridgeError);
  });

  it('keeps the withZ3 mutex held after timeout until the in-flight callback settles', async () => {
    vi.resetModules();
    vi.doMock('z3-solver', () => ({
      init: vi.fn(async () => ({ Context: vi.fn() })),
    }));
    vi.doMock('@src/constants', () => ({
      Z3_ENABLED: true,
      Z3_INIT_TIMEOUT_MS: 5000,
      Z3_SOLVE_TIMEOUT_MS: 5000,
    }));

    try {
      const { withZ3, resetZ3ForTests } = await import('@modules/z3/Z3Solver');
      resetZ3ForTests();

      let resolveFirst: (() => void) | undefined;
      let secondEntered = false;
      const firstPromise = withZ3(async () => {
        await new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
        return 'first';
      }, 20);

      const firstResult = await firstPromise;
      expect(firstResult).toBeNull();

      const secondPromise = withZ3(async () => {
        secondEntered = true;
        return 'second';
      }, 1000);

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(secondEntered).toBe(false);

      resolveFirst?.();
      expect(await secondPromise).toBe('second');
      expect(secondEntered).toBe(true);
    } finally {
      vi.doUnmock('z3-solver');
      vi.doUnmock('@src/constants');
    }
  });
});
