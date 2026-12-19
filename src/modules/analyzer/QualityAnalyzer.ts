import * as parser from '@babel/parser';
import { BABEL_PARSE_PLUGINS } from '@utils/babel-plugins';
import traverse from '@babel/traverse';
import * as t from '@babel/types';
import type { CodeStructure, SecurityRisk } from '@internal-types/index';
import { logger } from '@utils/logger';
import {
  QUALITY_AVG_COMPLEXITY_BAND_HIGH,
  QUALITY_AVG_COMPLEXITY_BAND_LOW,
  QUALITY_AVG_COMPLEXITY_PENALTY_HIGH,
  QUALITY_AVG_COMPLEXITY_PENALTY_LOW,
  QUALITY_COGNITIVE_BAND_HIGH,
  QUALITY_COGNITIVE_BAND_LOW,
  QUALITY_COGNITIVE_PENALTY_HIGH,
  QUALITY_COGNITIVE_PENALTY_LOW,
  QUALITY_COMPLEXITY_BAND_HIGH,
  QUALITY_COMPLEXITY_BAND_LOW,
  QUALITY_COMPLEXITY_BAND_MEDIUM,
  QUALITY_COMPLEXITY_PENALTY_HIGH,
  QUALITY_COMPLEXITY_PENALTY_LOW,
  QUALITY_COMPLEXITY_PENALTY_MEDIUM,
  QUALITY_DEFAULT_AI_SCORE,
  QUALITY_DEFAULT_MAINTAINABILITY,
  QUALITY_SECURITY_PENALTY_CRITICAL,
  QUALITY_SECURITY_PENALTY_HIGH,
  QUALITY_SECURITY_PENALTY_LOW,
  QUALITY_SECURITY_PENALTY_MEDIUM,
  QUALITY_SMELL_PENALTY_HIGH,
  QUALITY_SMELL_PENALTY_LOW,
  QUALITY_SMELL_PENALTY_MEDIUM,
  QUALITY_WEIGHT_CODE_SMELL,
  QUALITY_WEIGHT_COMPLEXITY,
  QUALITY_WEIGHT_MAINTAINABILITY,
  QUALITY_WEIGHT_SECURITY,
} from '@src/constants';

export function calculateQualityScore(
  structure: CodeStructure,
  securityRisks: SecurityRisk[],
  aiAnalysis: Record<string, unknown>,
  complexityMetrics?: {
    cyclomaticComplexity: number;
    cognitiveComplexity: number;
    maintainabilityIndex: number;
  },
  antiPatterns?: Array<{ severity: string }>,
): number {
  let score = 100;

  let securityScore = 100;
  securityRisks.forEach((risk) => {
    if (risk.severity === 'critical') securityScore -= QUALITY_SECURITY_PENALTY_CRITICAL;
    else if (risk.severity === 'high') securityScore -= QUALITY_SECURITY_PENALTY_HIGH;
    else if (risk.severity === 'medium') securityScore -= QUALITY_SECURITY_PENALTY_MEDIUM;
    else securityScore -= QUALITY_SECURITY_PENALTY_LOW;
  });
  securityScore = Math.max(0, securityScore);

  let complexityScore = 100;
  if (complexityMetrics) {
    if (complexityMetrics.cyclomaticComplexity > QUALITY_COMPLEXITY_BAND_HIGH) {
      complexityScore -= QUALITY_COMPLEXITY_PENALTY_HIGH;
    } else if (complexityMetrics.cyclomaticComplexity > QUALITY_COMPLEXITY_BAND_MEDIUM) {
      complexityScore -= QUALITY_COMPLEXITY_PENALTY_MEDIUM;
    } else if (complexityMetrics.cyclomaticComplexity > QUALITY_COMPLEXITY_BAND_LOW) {
      complexityScore -= QUALITY_COMPLEXITY_PENALTY_LOW;
    }

    if (complexityMetrics.cognitiveComplexity > QUALITY_COGNITIVE_BAND_HIGH) {
      complexityScore -= QUALITY_COGNITIVE_PENALTY_HIGH;
    } else if (complexityMetrics.cognitiveComplexity > QUALITY_COGNITIVE_BAND_LOW) {
      complexityScore -= QUALITY_COGNITIVE_PENALTY_LOW;
    }
  } else {
    const avgComplexity =
      structure.functions.reduce((sum, fn) => sum + fn.complexity, 0) /
      (structure.functions.length || 1);
    if (avgComplexity > QUALITY_AVG_COMPLEXITY_BAND_HIGH) {
      complexityScore -= QUALITY_AVG_COMPLEXITY_PENALTY_HIGH;
    } else if (avgComplexity > QUALITY_AVG_COMPLEXITY_BAND_LOW) {
      complexityScore -= QUALITY_AVG_COMPLEXITY_PENALTY_LOW;
    }
  }
  complexityScore = Math.max(0, complexityScore);

  const maintainabilityScore =
    complexityMetrics?.maintainabilityIndex || QUALITY_DEFAULT_MAINTAINABILITY;

  let codeSmellScore = 100;
  if (antiPatterns) {
    antiPatterns.forEach((pattern) => {
      if (pattern.severity === 'high') codeSmellScore -= QUALITY_SMELL_PENALTY_HIGH;
      else if (pattern.severity === 'medium') codeSmellScore -= QUALITY_SMELL_PENALTY_MEDIUM;
      else codeSmellScore -= QUALITY_SMELL_PENALTY_LOW;
    });
  }
  codeSmellScore = Math.max(0, codeSmellScore);

  let aiScore = QUALITY_DEFAULT_AI_SCORE;
  if (typeof aiAnalysis.qualityScore === 'number') {
    aiScore = aiAnalysis.qualityScore;
  }

  score =
    securityScore * QUALITY_WEIGHT_SECURITY +
    complexityScore * QUALITY_WEIGHT_COMPLEXITY +
    maintainabilityScore * QUALITY_WEIGHT_MAINTAINABILITY +
    codeSmellScore * QUALITY_WEIGHT_CODE_SMELL;

  if (typeof aiAnalysis.qualityScore === 'number') {
    score = (score + aiScore) / 2;
  }

  return Math.round(Math.max(0, Math.min(100, score)));
}

export function detectCodePatterns(
  code: string,
  sharedAst?: t.File,
): {
  patterns: Array<{ name: string; location: number; description: string }>;
  antiPatterns: Array<{ name: string; location: number; severity: string; recommendation: string }>;
} {
  const patterns: Array<{ name: string; location: number; description: string }> = [];
  const antiPatterns: Array<{
    name: string;
    location: number;
    severity: string;
    recommendation: string;
  }> = [];

  try {
    // Reuse the caller's AST when present: identical parser options, so the
    // traversal sees the same tree a local parse would have produced.
    const ast =
      sharedAst ??
      parser.parse(code, {
        sourceType: 'module',
        plugins: BABEL_PARSE_PLUGINS,
      });

    traverse(ast, {
      VariableDeclarator(path) {
        const init = path.node.init;
        if (
          t.isCallExpression(init) &&
          t.isFunctionExpression(init.callee) &&
          init.callee.body.body.some(
            (stmt) => t.isReturnStatement(stmt) && t.isObjectExpression(stmt.argument),
          )
        ) {
          patterns.push({
            name: 'Singleton Pattern',
            location: path.node.loc?.start.line || 0,
            description: 'IIFE returning object (Singleton pattern)',
          });
        }
      },

      ClassDeclaration(path) {
        const methods = path.node.body.body.filter((m) => t.isClassMethod(m));
        const methodNames = methods.map((m) =>
          t.isClassMethod(m) && t.isIdentifier(m.key) ? m.key.name : '',
        );

        if (
          methodNames.includes('subscribe') &&
          methodNames.includes('unsubscribe') &&
          methodNames.includes('notify')
        ) {
          patterns.push({
            name: 'Observer Pattern',
            location: path.node.loc?.start.line || 0,
            description: 'Class with subscribe/unsubscribe/notify methods',
          });
        }
      },

      FunctionDeclaration(path) {
        const loc = path.node.loc;
        if (loc) {
          const lines = loc.end.line - loc.start.line;
          if (lines > 50) {
            antiPatterns.push({
              name: 'Long Function',
              location: loc.start.line,
              severity: 'medium',
              recommendation:
                `Function is ${lines} lines long. Consider breaking it into smaller ` +
                `functions (max 50 lines)`,
            });
          }
        }
      },

      IfStatement(path) {
        let depth = 0;
        let current: typeof path.parentPath | null = path.parentPath;

        while (current) {
          if (current.isIfStatement() || current.isForStatement() || current.isWhileStatement()) {
            depth++;
          }
          current = current.parentPath as typeof path.parentPath;
        }

        if (depth > 3) {
          antiPatterns.push({
            name: 'Deep Nesting',
            location: path.node.loc?.start.line || 0,
            severity: 'medium',
            recommendation:
              `Nesting depth is ${depth}. Consider extracting to separate functions or ` +
              `using early returns`,
          });
        }
      },

      NumericLiteral(path) {
        const value = path.node.value;
        const parent = path.parent;

        const commonNumbers = [0, 1, -1, 2, 10, 100, 1000];
        if (commonNumbers.includes(value)) return;

        if (t.isMemberExpression(parent) && parent.property === path.node) return;

        if (t.isAssignmentPattern(parent)) return;

        antiPatterns.push({
          name: 'Magic Number',
          location: path.node.loc?.start.line || 0,
          severity: 'low',
          recommendation: `Replace magic number ${value} with a named constant`,
        });
      },

      CatchClause(path) {
        const body = path.node.body.body;
        if (body.length === 0) {
          antiPatterns.push({
            name: 'Empty Catch Block',
            location: path.node.loc?.start.line || 0,
            severity: 'high',
            recommendation:
              'Empty catch block swallows errors. Add proper error handling or logging',
          });
        }
      },

      VariableDeclaration(path) {
        if (path.node.kind === 'var') {
          antiPatterns.push({
            name: 'Use of var',
            location: path.node.loc?.start.line || 0,
            severity: 'low',
            recommendation: 'Use let or const instead of var for better scoping',
          });
        }
      },
    });

    const duplicates = detectDuplicateCode(ast);
    duplicates.forEach((dup) => {
      antiPatterns.push({
        name: 'Duplicate Code',
        location: dup.location,
        severity: 'medium',
        recommendation:
          `Duplicate code found at lines ${dup.location} and ${dup.duplicateLocation}. ` +
          `Extract into a reusable ` +
          `function.`,
      });
    });
  } catch (error) {
    logger.warn('Code pattern detection failed', error);
  }

  return { patterns, antiPatterns };
}

export function analyzeComplexityMetrics(
  code: string,
  sharedAst?: t.File,
): {
  cyclomaticComplexity: number;
  cognitiveComplexity: number;
  maintainabilityIndex: number;
  halsteadMetrics: {
    vocabulary: number;
    length: number;
    difficulty: number;
    effort: number;
  };
} {
  let cyclomaticComplexity = 1;
  let cognitiveComplexity = 0;
  let operators = 0;
  let operands = 0;
  const uniqueOperators = new Set<string>();
  const uniqueOperands = new Set<string>();

  try {
    // Reuse the caller's AST when present: identical parser options, so the
    // traversal sees the same tree a local parse would have produced.
    const ast =
      sharedAst ??
      parser.parse(code, {
        sourceType: 'module',
        plugins: BABEL_PARSE_PLUGINS,
      });

    let nestingLevel = 0;

    traverse(ast, {
      IfStatement() {
        cyclomaticComplexity++;
      },
      SwitchCase() {
        cyclomaticComplexity++;
      },
      ForStatement() {
        cyclomaticComplexity++;
      },
      WhileStatement() {
        cyclomaticComplexity++;
      },
      DoWhileStatement() {
        cyclomaticComplexity++;
      },
      ConditionalExpression() {
        cyclomaticComplexity++;
      },
      LogicalExpression(path) {
        if (path.node.operator === '&&' || path.node.operator === '||') {
          cyclomaticComplexity++;
        }
      },
      CatchClause() {
        cyclomaticComplexity++;
      },

      'IfStatement|ForStatement|WhileStatement|DoWhileStatement': {
        enter() {
          nestingLevel++;
          cognitiveComplexity += nestingLevel;
        },
        exit() {
          nestingLevel--;
        },
      },

      BinaryExpression(path) {
        operators++;
        uniqueOperators.add(path.node.operator);
      },
      UnaryExpression(path) {
        operators++;
        uniqueOperators.add(path.node.operator);
      },
      Identifier(path) {
        operands++;
        uniqueOperands.add(path.node.name);
      },
      NumericLiteral(path) {
        operands++;
        uniqueOperands.add(String(path.node.value));
      },
      StringLiteral(path) {
        operands++;
        uniqueOperands.add(path.node.value);
      },
    });
  } catch (error) {
    logger.warn('Complexity metrics calculation failed', error);
  }

  const n1 = uniqueOperators.size;
  const n2 = uniqueOperands.size;
  const N1 = operators;
  const N2 = operands;

  const vocabulary = n1 + n2;
  const length = N1 + N2;
  const difficulty = (n1 / 2) * (N2 / (n2 || 1));
  const effort = difficulty * length;

  const volume = length * Math.log2(vocabulary || 1);
  const loc = code.split('\n').length;
  const maintainabilityIndex = Math.max(
    0,
    171 - 5.2 * Math.log(volume || 1) - 0.23 * cyclomaticComplexity - 16.2 * Math.log(loc),
  );

  return {
    cyclomaticComplexity,
    cognitiveComplexity,
    maintainabilityIndex: Math.round(maintainabilityIndex),
    halsteadMetrics: {
      vocabulary,
      length,
      difficulty: Math.round(difficulty * 100) / 100,
      effort: Math.round(effort),
    },
  };
}

export function detectDuplicateCode(ast: t.File): Array<{
  location: number;
  duplicateLocation: number;
  similarity: number;
}> {
  const duplicates: Array<{ location: number; duplicateLocation: number; similarity: number }> = [];
  const codeBlocks: Array<{
    node: t.Node;
    hash: string;
    location: number;
    normalizedCode: string;
  }> = [];

  try {
    traverse(ast, {
      FunctionDeclaration(path) {
        const hash = computeASTHash(path.node);
        const normalized = normalizeCode(path.node);
        codeBlocks.push({
          node: path.node,
          hash,
          location: path.node.loc?.start.line || 0,
          normalizedCode: normalized,
        });
      },

      FunctionExpression(path) {
        const hash = computeASTHash(path.node);
        const normalized = normalizeCode(path.node);
        codeBlocks.push({
          node: path.node,
          hash,
          location: path.node.loc?.start.line || 0,
          normalizedCode: normalized,
        });
      },

      ArrowFunctionExpression(path) {
        const hash = computeASTHash(path.node);
        const normalized = normalizeCode(path.node);
        codeBlocks.push({
          node: path.node,
          hash,
          location: path.node.loc?.start.line || 0,
          normalizedCode: normalized,
        });
      },

      ClassMethod(path) {
        const hash = computeASTHash(path.node);
        const normalized = normalizeCode(path.node);
        codeBlocks.push({
          node: path.node,
          hash,
          location: path.node.loc?.start.line || 0,
          normalizedCode: normalized,
        });
      },
    });

    for (let i = 0; i < codeBlocks.length; i++) {
      for (let j = i + 1; j < codeBlocks.length; j++) {
        const block1 = codeBlocks[i]!;
        const block2 = codeBlocks[j]!;

        if (block1.hash === block2.hash) {
          duplicates.push({
            location: block1.location,
            duplicateLocation: block2.location,
            similarity: 1.0,
          });
          continue;
        }

        // Only scores at or above DUPLICATE_SIMILARITY_THRESHOLD are reported, and a pair can only
        // reach it when its edit distance is <= (1 - threshold) of the longer string — so the DP is
        // given that budget and may abort as soon as it provably exceeds it.
        const maxLen = Math.max(block1.normalizedCode.length, block2.normalizedCode.length);
        const similarity = calculateCodeSimilarity(
          block1.normalizedCode,
          block2.normalizedCode,
          Math.floor(maxLen * (1 - DUPLICATE_SIMILARITY_THRESHOLD)),
        );

        if (similarity >= DUPLICATE_SIMILARITY_THRESHOLD) {
          duplicates.push({
            location: block1.location,
            duplicateLocation: block2.location,
            similarity,
          });
        }
      }
    }
  } catch (error) {
    logger.debug('Duplicate code detection failed', error);
  }

  return duplicates;
}

function computeASTHash(node: t.Node): string {
  const normalized = JSON.stringify(node, (key, value) => {
    if (['loc', 'start', 'end', 'range'].includes(key)) {
      return undefined;
    }
    if (key === 'comments' || key === 'leadingComments' || key === 'trailingComments') {
      return undefined;
    }
    return value;
  });

  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return hash.toString(36);
}

function normalizeCode(node: t.Node): string {
  let identifierCounter = 0;
  const identifierMap = new Map<string, string>();

  const clonedNode = t.cloneNode(node, true, false);

  traverse(t.file(t.program([clonedNode as t.Statement])), {
    Identifier(path) {
      const name = path.node.name;

      const reserved = [
        'console',
        'window',
        'document',
        'Math',
        'JSON',
        'Array',
        'Object',
        'String',
        'Number',
      ];
      if (reserved.includes(name)) return;

      if (!identifierMap.has(name)) {
        identifierMap.set(name, `VAR_${identifierCounter++}`);
      }
      path.node.name = identifierMap.get(name)!;
    },

    StringLiteral(path) {
      path.node.value = 'STRING';
    },

    NumericLiteral(path) {
      path.node.value = 0;
    },
  });

  return JSON.stringify(clonedNode);
}

/** A pair can only be reported when its edit distance is at most (1 - threshold) of the longer string. */
const DUPLICATE_SIMILARITY_THRESHOLD = 0.85;

/**
 * Levenshtein similarity in [0, 1]. Pass `maxDistance` when only scores at or above a threshold
 * matter: the DP is then banded to that budget, which is exact for every pair within budget and
 * returns 0 for pairs that provably exceed it.
 */
export function calculateCodeSimilarity(
  code1: string,
  code2: string,
  maxDistance?: number,
): number {
  const len1 = code1.length;
  const len2 = code2.length;

  if (Math.abs(len1 - len2) > Math.max(len1, len2) * 0.3) {
    return 0;
  }

  // Any edit path costs at least |i - j| at cell (i, j), so cells outside the band can only be
  // reached by paths that already exceed the budget. Without a budget every cell is in the band.
  const band = maxDistance === undefined ? len1 + len2 : maxDistance;
  if (Math.abs(len1 - len2) > band) {
    return 0;
  }
  const INF = Number.POSITIVE_INFINITY;

  // `prev` holds row i-1 and `curr` row i; Levenshtein never needs more than two rows.
  let prev = Array.from<number>({ length: len2 + 1 }).fill(INF);
  let curr = Array.from<number>({ length: len2 + 1 }).fill(INF);
  for (let j = 0; j <= Math.min(len2, band); j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= len1; i++) {
    const lo = Math.max(1, i - band);
    const hi = Math.min(len2, i + band);
    for (let j = Math.max(0, lo - 1); j <= Math.min(len2, hi + 1); j++) {
      curr[j] = INF;
    }
    curr[0] = lo === 1 ? i : INF;
    let rowMin = INF;
    for (let j = lo; j <= hi; j++) {
      const cost = code1[i - 1] === code2[j - 1] ? 0 : 1;
      const value = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr[j] = value;
      if (value < rowMin) rowMin = value;
    }
    // Row minima never decrease, so once a row exceeds the budget the final distance does too.
    if (maxDistance !== undefined && rowMin > maxDistance) {
      return 0;
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }

  const distance = prev[len2]!;
  if (!Number.isFinite(distance)) {
    return 0;
  }
  const maxLen = Math.max(len1, len2);

  return 1 - distance / maxLen;
}
