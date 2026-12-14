/**
 * Process inspection: hollowing detection limits, injection guards.
 * Prefixes: PROCESS_*
 */

import { int } from './helpers.js';

/* ================================================================== */
/*  PowerShell invocation budgets                                      */
/* ================================================================== */

/**
 * Wall-clock budget for the merged process snapshot
 * (`Get-Process` + `Get-CimInstance Win32_Process` in one invocation).
 * `exec()` has no default timeout, so a wedged WMI call would leave
 * `process_find` blocked for the rest of the session.
 *
 * @env PROCESS_SNAPSHOT_TIMEOUT_MS
 * @default 15000
 */
export const PROCESS_SNAPSHOT_TIMEOUT_MS = int('PROCESS_SNAPSHOT_TIMEOUT_MS', 15_000);

/**
 * Wall-clock budget for a single-PID `Get-Process` lookup.
 *
 * @env PROCESS_EXEC_TIMEOUT_MS
 * @default 10000
 */
export const PROCESS_EXEC_TIMEOUT_MS = int('PROCESS_EXEC_TIMEOUT_MS', 10_000);

/**
 * Server-side budget handed to `Get-CimInstance` (`-OperationTimeoutSec`) in
 * the merged process snapshot. When WMI stalls, the CIM half degrades to an
 * empty set and the snapshot still returns the `Get-Process` rows instead of
 * failing the whole enumeration.
 *
 * @env PROCESS_CIM_OPERATION_TIMEOUT_SEC
 * @default 5
 */
export const PROCESS_CIM_OPERATION_TIMEOUT_SEC = int('PROCESS_CIM_OPERATION_TIMEOUT_SEC', 5);

/**
 * Bytes-per-row cap applied to `CommandLine` inside the snapshot script.
 * The full process table is serialized into one JSON payload, so unbounded
 * command lines (Chromium renderers carry several KB of feature flags) can
 * push the payload past the exec maxBuffer and fail the whole enumeration.
 *
 * @env PROCESS_SNAPSHOT_COMMAND_LINE_MAX_CHARS
 * @default 4096
 */
export const PROCESS_SNAPSHOT_COMMAND_LINE_MAX_CHARS = int(
  'PROCESS_SNAPSHOT_COMMAND_LINE_MAX_CHARS',
  4096,
);

/**
 * Tolerance (in 100 ns FileTime ticks) when correlating `Get-Process`
 * `StartTime` with `Win32_Process` `CreationDate`. Both describe the same
 * instant but are sampled independently; measured drift on Windows 11 is
 * 0–16 ticks, while a recycled PID differs by at least milliseconds. The
 * coarser bound also absorbs the double-precision rounding above 2^53.
 *
 * @env PROCESS_IDENTITY_TICKS_TOLERANCE
 * @default 10000
 */
export const PROCESS_IDENTITY_TICKS_TOLERANCE = int('PROCESS_IDENTITY_TICKS_TOLERANCE', 10_000);

/* ================================================================== */
/*  Hollowing detection memory-dump limits                             */
/* ================================================================== */

/** Max differing sections to include in a hollowing-detection memory dump. */
export const PROCESS_HOLLOWING_MAX_DUMP_SECTIONS = int('PROCESS_HOLLOWING_MAX_DUMP_SECTIONS', 3);

/** Max bytes per section read during a hollowing-detection memory dump. */
export const PROCESS_HOLLOWING_MAX_BYTES_PER_SECTION = int(
  'PROCESS_HOLLOWING_MAX_BYTES_PER_SECTION',
  65_536,
);

/* ================================================================== */
/*  Static hollowing-scan confidence scoring weights                    */
/* ================================================================== */

/** Severity weights for the static scan's weighted indicator score. */
export const PROCESS_HOLLOWING_SEVERITY_WEIGHT_CRITICAL = int(
  'PROCESS_HOLLOWING_SEVERITY_WEIGHT_CRITICAL',
  100,
);
export const PROCESS_HOLLOWING_SEVERITY_WEIGHT_HIGH = int(
  'PROCESS_HOLLOWING_SEVERITY_WEIGHT_HIGH',
  60,
);
export const PROCESS_HOLLOWING_SEVERITY_WEIGHT_MEDIUM = int(
  'PROCESS_HOLLOWING_SEVERITY_WEIGHT_MEDIUM',
  30,
);
export const PROCESS_HOLLOWING_SEVERITY_WEIGHT_LOW = int(
  'PROCESS_HOLLOWING_SEVERITY_WEIGHT_LOW',
  10,
);

/** Weighted-score thresholds that select the reported confidence tier. */
export const PROCESS_HOLLOWING_SCORE_STRONG = int('PROCESS_HOLLOWING_SCORE_STRONG', 200);
export const PROCESS_HOLLOWING_SCORE_HIGH = int('PROCESS_HOLLOWING_SCORE_HIGH', 100);
export const PROCESS_HOLLOWING_SCORE_MEDIUM = int('PROCESS_HOLLOWING_SCORE_MEDIUM', 50);

/** Reported confidence values per tier (strong/high/medium/low). */
export const PROCESS_HOLLOWING_CONFIDENCE_STRONG = int('PROCESS_HOLLOWING_CONFIDENCE_STRONG', 95);
export const PROCESS_HOLLOWING_CONFIDENCE_HIGH = int('PROCESS_HOLLOWING_CONFIDENCE_HIGH', 80);
export const PROCESS_HOLLOWING_CONFIDENCE_MEDIUM = int('PROCESS_HOLLOWING_CONFIDENCE_MEDIUM', 50);
export const PROCESS_HOLLOWING_CONFIDENCE_LOW = int('PROCESS_HOLLOWING_CONFIDENCE_LOW', 20);
