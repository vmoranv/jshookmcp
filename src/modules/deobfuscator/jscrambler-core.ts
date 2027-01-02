/**
 * Shared pass core for JScrambler deobfuscation — the single source of truth
 * for the Babel parse + five traverse/generate passes (self-defending removal,
 * string decryption, control-flow restoration, dead-code removal, expression
 * simplification).
 *
 * Both consumers import this module:
 *   - `JScramblerDeobfuscator` (main thread) builds a `JscramblerCoreBabel`
 *     from its real `@babel/*` imports and a `log` adapter from `@utils/logger`.
 *   - `jscrambler-worker` loads this file inside the `eval` worker via its
 *     resolved `file://` URL (Node >= 22.18 strips the erasable type syntax
 *     natively) and passes the `@babel/*` namespaces it already resolved from
 *     `babelUrls`.
 *
 * ── Zero-dependency contract ──
 * This module has no runtime imports: Babel is injected through
 * `JscramblerCoreBabel`, logging through the optional `JscramblerLog` callback.
 * The only `import` statements are `import type` (erased at compile time and by
 * Node's native type stripping), so an `eval` worker can `import()` the raw
 * `.ts` source without a bundler or a TS loader. Keep it that way — a runtime
 * `import` of anything repo-relative (`@utils/logger`, etc.) breaks the worker
 * load path, and a non-erasable TS construct (`enum`, `namespace`, parameter
 * properties) breaks native type stripping.
 */

import type * as t from '@babel/types';
import { astNodeTextIncludes, createJscramblerPasses, walkAstNodes } from './jscrambler-passes.ts';

/** Injected Babel runtime surface (matches `babel-urls.ts` + main-thread imports). */
export interface JscramblerCoreBabel {
  parser: typeof import('@babel/parser');
  traverse: (typeof import('@babel/traverse'))['default'];
  generate: (typeof import('@babel/generator'))['default'];
  types: typeof import('@babel/types');
}

export interface JscramblerCoreOptions {
  removeDeadCode: boolean;
  restoreControlFlow: boolean;
  decryptStrings: boolean;
  simplifyExpressions: boolean;
}

export interface JscramblerCoreResult {
  code: string;
  success: boolean;
  transformations: string[];
  warnings: string[];
  confidence: number;
}

export type JscramblerLogLevel = 'info' | 'warn' | 'error';

/**
 * Logging sink. The main thread forwards to `@utils/logger`; the worker forwards
 * to a collector that serializes each entry so it can cross the structured-clone
 * boundary (`error` is reduced to its message).
 */
export type JscramblerLog = (level: JscramblerLogLevel, message: string, error?: unknown) => void;

/** A serialized log record that can cross the worker structured-clone boundary. */
export interface JscramblerLogEntry {
  level: JscramblerLogLevel;
  message: string;
  error?: string;
}

/**
 * Confidence = transformations / CONFIDENCE_DIVISOR (capped at 1.0):
 * each applied transformation contributes one divisor-sized confidence
 * point, so a typical 5-transformation run scores 1.0.
 */
const CONFIDENCE_DIVISOR = 5;
/** Radix used when parseInt is invoked without an explicit radix argument. */
const DEFAULT_PARSE_INT_RADIX = 10;

/** Statically evaluable value during decrypt-function evaluation. */
type EvalValue = string | number | boolean | null | EvalValue[];

/** Shared empty environment used when memoizing module-level array literals. */
const EMPTY_EVAL_ENV: ReadonlyMap<string, EvalValue> = new Map();

export function calculateConfidence(transformationCount: number): number {
  return Math.min(transformationCount / CONFIDENCE_DIVISOR, 1.0);
}

/** JS relational semantics for <, >, <=, >=: null → 0, booleans → 0/1. */
function comparable(value: string | number | boolean | null): string | number {
  if (value === null || typeof value === 'boolean') {
    return Number(value);
  }
  return value;
}

/** JS binary-operator semantics over folded literals, via the OPS tables below. */
function evalBinary(
  operator: t.BinaryExpression['operator'],
  left: string | number | boolean | null,
  right: string | number | boolean | null,
): string | number | boolean | undefined {
  // `+` is the only overloaded operator (string concat when either side is a
  // string), so it stays explicit; the rest come from lookup tables.
  if (operator === '+') {
    return typeof left === 'string' || typeof right === 'string'
      ? String(left) + String(right)
      : (left as number) + (right as number);
  }

  // Own-property guards: a bare lookup resolves inherited keys ('constructor',
  // 'toString', ...) to Object.prototype members and would call those.
  const numeric = Object.hasOwn(NUMERIC_BINARY_OPS, operator)
    ? NUMERIC_BINARY_OPS[operator]
    : undefined;
  if (numeric) {
    return typeof left === 'number' && typeof right === 'number' ? numeric(left, right) : undefined;
  }

  const comparison = Object.hasOwn(COMPARISON_BINARY_OPS, operator)
    ? COMPARISON_BINARY_OPS[operator]
    : undefined;
  if (comparison) {
    return comparison(comparable(left), comparable(right));
  }

  const equality = Object.hasOwn(EQUALITY_BINARY_OPS, operator)
    ? EQUALITY_BINARY_OPS[operator]
    : undefined;
  if (equality) {
    return equality(left, right);
  }

  return undefined;
}

/**
 * Resolved argument values of a call.
 *
 * An argument that cannot be evaluated makes the whole list collapse to `[]`.
 * That is deliberate and load-bearing, not an oversight: the callers detect the
 * collapse by comparing `args.length` against the syntactic argument count, and
 * the zero-argument string methods (`toLowerCase` / `toUpperCase` / `trim`)
 * legitimately fold when the list is empty. Replacing `[]` with a distinct
 * "unresolvable" sentinel changes observable behaviour for
 * `"abc".toLowerCase(null)`, which folds today.
 */
type EvalArgs = Array<string | number | boolean | null>;
type EvalResult = string | number | boolean | null | EvalValue[] | undefined;

/**
 * Global callees that fold over statically known arguments. Membership is
 * checked before the arguments are evaluated so that an unknown identifier
 * never triggers side-effecting evaluation, matching the original arm order.
 */
const GLOBAL_CALLEES: ReadonlySet<string> = new Set(['String', 'Number', 'parseInt', 'parseFloat']);

/** Global callees that fold over statically known arguments. */
function evalGlobalCallee(name: string, args: Array<string | number | boolean | null>): EvalResult {
  if (name === 'String') {
    return args.length === 1 ? String(args[0]) : undefined;
  }
  if (name === 'Number') {
    // A boolean would coerce to 0/1, which is never a decoded string.
    return args.length === 1 && typeof args[0] !== 'boolean' ? Number(args[0]) : undefined;
  }
  if (name === 'parseInt' || name === 'parseFloat') {
    if (args.length === 0) {
      return undefined;
    }
    return name === 'parseInt'
      ? Number.parseInt(
          String(args[0]),
          typeof args[1] === 'number' ? args[1] : DEFAULT_PARSE_INT_RADIX,
        )
      : Number.parseFloat(String(args[0]));
  }
  return undefined;
}

/** Chunk size for `String.fromCharCode` to prevent argument-stack overflow. */
const FROM_CHAR_CODE_CHUNK_SIZE = 8_192;

/** Detect a literal reference while respecting JS identifier boundaries and whitespace. */
function textHasArrayIndexRef(text: string, ident: string): boolean {
  if (!ident) return false;
  let pos = text.indexOf(ident);
  while (pos !== -1) {
    if (
      !/[$_\p{ID_Continue}\u200c\u200d]$/u.test(text.slice(Math.max(0, pos - 2), pos)) &&
      /^\s*\[/.test(text.slice(pos + ident.length))
    )
      return true;
    pos = text.indexOf(ident, pos + 1);
  }
  return false;
}

/** `String.fromCharCode(...)` over numeric arguments. */
function evalFromCharCode(args: EvalArgs, argCount: number): EvalResult {
  // A collapsed argument list (length !== argCount) must not fold: that would
  // decrypt to an empty string and silently drop the call.
  if (args.length !== argCount || args.some((v) => typeof v !== 'number')) {
    return undefined;
  }
  const codes = args as number[];
  if (codes.length <= FROM_CHAR_CODE_CHUNK_SIZE) {
    return String.fromCharCode(...codes);
  }
  const chunks: string[] = [];
  for (let i = 0; i < codes.length; i += FROM_CHAR_CODE_CHUNK_SIZE) {
    chunks.push(String.fromCharCode(...codes.slice(i, i + FROM_CHAR_CODE_CHUNK_SIZE)));
  }
  return chunks.join('');
}

/** One string-instance method over an already-resolved receiver and arguments. */
function evalStringMethod(
  receiver: string,
  method: string,
  args: EvalArgs,
  argCount: number,
): EvalResult {
  switch (method) {
    case 'charCodeAt': {
      const idx = args[0];
      return typeof idx === 'number' ? receiver.charCodeAt(idx) : undefined;
    }
    case 'charAt': {
      const idx = args[0];
      return typeof idx === 'number' ? receiver.charAt(idx) : undefined;
    }
    case 'split': {
      const sep = args[0];
      return typeof sep === 'string' ? receiver.split(sep) : undefined;
    }
    case 'substr':
    case 'substring':
    case 'slice': {
      const from = args[0];
      const to = args[1];
      if (typeof from !== 'number' || (to !== undefined && typeof to !== 'number')) {
        return undefined;
      }
      return method === 'substr'
        ? receiver.substr(from, to as number | undefined)
        : method === 'substring'
          ? receiver.substring(from, to as number | undefined)
          : receiver.slice(from, to as number | undefined);
    }
    case 'concat': {
      // Same guard as fromCharCode: unresolvable arguments must not silently
      // collapse the concatenation to the receiver.
      if (args.length !== argCount || args.some((v) => typeof v !== 'string')) {
        return undefined;
      }
      return receiver.concat(...(args as string[]));
    }
    case 'indexOf': {
      const needle = args[0];
      return typeof needle === 'string'
        ? receiver.indexOf(needle, typeof args[1] === 'number' ? args[1] : undefined)
        : undefined;
    }
    case 'toLowerCase':
      return args.length === 0 ? receiver.toLowerCase() : undefined;
    case 'toUpperCase':
      return args.length === 0 ? receiver.toUpperCase() : undefined;
    case 'trim':
      return args.length === 0 ? receiver.trim() : undefined;
    case 'replace': {
      if (args.length !== 2 || typeof args[0] !== 'string' || typeof args[1] !== 'string') {
        return undefined;
      }
      return receiver.split(args[0]).join(args[1]);
    }
    default:
      return undefined;
  }
}

/** Public surface of the core — mirrors the former `JScramberDeobfuscator` methods. */
export interface JscramblerCore {
  deobfuscate(
    code: string,
    options: JscramblerCoreOptions,
    log?: JscramblerLog,
  ): JscramblerCoreResult;
  detectSelfDefending(ast: t.File): boolean;
  removeSelfDefending(ast: t.File): void;
  decryptStrings(ast: t.File, warnings: string[]): number;
  restoreControlFlow(ast: t.File, warnings: string[], log?: JscramblerLog): number;
  removeDeadCode(ast: t.File): number;
  simplifyExpressions(ast: t.File): number;
}

export function createJscramblerCore(babel: JscramblerCoreBabel): JscramblerCore {
  const { parser, traverse, generate, types } = babel;
  const {
    detectSelfDefending,
    removeSelfDefending,
    restoreControlFlow,
    removeDeadCode,
    simplifyExpressions,
  } = createJscramblerPasses(babel);

  /**
   * Invoke `onAssignment` for every VariableDeclarator that assigns a function
   * (function expression or arrow function) to an identifier — the
   * `isIdentifier + isFunction` guard previously duplicated in
   * {@link collectFunctionDefs} and {@link findDecryptFunctions}.
   */
  function forEachFunctionAssignment(
    decl: t.VariableDeclarator,
    onAssignment: (name: string, fn: t.Function) => void,
  ): void {
    const { id, init } = decl;
    if (
      types.isIdentifier(id) &&
      (types.isFunctionExpression(init) || types.isArrowFunctionExpression(init))
    ) {
      onAssignment(id.name, init);
    }
  }

  function collectArraysAndDefs(ast: t.File): {
    arrays: Map<string, t.ArrayExpression>;
    defs: Map<string, t.Function>;
  } {
    const arrays = new Map<string, t.ArrayExpression>();
    const defs = new Map<string, t.Function>();
    traverse(ast, {
      noScope: true,
      FunctionDeclaration(path) {
        if (path.node.id) {
          defs.set(path.node.id.name, path.node);
        }
      },
      VariableDeclarator(path) {
        const { id, init } = path.node;
        if (types.isIdentifier(id) && types.isArrayExpression(init)) {
          arrays.set(id.name, init);
          return;
        }
        forEachFunctionAssignment(path.node, (name, fn) => defs.set(name, fn));
      },
    });
    return { arrays, defs };
  }

  /** Heuristic: char-code based decoders, or functions indexing a string array. */
  function looksLikeDecryptFunction(
    fn: t.Function,
    arrays: Map<string, t.ArrayExpression>,
  ): boolean {
    // Replaces `generate(fn).code` + one regex per array name (a full codegen
    // per function plus |arrays| regex compilations each) with a single AST
    // walk that allocates nothing.
    return walkAstNodes(types, fn, (node) => {
      if (
        astNodeTextIncludes(types, node, 'fromCharCode') ||
        astNodeTextIncludes(types, node, 'charCodeAt')
      ) {
        return true;
      }

      // Array-index decryption: the body reads from a module-level string array
      // via computed access (`_str[i]`). Array names are source identifiers, so
      // escaping is unnecessary.
      if (
        types.isMemberExpression(node) &&
        node.computed &&
        types.isIdentifier(node.object) &&
        arrays.has(node.object.name)
      ) {
        return true;
      }

      // Literal/comment text can also spell out `<arrayName>[` verbatim; the
      // string test would have matched it, so keep that (rare) path.
      if (
        (types.isStringLiteral(node) ||
          types.isDirectiveLiteral(node) ||
          types.isTemplateElement(node)) &&
        astNodeTextIncludes(types, node, '[')
      ) {
        const text = types.isTemplateElement(node) ? node.value.raw : node.value;
        for (const name of arrays.keys()) {
          if (textHasArrayIndexRef(text, name)) {
            return true;
          }
        }
      }
      return false;
    });
  }

  function findDecryptFunctions(
    defs: Map<string, t.Function>,
    arrays: Map<string, t.ArrayExpression>,
  ): Set<string> {
    const decryptFunctions = new Set<string>();
    for (const [name, fn] of defs) {
      if (looksLikeDecryptFunction(fn, arrays)) {
        decryptFunctions.add(name);
      }
    }
    return decryptFunctions;
  }

  function evalArray(
    node: t.ArrayExpression,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue[] | undefined {
    const values: EvalValue[] = [];
    for (const el of node.elements) {
      if (!el || types.isSpreadElement(el)) {
        return undefined;
      }
      const value = evalExpr(el, env, arrays, evaluatedArrays);
      if (value === undefined) {
        return undefined;
      }
      values.push(value);
    }
    return values;
  }

  /**
   * Resolve and memoize a global array expression at most once per `decryptStrings`
   * pass (`O(M * C) -> O(M + C)`). Falls back to evaluating against `env` without
   * polluting the global cache if a local array references function parameters.
   */
  function resolveGlobalArray(
    name: string,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue[] | undefined {
    const cached = evaluatedArrays.get(name);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
    const arr = arrays.get(name);
    if (!arr) {
      return undefined;
    }
    // Guard against cyclic self-references before recursing.
    evaluatedArrays.set(name, null);
    const evaluated = evalArray(arr, EMPTY_EVAL_ENV, arrays, evaluatedArrays);
    if (evaluated !== undefined) {
      evaluatedArrays.set(name, evaluated);
      return evaluated;
    }
    if (env.size > 0) {
      const localEvaluated = evalArray(arr, env, arrays, evaluatedArrays);
      if (localEvaluated !== undefined) {
        evaluatedArrays.delete(name);
        return localEvaluated;
      }
    }
    return undefined;
  }

  function evalCall(
    node: t.CallExpression,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue | undefined {
    const argCount = node.arguments.length;
    const evalArgs = (): EvalArgs => {
      const values: Array<string | number | boolean | null> = [];
      for (const arg of node.arguments) {
        if (!types.isExpression(arg)) {
          return [];
        }
        const value = evalExpr(arg, env, arrays, evaluatedArrays);
        if (value === undefined || value === null || Array.isArray(value)) {
          return [];
        }
        values.push(value);
      }
      return values;
    };

    const callee = node.callee;
    if (types.isIdentifier(callee)) {
      // Only the four known globals resolve arguments; any other identifier
      // must NOT evaluate them (the original switch arms were lazy too).
      if (!GLOBAL_CALLEES.has(callee.name)) {
        return undefined;
      }
      return evalGlobalCallee(callee.name, evalArgs()) as EvalValue | undefined;
    }

    if (
      types.isMemberExpression(callee) &&
      !callee.computed &&
      types.isIdentifier(callee.property)
    ) {
      const method = callee.property.name;
      // `String` itself is not an env/array value — resolve fromCharCode first.
      if (
        types.isIdentifier(callee.object) &&
        callee.object.name === 'String' &&
        method === 'fromCharCode'
      ) {
        return evalFromCharCode(evalArgs(), argCount) as EvalValue | undefined;
      }
      const obj = evalExpr(callee.object, env, arrays, evaluatedArrays);
      if (obj === undefined || obj === null || typeof obj !== 'string') {
        return undefined;
      }
      return evalStringMethod(obj, method, evalArgs(), argCount) as EvalValue | undefined;
    }
    return undefined;
  }

  /** `x.y` / `x[i]` over a resolved receiver. */
  function evalMember(
    node: t.MemberExpression,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue | undefined {
    const obj = evalExpr(node.object, env, arrays, evaluatedArrays);
    if (obj === undefined || obj === null) {
      return undefined;
    }
    if (!node.computed) {
      return undefined;
    }
    const prop = evalExpr(node.property, env, arrays, evaluatedArrays);
    if (typeof obj === 'string' && typeof prop === 'number') {
      return obj.charAt(prop);
    }
    if (Array.isArray(obj) && typeof prop === 'number') {
      return (obj[prop] as string | number | boolean | null | undefined) ?? null;
    }
    return undefined;
  }

  /** `a <op> b`, refusing array operands and unknown operators. */
  function evalBinaryOp(
    node: t.BinaryExpression,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue | undefined {
    const left = evalExpr(node.left, env, arrays, evaluatedArrays);
    const right = evalExpr(node.right, env, arrays, evaluatedArrays);
    if (left === undefined || right === undefined || Array.isArray(left) || Array.isArray(right)) {
      return undefined;
    }
    return evalBinary(node.operator, left, right);
  }

  /** `!x`, `-x`, `+x`, `~x`, `typeof x`. */
  function evalUnaryOp(
    node: t.UnaryExpression,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue | undefined {
    const value = evalExpr(node.argument, env, arrays, evaluatedArrays);
    if (value === undefined) {
      return undefined;
    }
    switch (node.operator) {
      case '!':
        return !value;
      case '-':
        return typeof value === 'number' ? -value : undefined;
      case '+':
        return typeof value === 'number' ? value : undefined;
      case '~':
        return typeof value === 'number' ? ~value : undefined;
      case 'typeof':
        return typeof value;
      default:
        return undefined;
    }
  }

  /** `a && b` / `a || b` / `a ?? b`, short-circuiting on the resolved left. */
  function evalLogicalOp(
    node: t.LogicalExpression,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue | undefined {
    const left = evalExpr(node.left, env, arrays, evaluatedArrays);
    if (left === undefined) {
      return undefined;
    }
    if (node.operator === '&&') {
      return left ? evalExpr(node.right, env, arrays, evaluatedArrays) : left;
    }
    if (node.operator === '||') {
      return left ? left : evalExpr(node.right, env, arrays, evaluatedArrays);
    }
    // '??'
    return left !== null ? left : evalExpr(node.right, env, arrays, evaluatedArrays);
  }

  /** A template literal with statically evaluable interpolations. */
  function evalTemplate(
    node: t.TemplateLiteral,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue | undefined {
    let result = '';
    for (let i = 0; i < node.quasis.length; i += 1) {
      const q = node.quasis[i]!;
      result += q.value.cooked ?? q.value.raw;
      const expr = node.expressions[i];
      if (expr) {
        const value = evalExpr(expr, env, arrays, evaluatedArrays);
        if (value === undefined || value === null) {
          return undefined;
        }
        result += String(value);
      }
    }
    return result;
  }

  function evalExpr(
    node: t.Node,
    env: ReadonlyMap<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): EvalValue | undefined {
    if (types.isStringLiteral(node)) {
      return node.value;
    }
    if (types.isNumericLiteral(node)) {
      return node.value;
    }
    if (types.isBooleanLiteral(node)) {
      return node.value;
    }
    if (types.isNullLiteral(node)) {
      return null;
    }
    if (types.isIdentifier(node)) {
      if (env.has(node.name)) {
        return env.get(node.name);
      }
      return resolveGlobalArray(node.name, env, arrays, evaluatedArrays);
    }
    if (types.isMemberExpression(node)) {
      return evalMember(node, env, arrays, evaluatedArrays);
    }
    if (types.isArrayExpression(node)) {
      return evalArray(node, env, arrays, evaluatedArrays);
    }
    if (types.isBinaryExpression(node)) {
      return evalBinaryOp(node, env, arrays, evaluatedArrays);
    }
    if (types.isUnaryExpression(node)) {
      return evalUnaryOp(node, env, arrays, evaluatedArrays);
    }
    if (types.isLogicalExpression(node)) {
      return evalLogicalOp(node, env, arrays, evaluatedArrays);
    }
    if (types.isConditionalExpression(node)) {
      const test = evalExpr(node.test, env, arrays, evaluatedArrays);
      if (test === undefined) {
        return undefined;
      }
      return evalExpr(test ? node.consequent : node.alternate, env, arrays, evaluatedArrays);
    }
    if (types.isTemplateLiteral(node)) {
      return evalTemplate(node, env, arrays, evaluatedArrays);
    }
    if (types.isCallExpression(node)) {
      return evalCall(node, env, arrays, evaluatedArrays);
    }
    return undefined;
  }

  function evalBlock(
    body: t.BlockStatement,
    env: Map<string, EvalValue>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): string | number | boolean | null | undefined {
    for (const stmt of body.body) {
      if (types.isVariableDeclaration(stmt)) {
        for (const decl of stmt.declarations) {
          if (!types.isIdentifier(decl.id) || !decl.init) {
            return undefined;
          }
          const value = evalExpr(decl.init, env, arrays, evaluatedArrays);
          if (value === undefined) {
            return undefined;
          }
          env.set(decl.id.name, value);
        }
        continue;
      }
      if (
        types.isExpressionStatement(stmt) &&
        types.isAssignmentExpression(stmt.expression) &&
        types.isIdentifier(stmt.expression.left)
      ) {
        const value = evalExpr(stmt.expression.right, env, arrays, evaluatedArrays);
        if (value === undefined) {
          return undefined;
        }
        env.set(stmt.expression.left.name, value);
        continue;
      }
      if (types.isReturnStatement(stmt)) {
        if (!stmt.argument) {
          return undefined;
        }
        const value = evalExpr(stmt.argument, env, arrays, evaluatedArrays);
        return Array.isArray(value) ? undefined : value;
      }
      return undefined;
    }
    return undefined;
  }

  /** Statically evaluable values inside a decrypt function. */
  function evaluateDecryptCall(
    fn: t.Function,
    args: Array<t.Expression | t.SpreadElement | t.ArgumentPlaceholder>,
    arrays: Map<string, t.ArrayExpression>,
    evaluatedArrays: Map<string, EvalValue[] | null>,
  ): string | number | boolean | null | undefined {
    const env = new Map<string, EvalValue>();

    const params = fn.params;
    for (let i = 0; i < params.length; i += 1) {
      const param = params[i];
      const arg = args[i];
      if (!param || !types.isIdentifier(param) || !arg || !types.isExpression(arg)) {
        return undefined;
      }
      const value = evalExpr(arg, env, arrays, evaluatedArrays);
      if (value === undefined) {
        return undefined;
      }
      env.set(param.name, value);
    }

    if (types.isBlockStatement(fn.body)) {
      return evalBlock(fn.body, env, arrays, evaluatedArrays);
    }
    const bodyValue = evalExpr(fn.body, env, arrays, evaluatedArrays);
    // A decrypt function whose final value is an array is not a string
    // decryptor — treat it as not statically decodable.
    return Array.isArray(bodyValue) ? undefined : bodyValue;
  }

  function valueToNode(value: string | number | boolean): t.Expression {
    if (typeof value === 'string') {
      return types.stringLiteral(value);
    }
    if (typeof value === 'number') {
      return types.numericLiteral(value);
    }
    return types.booleanLiteral(value);
  }

  function decryptStrings(ast: t.File, warnings: string[]): number {
    let count = 0;

    const { arrays, defs } = collectArraysAndDefs(ast);
    const decryptFunctions = findDecryptFunctions(defs, arrays);
    if (decryptFunctions.size === 0) {
      return 0;
    }
    const evaluatedArrays = new Map<string, EvalValue[] | null>();

    traverse(ast, {
      noScope: true,
      CallExpression: (path) => {
        if (!types.isIdentifier(path.node.callee) || !decryptFunctions.has(path.node.callee.name)) {
          return;
        }
        const def = defs.get(path.node.callee.name);
        if (!def) {
          return;
        }
        const result = evaluateDecryptCall(def, path.node.arguments, arrays, evaluatedArrays);
        if (result === undefined || result === null) {
          warnings.push(
            `Unable to statically decrypt ${path.node.callee.name}(...) call; left in place`,
          );
          return;
        }
        path.replaceWith(valueToNode(result));
        count++;
      },
    });

    return count;
  }

  /** Value of a `state = <literal>` statement, or undefined when not one. */

  /** Case test as a primitive value, or null when not a literal. */

  /**
   * Linearize a `while (true) { switch (state) { ... } }` state machine by
   * following the `state = <literal>` updates from the first case. Returns
   * false (leaving the pattern intact) when the state graph is cyclic, jumps
   * to an unknown target, or leaves cases unreachable — flattening those would
   * change program semantics.
   */

  function deobfuscate(
    code: string,
    options: JscramblerCoreOptions,
    log?: JscramblerLog,
  ): JscramblerCoreResult {
    const transformations: string[] = [];
    const warnings: string[] = [];
    let currentCode = code;

    log?.('info', ' JScrambler...');

    try {
      const ast = parser.parse(currentCode, {
        sourceType: 'unambiguous',
        // Keep in sync with BABEL_PARSE_PLUGINS: this module is imported by
        // an eval worker, so it cannot resolve the @utils alias.
        plugins: ['jsx', 'typescript', 'decorators'],
        errorRecovery: true,
      });

      if (detectSelfDefending(ast)) {
        removeSelfDefending(ast);
        transformations.push('Removed self-defending code');
      }

      if (options.decryptStrings) {
        const decrypted = decryptStrings(ast, warnings);
        if (decrypted > 0) {
          transformations.push(`Decrypted ${decrypted} strings`);
        }
      }

      if (options.restoreControlFlow) {
        const restored = restoreControlFlow(ast, warnings, log);
        if (restored > 0) {
          transformations.push(`Restored ${restored} control-flow patterns`);
        }
      }

      if (options.removeDeadCode) {
        const removed = removeDeadCode(ast);
        if (removed > 0) {
          transformations.push(`Removed ${removed} dead branches`);
        }
      }

      if (options.simplifyExpressions) {
        const simplified = simplifyExpressions(ast);
        if (simplified > 0) {
          transformations.push(`Simplified ${simplified} expressions`);
        }
      }

      const output = generate(ast, {
        comments: true,
        compact: false,
      });

      currentCode = output.code;

      log?.(
        'info',
        `JScrambler deobfuscation complete, ${transformations.length} transformations applied`,
      );

      return {
        code: currentCode,
        success: true,
        transformations,
        warnings,
        confidence: calculateConfidence(transformations.length),
      };
    } catch (error) {
      log?.('error', 'JScrambler', error);
      return {
        code: currentCode,
        success: false,
        transformations,
        warnings: [...warnings, String(error)],
        confidence: 0,
      };
    }
  }

  return {
    deobfuscate,
    detectSelfDefending,
    removeSelfDefending,
    decryptStrings,
    restoreControlFlow,
    removeDeadCode,
    simplifyExpressions,
  };
}

/** Numeric-only binary operators (both operands must be numbers). */
const NUMERIC_BINARY_OPS: Partial<Record<string, (left: number, right: number) => number>> = {
  '-': (l, r) => l - r,
  '*': (l, r) => l * r,
  '/': (l, r) => l / r,
  '%': (l, r) => l % r,
  '**': (l, r) => l ** r,
  '<<': (l, r) => l << r,
  '>>': (l, r) => l >> r,
  '>>>': (l, r) => l >>> r,
  '&': (l, r) => l & r,
  '|': (l, r) => l | r,
  '^': (l, r) => l ^ r,
};

/** Relational comparisons over `comparable()`-normalised operands. */
const COMPARISON_BINARY_OPS: Partial<
  Record<string, (left: string | number, right: string | number) => boolean>
> = {
  '<': (l, r) => l < r,
  '>': (l, r) => l > r,
  '<=': (l, r) => l <= r,
  '>=': (l, r) => l >= r,
};

/** Loose and strict equality, preserving the original ==/!= semantics. */
const EQUALITY_BINARY_OPS: Partial<Record<string, (left: unknown, right: unknown) => boolean>> = {
  '===': (l, r) => l === r,
  '!==': (l, r) => l !== r,
  // eslint-disable-next-line eqeqeq
  '==': (l, r) => l == r,
  // eslint-disable-next-line eqeqeq
  '!=': (l, r) => l != r,
};
