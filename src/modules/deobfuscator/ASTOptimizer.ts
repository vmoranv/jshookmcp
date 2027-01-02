import * as parser from '@babel/parser';
import { BABEL_PARSE_PLUGINS } from '@utils/babel-plugins';
import traverse from '@babel/traverse';
import type { NodePath } from '@babel/traverse';
import { generate } from '@babel/generator';
import * as t from '@babel/types';
import { logger } from '@utils/logger';

/** Number of full optimization passes over the AST. */
const AST_OPT_PASSES = 3;
/** Traversals executed per pass (used for progress reporting). */
const AST_OPT_STEPS_PER_PASS = 8;
/** A constant variable referenced no more than this many times is inlined. */
const MAX_USAGE_COUNT = 3;
/** Valid JS identifier shape: `$`/`_`/alpha start, then word characters. */
const DUPLICATE_IDENTIFIER_PATTERN = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

/**
 * Only propagate/inline genuine literals. `t.isLiteral` also matches template
 * literals with embedded expressions and regex literals, whose duplication at a
 * reference site would re-evaluate non-constant code.
 */
function isSafeConstantLiteral(node: t.Node): node is t.Expression {
  return (
    t.isNumericLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node)
  );
}

/**
 * Build a Babel numeric expression node for `value`, avoiding invalid negative
 * `NumericLiteral` nodes and preserving `-0` / non-finite expressions.
 *
 * @param value - Folded numeric value.
 * @returns Safe numeric AST node, or `null` when the expression must not be folded.
 */
function toSafeNumericNode(value: number): t.Expression | null {
  if (!Number.isFinite(value) || Object.is(value, -0)) {
    return null;
  }
  if (value < 0) {
    return t.unaryExpression('-', t.numericLiteral(-value));
  }
  return t.numericLiteral(value);
}

/**
 * Return `true` when `path` is the callee of a `CallExpression` or `NewExpression`.
 *
 * @param path - Identifier path being considered for scalar replacement.
 * @returns `true` if replacing with a literal would produce invalid call syntax.
 */
function isCallCallee(path: NodePath<t.Identifier>): boolean {
  const parent = path.parentPath;
  return (
    (parent.isCallExpression() || parent.isNewExpression()) && parent.node.callee === path.node
  );
}

export class ASTOptimizer {
  optimize(
    code: string,
    options?: { onProgress?: (progress: number, total?: number) => void },
  ): string {
    try {
      const ast = parser.parse(code, {
        sourceType: 'module',
        plugins: BABEL_PARSE_PLUGINS,
      });

      const totalSteps = AST_OPT_PASSES * AST_OPT_STEPS_PER_PASS;
      let currentStep = 0;

      for (let i = 0; i < AST_OPT_PASSES; i++) {
        logger.debug(`AST optimization pass ${i + 1}`);
        let passChanged = false;

        if (this.constantFolding(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (this.constantPropagation(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (this.deadCodeElimination(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (this.expressionSimplification(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (this.variableInlining(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (this.objectPropertyUnfolding(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (this.computedPropertyResolution(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (this.sequenceExpressionExpansion(ast)) passChanged = true;
        options?.onProgress?.(++currentStep, totalSteps);

        if (!passChanged) {
          if (currentStep < totalSteps) {
            options?.onProgress?.(totalSteps, totalSteps);
          }
          break;
        }
      }

      const output = generate(ast, {
        comments: false,
        compact: false,
      });

      return output.code;
    } catch (error) {
      logger.error('AST optimization failed', error);
      return code;
    }
  }

  private constantFolding(ast: t.File): boolean {
    let changed = false;
    traverse(ast, {
      BinaryExpression(path) {
        const { left, right, operator } = path.node;

        if (t.isNumericLiteral(left) && t.isNumericLiteral(right)) {
          let result: number;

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
              result = left.value ** right.value;
              break;
            default:
              return;
          }

          const folded = toSafeNumericNode(result);
          if (!folded) {
            return;
          }

          path.replaceWith(folded);
          changed = true;
        }

        if (t.isStringLiteral(left) && t.isStringLiteral(right) && operator === '+') {
          path.replaceWith(t.stringLiteral(left.value + right.value));
          changed = true;
        }
      },

      UnaryExpression(path) {
        const { argument, operator } = path.node;

        if (t.isNumericLiteral(argument)) {
          if (operator === '+') {
            path.replaceWith(t.numericLiteral(argument.value));
            changed = true;
          } else if (operator === '!') {
            path.replaceWith(t.booleanLiteral(!argument.value));
            changed = true;
          }
        }

        if (t.isBooleanLiteral(argument) && operator === '!') {
          path.replaceWith(t.booleanLiteral(!argument.value));
          changed = true;
        }
      },
    });
    return changed;
  }

  private constantPropagation(ast: t.File): boolean {
    // Keyed by the binding's identifier node (not the name) so same-named
    // variables in sibling scopes never conflate, and only bindings that are
    // never reassigned (`binding.constant`) qualify as constants.
    const constants = new Map<t.Identifier, t.Expression>();
    let changed = false;

    traverse(ast, {
      VariableDeclarator(path) {
        const { id, init } = path.node;

        if (t.isIdentifier(id) && init && isSafeConstantLiteral(init)) {
          const binding = path.scope.getBinding(id.name);
          if (binding && binding.constant && binding.path === path) {
            constants.set(binding.identifier, init);
          }
        }
      },

      Identifier(path) {
        if (!path.isReferencedIdentifier() || isCallCallee(path)) {
          return;
        }
        const binding = path.scope.getBinding(path.node.name);
        if (binding) {
          const constant = constants.get(binding.identifier);
          if (constant) {
            (path as unknown as NodePath<t.Node>).replaceWith(t.cloneNode(constant));
            changed = true;
          }
        }
      },
    });
    return changed;
  }

  private deadCodeElimination(ast: t.File): boolean {
    let changed = false;
    traverse(ast, {
      IfStatement(path) {
        const { test, consequent, alternate } = path.node;

        if (t.isBooleanLiteral(test)) {
          if (test.value) {
            path.replaceWith(consequent);
          } else {
            if (alternate) {
              path.replaceWith(alternate);
            } else {
              path.remove();
            }
          }
          changed = true;
        }
      },

      ConditionalExpression(path) {
        const { test, consequent, alternate } = path.node;

        if (t.isBooleanLiteral(test)) {
          path.replaceWith(test.value ? consequent : alternate);
          changed = true;
        }
      },

      LogicalExpression(path) {
        const { left, right, operator } = path.node;

        if (t.isBooleanLiteral(left)) {
          if (operator === '&&') {
            path.replaceWith(left.value ? right : left);
            changed = true;
          } else if (operator === '||') {
            path.replaceWith(left.value ? left : right);
            changed = true;
          }
        }
      },
    });
    return changed;
  }

  private expressionSimplification(ast: t.File): boolean {
    let changed = false;
    traverse(ast, {
      BinaryExpression(path) {
        const { left, right, operator } = path.node;

        // These identities only hold for numbers: `'1' + 0` is `'10'`, and
        // `NaN * 0` is `NaN`, so require a numeric left operand.
        if (!t.isNumericLiteral(left)) {
          return;
        }

        if (operator === '+' && t.isNumericLiteral(right) && right.value === 0) {
          path.replaceWith(left);
          changed = true;
        } else if (operator === '*' && t.isNumericLiteral(right) && right.value === 1) {
          path.replaceWith(left);
          changed = true;
        } else if (operator === '*' && t.isNumericLiteral(right) && right.value === 0) {
          path.replaceWith(t.numericLiteral(0));
          changed = true;
        }
      },

      UnaryExpression(path) {
        const { argument, operator } = path.node;

        if (operator === '!' && t.isUnaryExpression(argument) && argument.operator === '!') {
          // Only rewrite to Boolean(x) when the global Boolean is still in
          // scope — a shadowing declaration would change the program's meaning.
          if (path.scope.getBinding('Boolean')) {
            return;
          }
          path.replaceWith(t.callExpression(t.identifier('Boolean'), [argument.argument]));
          changed = true;
        }
      },
    });
    return changed;
  }

  private variableInlining(ast: t.File): boolean {
    // Scope-aware: keyed by binding identifier so same-named variables in
    // sibling scopes get independent usage counts, and reassigned bindings
    // (`binding.constant === false`) are never inlined.
    const inlineCandidates = new Map<t.Identifier, { value: t.Expression; usageCount: number }>();
    let changed = false;

    traverse(ast, {
      VariableDeclarator(path) {
        const { id, init } = path.node;

        if (t.isIdentifier(id) && init && isSafeConstantLiteral(init)) {
          const binding = path.scope.getBinding(id.name);
          if (binding && binding.constant && binding.path === path) {
            inlineCandidates.set(binding.identifier, { value: init, usageCount: 0 });
          }
        }
      },

      Identifier(path) {
        if (!path.isReferencedIdentifier()) {
          return;
        }
        const binding = path.scope.getBinding(path.node.name);
        if (binding) {
          const candidate = inlineCandidates.get(binding.identifier);
          if (candidate) {
            candidate.usageCount++;
          }
        }
      },
    });

    traverse(ast, {
      Identifier(path) {
        if (!path.isReferencedIdentifier() || isCallCallee(path)) {
          return;
        }
        const binding = path.scope.getBinding(path.node.name);
        if (binding) {
          const candidate = inlineCandidates.get(binding.identifier);
          if (candidate && candidate.usageCount <= MAX_USAGE_COUNT) {
            (path as unknown as NodePath<t.Node>).replaceWith(t.cloneNode(candidate.value));
            changed = true;
          }
        }
      },
    });
    return changed;
  }

  private objectPropertyUnfolding(ast: t.File): boolean {
    let changed = false;
    traverse(ast, {
      MemberExpression(path) {
        const { object, property, computed } = path.node;

        if (computed && t.isStringLiteral(property)) {
          if (DUPLICATE_IDENTIFIER_PATTERN.test(property.value)) {
            path.replaceWith(t.memberExpression(object, t.identifier(property.value), false));
            changed = true;
          }
        }
      },
    });
    return changed;
  }

  private computedPropertyResolution(ast: t.File): boolean {
    let changed = false;
    traverse(ast, {
      ObjectProperty(path) {
        const { key, computed } = path.node;

        if (computed && t.isStringLiteral(key) && key.value) {
          // `{ ['__proto__']: v }` creates an own property, whereas
          // `{ __proto__: v }` sets the prototype; keep the computed form.
          if (key.value === '__proto__') {
            return;
          }
          if (DUPLICATE_IDENTIFIER_PATTERN.test(key.value)) {
            (path.node as t.ObjectProperty).computed = false;
            (path.node as t.ObjectProperty).key = t.identifier(key.value);
            changed = true;
          }
        }
      },
    });
    return changed;
  }

  private sequenceExpressionExpansion(ast: t.File): boolean {
    let changed = false;
    traverse(ast, {
      SequenceExpression(path: NodePath<t.SequenceExpression>) {
        const { expressions } = path.node;

        if (expressions.length === 1 && expressions[0]) {
          path.replaceWith(expressions[0]);
          changed = true;
          return;
        }

        if (path.parentPath.isExpressionStatement()) {
          // Only split into multiple statements where a statement list is legal
          // (Program/Block/SwitchCase). Expanding a braceless `if (c) a, b;`
          // would leave the `if` with two statements.
          const statementParent = path.parentPath.parentPath;
          if (
            !statementParent ||
            !(
              statementParent.isProgram() ||
              statementParent.isBlockStatement() ||
              statementParent.isSwitchCase()
            )
          ) {
            return;
          }
          const statements = expressions.map((expr: t.Expression) => t.expressionStatement(expr));
          path.parentPath.replaceWithMultiple(statements);
          changed = true;
        }
      },
    });
    return changed;
  }
}
