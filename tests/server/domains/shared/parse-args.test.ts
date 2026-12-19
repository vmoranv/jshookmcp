import { describe, expect, it } from 'vitest';
import { ToolError } from '@errors/ToolError';
import {
  argString,
  argNumber,
  argFiniteNumber,
  argBool,
  argEnum,
  argStringRequired,
  argNumberRequired,
  argStringArray,
  argNumberArray,
  argObject,
} from '@server/domains/shared/parse-args';

describe('parse-args', () => {
  describe('argString', () => {
    it('returns the string when present and correct type', async () => {
      expect(argString({ key: 'val' }, 'key')).toBe('val');
    });
    it('returns fallback or undefined when missing or wrong type', async () => {
      expect(argString({}, 'key')).toBeUndefined();
      expect(argString({ key: 123 }, 'key')).toBeUndefined();
      expect(argString({}, 'key', 'fallback')).toBe('fallback');
      expect(argString({ key: null }, 'key', 'fallback')).toBe('fallback');
    });
  });

  describe('argNumber', () => {
    it('returns the number when present and correct type', async () => {
      expect(argNumber({ key: 42 }, 'key')).toBe(42);
    });
    it('returns fallback or undefined when missing or wrong type', async () => {
      expect(argNumber({}, 'key')).toBeUndefined();
      expect(argNumber({ key: '123' }, 'key')).toBeUndefined();
      expect(argNumber({}, 'key', 99)).toBe(99);
      expect(argNumber({ key: true }, 'key', 99)).toBe(99);
    });
  });

  describe('argFiniteNumber', () => {
    it('returns fallback (or undefined) when the key is absent', async () => {
      expect(argFiniteNumber({}, 'key')).toBeUndefined();
      expect(argFiniteNumber({}, 'key', 7)).toBe(7);
    });

    it('keeps argNumber wrong-type semantics: returns fallback and does not throw', async () => {
      for (const wrong of ['123', null, undefined, true, {}, []] as const) {
        expect(() => argFiniteNumber({ key: wrong }, 'key')).not.toThrow();
        expect(argFiniteNumber({ key: wrong }, 'key')).toBeUndefined();
        expect(argFiniteNumber({ key: wrong }, 'key', 99)).toBe(99);
      }
    });

    it.each([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
    ])('throws VALIDATION for a present non-finite number (%s)', async (_label, value) => {
      let caught: unknown;
      try {
        argFiniteNumber({ key: value }, 'key', 5);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ToolError);
      expect((caught as ToolError).code).toBe('VALIDATION');
      const message = (caught as ToolError).message;
      expect(message).toContain('key');
      expect(message).toContain(String(value));
    });

    it('passes finite numbers through unchanged', async () => {
      for (const value of [0, -1, 1.5, -0, Number.MAX_SAFE_INTEGER, Number.MIN_VALUE] as const) {
        expect(argFiniteNumber({ key: value }, 'key')).toBe(value);
      }
    });

    it('argNumber is unchanged: it still RETURNS NaN/Infinity instead of throwing', async () => {
      // Contract guard for the ~400 other argNumber call sites: making
      // argNumber strict would silently change their behaviour.
      expect(() => argNumber({ key: Number.NaN }, 'key')).not.toThrow();
      expect(argNumber({ key: Number.NaN }, 'key')).toBeNaN();
      expect(argNumber({ key: Number.POSITIVE_INFINITY }, 'key')).toBe(Number.POSITIVE_INFINITY);
      expect(argNumber({ key: Number.NEGATIVE_INFINITY }, 'key', 3)).toBe(Number.NEGATIVE_INFINITY);
    });
  });

  describe('argBool', () => {
    it('returns the boolean when present and correct type', async () => {
      expect(argBool({ key: true }, 'key')).toBe(true);
      expect(argBool({ key: false }, 'key')).toBe(false);
    });
    it('returns fallback or undefined when missing or wrong type', async () => {
      expect(argBool({}, 'key')).toBeUndefined();
      expect(argBool({ key: 'true' }, 'key')).toBeUndefined();
      expect(argBool({}, 'key', true)).toBe(true);
      expect(argBool({ key: 1 }, 'key', false)).toBe(false);
    });
  });

  describe('argEnum', () => {
    const ALLOWED = new Set(['a', 'b'] as const);
    it('returns valid enum value', async () => {
      expect(argEnum({ key: 'a' }, 'key', ALLOWED)).toBe('a');
    });
    it('returns fallback if absent', async () => {
      expect(argEnum({}, 'key', ALLOWED)).toBeUndefined();
      expect(argEnum({}, 'key', ALLOWED, 'a')).toBe('a');
    });
    it('returns fallback if wrong type', async () => {
      expect(argEnum({ key: 123 }, 'key', ALLOWED)).toBeUndefined();
      expect(argEnum({ key: 123 }, 'key', ALLOWED, 'a')).toBe('a');
    });
    it('throws if present but invalid', async () => {
      expect(() => argEnum({ key: 'c' }, 'key', ALLOWED)).toThrowError(/Invalid key: "c"/);
    });
  });

  describe('REQUIRED variants', () => {
    it('argStringRequired returns string or throws', async () => {
      expect(argStringRequired({ key: 'val' }, 'key')).toBe('val');
      expect(() => argStringRequired({}, 'key')).toThrowError(
        /Missing required string argument: "key"/,
      );
      expect(() => argStringRequired({ key: 123 }, 'key')).toThrowError(
        /Missing required string argument: "key"/,
      );
    });

    it('argNumberRequired returns number or throws', async () => {
      expect(argNumberRequired({ key: 42 }, 'key')).toBe(42);
      expect(() => argNumberRequired({}, 'key')).toThrowError(
        /Missing required number argument: "key"/,
      );
      expect(() => argNumberRequired({ key: '42' }, 'key')).toThrowError(
        /Missing required number argument: "key"/,
      );
    });
  });

  describe('Complex types', () => {
    it('argStringArray extracts string arrays, dropping non-strings', async () => {
      expect(argStringArray({ key: ['a', 'b'] }, 'key')).toEqual(['a', 'b']);
      expect(argStringArray({ key: ['a', 1, 'b'] }, 'key')).toEqual(['a', 'b']);
      expect(argStringArray({ key: 'not array' }, 'key')).toEqual([]);
      expect(argStringArray({}, 'key')).toEqual([]);
    });

    it('argNumberArray extracts finite numbers, dropping the rest', async () => {
      expect(argNumberArray({ key: [1, 2, 3] }, 'key')).toEqual([1, 2, 3]);
      expect(argNumberArray({ key: [1, 'x', 2, null] }, 'key')).toEqual([1, 2]);
      expect(argNumberArray({ key: [1, NaN, Infinity, 2] }, 'key')).toEqual([1, 2]);
      expect(argNumberArray({ key: 'not array' }, 'key')).toEqual([]);
      expect(argNumberArray({}, 'key')).toEqual([]);
    });

    it('argObject extracts plain objects', async () => {
      expect(argObject({ key: { a: 1 } }, 'key')).toEqual({ a: 1 });
      expect(argObject({ key: 'string' }, 'key')).toBeUndefined();
      expect(argObject({ key: [] }, 'key')).toBeUndefined();
      expect(argObject({ key: null }, 'key')).toBeUndefined();
      expect(argObject({}, 'key')).toBeUndefined();
    });
  });
});
