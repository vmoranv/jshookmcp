/**
 * Bridge: JavaScript expression AST → Z3 AST.
 *
 * Parses a JS expression string with `@babel/parser` and walks the resulting
 * tree to build the equivalent Z3 high-level expression. The built Z3 AST
 * is suitable for `solver.add(...)`.
 *
 * Supported JS subset:
 *   NumericLiteral        → BitVec.val(n, bits) / Real.val(n) / Int.val(n)
 *   Identifier            → declared variable lookup (Int/BitVec/Real/Bool)
 *   BinaryExpression      + - * / % ** < > <= >= == === != !==
 *   LogicalExpression     && ||
 *   UnaryExpression       !  -  +
 *   ParenthesizedExpression  (transparent)
 *   BooleanLiteral (true/false) → Bool.val(true/false)
 *
 * The Z3 high-level API exposes instance methods on typed expression classes
 * (e.g. `ArithImpl.gt`, `ArithImpl.add`, `BoolImpl.and`, `BitVecImpl.slt`).
 * We invoke these via duck-type reflection (`call` / `call1`) to avoid
 * importing z3-solver's branded Context generics.
 *
 * @module @modules/z3/ast-bridge
 */

import { parseExpression } from '@babel/parser';
import * as t from '@babel/types';
import type { Z3Api } from './Z3Solver';

export type VarType = 'int' | 'bitvec' | 'real' | 'bool';

export interface VarDecl {
  name: string;
  type: VarType;
  /** Bit width for `type: 'bitvec'`. Default 64. */
  bits?: number;
}

export class AstBridgeError extends Error {
  readonly nodeType: string;
  constructor(message: string, nodeType: string) {
    super(message);
    this.nodeType = nodeType;
    this.name = 'AstBridgeError';
  }
}

const DEFAULT_BITVEC_BITS = 64;

/** Structural duck-typed Z3 Context surface used by the AST bridge. */
export interface Z3ContextLike {
  readonly Int: {
    const(name: string): unknown;
    val(value: number | bigint | string): unknown;
  };
  readonly Real: {
    const(name: string): unknown;
    val(value: number | bigint | string): unknown;
  };
  readonly Bool: {
    const(name: string): unknown;
    val(value: boolean): unknown;
  };
  readonly BitVec: {
    const(name: string, bits: number): unknown;
    val(value: number | bigint | boolean, bits: number): unknown;
  };
}

type ExprSort =
  | { readonly kind: 'int' }
  | { readonly kind: 'real' }
  | { readonly kind: 'bool' }
  | { readonly kind: 'bitvec'; readonly bits: number };

interface VarEnv {
  int: Map<string, unknown>;
  bitvec: Map<string, unknown>;
  real: Map<string, unknown>;
  bool: Map<string, unknown>;
  sorts: Map<string, ExprSort>;
}

/**
 * Convert a JS expression string to a Z3 expression (typically boolean for
 * `solver.add(...)`). Infers operand sorts across binary expressions so
 * numeric literals match `BitVec`, `Real`, or `Int` counterparts.
 *
 * @param expr - JS expression, e.g. `"x > 10 && y <= 20"`, `"!(x === 0)"`.
 * @param api - Z3 API surface (retained for signature compatibility).
 * @param ctx - A Z3 Context from `new api.Context('main')`.
 * @param vars - Variable declarations referenced by the expression.
 * @returns Constructed Z3 AST expression object.
 */
export function jsExprToZ3(expr: string, api: Z3Api, ctx: Z3ContextLike, vars: VarDecl[]): unknown {
  void api;
  const ast = parseExpression(expr, {
    sourceType: 'unambiguous',
    errorRecovery: false,
  });
  const env = buildEnv(ctx, vars);
  return visit(ast, ctx, env, null);
}

// ---- variable environment ----

function buildEnv(ctx: Z3ContextLike, vars: VarDecl[]): VarEnv {
  const env: VarEnv = {
    int: new Map(),
    bitvec: new Map(),
    real: new Map(),
    bool: new Map(),
    sorts: new Map(),
  };
  for (const v of vars) {
    switch (v.type) {
      case 'int':
        env.int.set(v.name, ctx.Int.const(v.name));
        env.sorts.set(v.name, { kind: 'int' });
        break;
      case 'bitvec': {
        const bits = v.bits ?? DEFAULT_BITVEC_BITS;
        env.bitvec.set(v.name, ctx.BitVec.const(v.name, bits));
        env.sorts.set(v.name, { kind: 'bitvec', bits });
        break;
      }
      case 'real':
        env.real.set(v.name, ctx.Real.const(v.name));
        env.sorts.set(v.name, { kind: 'real' });
        break;
      case 'bool':
        env.bool.set(v.name, ctx.Bool.const(v.name));
        env.sorts.set(v.name, { kind: 'bool' });
        break;
    }
  }
  return env;
}

function lookupVar(env: VarEnv, name: string): unknown | null {
  return (
    env.int.get(name) ?? env.bitvec.get(name) ?? env.real.get(name) ?? env.bool.get(name) ?? null
  );
}

/**
 * JS binary operator → Z3 Arith/Bool method. A table instead of a switch keeps
 * `visit` under the repo's cyclomatic-complexity ratchet.
 */
const BINARY_METHODS: ReadonlyMap<string, string> = new Map([
  ['+', 'add'],
  ['-', 'sub'],
  ['*', 'mul'],
  ['/', 'div'],
  ['%', 'mod'],
  // z3 5.4+ keeps Int ** Int in Int; with both operands Int the result no
  // longer silently widens to Real.
  ['**', 'pow'],
  ['<', 'lt'],
  ['>', 'gt'],
  ['<=', 'le'],
  ['>=', 'ge'],
  ['==', 'eq'],
  ['===', 'eq'],
  ['!=', 'neq'],
  ['!==', 'neq'],
]);

/** Z3 BitVec-specific method names for signed comparison and division/modulo. */
const BITVEC_METHOD_OVERRIDES: ReadonlyMap<string, string> = new Map([
  ['/', 'sdiv'],
  ['%', 'smod'],
  ['<', 'slt'],
  ['>', 'sgt'],
  ['<=', 'sle'],
  ['>=', 'sge'],
]);

const COMPARISON_OPERATORS: ReadonlySet<string> = new Set([
  '<',
  '>',
  '<=',
  '>=',
  '==',
  '===',
  '!=',
  '!==',
]);

const ARITHMETIC_OPERATORS: ReadonlySet<string> = new Set(['+', '-', '*', '/', '%', '**']);

/**
 * Reconcile two inferred operand sorts across a binary operator.
 * Integer literals report `null` (polymorphic) so they adopt their peer's sort.
 */
function mergeOperandSorts(left: ExprSort | null, right: ExprSort | null): ExprSort | null {
  if (left === null) return right;
  if (right === null) return left;
  if (left.kind === 'bitvec' && right.kind === 'bitvec') {
    if (left.bits !== right.bits) {
      throw new AstBridgeError(
        `BitVec width mismatch: ${String(left.bits)} vs ${String(right.bits)}`,
        'BinaryExpression',
      );
    }
    return left;
  }
  if (left.kind === 'bitvec' || right.kind === 'bitvec') {
    throw new AstBridgeError(
      `Incompatible Z3 operand sorts: ${left.kind} vs ${right.kind}`,
      'BinaryExpression',
    );
  }
  if (left.kind === 'bool' || right.kind === 'bool') {
    if (left.kind === 'bool' && right.kind === 'bool') {
      return left;
    }
    throw new AstBridgeError(
      `Incompatible Z3 operand sorts: ${left.kind} vs ${right.kind}`,
      'BinaryExpression',
    );
  }
  if (left.kind === 'real' || right.kind === 'real') {
    return { kind: 'real' };
  }
  return { kind: 'int' };
}

/**
 * Statically infer the Z3 sort of an expression subtree.
 * Polymorphic integer literals return `null` until bound by a typed peer or defaulted to `Int`.
 */
function inferSort(node: t.Node, env: VarEnv): ExprSort | null {
  if (t.isNumericLiteral(node)) {
    return Number.isInteger(node.value) ? null : { kind: 'real' };
  }
  if (t.isBooleanLiteral(node)) {
    return { kind: 'bool' };
  }
  if (t.isIdentifier(node)) {
    return env.sorts.get(node.name) ?? null;
  }
  if (t.isParenthesizedExpression(node)) {
    return inferSort(node.expression, env);
  }
  if (t.isUnaryExpression(node)) {
    if (node.operator === '!') return { kind: 'bool' };
    if (node.operator === '-' || node.operator === '+') {
      return inferSort(node.argument, env);
    }
    return null;
  }
  if (t.isLogicalExpression(node)) {
    return { kind: 'bool' };
  }
  if (t.isBinaryExpression(node)) {
    if (COMPARISON_OPERATORS.has(node.operator)) {
      return { kind: 'bool' };
    }
    if (ARITHMETIC_OPERATORS.has(node.operator)) {
      return mergeOperandSorts(inferSort(node.left, env), inferSort(node.right, env));
    }
  }
  return null;
}

/** Construct a Z3 literal value matching the inferred operand sort and literal kind. */
function buildNumericLiteral(
  value: number,
  ctx: Z3ContextLike,
  expectedSort: ExprSort | null,
): unknown {
  if (!Number.isInteger(value)) {
    if (expectedSort?.kind === 'bitvec') {
      throw new AstBridgeError(
        `Floating-point literal ${String(value)} cannot be coerced to BitVec(${String(expectedSort.bits)})`,
        'NumericLiteral',
      );
    }
    return ctx.Real.val(value);
  }
  if (expectedSort?.kind === 'bitvec') {
    return ctx.BitVec.val(value, expectedSort.bits);
  }
  if (expectedSort?.kind === 'real') {
    return ctx.Real.val(value);
  }
  return ctx.Int.val(value);
}

/** Select the appropriate Z3 binary method name for the inferred operand sort. */
function resolveBinaryMethod(
  leftReceiver: unknown,
  operator: string,
  defaultMethod: string,
  operandSort: ExprSort | null,
): string {
  if (operandSort?.kind === 'bitvec') {
    const bitvecOverride = BITVEC_METHOD_OVERRIDES.get(operator);
    if (
      bitvecOverride !== undefined &&
      leftReceiver !== null &&
      typeof leftReceiver === 'object' &&
      typeof Reflect.get(leftReceiver, bitvecOverride) === 'function'
    ) {
      return bitvecOverride;
    }
  }
  return defaultMethod;
}

// ---- AST visitor ----

function visit(
  node: t.Node,
  ctx: Z3ContextLike,
  env: VarEnv,
  expectedSort: ExprSort | null,
): unknown {
  if (t.isNumericLiteral(node)) {
    return buildNumericLiteral(node.value, ctx, expectedSort);
  }
  if (t.isBooleanLiteral(node)) {
    return ctx.Bool.val(node.value);
  }
  if (t.isIdentifier(node)) {
    const v = lookupVar(env, node.name);
    if (v === null) throw new AstBridgeError(`Undeclared variable: ${node.name}`, node.type);
    return v;
  }
  if (t.isParenthesizedExpression(node)) {
    return visit(node.expression, ctx, env, expectedSort);
  }
  if (t.isUnaryExpression(node)) {
    if (node.operator === '!') {
      const arg = visit(node.argument, ctx, env, { kind: 'bool' });
      return call1(arg, 'not');
    }
    if (node.operator === '-') {
      const arg = visit(node.argument, ctx, env, expectedSort);
      return call1(arg, 'neg');
    }
    if (node.operator === '+') {
      return visit(node.argument, ctx, env, expectedSort);
    }
    throw new AstBridgeError(`Unsupported unary operator: ${node.operator}`, node.type);
  }
  if (t.isBinaryExpression(node)) {
    const defaultMethod = BINARY_METHODS.get(node.operator);
    if (!defaultMethod) {
      throw new AstBridgeError(`Unsupported binary operator: ${node.operator}`, node.type);
    }
    const inferredOperandSort =
      mergeOperandSorts(inferSort(node.left, env), inferSort(node.right, env)) ??
      (ARITHMETIC_OPERATORS.has(node.operator) ? expectedSort : null);
    const left = visit(node.left, ctx, env, inferredOperandSort);
    const right = visit(node.right, ctx, env, inferredOperandSort);
    const method = resolveBinaryMethod(left, node.operator, defaultMethod, inferredOperandSort);
    return call(left, method, right);
  }
  if (t.isLogicalExpression(node)) {
    const left = visit(node.left, ctx, env, { kind: 'bool' });
    const right = visit(node.right, ctx, env, { kind: 'bool' });
    if (node.operator === '&&') return call(left, 'and', right);
    if (node.operator === '||') return call(left, 'or', right);
    throw new AstBridgeError(`Unsupported logical operator: ${node.operator}`, node.type);
  }
  throw new AstBridgeError(`Unsupported node type: ${node.type}`, node.type);
}

/**
 * Quick check: does the expression parse (no Z3 round-trip)?
 * Use this in tests / tool-input validation.
 */
export function canParseExpr(expr: string): boolean {
  try {
    parseExpression(expr, { sourceType: 'unambiguous', errorRecovery: true });
    return true;
  } catch {
    return false;
  }
}

// ---- duck-type helpers (ArithImpl / BoolImpl / BitVecImpl are real classes
//      with `.gt()`, `.and()`, etc. as prototype methods — no .ast unwrap) ----

function call(recv: unknown, method: string, arg: unknown): unknown {
  const fn = (recv as Record<string, unknown>)?.[method];
  if (typeof fn !== 'function') {
    throw new AstBridgeError(
      `Operand does not support .${method}() — likely type mismatch ` +
        `(got ${recv === null ? 'null' : typeof recv}: ${String(Object.getPrototypeOf(recv ?? Object.prototype)?.constructor?.name ?? '?')})`,
      'BinaryExpression',
    );
  }
  return (fn as (a: unknown) => unknown).call(recv, arg);
}

function call1(recv: unknown, method: string): unknown {
  const fn = (recv as Record<string, unknown>)?.[method];
  if (typeof fn !== 'function') {
    throw new AstBridgeError(
      `Operand does not support .${method}() — likely type mismatch ` +
        `(got ${recv === null ? 'null' : typeof recv})`,
      'UnaryExpression',
    );
  }
  return (fn as () => unknown).call(recv);
}
