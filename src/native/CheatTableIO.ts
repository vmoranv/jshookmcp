/**
 * Cheat Table (.CT) Import/Export
 *
 * CE's .CT files are XML-based. This module provides basic import/export for
 * address-only cheat tables (no Auto Assembler scripts).
 *
 * @module CheatTableIO
 */

// ── Types ──

export interface CheatEntry {
  /** User-visible description (e.g. "Health", "Player Base") */
  description: string;
  /** Hex address (e.g. "0x7FF612340000") or module+offset (e.g. "game.exe"+00123456) */
  address: string;
  /** CE VariableType string (e.g. "4 Bytes", "Float", "8 Bytes") */
  variableType: string;
  /** If module-relative, the module name */
  moduleName?: string;
  /** If module-relative, the offset from module base (hex string) */
  offset?: string;
}

// ── Value type mapping (jshookmcp → CE VariableType) ──

const VALUE_TYPE_TO_CE: Record<string, string> = {
  byte: 'Byte',
  int8: 'Byte',
  int16: '2 Bytes',
  uint16: '2 Bytes',
  int32: '4 Bytes',
  uint32: '4 Bytes',
  int64: '8 Bytes',
  uint64: '8 Bytes',
  float: 'Float',
  double: 'Double',
  pointer: '8 Bytes',
  string: 'String',
  hex: 'Array of Bytes',
};

const CE_TO_VALUE_TYPE: Record<string, string> = {
  Byte: 'byte',
  '2 Bytes': 'int16',
  '4 Bytes': 'int32',
  '8 Bytes': 'int64',
  Float: 'float',
  Double: 'double',
  String: 'string',
  'Array of Bytes': 'hex',
  Binary: 'hex',
};

/**
 * Map a jshookmcp ScanValueType to a CE VariableType string.
 */
export function mapValueTypeToCE(valueType: string): string {
  return VALUE_TYPE_TO_CE[valueType] ?? '4 Bytes';
}

/**
 * Map a CE VariableType string back to a jshookmcp value type.
 */
export function mapCEToValueType(ceType: string): string {
  return CE_TO_VALUE_TYPE[ceType] ?? 'int32';
}

// ── Export ──

const XML_LT = String.fromCharCode(0x3c);
const XML_GT = String.fromCharCode(0x3e);
const CHEAT_ENTRY_OPEN_TAG = `${XML_LT}cheatentry`;
const CHEAT_ENTRY_CLOSE_TAG = `${XML_LT}/cheatentry${XML_GT}`;
const CHEAT_ENTRIES_OPEN_TAG = `${XML_LT}cheatentries`;
const CHEAT_ENTRIES_CLOSE_TAG = `${XML_LT}/cheatentries${XML_GT}`;
const MAX_CHEAT_TABLE_NESTING_DEPTH = 64;
const UNSUPPORTED_CHILD_TAGS = ['luascript', 'hotkeys', 'disableassemblerscript'] as const;
const MODULE_OFFSET_RE = /"([^"]+)"\s*\+\s*([0-9A-Fa-f]+)/;
const BARE_HEX_ADDRESS_RE = /^[0-9A-Fa-f]+$/;
const GROUP_HEADER_ENABLED = '1';

/**
 * Generate a .CT XML string from an array of entries.
 *
 * @param entries - Cheat entries to serialize.
 * @param version - Cheat Engine table format version.
 * @returns Serialized `.CT` XML document string.
 */
export function exportCheatTable(entries: CheatEntry[], version = 45): string {
  const entryElements = entries
    .map(
      (entry, i) =>
        `    <CheatEntry>\n` +
        `      <ID>${i}</ID>\n` +
        `      <Description>${xmlEscape(entry.description)}</Description>\n` +
        `      <VariableType>${xmlEscape(entry.variableType)}</VariableType>\n` +
        // Preserve literal quotes in CE module-relative addresses like "game.exe"+00123456
        // while escaping XML structural characters (&, <, >) to keep output well-formed.
        [
          '      ',
          XML_LT,
          'Address',
          XML_GT,
          xmlEscapeAddress(entry.address),
          XML_LT,
          '/Address',
          XML_GT,
          '\n',
        ].join('') +
        `    </CheatEntry>`,
    )
    .join('\n');

  return (
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<CheatTable CheatEngineTableVersion="${version}">\n` +
    `  <CheatEntries>\n` +
    `${entryElements}\n` +
    `  </CheatEntries>\n` +
    `</CheatTable>\n`
  );
}

/**
 * Build a module-relative address string: "game.exe"+00123456
 *
 * @param moduleName - Target module filename (e.g. `game.exe`).
 * @param offset - Hex offset from module base, with or without `0x`.
 * @returns Formatted CE module-relative address string.
 */
export function formatModuleAddress(moduleName: string, offset: string): string {
  // Strip 0x prefix from offset for CE module+offset format
  const cleanOffset = offset.replace(/^0x/i, '').toUpperCase();
  return `"${moduleName}"+${cleanOffset}`;
}

// ── Import ──

export interface ImportWarnings {
  skippedAutoAssembler: string[];
  skippedOther: string[];
}

export interface ImportResult {
  entries: CheatEntry[];
  warnings: ImportWarnings;
}

/**
 * Parse a .CT XML string and extract CheatEntry elements, recursively flattening
 * nested `<CheatEntries>` groups without mispairing outer/inner tags.
 *
 * @param xml - Raw Cheat Engine `.CT` XML document.
 * @returns Parsed flat list of address entries and skip warnings.
 */
export function importCheatTable(xml: string): ImportResult {
  const entries: CheatEntry[] = [];
  const skippedAutoAssembler: string[] = [];
  const skippedOther: string[] = [];

  collectCheatEntries(xml, 0, entries, skippedAutoAssembler, skippedOther);

  return {
    entries,
    warnings: {
      skippedAutoAssembler,
      skippedOther,
    },
  };
}

// ── Helpers ──

/**
 * Recursively scan balanced `<CheatEntry>...</CheatEntry>` blocks and collect
 * leaf/addressable entries while flattening nested `<CheatEntries>` groups.
 *
 * @param xmlFragment - XML fragment containing zero or more `<CheatEntry>` elements.
 * @param depth - Current nesting depth for recursion bounding.
 * @param entries - Accumulator for parsed address entries.
 * @param skippedAutoAssembler - Accumulator for skipped Auto Assembler entry descriptions.
 * @param skippedOther - Accumulator for other unsupported entry descriptions.
 */
function collectCheatEntries(
  xmlFragment: string,
  depth: number,
  entries: CheatEntry[],
  skippedAutoAssembler: string[],
  skippedOther: string[],
): void {
  if (depth > MAX_CHEAT_TABLE_NESTING_DEPTH) {
    return;
  }

  const blocks = extractBalancedTagBlocks(xmlFragment, CHEAT_ENTRY_OPEN_TAG, CHEAT_ENTRY_CLOSE_TAG);
  for (const block of blocks) {
    const childGroups = extractBalancedTagBlocks(
      block,
      CHEAT_ENTRIES_OPEN_TAG,
      CHEAT_ENTRIES_CLOSE_TAG,
    );
    const ownXml =
      childGroups.length > 0
        ? stripBalancedTagBlocks(block, CHEAT_ENTRIES_OPEN_TAG, CHEAT_ENTRIES_CLOSE_TAG)
        : block;

    parseSingleCheatEntry(ownXml, entries, skippedAutoAssembler, skippedOther);

    for (const childGroup of childGroups) {
      collectCheatEntries(childGroup, depth + 1, entries, skippedAutoAssembler, skippedOther);
    }
  }
}

/**
 * Parse the direct (non-nested) XML fields of a single `<CheatEntry>` element.
 * Pure group headers (`<GroupHeader>1</GroupHeader>` with no `<Address>`) are skipped.
 *
 * @param ownXml - Entry XML with nested `<CheatEntries>` blocks already removed.
 * @param entries - Accumulator for valid address entries.
 * @param skippedAutoAssembler - Accumulator for skipped Auto Assembler descriptions.
 * @param skippedOther - Accumulator for other unsupported entry descriptions.
 */
function parseSingleCheatEntry(
  ownXml: string,
  entries: CheatEntry[],
  skippedAutoAssembler: string[],
  skippedOther: string[],
): void {
  const lowerOwnXml = ownXml.toLowerCase();
  if (
    findNextOpenTag(lowerOwnXml, `${XML_LT}assemblerscript`, 0) !== null &&
    lowerOwnXml.includes(`${XML_LT}/assemblerscript${XML_GT}`)
  ) {
    const desc = xmlUnescape(extractTagValue(ownXml, 'Description') ?? '(unnamed)');
    skippedAutoAssembler.push(desc);
    return;
  }

  if (
    UNSUPPORTED_CHILD_TAGS.some(
      (tag) => findNextOpenTag(lowerOwnXml, `${XML_LT}${tag}`, 0) !== null,
    )
  ) {
    const desc = xmlUnescape(extractTagValue(ownXml, 'Description') ?? '(unnamed)');
    skippedOther.push(desc);
    return;
  }

  const rawAddress = extractTagValue(ownXml, 'Address');
  let address = xmlUnescape(rawAddress ?? '');
  const groupHeader = extractTagValue(ownXml, 'GroupHeader');

  // Skip pure group folder headers that hold no address of their own.
  if (groupHeader === GROUP_HEADER_ENABLED && address.length === 0) {
    return;
  }

  const description = xmlUnescape(extractTagValue(ownXml, 'Description') ?? '');
  const variableType = xmlUnescape(extractTagValue(ownXml, 'VariableType') ?? '4 Bytes');

  let moduleName: string | undefined;
  let offset: string | undefined;

  const moMatch = MODULE_OFFSET_RE.exec(address);
  const matchedModule = moMatch?.at(1);
  const matchedOffset = moMatch?.at(2);
  if (matchedModule && matchedOffset) {
    moduleName = matchedModule;
    offset = `0x${matchedOffset.toUpperCase()}`;
  }

  if (!moduleName && address.length > 0 && BARE_HEX_ADDRESS_RE.test(address)) {
    address = `0x${address}`;
  }

  entries.push({
    description,
    address,
    variableType,
    moduleName,
    offset,
  });
}

/**
 * Locate the next valid XML opening tag boundary starting at or after `fromIndex`.
 * Ensures `<tag` is followed by `>` or whitespace so `<CheatEntry` never matches `<CheatEntries>`.
 *
 * @param lowerXml - Lowercased XML string.
 * @param openTag - Lowercased opening tag prefix (e.g. `<cheatentry`).
 * @param fromIndex - Search start index.
 * @returns Opening start index and closing `>` index, or `null` if not found.
 */
function findNextOpenTag(
  lowerXml: string,
  openTag: string,
  fromIndex: number,
): { start: number; tagEnd: number } | null {
  let cursor = fromIndex;
  while (cursor < lowerXml.length) {
    const idx = lowerXml.indexOf(openTag, cursor);
    if (idx === -1) {
      return null;
    }
    const boundaryPos = idx + openTag.length;
    const boundaryChar = lowerXml.charAt(boundaryPos);
    if (
      boundaryChar === '>' ||
      boundaryChar === ' ' ||
      boundaryChar === '\t' ||
      boundaryChar === '\r' ||
      boundaryChar === '\n'
    ) {
      const tagEnd = lowerXml.indexOf('>', boundaryPos);
      if (tagEnd === -1) {
        return null;
      }
      return { start: idx, tagEnd };
    }
    cursor = boundaryPos;
  }
  return null;
}

/**
 * Scan balanced top-level `<tag>...</tag>` spans using an explicit nesting depth counter.
 *
 * @param xml - Source XML text.
 * @param openTag - Lowercased opening tag prefix (e.g. `<cheatentry`).
 * @param closeTag - Lowercased closing tag literal (e.g. `</cheatentry>`).
 * @returns Top-level matched spans with outer and inner character offsets.
 */
function findBalancedTagSpans(
  xml: string,
  openTag: string,
  closeTag: string,
): Array<{ outerStart: number; innerStart: number; innerEnd: number; outerEnd: number }> {
  const lowerXml = xml.toLowerCase();
  const spans: Array<{
    outerStart: number;
    innerStart: number;
    innerEnd: number;
    outerEnd: number;
  }> = [];
  let cursor = 0;

  while (cursor < lowerXml.length) {
    const firstOpen = findNextOpenTag(lowerXml, openTag, cursor);
    if (!firstOpen) {
      break;
    }

    const outerStart = firstOpen.start;
    const innerStart = firstOpen.tagEnd + 1;
    let depth = 1;
    let scanPos = innerStart;

    while (depth > 0 && scanPos < lowerXml.length) {
      const nextOpen = findNextOpenTag(lowerXml, openTag, scanPos);
      const nextClose = lowerXml.indexOf(closeTag, scanPos);
      if (nextClose === -1) {
        return spans;
      }

      if (nextOpen !== null && nextOpen.start < nextClose) {
        depth += 1;
        scanPos = nextOpen.tagEnd + 1;
      } else {
        depth -= 1;
        if (depth === 0) {
          const outerEnd = nextClose + closeTag.length;
          spans.push({ outerStart, innerStart, innerEnd: nextClose, outerEnd });
          cursor = outerEnd;
        } else {
          scanPos = nextClose + closeTag.length;
        }
      }
    }
  }

  return spans;
}

/**
 * Extract the inner XML strings of all top-level balanced `<tag>...</tag>` blocks.
 *
 * @param xml - Source XML string.
 * @param openTag - Lowercased opening tag prefix.
 * @param closeTag - Lowercased closing tag literal.
 * @returns Array of inner XML substrings for each balanced top-level block.
 */
function extractBalancedTagBlocks(xml: string, openTag: string, closeTag: string): string[] {
  return findBalancedTagSpans(xml, openTag, closeTag).map((span) =>
    xml.slice(span.innerStart, span.innerEnd),
  );
}

/**
 * Remove all top-level balanced `<tag>...</tag>` blocks from an XML fragment.
 *
 * @param xml - Source XML string.
 * @param openTag - Lowercased opening tag prefix.
 * @param closeTag - Lowercased closing tag literal.
 * @returns XML string with all top-level matching blocks removed.
 */
function stripBalancedTagBlocks(xml: string, openTag: string, closeTag: string): string {
  const spans = findBalancedTagSpans(xml, openTag, closeTag);
  if (spans.length === 0) {
    return xml;
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    parts.push(xml.slice(cursor, span.outerStart));
    cursor = span.outerEnd;
  }
  parts.push(xml.slice(cursor));
  return parts.join('');
}

/**
 * Extract the trimmed text content of the first matching `<tag>...</tag>` element
 * without constructing dynamic regular expressions.
 *
 * @param xml - Source XML fragment.
 * @param tag - Element tag name to locate case-insensitively.
 * @returns Trimmed tag inner text, or `null` when absent.
 */
function extractTagValue(xml: string, tag: string): string | null {
  const lowerXml = xml.toLowerCase();
  const lowerTag = tag.toLowerCase();
  const openMatch = findNextOpenTag(lowerXml, `<${lowerTag}`, 0);
  if (!openMatch) {
    return null;
  }
  const closeIdx = lowerXml.indexOf(`</${lowerTag}>`, openMatch.tagEnd + 1);
  if (closeIdx === -1) {
    return null;
  }
  return xml.slice(openMatch.tagEnd + 1, closeIdx).trim();
}

/**
 * Escape XML text characters for general element bodies.
 *
 * @param text - Raw text to escape.
 * @returns XML-safe text string.
 */
function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Escape XML structural characters in `<Address>` while preserving literal quotes
 * required by Cheat Engine module-relative syntax (e.g. `"game.exe"+00123456`).
 *
 * @param address - Raw address expression.
 * @returns XML-safe address text with literal quotes preserved.
 */
function xmlEscapeAddress(address: string): string {
  return address.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Unescape XML character entities back to literal text.
 *
 * @param text - XML-escaped string.
 * @returns Unescaped literal string.
 */
function xmlUnescape(text: string): string {
  return text
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}
