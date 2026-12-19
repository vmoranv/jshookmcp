// Dumps the FULL ranked result list for a fixed query set, as a stable hash +
// per-query top-10 names. Run before and after a change, then diff the outputs.
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ToolSearchEngine } from '@server/search/ToolSearchEngine';
import { GENERATED_TOOL_CATALOG } from '../../src/server/registry/generated-tool-catalog';
import { GENERATED_TOOL_DOMAIN_MAP } from '../../src/server/registry/generated-tool-domains';

const QUERIES = [
  'memory scan',
  'scan process memory for a pattern',
  'find value in memory',
  'network intercept',
  'capture http requests',
  'list network requests',
  'deobfuscate javascript',
  'unpack obfuscated code',
  'eval string array',
  'wasm module',
  'disassemble wasm',
  'webassembly memory',
  'process list',
  'enumerate processes',
  'kill process',
  'set breakpoint',
  'pause execution',
  'read variables in scope',
  'take screenshot',
  'click element',
  'navigate page',
  'hook function',
  'intercept api call',
  'trace syscalls',
  'pe exports',
  'find inline hooks',
  'iat thunk',
  'heap snapshot',
  'find memory leak',
  'dominator tree',
  'encode base64',
  'decode hex',
  'hash string',
  'tls handshake',
  'parse certificate',
  'websocket frames',
  'frida attach',
  'inject dll',
  'shellcode',
  'bytecode',
  'jit compile',
  'v8 inspector',
  'graphql query',
  'introspect schema',
  'adb devices',
  'android apk',
  'dex dump',
  'emulate arm64',
  'run elf',
  'token budget',
  'clear cache',
  'list tools',
];

const tools = GENERATED_TOOL_CATALOG.map((e) => e.tool);
const domains = new Map(Object.entries(GENERATED_TOOL_DOMAIN_MAP));
const sceneKeywords = new Map<string, readonly string[]>();
for (const entry of GENERATED_TOOL_CATALOG) {
  if (entry.sceneKeywords?.length) sceneKeywords.set(entry.tool.name, entry.sceneKeywords);
}

const engine = new ToolSearchEngine(tools, domains, undefined, undefined, undefined, sceneKeywords);

const lines: string[] = [];
const allNames: string[] = [];
for (const q of QUERIES) {
  const res = await engine.search(q, 10);
  const names = res.map((r) => r.name);
  allNames.push(...names);
  lines.push(`${JSON.stringify(q)}\n  ${names.join(' | ')}`);
}

const body = lines.join('\n');
const digest = createHash('sha256').update(allNames.join(',')).digest('hex').slice(0, 16);
console.log(`queries=${QUERIES.length} totalResults=${allNames.length} digest=${digest}`);
console.log(body);
if (process.argv[2]) {
  writeFileSync(process.argv[2], `digest=${digest}\n${body}\n`);
  console.log(`\nwrote ${process.argv[2]}`);
}
