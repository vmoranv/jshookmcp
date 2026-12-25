import { readEnvInteger, readEnvString } from './environment';

export interface BinaryMagicHint {
  label: string;
  prefix: Uint8Array;
  description?: string;
}

export interface BinaryMagicHintInput {
  label: string;
  prefixHex?: string;
  prefixAscii?: string;
  description?: string;
}

/** Configuration governing built-in binary magic headers and prefix limits. */
export interface BinaryMagicConfig {
  hintPrefixMaxBytes: number;
  dexMagicAscii: string;
  compactDexMagicAscii: string;
}

/** Default RFC/format-specification binary magic header settings. */
export const DEFAULT_BINARY_MAGIC_CONFIG: Readonly<BinaryMagicConfig> = {
  hintPrefixMaxBytes: 64,
  dexMagicAscii: 'dex\n',
  compactDexMagicAscii: 'cdex',
};

/**
 * Resolve binary magic configuration from process environment variables with
 * safe specification defaults (leaf helper with zero `@utils/*` imports).
 *
 * @param overrides Optional caller-supplied overrides for specific fields.
 * @returns Effective binary magic configuration.
 */
export function resolveBinaryMagicConfig(
  overrides?: Partial<BinaryMagicConfig>,
): BinaryMagicConfig {
  const hintPrefixMaxBytes =
    overrides?.hintPrefixMaxBytes ??
    readEnvInteger(
      'BINARY_MAGIC_HINT_PREFIX_MAX_BYTES',
      DEFAULT_BINARY_MAGIC_CONFIG.hintPrefixMaxBytes,
      { min: 1 },
    );
  const dexMagicAscii =
    overrides?.dexMagicAscii ??
    readEnvString('DEX_MAGIC_ASCII', DEFAULT_BINARY_MAGIC_CONFIG.dexMagicAscii, { trim: false });
  const compactDexMagicAscii =
    overrides?.compactDexMagicAscii ??
    readEnvString('CDEX_MAGIC_ASCII', DEFAULT_BINARY_MAGIC_CONFIG.compactDexMagicAscii, {
      trim: false,
    });
  return { hintPrefixMaxBytes, dexMagicAscii, compactDexMagicAscii };
}

/**
 * Build the canonical binary magic hint table from an explicit or env-resolved
 * configuration.
 *
 * @param overrides Optional binary magic configuration overrides.
 * @returns Readonly array of built-in binary magic hints.
 */
export function createBinaryMagicHints(
  overrides?: Partial<BinaryMagicConfig>,
): readonly BinaryMagicHint[] {
  const config = resolveBinaryMagicConfig(overrides);
  const maxBytes = config.hintPrefixMaxBytes;
  return [
    {
      label: 'dex',
      prefix: asciiPrefix(config.dexMagicAscii, maxBytes),
      description: 'Dalvik executable header',
    },
    {
      label: 'cdex',
      prefix: asciiPrefix(config.compactDexMagicAscii, maxBytes),
      description: 'Compact DEX header',
    },
    {
      label: 'elf',
      prefix: bytesPrefix([0x7f, 0x45, 0x4c, 0x46], maxBytes),
      description: 'ELF object header',
    },
    {
      label: 'gzip',
      prefix: bytesPrefix([0x1f, 0x8b], maxBytes),
      description: 'Gzip stream header',
    },
    {
      label: 'zip',
      prefix: bytesPrefix([0x50, 0x4b], maxBytes),
      description: 'ZIP container header',
    },
  ] as const;
}

export const BINARY_MAGIC_HINTS: readonly BinaryMagicHint[] = createBinaryMagicHints();

/**
 * Combine default binary magic hints with optional caller-provided custom hints.
 *
 * @param customHints Optional user-defined magic hint inputs.
 * @param configOverrides Optional configuration overrides (e.g. `hintPrefixMaxBytes`).
 * @returns Effective readonly array of binary magic hints.
 */
export function resolveBinaryMagicHints(
  customHints: readonly BinaryMagicHintInput[] = [],
  configOverrides?: Partial<BinaryMagicConfig>,
): readonly BinaryMagicHint[] {
  const baseHints = configOverrides ? createBinaryMagicHints(configOverrides) : BINARY_MAGIC_HINTS;
  if (customHints.length === 0) return baseHints;
  const maxBytes = resolveBinaryMagicConfig(configOverrides).hintPrefixMaxBytes;
  return [...baseHints, ...customHints.map((input) => parseBinaryMagicHint(input, maxBytes))];
}

/**
 * Match a binary buffer against a list of magic prefix hints.
 *
 * @param buffer Raw byte buffer to inspect.
 * @param hints Magic prefix hints to test (defaults to `BINARY_MAGIC_HINTS`).
 * @returns Deduplicated array of matching hint labels.
 */
export function matchBinaryMagicHints(
  buffer: Uint8Array,
  hints: readonly BinaryMagicHint[] = BINARY_MAGIC_HINTS,
): string[] {
  const labels: string[] = [];
  for (const hint of hints) {
    if (hint.prefix.length === 0 || hint.prefix.length > buffer.length) continue;
    if (hasPrefix(buffer, hint.prefix)) labels.push(hint.label);
  }
  return [...new Set(labels)];
}

function parseBinaryMagicHint(input: BinaryMagicHintInput, maxBytes: number): BinaryMagicHint {
  if (!input || typeof input !== 'object') {
    throw new Error('customMagicHints entries must be objects');
  }
  const label = input.label.trim();
  if (!label) throw new Error('customMagicHints label must be a non-empty string');
  const prefix =
    typeof input.prefixHex === 'string' && input.prefixHex.trim().length > 0
      ? hexPrefix(input.prefixHex, maxBytes)
      : typeof input.prefixAscii === 'string'
        ? asciiPrefix(input.prefixAscii, maxBytes)
        : new Uint8Array(0);
  if (prefix.length === 0) {
    throw new Error('customMagicHints entries require prefixHex or prefixAscii');
  }
  return {
    label,
    prefix,
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
  };
}

function asciiPrefix(value: string, maxBytes: number): Uint8Array {
  return boundedPrefix(Buffer.from(value, 'ascii'), maxBytes);
}

function bytesPrefix(value: readonly number[], maxBytes: number): Uint8Array {
  return boundedPrefix(Uint8Array.from(value), maxBytes);
}

function hexPrefix(value: string, maxBytes: number): Uint8Array {
  const normalized = value.replace(/\s+/g, '');
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(normalized)) {
    throw new Error('customMagicHints prefixHex must contain an even number of hex bytes');
  }
  return boundedPrefix(Buffer.from(normalized, 'hex'), maxBytes);
}

function boundedPrefix(prefix: Uint8Array, maxBytes: number): Uint8Array {
  if (prefix.length > maxBytes) {
    throw new Error(`Binary magic prefix is too long: ${prefix.length} bytes > ${maxBytes} bytes`);
  }
  return prefix;
}

function hasPrefix(buffer: Uint8Array, prefix: Uint8Array): boolean {
  for (let index = 0; index < prefix.length; index++) {
    if (buffer[index] !== prefix[index]) return false;
  }
  return true;
}
