/** Read-only browser-level GPU diagnostics backed by the CDP SystemInfo domain. */

import { ToolError } from '@errors/ToolError';
import { argBool } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext } from '../cdp';
import { asRecord, cdpError, readString, withSession } from '../cdp';
import { MAX_FEATURE_NAMES, MAX_FEATURE_NAME_LENGTH } from '../definitions.cdp-gpu';

const MAX_ARRAY_ITEMS = 128;
const MAX_OBJECT_KEYS = 64;
const MAX_STRING_LENGTH = 512;
const MAX_DEPTH = 4;
const MAX_VALUES_PER_FIELD = 2048;

function parseFeatureNames(args: ToolArgs): string[] {
  const raw = args['featureNames'];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_FEATURE_NAMES) {
    throw new ToolError(
      'VALIDATION',
      `featureNames must be an array of at most ${MAX_FEATURE_NAMES} names.`,
    );
  }
  const names = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length > MAX_FEATURE_NAME_LENGTH || !entry.trim()) {
      throw new ToolError(
        'VALIDATION',
        `Each feature name must be a nonblank string of at most ${MAX_FEATURE_NAME_LENGTH} characters.`,
      );
    }
    names.add(entry.trim());
  }
  return [...names];
}

/** Limit opaque CDP objects independently so one large field cannot hide the others. */
function boundedField(value: unknown, path: string, truncated: Set<string>): unknown {
  let remaining = MAX_VALUES_PER_FIELD;
  function copy(input: unknown, depth: number): unknown {
    if (typeof input === 'string' && input.length > MAX_STRING_LENGTH) {
      truncated.add(path);
      return input.slice(0, MAX_STRING_LENGTH);
    }
    if (input === null || typeof input !== 'object') return input;
    if (depth >= MAX_DEPTH) {
      truncated.add(path);
      return '[truncated]';
    }
    if (Array.isArray(input)) {
      const entries = [];
      for (const entry of input) {
        if (entries.length >= MAX_ARRAY_ITEMS || remaining <= 0) {
          truncated.add(path);
          break;
        }
        remaining--;
        entries.push(copy(entry, depth + 1));
      }
      return entries;
    }
    const record = asRecord(input);
    const output: Record<string, unknown> = Object.create(null);
    let count = 0;
    for (const key of Object.keys(record)) {
      if (count >= MAX_OBJECT_KEYS || remaining <= 0) {
        truncated.add(path);
        break;
      }
      if (key.length > MAX_STRING_LENGTH) {
        truncated.add(path);
        continue;
      }
      count++;
      remaining--;
      output[key] = copy(record[key], depth + 1);
    }
    return output;
  }
  return copy(value, 0);
}

function readGpu(value: unknown, unavailable: string[], truncated: Set<string>) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    unavailable.push('gpu');
    return null;
  }
  const gpu = asRecord(value);
  function field(key: string, kind: 'array' | 'object') {
    const data = gpu[key];
    const path = `gpu.${key}`;
    if (data === null || typeof data !== 'object' || Array.isArray(data) !== (kind === 'array')) {
      unavailable.push(path);
      return null;
    }
    return boundedField(data, path, truncated);
  }
  return {
    devices: field('devices', 'array'),
    auxAttributes: field('auxAttributes', 'object'),
    featureStatus: field('featureStatus', 'object'),
    driverBugWorkarounds: field('driverBugWorkarounds', 'array'),
    videoDecoding: field('videoDecoding', 'array'),
    videoEncoding: field('videoEncoding', 'array'),
  };
}

async function queryFeatureStates(
  session: DevtoolsCdpSession,
  names: string[],
  unavailable: string[],
  truncated: Set<string>,
) {
  const value = [];
  for (const featureState of names) {
    try {
      const { featureEnabled } = asRecord(
        await session.send('SystemInfo.getFeatureState', { featureState }),
      );
      if (typeof featureEnabled !== 'boolean') throw new Error('Missing boolean featureEnabled.');
      value.push({ featureState, available: true, featureEnabled });
    } catch (error) {
      const path = `featureState.${featureState}`;
      unavailable.push(path);
      const reason = boundedField(
        error instanceof Error ? error.message : String(error),
        path,
        truncated,
      );
      value.push({ featureState, available: false, reason });
    }
  }
  return { queried: true, available: value.some((entry) => entry.available), value };
}

async function queryGpuProcesses(
  session: DevtoolsCdpSession,
  unavailable: string[],
  truncated: Set<string>,
) {
  try {
    const { processInfo } = asRecord(await session.send('SystemInfo.getProcessInfo'));
    if (!Array.isArray(processInfo)) throw new Error('Missing processInfo array.');
    // Chromium lists renderers before child processes. Filter before applying the output cap.
    const processes = processInfo.filter((entry) =>
      /^gpu(?:[-_ ]?process)?$/i.test(readString(entry, 'type') ?? ''),
    );
    return {
      queried: true,
      available: true,
      value: boundedField(processes, 'processInfo', truncated),
    };
  } catch (error) {
    unavailable.push('processInfo');
    const reason = boundedField(
      error instanceof Error ? error.message : String(error),
      'processInfo',
      truncated,
    );
    return { queried: true, available: false, reason };
  }
}

export async function handleDevtoolsGpuInfo(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const names = parseFeatureNames(args);
    return withSession(
      ctx.deps,
      async (session) => {
        let info;
        try {
          info = asRecord(await session.send('SystemInfo.getInfo'));
        } catch (error) {
          throw cdpError('SystemInfo.getInfo', error);
        }
        const unavailable: string[] = [];
        const truncated = new Set<string>();
        const gpu = readGpu(info['gpu'], unavailable, truncated);
        const skipped = { queried: false, available: null };
        const featureState =
          names.length > 0 && argBool(args, 'includeFeatureState', true)
            ? await queryFeatureStates(session, names, unavailable, truncated)
            : skipped;
        const processInfo = argBool(args, 'includeProcessInfo', true)
          ? await queryGpuProcesses(session, unavailable, truncated)
          : skipped;
        return {
          source: 'CDP SystemInfo',
          scope: 'browser',
          gpu,
          featureState,
          processInfo,
          unavailable,
          truncated: [...truncated],
        };
      },
      'browser',
    );
  });
}
