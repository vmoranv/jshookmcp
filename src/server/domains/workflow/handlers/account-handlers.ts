/**
 * JS bundle search sub-handler.
 */

import {
  WORKFLOW_JS_BUNDLE_MAX_SIZE_BYTES,
  WORKFLOW_JS_BUNDLE_MAX_REDIRECTS,
  WORKFLOW_JS_BUNDLE_FETCH_TIMEOUT_MS,
} from '@src/constants';
import { argString, argBool, argNumber } from '@server/domains/shared/parse-args';
import { R, type ToolResponse } from '@server/domains/shared/ResponseBuilder';
import { requestPinnedText, type PinnedTextResponse } from '@utils/network/pinned-request';
import { awaitWithSignal } from '@utils/async';
import { MAX_PATTERN_LENGTH, hasNestedQuantifier } from '@utils/safeRegExp';
import type { WorkflowSharedState } from './shared';
import { WORKFLOW_CONSTANTS, evictBundleCache } from './shared';
import { parseWorkflowNetworkPolicy, authorizeWorkflowUrl } from './network-policy';

export class AccountHandlers {
  private state: WorkflowSharedState;

  constructor(state: WorkflowSharedState) {
    this.state = state;
  }

  async handleJsBundleSearch(args: Record<string, unknown>): Promise<ToolResponse> {
    const url = argString(args, 'url', '');
    const rawPatterns = args.patterns;
    const patterns: Array<{
      name: string;
      regex: string;
      contextBefore?: number;
      contextAfter?: number;
    }> = Array.isArray(rawPatterns)
      ? rawPatterns
      : typeof rawPatterns === 'string'
        ? (() => {
            try {
              return JSON.parse(rawPatterns);
            } catch {
              return [];
            }
          })()
        : [];
    const cacheBundle = argBool(args, 'cacheBundle', true);
    const stripNoise = argBool(args, 'stripNoise', true);
    const maxMatches = argNumber(args, 'maxMatches', 10);
    const forceRefresh = argBool(args, 'forceRefresh', false);
    const policyResult = parseWorkflowNetworkPolicy(args);

    if (!url || !patterns || patterns.length === 0) {
      return R.fail('url and patterns are required').json();
    }
    if (!policyResult.policy) return R.fail(policyResult.error).json();
    const networkPolicy = policyResult.policy;
    const signal = AbortSignal.timeout(WORKFLOW_JS_BUNDLE_FETCH_TIMEOUT_MS);

    const MAX_BUNDLE_SIZE = WORKFLOW_JS_BUNDLE_MAX_SIZE_BYTES;
    const MAX_REDIRECTS = WORKFLOW_JS_BUNDLE_MAX_REDIRECTS;

    const safeFetch = async (
      targetUrl: string,
    ): Promise<{ response: PinnedTextResponse; authorizationUrls: string[] }> => {
      const authorizationUrls: string[] = [];
      let currentUrl = targetUrl;
      for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
        const authorization = await awaitWithSignal(
          () =>
            authorizeWorkflowUrl(currentUrl, networkPolicy, {
              label: hops === 0 ? 'bundle URL' : 'redirect target',
              allowRedirectHosts: hops > 0,
            }),
          signal,
        );
        authorizationUrls.push(currentUrl);
        signal.throwIfAborted();
        if (!authorization.resolvedIp) {
          throw new Error('Bundle URL did not resolve to a validated address');
        }
        const response = await requestPinnedText(authorization.parsedUrl, {
          address: authorization.resolvedIp,
          signal,
          timeoutMs: WORKFLOW_JS_BUNDLE_FETCH_TIMEOUT_MS,
          maxBytes: MAX_BUNDLE_SIZE,
        });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.location;
          if (!location) throw new Error(`Redirect ${response.status} without Location header`);
          if (hops === MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        return { response, authorizationUrls };
      }
      throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
    };

    let bundleText: string;
    let fromCache = false;
    try {
      const cached = cacheBundle ? this.state.bundleCache.get(url) : undefined;
      if (
        cached &&
        !forceRefresh &&
        Date.now() - cached.cachedAt < WORKFLOW_CONSTANTS.BUNDLE_CACHE_TTL_MS
      ) {
        // Reauthorize the entire cached redirect path under the current policy.
        for (const [hop, authorizedUrl] of (cached.authorizationUrls ?? [url]).entries()) {
          await awaitWithSignal(
            () =>
              authorizeWorkflowUrl(authorizedUrl, networkPolicy, {
                label: hop === 0 ? 'bundle URL' : 'redirect target',
                allowRedirectHosts: hop > 0,
              }),
            signal,
          );
        }
        bundleText = cached.text;
        if (this.state.bundleCache.get(url) === cached) {
          this.state.bundleCache.delete(url);
          this.state.bundleCache.set(url, cached);
        }
        fromCache = true;
      } else {
        const { response, authorizationUrls } = await safeFetch(url);
        if (response.status < 200 || response.status >= 300) {
          return R.fail(`Fetch failed: ${response.status} ${response.statusText}`)
            .merge({ url })
            .json();
        }
        bundleText = response.text;
        if (cacheBundle) {
          // Another request may have refreshed or evicted this URL while fetching.
          const previous = this.state.bundleCache.get(url);
          if (previous) {
            this.state.bundleCacheBytes -= Buffer.byteLength(previous.text, 'utf8');
            this.state.bundleCache.delete(url);
          }
          this.state.bundleCache.set(url, {
            text: bundleText,
            cachedAt: Date.now(),
            authorizationUrls,
          });
          this.state.bundleCacheBytes += Buffer.byteLength(bundleText, 'utf8');
          evictBundleCache(this.state);
        }
      }
    } catch (fetchError) {
      return R.fail(fetchError).merge({ url }).json();
    }

    const results = runBundlePatternSearch(bundleText, patterns, { stripNoise, maxMatches });

    return R.ok()
      .merge({
        bundleUrl: url,
        bundleSize: Buffer.byteLength(bundleText, 'utf8'),
        cached: fromCache,
        patternsSearched: patterns.length,
        results,
      })
      .json();
  }
}

interface BundlePattern {
  name: string;
  regex: string;
  contextBefore?: number;
  contextAfter?: number;
}

/** Run every pattern against the bundle text with context windows and
 * optional minified-noise filtering. */
function runBundlePatternSearch(
  bundleText: string,
  patterns: BundlePattern[],
  opts: { stripNoise: boolean; maxMatches: number },
): Record<string, Array<{ match: string; index: number; context: string }>> {
  const results: Record<string, Array<{ match: string; index: number; context: string }>> = {};
  for (const pattern of patterns) {
    results[pattern.name] = searchOneBundlePattern(bundleText, pattern, opts);
  }
  return results;
}

function searchOneBundlePattern(
  bundleText: string,
  pattern: BundlePattern,
  opts: { stripNoise: boolean; maxMatches: number },
): Array<{ match: string; index: number; context: string }> {
  const contextBefore = pattern.contextBefore ?? 80;
  const contextAfter = pattern.contextAfter ?? 80;
  // ReDoS guard: `re.exec()` runs over a bundle of up to
  // WORKFLOW_JS_BUNDLE_MAX_SIZE_BYTES (20 MiB), so a nested-quantifier pattern
  // would stall the tool call. `compileSafeRegex` cannot be used here because it
  // strips the `g` flag this exec() loop depends on for lastIndex advancement,
  // so the shared `hasNestedQuantifier` from `@utils/safeRegExp` is used directly.
  if (pattern.regex.length > MAX_PATTERN_LENGTH) {
    return [
      {
        match: '',
        index: -1,
        context: `Invalid regex: length ${pattern.regex.length} exceeds maximum of ${MAX_PATTERN_LENGTH}`,
      },
    ];
  }
  if (hasNestedQuantifier(pattern.regex)) {
    return [
      {
        match: '',
        index: -1,
        context: 'Invalid regex: nested quantifiers are not allowed (ReDoS risk)',
      },
    ];
  }
  let re: RegExp;
  try {
    re = new RegExp(pattern.regex, 'g');
  } catch (e) {
    return [
      {
        match: '',
        index: -1,
        context: `Invalid regex: ${e instanceof Error ? e.message : String(e)}`,
      },
    ];
  }

  const matches: Array<{ match: string; index: number; context: string }> = [];
  let m: RegExpExecArray | null;
  // A global regexp can produce an empty match without advancing lastIndex.
  // Bound scans to the number of UTF-16 positions and advance empty matches
  // explicitly, including when noise filtering discards the match.
  for (let attempts = 0; attempts <= bundleText.length; attempts += 1) {
    m = re.exec(bundleText);
    if (m === null) break;

    const s = Math.max(0, m.index - contextBefore);
    const e = Math.min(bundleText.length, m.index + m[0].length + contextAfter);
    const ctx = bundleText.slice(s, e);
    if (!opts.stripNoise || !isMinifiedNoise(ctx)) {
      matches.push({ match: m[0], index: m.index, context: ctx });
      if (matches.length >= opts.maxMatches) break;
    }

    if (m[0].length === 0) {
      if (m.index >= bundleText.length) break;
      re.lastIndex = Math.max(re.lastIndex, m.index + 1);
    }
  }
  return matches;
}

/** Heuristic minified-noise filter: media-codec coordinate dumps, data: URIs,
 * and long base64-dominant spans. */
function isMinifiedNoise(ctx: string): boolean {
  if (/[Mm]\d{1,6}(?:\.\d+)?[, ]\d{1,6}(?:\.\d+)?[CLHVSQTAZclhvsqtaz]/.test(ctx)) return true;
  if (/data:[a-z+-]+\/[a-z+-]+;base64,/i.test(ctx)) return true;
  return ctx.replace(/[^A-Za-z0-9+/=]/g, '').length > ctx.length * 0.85 && ctx.length > 200;
}
