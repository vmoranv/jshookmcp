/**
 * Classifier helpers for the dart-inspector module.
 *
 * Provides:
 *   - {@link DEFAULT_RULES}: the Dart-aware baseline ruleset
 *   - {@link classifyOne}: first-match classification for a single string
 *   - {@link compileRuleInput}: safe regex compilation with ReDoS rejection
 *   - {@link mergeRules}: combine defaults + custom rules per RuleMode
 *   - {@link categorize}: bulk categorize a list of {@link ExtractedString}s
 *
 * @see openspec/changes/add-dart-strings-extract/design.md §3.3
 */

import {
  DART_ALLOWED_REGEX_FLAGS,
  DART_MAX_REGEX_PATTERN_LENGTH,
  DART_REGEX_TIMEOUT_MS,
} from '@src/constants';
import { ToolError } from '@errors/ToolError';
import { hasNestedQuantifier } from '@utils/safeRegExp';
import type {
  CategoryKey,
  CategoryRule,
  CategoryRuleInput,
  ExtractedString,
  ExtractedStrings,
  RuleMode,
} from './types';

/**
 * Built-in classification rules. Order matters: the first matching rule wins.
 *
 * Tuning notes:
 *  - `paths` rule excludes static image extensions to avoid noise from asset paths.
 *  - Dart-specific identifier rules run before generic class names so
 *    private and qualified symbols keep their stronger signal.
 *  - `cryptoKeywords` is intentionally last among ALL_CAPS-friendly rules so
 *    "AES"/"RSA" land there rather than unclassified.
 */
export const DEFAULT_RULES: readonly CategoryRule[] = Object.freeze([
  { category: 'urls', pattern: /^https?:\/\/[^\s"'<>]+$/i },
  {
    category: 'paths',
    pattern: /^\/[a-z0-9_\-./]{2,}$/i,
    exclude: /\.(png|jpg|jpeg|gif|svg|webp)$/i,
  },
  { category: 'packageRefs', pattern: /^package:[a-z_][a-z0-9_]*\/[a-z0-9_./]+\.dart$/i },
  {
    category: 'dartQualifiedNames',
    pattern: /^(?:[A-Za-z_][A-Za-z0-9_]*\.)+[A-Za-z_][A-Za-z0-9_]*$/,
  },
  { category: 'dartPrivateIdentifiers', pattern: /^_[A-Za-z][A-Za-z0-9_]{2,}$/ },
  { category: 'dartObfuscatedNames', pattern: /^[A-Za-z_$][A-Za-z0-9_$]?$/, confidence: 0.35 },
  {
    category: 'cryptoKeywords',
    pattern: /^(AES|RSA|DES|HMAC|SHA\d+|MD5|encrypt(ion)?|decrypt|cipher|key)$/i,
  },
  { category: 'classNames', pattern: /^_?[A-Z][a-zA-Z0-9]{2,}$/, exclude: /^[A-Z0-9_]+$/ },
]);

/**
 * Heuristic detector for catastrophic backtracking shapes
 * (e.g. `(a+)+`, `(a*)+b`). Not exhaustive — pairs with the runtime
 * DART_REGEX_TIMEOUT_MS guard in StringsExtractor.
 *
 * Shared `hasNestedQuantifier` from `@utils/safeRegExp` for nested quantifiers
 * (the flat `[^()]*` heuristic it replaced could not see inside nested groups
 * or character classes) plus the one local check it does not perform:
 * ambiguous alternation followed by a quantifier, `(a|b)+c+`. The shared
 * `compileSafeRegex` is not used here: this module keeps its own flag
 * allow-list and ToolError classification.
 */
const REDOS_ALTERNATION_HEURISTIC = /\([^()]*\|[^()]*\)[+*][^()]*[+*]/;

/**
 * Category names that would collide with object prototype members or with the
 * reserved `raw` bucket when result objects are assembled.
 */
const RESERVED_CATEGORY_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'raw',
]);

function ensureValidationError(message: string, details?: Record<string, unknown>): ToolError {
  return new ToolError('VALIDATION', message, { details });
}

/**
 * Compile a serialized rule input to a runtime {@link CategoryRule}.
 *
 * Throws {@link ToolError} with code `VALIDATION` for any of:
 *  - empty `category`
 *  - empty `pattern`
 *  - `pattern.length > DART_MAX_REGEX_PATTERN_LENGTH`
 *  - flags outside `DART_ALLOWED_REGEX_FLAGS`
 *  - pattern matching a known catastrophic-backtracking heuristic
 *  - invalid regex syntax
 *
 * The same checks apply to `exclude` / `excludeFlags` when provided.
 */
export function compileRuleInput(input: CategoryRuleInput): CategoryRule {
  if (!input.category || input.category.length === 0) {
    throw ensureValidationError('customRule.category must be a non-empty string');
  }
  if (RESERVED_CATEGORY_KEYS.has(input.category)) {
    throw ensureValidationError(
      `customRule.category "${input.category}" is reserved and cannot be used`,
      { category: input.category },
    );
  }
  if (!input.pattern || input.pattern.length === 0) {
    throw ensureValidationError('customRule.pattern must be a non-empty string', {
      category: input.category,
    });
  }
  if (input.pattern.length > DART_MAX_REGEX_PATTERN_LENGTH) {
    throw ensureValidationError(
      `customRule.pattern length ${input.pattern.length} exceeds DART_MAX_REGEX_PATTERN_LENGTH (${DART_MAX_REGEX_PATTERN_LENGTH})`,
      { category: input.category },
    );
  }
  assertSafePattern(input.pattern, input.category);
  assertFlagsAllowed(input.flags ?? '', input.category);
  const pattern = compileSafeRegex(input.pattern, input.flags ?? '', input.category);

  let exclude: RegExp | undefined;
  if (input.exclude) {
    if (input.exclude.length > DART_MAX_REGEX_PATTERN_LENGTH) {
      throw ensureValidationError(
        `customRule.exclude length exceeds DART_MAX_REGEX_PATTERN_LENGTH (${DART_MAX_REGEX_PATTERN_LENGTH})`,
        { category: input.category },
      );
    }
    assertSafePattern(input.exclude, input.category);
    assertFlagsAllowed(input.excludeFlags ?? '', input.category);
    exclude = compileSafeRegex(input.exclude, input.excludeFlags ?? '', input.category);
  }

  const rule: CategoryRule = { category: input.category, pattern, exclude };

  if (input.confidence !== undefined) {
    if (
      typeof input.confidence !== 'number' ||
      !Number.isFinite(input.confidence) ||
      input.confidence < 0 ||
      input.confidence > 1
    ) {
      throw ensureValidationError('customRule.confidence must be a number in [0, 1]', {
        category: input.category,
        confidence: input.confidence,
      });
    }
    rule.confidence = input.confidence;
  }

  if (input.enableWhenFileNameMatches) {
    if (input.enableWhenFileNameMatches.length > DART_MAX_REGEX_PATTERN_LENGTH) {
      throw ensureValidationError(
        `customRule.enableWhenFileNameMatches length exceeds DART_MAX_REGEX_PATTERN_LENGTH (${DART_MAX_REGEX_PATTERN_LENGTH})`,
        { category: input.category },
      );
    }
    assertSafePattern(input.enableWhenFileNameMatches, input.category);
    assertFlagsAllowed(input.enableWhenFileNameFlags ?? '', input.category);
    rule.enableWhen = {
      fileNameMatches: compileSafeRegex(
        input.enableWhenFileNameMatches,
        input.enableWhenFileNameFlags ?? '',
        input.category,
      ),
    };
  }

  return rule;
}

function assertSafePattern(source: string, category: CategoryKey): void {
  const rejected = hasNestedQuantifier(source) || REDOS_ALTERNATION_HEURISTIC.test(source);
  if (rejected) {
    throw ensureValidationError(
      `customRule pattern rejected as potentially catastrophic (ReDoS heuristic match)`,
      { category, pattern: source },
    );
  }
}

function assertFlagsAllowed(flags: string, category: CategoryKey): void {
  const allowed = new Set(DART_ALLOWED_REGEX_FLAGS.split(''));
  for (const ch of flags) {
    if (!allowed.has(ch)) {
      throw ensureValidationError(
        `customRule flag "${ch}" not in DART_ALLOWED_REGEX_FLAGS (${DART_ALLOWED_REGEX_FLAGS})`,
        { category, flags },
      );
    }
  }
}

function compileSafeRegex(source: string, flags: string, category: CategoryKey): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (cause) {
    throw new ToolError(
      'VALIDATION',
      `customRule regex failed to compile: ${(cause as Error).message}`,
      {
        details: { category, pattern: source, flags },
        cause: cause as Error,
      },
    );
  }
}

/** Return the first matching rule (or undefined) — used to attach confidence to the hit.
 *
 * Wraps every `.test()` call with a `performance.now()` measurement. When a
 * single test exceeds `timeoutMs` (default {@link DART_REGEX_TIMEOUT_MS}) a
 * `ToolError` with code `TIMEOUT` is thrown, aborting the entire extract.
 * This is the "post-hoc" runtime ReDoS guard described in the design doc
 * (red line 2): JavaScript regex execution cannot be preempted, so we cannot
 * interrupt the slow match in flight — but we can refuse to keep running
 * after we have seen one.
 *
 * When `fileName` is provided, rules with a `enableWhen.fileNameMatches`
 * predicate are skipped unless that predicate matches the file's basename.
 */
export function classifyOneRule(
  value: string,
  rules: readonly CategoryRule[],
  timeoutMs: number = DART_REGEX_TIMEOUT_MS,
  fileName?: string,
): CategoryRule | undefined {
  for (const rule of rules) {
    const fileNamePredicate = rule.enableWhen?.fileNameMatches;
    if (fileNamePredicate) {
      // An unknown filename cannot satisfy a filename gate; skip the rule.
      // The predicate itself goes through the timed guard so user-supplied
      // regexes cannot bypass DART_REGEX_TIMEOUT_MS via this path.
      if (fileName === undefined) continue;
      if (!timedTest(fileNamePredicate, fileName, timeoutMs, rule.category)) continue;
    }
    if (rule.exclude && timedTest(rule.exclude, value, timeoutMs, rule.category)) continue;
    if (timedTest(rule.pattern, value, timeoutMs, rule.category)) return rule;
  }
  return undefined;
}

/** Backwards-compatible wrapper — returns only the category key. */
export function classifyOne(
  value: string,
  rules: readonly CategoryRule[],
  timeoutMs: number = DART_REGEX_TIMEOUT_MS,
  fileName?: string,
): CategoryKey | undefined {
  return classifyOneRule(value, rules, timeoutMs, fileName)?.category;
}

function timedTest(re: RegExp, value: string, timeoutMs: number, category: CategoryKey): boolean {
  const start = performance.now();
  const result = re.test(value);
  const elapsed = performance.now() - start;
  if (elapsed > timeoutMs) {
    throw new ToolError(
      'TIMEOUT',
      `Regex match exceeded DART_REGEX_TIMEOUT_MS (${timeoutMs} ms): ${elapsed.toFixed(2)} ms`,
      {
        details: {
          category,
          pattern: re.source,
          flags: re.flags,
          elapsedMs: elapsed,
          timeoutMs,
        },
      },
    );
  }
  return result;
}

/** Combine defaults and custom rules per the requested {@link RuleMode}. */
export function mergeRules(
  defaults: readonly CategoryRule[],
  custom: readonly CategoryRule[] | undefined,
  mode: RuleMode,
): readonly CategoryRule[] {
  if (mode === 'replace') {
    return Object.freeze([...(custom ?? [])]);
  }
  if (!custom || custom.length === 0) {
    return Object.freeze([...defaults]);
  }
  if (mode === 'prepend') {
    return Object.freeze([...custom, ...defaults]);
  }
  // append (default)
  return Object.freeze([...defaults, ...custom]);
}

function sortAscByValue(a: ExtractedString, b: ExtractedString): number {
  return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
}

/**
 * Filter rules whose `enableWhen.fileNameMatches` gate matches the constant
 * `fileName` once per batch instead of re-evaluating the filename regex on
 * every extracted string.
 *
 * @param rules - Full ordered list of category rules.
 * @param timeoutMs - Per-regex execution timeout in milliseconds.
 * @param fileName - Optional snapshot basename used to evaluate filename gates.
 * @returns Subset of rules active for the given `fileName`.
 */
function filterRulesForFileName(
  rules: readonly CategoryRule[],
  timeoutMs: number,
  fileName?: string,
): readonly CategoryRule[] {
  const active: CategoryRule[] = [];
  for (const rule of rules) {
    const fileNamePredicate = rule.enableWhen?.fileNameMatches;
    if (fileNamePredicate) {
      if (fileName === undefined) continue;
      if (!timedTest(fileNamePredicate, fileName, timeoutMs, rule.category)) continue;
    }
    active.push(rule);
  }
  return active;
}

/**
 * Classify a single string against rules whose filename gates have already
 * been evaluated for the current snapshot.
 *
 * @param value - Extracted string candidate.
 * @param activeRules - Rules already filtered for the current filename.
 * @param timeoutMs - Per-regex execution timeout in milliseconds.
 * @returns First matching rule, or `undefined` if none match.
 */
function classifyOneActiveRule(
  value: string,
  activeRules: readonly CategoryRule[],
  timeoutMs: number,
): CategoryRule | undefined {
  for (const rule of activeRules) {
    if (rule.exclude && timedTest(rule.exclude, value, timeoutMs, rule.category)) continue;
    if (timedTest(rule.pattern, value, timeoutMs, rule.category)) return rule;
  }
  return undefined;
}

/**
 * Categorize a list of {@link ExtractedString}s into an {@link ExtractedStrings} result.
 *
 * Each input is classified by {@link classifyOne}. Hits populate the
 * corresponding category bucket; misses go to `raw` when `includeRaw=true`.
 * Within each bucket strings are sorted alphabetically by `value` so output
 * is deterministic across runs.
 *
 * The result is seeded with every category appearing in `rules` (as empty
 * arrays). Categories not referenced by any rule never appear in the output
 * — this means `ruleMode: 'replace'` cleanly removes the default keys.
 *
 * @param strings - Extracted strings to categorize.
 * @param rules - Ordered classification rules.
 * @param includeRaw - Whether unmatched strings should be returned under `raw`.
 * @param timeoutMs - Per-regex execution timeout in milliseconds.
 * @param fileName - Optional snapshot basename for `enableWhen.fileNameMatches` rules.
 * @returns Categorized string buckets keyed by category name.
 */
export function categorize(
  strings: readonly ExtractedString[],
  rules: readonly CategoryRule[],
  includeRaw: boolean,
  timeoutMs: number = DART_REGEX_TIMEOUT_MS,
  fileName?: string,
): ExtractedStrings {
  const buckets = new Map<CategoryKey, ExtractedString[]>();
  // Seed buckets for every category referenced by the rule chain so they
  // appear as empty arrays in the output instead of being missing keys.
  for (const rule of rules) {
    if (!buckets.has(rule.category)) buckets.set(rule.category, []);
  }
  const rawBucket: ExtractedString[] = [];

  if (strings.length > 0) {
    const activeRules = filterRulesForFileName(rules, timeoutMs, fileName);
    for (const item of strings) {
      const rule = classifyOneActiveRule(item.value, activeRules, timeoutMs);
      if (rule === undefined) {
        if (includeRaw) rawBucket.push(item);
        continue;
      }
      // Propagate the rule's confidence onto the hit (only when set, to keep
      // the output schema slim for the default-confidence-of-1 case).
      const tagged: ExtractedString =
        rule.confidence === undefined ? item : { ...item, confidence: rule.confidence };
      const bucket = buckets.get(rule.category);
      if (bucket) bucket.push(tagged);
      else buckets.set(rule.category, [tagged]);
    }
  }

  // Null-prototype object: user-controlled category keys can never mutate the
  // result's prototype (e.g. a `__proto__` bucket) in addition to the
  // reserved-key rejection in compileRuleInput.
  const result = Object.create(null) as ExtractedStrings;
  for (const [key, items] of buckets) {
    result[key] = items.toSorted(sortAscByValue);
  }
  if (includeRaw) result.raw = rawBucket.toSorted(sortAscByValue);
  return result;
}
