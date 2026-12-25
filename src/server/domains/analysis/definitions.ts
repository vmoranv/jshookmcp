import type { Tool } from '@modelcontextprotocol/server';
import { tool, type ToolBuilder } from '@server/registry/tool-builder';

// Shared schema for webcrack mappings
const webcrackMappingsSchema = {
  type: 'array' as const,
  description: 'Remapping rules for unpacked bundle module paths',
  items: {
    type: 'object' as const,
    properties: {
      path: { type: 'string' as const, description: 'New module path when matched' },
      pattern: { type: 'string' as const, description: 'Match text or regex' },
      matchType: {
        type: 'string' as const,
        enum: ['includes', 'regex', 'exact'],
        description: 'How to interpret pattern',
        default: 'includes',
      },
      target: {
        type: 'string' as const,
        enum: ['code', 'path'],
        description: 'Match against source code or module path',
        default: 'code',
      },
    },
    required: ['path', 'pattern'],
  },
};

/** Shared webcrack options added to a builder */
function withWebcrackOpts(b: ToolBuilder) {
  return b
    .boolean('unpack', 'Unpack webpack/browserify bundles', { default: true })
    .boolean('unminify', 'Reformat and unminify code', { default: true })
    .boolean('jsx', 'Decompile React.createElement to JSX', { default: true })
    .boolean('mangle', 'Rename obfuscated identifiers', { default: false })
    .string('outputDir', 'Directory to save deobfuscated artifacts')
    .boolean('forceOutput', 'Remove outputDir before saving', { default: false })
    .boolean('includeModuleCode', 'Include module source in bundle output', { default: false })
    .number('maxBundleModules', 'Maximum bundle modules to return', {
      default: 100,
      minimum: 1,
      maximum: 10000,
    })
    .prop('mappings', webcrackMappingsSchema);
}

export const coreTools: Tool[] = [
  tool('collect_code', (t) =>
    t
      .desc('Collect JavaScript from a target website with configurable strategy.')
      .boolean('includeInline', 'Include inline scripts', { default: true })
      .boolean('includeExternal', 'Include external scripts', { default: true })
      .boolean('includeDynamic', 'Include dynamically loaded scripts', { default: false })
      .enum('smartMode', ['summary', 'priority', 'incremental', 'full'], 'Collection mode', {
        default: 'full',
      })
      .boolean('compress', 'Enable compression', { default: false })
      .number('maxTotalSize', 'Maximum total size in bytes', {
        default: 2097152,
        minimum: 1024,
        maximum: 10485760,
      })
      .number('maxFileSize', 'Maximum single file size in KB', {
        default: 500,
        minimum: 1,
        maximum: 102400,
      })
      .array('priorities', { type: 'string' }, 'Preferred URL patterns for priority mode')
      .boolean('returnSummaryOnly', 'Return summary only', { default: false })
      .string('url', 'Target URL to collect scripts from')
      .requiredOpenWorld('url'),
  ),
  tool('search_in_scripts', (t) =>
    t
      .desc('Search collected scripts by keyword or regex pattern.')
      .string('keyword', 'Search keyword or regex pattern')
      .boolean('isRegex', 'Treat keyword as regex', { default: false })
      .boolean('caseSensitive', 'Case-sensitive search', { default: false })
      .number('contextLines', 'Context lines around each match', {
        default: 3,
        minimum: 0,
        maximum: 50,
      })
      .number('maxMatches', 'Maximum matches', { default: 100, minimum: 1, maximum: 10000 })
      .number('timeoutMs', 'Cooperative search execution deadline in milliseconds', {
        default: 30000,
        minimum: 1,
        maximum: 300000,
      })
      .boolean('returnSummary', 'Return summary instead of full payload', { default: false })
      .number('maxContextSize', 'Max response size before summary fallback', {
        default: 50000,
        minimum: 1000,
        maximum: 1000000,
      })
      .required('keyword')
      .query(),
  ),
  tool('extract_function_tree', (t) =>
    t
      .desc('Extract a function and its dependency tree from collected scripts.')
      .string('scriptId', 'Script identifier')
      .string('functionName', 'Function name to extract')
      .number('maxDepth', 'Maximum dependency traversal depth', {
        default: 3,
        minimum: 1,
        maximum: 20,
      })
      .number('maxSize', 'Maximum output size in KB', { default: 500, minimum: 1, maximum: 10240 })
      .boolean('includeComments', 'Include comments in extracted source', { default: true })
      .required('scriptId', 'functionName'),
  ),
  tool('deobfuscate', (t) =>
    withWebcrackOpts(
      t
        .desc(
          'Reverse engineer obfuscated and minified JavaScript back to readable source code: unpack webpack, Vite, esbuild, and Rollup bundles into individual modules; restore meaningful variable and function names stripped by minification; undo string array obfuscation, control flow flattening, and self-defending code wrappers.',
        )
        .string('code', 'Obfuscated JavaScript source')
        .enum(
          'engine',
          ['auto', 'webcrack', 'jscrambler', 'packer', 'vm'],
          'Deobfuscation engine',
          { default: 'auto' },
        )
        .enum('llm', ['gpt-4', 'claude'], 'Preferred LLM for analysis', { default: 'gpt-4' })
        .boolean('detectOnly', 'Detect only without transformation (webcrack engine)', {
          default: false,
        }),
    ).required('code'),
  ),
  tool('understand_code', (t) =>
    t
      .desc(
        'Run semantic code analysis for structure, behavior, and risks: outline the function/class structure ' +
          'of the script, analyze how values flow through the code (data flow), and surface security risks.',
      )
      .string('code', 'Source code to analyze')
      .prop('context', { type: 'object', description: 'Additional contextual data' })
      .enum('focus', ['structure', 'business', 'security', 'all'], 'Analysis focus', {
        default: 'all',
      })
      .required('code'),
  ),
  tool('detect_crypto', (t) =>
    t
      .desc('Detect cryptographic algorithms and usage patterns in source code.')
      .string('code', 'Source code for crypto analysis')
      .required('code')
      .query(),
  ),
  tool('manage_hooks', (t) =>
    t
      .desc('Create, inspect, and clear JavaScript runtime hooks.')
      .enum('action', ['create', 'list', 'records', 'clear'], 'Hook management operation')
      .string('target', 'Hook target identifier')
      .enum(
        'type',
        ['function', 'xhr', 'fetch', 'websocket', 'localstorage', 'cookie'],
        'Hook target type',
      )
      .enum('hookAction', ['log', 'block', 'modify'], 'Hook behavior', { default: 'log' })
      .string('customCode', 'Custom JavaScript hook payload')
      .string('hookId', 'Hook identifier')
      .requiredOpenWorld('action'),
  ),
  tool('detect_obfuscation', (t) =>
    t
      .desc('Detect obfuscation techniques in JavaScript source.')
      .string('code', 'Source code to inspect')
      .boolean('generateReport', 'Include human-readable report', { default: true })
      .required('code')
      .query(),
  ),
  tool('webcrack_unpack', (t) =>
    withWebcrackOpts(
      t
        .desc('Run webcrack bundle unpacking and return extracted module graph.')
        .string('code', 'Bundled or obfuscated JavaScript source'),
    ).required('code'),
  ),
  tool('clear_collected_data', (t) =>
    t.desc('Clear collected script data, caches, and in-memory indexes.').destructive(),
  ),
  tool('get_collection_stats', (t) =>
    t.desc('Get collection, cache, and compression statistics.').query(),
  ),
  tool('webpack_enumerate', (t) =>
    t
      .desc('Enumerate webpack modules in current page and search for keywords.')
      .string('searchKeyword', 'Keyword to search across module exports')
      .boolean('forceRequireAll', 'Force-require every module', { default: false })
      .number('maxResults', 'Maximum matching modules', { default: 20, minimum: 1, maximum: 10000 })
      .openWorld(),
  ),
  tool('llm_suggest_names', (t) =>
    t
      .desc('Use LLM to suggest meaningful names for obfuscated identifiers.')
      .string('code', 'JavaScript source code containing the obfuscated identifiers')
      .array('identifiers', { type: 'string' }, 'Array of obfuscated identifier names to rename')
      .required('code', 'identifiers')
      .readOnly(),
  ),
  tool('js_deobfuscate_jsvmp', (t) =>
    t
      .desc(
        'Deobfuscate JSVMP/VM-protected JavaScript: extract VM bytecode and restore original logic.',
      )
      .string('code', 'Obfuscated JavaScript source containing VM/JSVMP patterns')
      .boolean('aggressive', 'Use aggressive deobfuscation strategy', { default: false })
      .boolean('extractInstructions', 'Extract and list VM instructions', { default: true })
      .number('timeout', 'Deobfuscation timeout in ms', {
        default: 30000,
        minimum: 5000,
        maximum: 120000,
      })
      .boolean('detectOnly', 'Only detect JSVMP without deobfuscating', { default: false })
      .required('code'),
  ),
  tool('js_deobfuscate_pipeline', (t) =>
    t
      .desc('Three-stage deobfuscation pipeline: preprocess → deobfuscate → humanize.')
      .string('code', 'Obfuscated JavaScript source')
      .boolean('useWebcrack', 'Apply webcrack after preprocessor stage', { default: true })
      .boolean('aggressive', 'Enable aggressive transforms in deobfuscator stage', {
        default: false,
      })
      .boolean('humanize', 'Run humanizer stage (variable renaming)', { default: true })
      .boolean('returnStageDetails', 'Include per-stage results in output', { default: false })
      .required('code'),
  ),
  tool('js_analyze_vm', (t) =>
    t
      .desc('Analyze JSVMP/VM interpreter: dispatch type, handler table, opcode map.')
      .string('code', 'JavaScript source containing VM interpreter')
      .boolean('extractBytecode', 'Attempt to extract VM bytecode', { default: true })
      .boolean('mapOpcodes', 'Map opcodes to inferred operations', { default: true })
      .required('code'),
  ),
  tool('js_solve_constraints', (t) =>
    t
      .desc('Solve opaque predicates and constant expressions in obfuscated code.')
      .string('code', 'JavaScript source with opaque predicates or constant conditions')
      .boolean('replaceInPlace', 'Replace solved conditions with their constant values', {
        default: true,
      })
      .number('maxIterations', 'Maximum solving iterations', {
        default: 100,
        minimum: 1,
        maximum: 10000,
      })
      .required('code'),
  ),
  tool('analysis_ast_match', (t) =>
    t
      .desc('Match AST nodes by type and optional property filter.')
      .string('code', 'JavaScript source code to search')
      .string(
        'nodeType',
        'AST node type to match (e.g. CallExpression, MemberExpression, FunctionDeclaration)',
      )
      .string('filter', 'Optional property filter as JSON path=value, e.g. {"callee.name":"eval"}')
      .number('maxResults', 'Maximum matches to return', { default: 50, minimum: 1, maximum: 500 })
      .required('code', 'nodeType'),
  ),
  tool('analysis_deflat_control_flow', (t) =>
    t
      .desc('Flatten switch-dispatch control flow back to straight-line code.')
      .string('code', 'Obfuscated JavaScript source with CFF pattern')
      .boolean('removeDispatcher', 'Remove the dispatcher variable after flattening', {
        default: true,
      })
      .required('code'),
  ),
  tool('analysis_decode_string_array', (t) =>
    t
      .desc('Decode literal string-array access back to strings.')
      .string('code', 'JavaScript source')
      .boolean('removeRotation', 'Apply simple rotation cleanup first', {
        default: true,
      })
      .number('maxReplacements', 'Maximum replacements', {
        default: 200,
        minimum: 1,
        maximum: 10000,
      })
      .required('code'),
  ),
  tool('js_symbolic_execute', (t) =>
    t
      .desc(
        'Symbolic execution of JavaScript: explore all feasible execution paths, collect path constraints, and solve them. ' +
          'Best for control-flow-flattened code with complex branching.',
      )
      .string('code', 'JavaScript source to symbolically execute')
      .number('maxPaths', 'Maximum paths to explore', { default: 100, minimum: 1, maximum: 1000 })
      .number('maxDepth', 'Maximum traversal depth', { default: 50, minimum: 1, maximum: 200 })
      .number('timeout', 'Execution timeout in ms', {
        default: 30000,
        minimum: 5000,
        maximum: 120000,
      })
      .boolean('enableConstraintSolving', 'Run constraint solver on collected paths', {
        default: false,
      })
      .required('code'),
  ),
  tool('js_symbolic_execute_jsvmp', (t) =>
    t
      .desc(
        'Symbolic execution of JSVMP bytecode: step through instructions symbolically to infer ' +
          'original logic, constraints, and confidence score. Use after js_analyze_vm to get instructions.',
      )
      .prop('instructions', {
        type: 'array',
        description:
          'JSVMP instructions from js_analyze_vm (array of {opcode, operands, location})',
        items: {
          type: 'object',
          properties: {
            opcode: { type: 'string', description: 'Instruction opcode' },
            operands: { type: 'array', description: 'Operands' },
            location: { type: 'number', description: 'Bytecode offset' },
          },
        },
      })
      .enum('vmType', ['custom', 'standard'], 'VM type hint', { default: 'custom' })
      .number('maxSteps', 'Maximum steps to execute', {
        default: 1000,
        minimum: 100,
        maximum: 50000,
      })
      .number('timeout', 'Execution timeout in ms', {
        default: 30000,
        minimum: 5000,
        maximum: 120000,
      })
      .required('instructions'),
  ),
  tool('ai_suggest_exploits', (t) =>
    t
      .desc(
        'Use LLM to suggest exploit primitives and attack chains for a given vulnerability. ' +
          'Returns theoretical exploitation steps, references, and required conditions. ' +
          'IMPORTANT: Does NOT generate executable payloads or malicious code.',
      )
      .prop('vulnerability', {
        type: 'object',
        description: 'Vulnerability details (type, description, severity, location)',
        properties: {
          type: { type: 'string', description: 'Vulnerability type (e.g., xss, sqli, rce)' },
          description: { type: 'string', description: 'Vulnerability description' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          location: { type: 'object', description: 'Source location' },
        },
        required: ['type', 'description'],
      })
      .enum(
        'targetPlatform',
        ['browser', 'nodejs', 'electron', 'android', 'ios', 'unknown'],
        'Target platform',
        { default: 'unknown' },
      )
      .array('mitigations', { type: 'string' }, 'Known mitigations in place (e.g., CSP, ASLR)')
      .required('vulnerability')
      .readOnly(),
  ),
  tool('analysis_data_flow', (t) =>
    t
      .desc(
        'Trace data flow through JavaScript: identify sources (user input, network, storage), ' +
          'sinks (XSS, eval, SQL injection, command execution), sanitizer pass-through points, ' +
          'and tainted variable propagation paths. Useful for finding injection vulnerabilities.',
      )
      .string('code', 'JavaScript source code to analyze')
      .required('code'),
  ),
  tool('analysis_security_scan', (t) =>
    t
      .desc(
        'Static security scan of JavaScript: detect hardcoded secrets (API keys, tokens), ' +
          'dangerous functions (eval, Function constructor), XSS sinks (innerHTML, document.write), ' +
          'SQL injection patterns, and weak crypto / encryption misuse (Math.random). ' +
          'Returns structured risks with severity and recommendations — the weaknesses an attacker could exploit.',
      )
      .string('code', 'JavaScript source code to scan')
      .required('code'),
  ),
];
