import { describe, expect, it } from 'vitest';
import * as parser from '@babel/parser';
import { calculateCodeSimilarity, detectDuplicateCode } from '@modules/analyzer/QualityAnalyzer';

describe('QualityAnalyzer duplicate detection across expression functions and class methods', () => {
  it('detects duplicate arrow functions with different parameter names and literals', () => {
    const code = `
      const firstArrow = (alpha) => {
        const offset = alpha + 10;
        return offset * 2;
      };
      const secondArrow = (beta) => {
        const shifted = beta + 99;
        return shifted * 5;
      };
    `;
    const ast = parser.parse(code, { sourceType: 'module' });
    const duplicates = detectDuplicateCode(ast);

    expect(duplicates.length).toBeGreaterThanOrEqual(1);
    expect(duplicates.at(0)?.similarity).toBe(1);
  });

  it('detects duplicate function expressions and class methods without crashing t.program', () => {
    const code = `
      const handlerOne = function (req, res) {
        const payload = JSON.stringify(req);
        return res.send(payload);
      };
      const handlerTwo = function (input, output) {
        const text = JSON.stringify(input);
        return output.send(text);
      };
      class ServiceA {
        compute(item) {
          const base = Math.max(item, 1);
          return base + 2;
        }
      }
      class ServiceB {
        evaluate(entry) {
          const floor = Math.max(entry, 8);
          return floor + 9;
        }
      }
    `;
    const ast = parser.parse(code, { sourceType: 'module' });
    const duplicates = detectDuplicateCode(ast);

    expect(duplicates.length).toBeGreaterThanOrEqual(2);
    expect(duplicates.every((pair) => pair.similarity >= 0.85)).toBe(true);
  });

  it('returns 1 for two empty strings in calculateCodeSimilarity instead of NaN', () => {
    expect(calculateCodeSimilarity('', '')).toBe(1);
    expect(calculateCodeSimilarity('', 'non-empty')).toBe(0);
    expect(calculateCodeSimilarity('non-empty', '')).toBe(0);
  });
});
