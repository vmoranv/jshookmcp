import * as parser from '@babel/parser';
import { BABEL_PARSE_PLUGINS } from '@utils/babel-plugins';
import { generate } from '@babel/generator';
import traverse, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { logger } from '@utils/logger';

const MAX_ROTATION_IIFE_TOP_STATEMENTS = 6;

/** Chunk size for `String.fromCharCode` to avoid JS call-stack overflow. */
const CHAR_CODE_CHUNK_SIZE = 8_192;

/**
 * Decode an array of UTF-16 code units in bounded chunks so large payloads
 * never exceed the engine's argument stack limit.
 *
 * @param charCodes - Array of numeric character codes.
 * @returns Decoded string.
 */
function fromCharCodeChunked(charCodes: number[]): string {
  if (charCodes.length <= CHAR_CODE_CHUNK_SIZE) {
    return String.fromCharCode(...charCodes);
  }
  const chunks: string[] = [];
  for (let i = 0; i < charCodes.length; i += CHAR_CODE_CHUNK_SIZE) {
    chunks.push(String.fromCharCode(...charCodes.slice(i, i + CHAR_CODE_CHUNK_SIZE)));
  }
  return chunks.join('');
}

/**
 * Determine whether a statement is hoisted by JavaScript semantics (`function`
 * declarations or `var` declarations) and therefore remains live even after a
 * `return` or `throw` statement in the same block.
 *
 * @param stmt - Statement node following a terminator.
 * @returns `true` if removing the statement could break hoisted bindings.
 */
function isHoistedDeclaration(stmt: t.Statement): boolean {
  return t.isFunctionDeclaration(stmt) || (t.isVariableDeclaration(stmt) && stmt.kind === 'var');
}

/**
 * Extract the static property name of a member expression (`arr.push` or `arr['push']`).
 */
function getStaticMemberName(member: t.MemberExpression): string | null {
  if (!member.computed && t.isIdentifier(member.property)) {
    return member.property.name;
  }
  if (member.computed && t.isStringLiteral(member.property)) {
    return member.property.value;
  }
  return null;
}

/**
 * Check whether an AST node is an exact `<ident>.push(<ident>.shift())` call
 * targeting the same array binding (`arr.push(arr.shift())` or `arr['push'](arr['shift']())`).
 */
function isArrayPushShiftCall(node: t.Node): boolean {
  if (!t.isCallExpression(node) || !t.isMemberExpression(node.callee)) {
    return false;
  }
  if (getStaticMemberName(node.callee) !== 'push' || !t.isIdentifier(node.callee.object)) {
    return false;
  }
  if (node.arguments.length !== 1) {
    return false;
  }
  const firstArg = node.arguments.at(0);
  if (
    firstArg === undefined ||
    !t.isCallExpression(firstArg) ||
    !t.isMemberExpression(firstArg.callee)
  ) {
    return false;
  }
  if (
    getStaticMemberName(firstArg.callee) !== 'shift' ||
    !t.isIdentifier(firstArg.callee.object) ||
    firstArg.arguments.length !== 0
  ) {
    return false;
  }
  return node.callee.object.name === firstArg.callee.object.name;
}

/**
 * Recursively search a statement subtree (without crossing into nested
 * functions) for a `<ident>.push(<ident>.shift())` rotation expression.
 */
function statementContainsRotationStep(stmt: t.Statement | null | undefined): boolean {
  if (!stmt) {
    return false;
  }
  if (t.isExpressionStatement(stmt)) {
    if (isArrayPushShiftCall(stmt.expression)) {
      return true;
    }
    if (t.isSequenceExpression(stmt.expression)) {
      return stmt.expression.expressions.some((expr) => isArrayPushShiftCall(expr));
    }
    return false;
  }
  if (t.isBlockStatement(stmt)) {
    return stmt.body.some((child) => statementContainsRotationStep(child));
  }
  if (t.isIfStatement(stmt)) {
    return (
      statementContainsRotationStep(stmt.consequent) ||
      statementContainsRotationStep(stmt.alternate)
    );
  }
  if (t.isTryStatement(stmt)) {
    return (
      statementContainsRotationStep(stmt.block) ||
      statementContainsRotationStep(stmt.handler?.body) ||
      statementContainsRotationStep(stmt.finalizer)
    );
  }
  if (t.isWhileStatement(stmt) || t.isDoWhileStatement(stmt) || t.isForStatement(stmt)) {
    return statementContainsRotationStep(stmt.body);
  }
  return false;
}

/**
 * Structurally verify that a CallExpression is a dedicated obfuscator string-array
 * rotation IIFE rather than a business application wrapper IIFE that merely mentions
 * `'push'` and `'shift'` somewhere in its serialized AST.
 */
function isStringArrayRotationIIFE(callExpr: t.CallExpression): boolean {
  const callee = callExpr.callee;
  if (!t.isFunctionExpression(callee) && !t.isArrowFunctionExpression(callee)) {
    return false;
  }
  if (!t.isBlockStatement(callee.body)) {
    return false;
  }
  const statements = callee.body.body;
  if (statements.length === 0 || statements.length > MAX_ROTATION_IIFE_TOP_STATEMENTS) {
    return false;
  }

  let foundRotationLoop = false;
  for (const stmt of statements) {
    if (t.isWhileStatement(stmt) || t.isForStatement(stmt)) {
      if (!statementContainsRotationStep(stmt.body)) {
        return false;
      }
      foundRotationLoop = true;
      continue;
    }
    if (
      t.isVariableDeclaration(stmt) ||
      t.isFunctionDeclaration(stmt) ||
      t.isEmptyStatement(stmt)
    ) {
      continue;
    }
    // Any other top-level statement (business calls, exports, returns, DOM setup)
    // disqualifies this IIFE from removal.
    return false;
  }

  return foundRotationLoop;
}

/**
 * Remove dedicated string-array rotation IIFEs using exact AST structural
 * verification so business application IIFEs are never deleted.
 *
 * @param code - Input JavaScript source code.
 * @returns De-rotated JavaScript source code.
 */
export function derotateStringArray(code: string): string {
  logger.info('Derotating string array...');

  try {
    const ast = parser.parse(code, {
      sourceType: 'module',
      plugins: BABEL_PARSE_PLUGINS,
    });

    let derotated = 0;

    traverse(ast, {
      CallExpression(path) {
        if (!isStringArrayRotationIIFE(path.node)) {
          return;
        }
        logger.debug('Found string array rotation IIFE');
        path.remove();
        derotated++;
      },
    });

    if (derotated > 0) {
      logger.info(`Removed ${derotated} string array rotation functions`);
      return generate(ast, { comments: true, compact: false }).code;
    }

    return code;
  } catch (error) {
    logger.error('Failed to derotate string array:', error);
    return code;
  }
}

export function removeDeadCode(code: string): string {
  logger.info('Removing dead code...');

  try {
    const ast = parser.parse(code, {
      sourceType: 'module',
      plugins: BABEL_PARSE_PLUGINS,
    });

    let removed = 0;

    traverse(ast, {
      IfStatement(path: NodePath<t.IfStatement>) {
        const test = path.node.test;

        if (t.isBooleanLiteral(test) && test.value === false) {
          if (path.node.alternate) {
            path.replaceWith(path.node.alternate);
          } else {
            path.remove();
          }
          removed++;
          return;
        }

        if (t.isBooleanLiteral(test) && test.value === true) {
          path.replaceWith(path.node.consequent);
          removed++;
          return;
        }

        if (
          t.isUnaryExpression(test) &&
          test.operator === '!' &&
          t.isUnaryExpression(test.argument) &&
          test.argument.operator === '!' &&
          t.isArrayExpression(test.argument.argument)
        ) {
          path.replaceWith(path.node.consequent);
          removed++;
          return;
        }
      },

      BlockStatement(path: NodePath<t.BlockStatement>) {
        const body = path.node.body;
        let foundTerminator = false;
        const newBody: t.Statement[] = [];

        for (const stmt of body) {
          if (foundTerminator) {
            if (isHoistedDeclaration(stmt)) {
              newBody.push(stmt);
              continue;
            }
            removed++;
            continue;
          }

          newBody.push(stmt);

          if (t.isReturnStatement(stmt) || t.isThrowStatement(stmt)) {
            foundTerminator = true;
          }
        }

        if (newBody.length < body.length) {
          path.node.body = newBody;
        }
      },
    });

    if (removed > 0) {
      logger.info(`Removed ${removed} dead code blocks`);
      return generate(ast, { comments: true, compact: false }).code;
    }

    return code;
  } catch (error) {
    logger.error('Failed to remove dead code:', error);
    return code;
  }
}

export function removeOpaquePredicates(code: string): string {
  logger.info('Removing opaque predicates...');

  try {
    const ast = parser.parse(code, {
      sourceType: 'module',
      plugins: BABEL_PARSE_PLUGINS,
    });

    let removed = 0;

    traverse(ast, {
      IfStatement(path: NodePath<t.IfStatement>) {
        const test = path.node.test;

        if (t.isBinaryExpression(test)) {
          const left = test.left;
          const right = test.right;
          const operator = test.operator;

          if (t.isNumericLiteral(left) && t.isNumericLiteral(right)) {
            let result: boolean | undefined;

            switch (operator) {
              case '>':
                result = left.value > right.value;
                break;
              case '<':
                result = left.value < right.value;
                break;
              case '>=':
                result = left.value >= right.value;
                break;
              case '<=':
                result = left.value <= right.value;
                break;
              case '===':
              case '==':
                result = left.value === right.value;
                break;
              case '!==':
              case '!=':
                result = left.value !== right.value;
                break;
            }

            if (result !== undefined) {
              if (result) {
                path.replaceWith(path.node.consequent);
              } else if (path.node.alternate) {
                path.replaceWith(path.node.alternate);
              } else {
                path.remove();
              }
              removed++;
              return;
            }
          }
        }

        if (t.isBinaryExpression(test) && (test.operator === '===' || test.operator === '==')) {
          const left = test.left;
          const right = test.right;

          if (
            t.isBinaryExpression(left) &&
            left.operator === '*' &&
            t.isNumericLiteral(left.left) &&
            t.isNumericLiteral(left.right) &&
            t.isNumericLiteral(right) &&
            right.value === 0
          ) {
            if (left.left.value === 0 || left.right.value === 0) {
              path.replaceWith(path.node.consequent);
              removed++;
            }
          }
        }
      },
    });

    if (removed > 0) {
      logger.info(`Removed ${removed} opaque predicates`);
      return generate(ast, { comments: true, compact: false }).code;
    }

    return code;
  } catch (error) {
    logger.error('Failed to remove opaque predicates:', error);
    return code;
  }
}

export function decodeStrings(code: string): string {
  logger.info('Decoding strings...');

  try {
    const ast = parser.parse(code, {
      sourceType: 'module',
      plugins: BABEL_PARSE_PLUGINS,
    });

    let decoded = 0;

    traverse(ast, {
      CallExpression(path: NodePath<t.CallExpression>) {
        if (
          t.isMemberExpression(path.node.callee) &&
          t.isIdentifier(path.node.callee.object, { name: 'String' }) &&
          t.isIdentifier(path.node.callee.property, { name: 'fromCharCode' })
        ) {
          const numericArgs = path.node.arguments.filter((arg): arg is t.NumericLiteral =>
            t.isNumericLiteral(arg),
          );

          if (numericArgs.length === path.node.arguments.length) {
            const charCodes = numericArgs.map((arg) => arg.value);
            const decodedString = fromCharCodeChunked(charCodes);
            path.replaceWith(t.stringLiteral(decodedString));
            decoded++;
          }
        }
      },
    });

    if (decoded > 0) {
      logger.info(`Decoded ${decoded} string expressions`);
      return generate(ast, { comments: false, compact: false }).code;
    }

    return code;
  } catch (error) {
    logger.error('Failed to decode strings:', error);
    return code;
  }
}

export function applyASTOptimizations(code: string): string {
  logger.info('Applying AST optimizations...');

  try {
    const ast = parser.parse(code, {
      sourceType: 'module',
      plugins: BABEL_PARSE_PLUGINS,
    });

    let optimized = 0;

    traverse(ast, {
      BinaryExpression(path: NodePath<t.BinaryExpression>) {
        const { left, right, operator } = path.node;

        if (t.isNumericLiteral(left) && t.isNumericLiteral(right)) {
          let result: number | undefined;

          switch (operator) {
            case '+':
              result = left.value + right.value;
              break;
            case '-':
              result = left.value - right.value;
              break;
            case '*':
              result = left.value * right.value;
              break;
            case '/':
              result = left.value / right.value;
              break;
            case '%':
              result = left.value % right.value;
              break;
            case '**':
              result = Math.pow(left.value, right.value);
              break;
          }

          if (result !== undefined && Number.isFinite(result) && !Object.is(result, -0)) {
            const replacement =
              result < 0
                ? t.unaryExpression('-', t.numericLiteral(-result))
                : t.numericLiteral(result);
            path.replaceWith(replacement);
            optimized++;
          }
        }
      },

      LogicalExpression(path: NodePath<t.LogicalExpression>) {
        const { left, right, operator } = path.node;

        if (operator === '&&' && t.isBooleanLiteral(left) && left.value === true) {
          path.replaceWith(right);
          optimized++;
        }

        if (operator === '||' && t.isBooleanLiteral(left) && left.value === false) {
          path.replaceWith(right);
          optimized++;
        }
      },

      EmptyStatement(path: NodePath<t.EmptyStatement>) {
        path.remove();
        optimized++;
      },

      ConditionalExpression(path: NodePath<t.ConditionalExpression>) {
        const { test, consequent, alternate } = path.node;

        if (t.isBooleanLiteral(test) && test.value === true) {
          path.replaceWith(consequent);
          optimized++;
        }

        if (t.isBooleanLiteral(test) && test.value === false) {
          path.replaceWith(alternate);
          optimized++;
        }
      },
    });

    if (optimized > 0) {
      logger.info(`Applied ${optimized} AST optimizations`);
      return generate(ast, { comments: true, compact: false }).code;
    }

    return code;
  } catch (error) {
    logger.error('Failed to apply AST optimizations:', error);
    return code;
  }
}

export function estimateCodeComplexity(code: string): number {
  try {
    const ast = parser.parse(code, {
      sourceType: 'module',
      plugins: BABEL_PARSE_PLUGINS,
    });

    let complexity = 0;

    traverse(ast, {
      FunctionDeclaration() {
        complexity += 2;
      },
      FunctionExpression() {
        complexity += 2;
      },
      ArrowFunctionExpression() {
        complexity += 2;
      },

      IfStatement() {
        complexity += 1;
      },
      SwitchStatement() {
        complexity += 2;
      },
      ConditionalExpression() {
        complexity += 1;
      },

      WhileStatement() {
        complexity += 2;
      },
      ForStatement() {
        complexity += 2;
      },
      DoWhileStatement() {
        complexity += 2;
      },

      TryStatement() {
        complexity += 3;
      },
    });

    return complexity;
  } catch (err) {
    logger.debug(
      `[AST] Complexity calculation failed, using fallback: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 100;
  }
}
