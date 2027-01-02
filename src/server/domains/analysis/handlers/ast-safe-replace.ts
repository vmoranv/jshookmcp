import * as parser from '@babel/parser';
import { BABEL_PARSE_PLUGINS } from '@utils/babel-plugins';
import traverse from '@babel/traverse';

interface ProtectedRange {
  start: number;
  end: number;
}

type SafeReplaceCallback = (match: string, ...args: any[]) => string;

const REGEX_OPENER_PREV = new Set([
  '=',
  '(',
  '[',
  ',',
  ';',
  '{',
  '!',
  '&',
  '|',
  '?',
  ':',
  '~',
  '^',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '\n',
]);

function cloneRegex(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags);
}

function mergeProtectedRanges(ranges: ProtectedRange[]): ProtectedRange[] {
  if (ranges.length === 0) {
    return [];
  }

  const merged: ProtectedRange[] = [];
  const sorted = ranges.toSorted((a, b) => a.start - b.start || a.end - b.end);
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (!last || range.start > last.end) {
      merged.push({ ...range });
      continue;
    }
    last.end = Math.max(last.end, range.end);
  }
  return merged;
}

function collectProtectedRangesWithAst(code: string): ProtectedRange[] | null {
  try {
    const ast = parser.parse(code, {
      sourceType: 'unambiguous',
      plugins: BABEL_PARSE_PLUGINS,
      errorRecovery: true,
    });
    const ranges: ProtectedRange[] = [];
    const pushRange = (start: number | null | undefined, end: number | null | undefined) => {
      if (typeof start === 'number' && typeof end === 'number' && end > start) {
        ranges.push({ start, end });
      }
    };

    const comments = Array.isArray(
      (ast as { comments?: Array<{ start?: number; end?: number }> }).comments,
    )
      ? (ast as { comments: Array<{ start?: number; end?: number }> }).comments
      : [];
    for (const comment of comments) {
      pushRange(comment.start, comment.end);
    }

    traverse(ast, {
      noScope: true,
      StringLiteral(path) {
        pushRange(path.node.start, path.node.end);
        path.skip();
      },
      TemplateElement(path) {
        pushRange(path.node.start, path.node.end);
        path.skip();
      },
      RegExpLiteral(path) {
        pushRange(path.node.start, path.node.end);
        path.skip();
      },
    });

    return mergeProtectedRanges(ranges);
  } catch {
    return null;
  }
}

function getReplaceCallbackOffset(args: unknown[]): number | null {
  const maybeOffset = args[args.length - 2];
  if (typeof maybeOffset === 'number') {
    return maybeOffset;
  }

  const fallbackOffset = args[args.length - 3];
  return typeof fallbackOffset === 'number' ? fallbackOffset : null;
}

function isRegexOpener(code: string, pos: number): boolean {
  let prevIndex = pos - 1;
  while (
    prevIndex >= 0 &&
    (code[prevIndex] === ' ' || code[prevIndex] === '\t' || code[prevIndex] === '\r')
  ) {
    prevIndex--;
  }

  if (prevIndex < 0) {
    return true;
  }

  const prev = code[prevIndex]!;
  if (REGEX_OPENER_PREV.has(prev)) {
    return true;
  }

  if (prev !== ')') {
    return false;
  }

  let depth = 1;
  let keywordIndex = prevIndex - 1;
  while (keywordIndex >= 0 && depth > 0) {
    if (code[keywordIndex] === ')') {
      depth++;
    }
    if (code[keywordIndex] === '(') {
      depth--;
    }
    keywordIndex--;
  }

  keywordIndex--;
  while (keywordIndex >= 0 && (code[keywordIndex] === ' ' || code[keywordIndex] === '\t')) {
    keywordIndex--;
  }

  let keyword = '';
  while (keywordIndex >= 0 && /[a-z]/.test(code[keywordIndex]!)) {
    keyword = code[keywordIndex]! + keyword;
    keywordIndex--;
  }

  return ['if', 'while', 'for', 'switch', 'return', 'typeof', 'void', 'in', 'of', 'case'].includes(
    keyword,
  );
}

/**
 * One-entry memo of the last protected-range computation, so several rules in
 * a pass that all see the same string share one Babel parse. Keyed by string
 * value, so a mutated output never matches a stale entry. `parsed` records
 * whether Babel produced the ranges or {@link collectProtectedRangesLexical}
 * did.
 */
let lastRangeParse: { code: string; ranges: ProtectedRange[]; parsed: boolean } | null = null;

/**
 * The single protected-range authority for a code string: Babel ranges when it
 * parses, otherwise the lexical scan. Both callers below go through here, so
 * unparseable code gets identical protected ranges in every pass.
 */
function resolveProtectedRanges(code: string): { ranges: ProtectedRange[]; parsed: boolean } {
  if (lastRangeParse?.code === code) {
    return lastRangeParse;
  }
  const astRanges = collectProtectedRangesWithAst(code);
  const entry = {
    code,
    ranges: mergeProtectedRanges(astRanges ?? collectProtectedRangesLexical(code)),
    parsed: astRanges !== null,
  };
  lastRangeParse = entry;
  return entry;
}

/**
 * Binary search over sorted, non-overlapping protected ranges. Returns true
 * when `offset` falls inside any range (`start <= offset < end`).
 */
function isOffsetInRanges(offset: number, ranges: ProtectedRange[]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const range = ranges[mid]!;
    if (offset < range.start) {
      high = mid - 1;
    } else if (offset >= range.end) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Single-pass lexical fallback used when Babel parsing fails. Records
 * string/comment/regex ranges in one O(n) scan so `isProtected` can
 * binary-search them instead of re-running an O(n) scanner per match. This is
 * the only parse-failure scanner: it uses start-inclusive, half-open ranges
 * (`start <= offset < end`), the same semantics as the Babel ranges.
 */
/** Line comment: `//` through the newline (exclusive) or EOF. */
function scanLineCommentRange(code: string, length: number, start: number): ProtectedRange {
  let index = start + 2;
  while (index < length && code[index] !== '\n') index += 1;
  return { start, end: index };
}

/** Block comment: `/*` through `*` + `/` (inclusive) or EOF. */
function scanBlockCommentRange(code: string, length: number, start: number): ProtectedRange {
  let index = start + 2;
  while (index < length && !(code[index] === '*' && code[index + 1] === '/')) index += 1;
  index = Math.min(index + 2, length);
  return { start, end: index };
}

/** String literal: quote through the matching close (respecting escapes). */
function scanStringRange(
  code: string,
  length: number,
  start: number,
  quote: string,
): ProtectedRange {
  let index = start + 1;
  while (index < length) {
    if (code[index] === '\\') {
      index += 2;
      continue;
    }
    if (code[index] === quote) {
      index += 1;
      break;
    }
    index += 1;
  }
  return { start, end: index };
}

/** Regex literal body + flags (only where a regex is syntactically valid). */
function scanRegexRange(code: string, length: number, start: number): ProtectedRange {
  let index = start + 1;
  let inClass = false;
  while (index < length) {
    const c = code[index]!;
    if (c === '\\') {
      index += 2;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      index += 1;
      continue;
    }
    if (c === '[') {
      inClass = true;
      index += 1;
      continue;
    }
    if (c === '/') {
      index += 1;
      while (index < length && /[gimsuy]/.test(code[index]!)) index += 1;
      break;
    }
    index += 1;
  }
  return { start, end: index };
}

function collectProtectedRangesLexical(code: string): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  const length = code.length;
  let index = 0;

  while (index < length) {
    const char = code[index]!;

    if (char === '/' && code[index + 1] === '/') {
      const range = scanLineCommentRange(code, length, index);
      ranges.push(range);
      index = range.end;
      continue;
    }

    if (char === '/' && code[index + 1] === '*') {
      const range = scanBlockCommentRange(code, length, index);
      ranges.push(range);
      index = range.end;
      continue;
    }

    if (char === "'" || char === '"' || char === '`') {
      const range = scanStringRange(code, length, index, char);
      ranges.push(range);
      index = range.end;
      continue;
    }

    if (char === '/' && isRegexOpener(code, index)) {
      const range = scanRegexRange(code, length, index);
      ranges.push(range);
      index = range.end;
      continue;
    }

    index += 1;
  }

  return ranges;
}

export interface ProtectedRangeResolver {
  /** The code string these ranges were computed from (for staleness checks). */
  readonly source: string;
  /** Precomputed merged protected ranges (read-only), never null. */
  getRanges(): ProtectedRange[];
  /** Whether `offset` falls inside a protected range (binary search). */
  isProtected(offset: number): boolean;
  /**
   * Whether Babel produced these ranges. False means they came from the
   * lexical scan, which selects the per-match application path.
   */
  readonly parsed?: boolean;
}

/**
 * Parse `code` once and expose its protected ranges for reuse across many
 * replacement passes. Replaces the old per-call `collectProtectedRangesWithAst`
 * full re-parse (the solve-constraints pipeline called it ~18 times/request).
 * On Babel parse failure, falls back to a single lexical scan so `isProtected`
 * stays O(log n) instead of re-running the O(n) scanner per match.
 *
 * UNIFIED BEHAVIOR: there is now exactly one parse-failure scanner
 * ({@link collectProtectedRangesLexical}), shared by the resolver and by
 * {@link replaceOutsideProtectedRanges}. The former per-match
 * `insideStringLiteralOrComment` state machine was removed: it disagreed with
 * the range scanner on 19 of 21 probed inputs (it was start-EXCLUSIVE, so the
 * opening delimiter of every string, template, regex and block comment was
 * unprotected, and it treated the newline ending a line comment as still
 * inside it). Unparseable code therefore gets identical protected ranges in
 * every pass instead of mixing two implementations.
 *
 * Application still differs by parseability, because it must: parsed code is
 * rewritten by slicing around the ranges (a match spanning a range is split and
 * dropped), while unparseable code skips a match when its START offset is
 * protected (so `name('0x1')` is still resolved even though it spans a string).
 * Both now read the same ranges from the same scanner.
 */
export function createProtectedRangeResolver(code: string): ProtectedRangeResolver {
  const { ranges, parsed } = resolveProtectedRanges(code);
  return {
    source: code,
    parsed,
    getRanges: () => ranges,
    isProtected: (offset) => isOffsetInRanges(offset, ranges),
  };
}

export function replaceOutsideProtectedRanges(
  code: string,
  pattern: RegExp,
  replacement: string | SafeReplaceCallback,
  resolver?: ProtectedRangeResolver,
): string {
  // Hoist regex clone once per call and reset lastIndex per unprotected gap
  // instead of recompiling `new RegExp(...)` on every gap.
  const re = cloneRegex(pattern);
  const applyReplacement = (input: string): string => {
    re.lastIndex = 0;
    return typeof replacement === 'string'
      ? input.replace(re, replacement)
      : input.replace(re, replacement);
  };
  // Reuse the resolver's ranges only when they were computed from this exact
  // code string; a mutated output has shifted offsets and must be re-parsed.
  // The re-parse goes through the same memoized authority, so N rules in a pass
  // that see one string share a single parse.
  const resolved =
    resolver && resolver.source === code
      ? { ranges: resolver.getRanges(), parsed: resolver.parsed !== false }
      : resolveProtectedRanges(code);
  const protectedRanges = resolved.ranges;

  if (!resolved.parsed) {
    re.lastIndex = 0;
    return code.replace(re, (...args: unknown[]) => {
      const fullMatch = typeof args[0] === 'string' ? args[0] : '';
      const offset = getReplaceCallbackOffset(args);
      if (offset !== null && isOffsetInRanges(offset, protectedRanges)) {
        return fullMatch;
      }
      return typeof replacement === 'string'
        ? replacement
        : replacement(fullMatch, ...args.slice(1));
    });
  }

  if (protectedRanges.length === 0) {
    return applyReplacement(code);
  }

  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < protectedRanges.length; i += 1) {
    const range = protectedRanges[i]!;
    if (cursor < range.start) {
      parts.push(applyReplacement(code.slice(cursor, range.start)));
    }
    parts.push(code.slice(range.start, range.end));
    cursor = range.end;
  }
  if (cursor < code.length) {
    parts.push(applyReplacement(code.slice(cursor)));
  }
  return parts.join('');
}
