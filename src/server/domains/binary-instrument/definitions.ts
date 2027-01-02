import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';
import {
  BINARY_STRINGS_MAX_RESULTS_DEFAULT,
  BINARY_STRINGS_MIN_LENGTH_DEFAULT,
} from '@src/constants';
import { getReverseEngineeringConfig } from '@utils/reverseEngineeringConfig';
import { apkPackerTools } from './apk-packer/definitions';
import { binarySecretsTools } from './secrets/definitions';

const reverseConfig = getReverseEngineeringConfig();
const apkConfig = reverseConfig.apk;
const dexConfig = reverseConfig.dex;
const fridaConfig = reverseConfig.frida;

export const binaryInstrumentTools: Tool[] = [
  tool('binary_instrument_capabilities', (t) =>
    t.desc('Report binary instrumentation backend availability.').query(),
  ),
  tool('frida_attach', (t) =>
    t
      .desc(
        'Attach Frida to a target process and open a session. Defaults to local; pass device+host/id for USB/remote/id devices. On Android use frida_list_processes and attach by pid (App Label differs from package name).',
      )
      .string('target', 'Process name, PID, or binary path to attach to (omit when pid is given)')
      .enum(
        'device',
        ['local', 'usb', 'remote', 'id'],
        'Frida device: local (default) / usb (-U) / remote (-H host) / id (-D id)',
      )
      .string('host', 'Device host:port when device=remote, e.g. 192.168.1.11:27042')
      .string('id', 'Device id when device=id (-D id)')
      .number(
        'pid',
        'Attach by process id — bypasses App Label name mismatches on Android devices',
      ),
  ),
  tool('frida_spawn', (t) =>
    t
      .desc(
        'Spawn a target through Frida for early instrumentation before normal execution. Until frida_resume succeeds, every tool call on a spawn session re-spawns the target (restarts the app on remote Android).',
      )
      .string('target', 'Package name or binary path to spawn with Frida -f')
      .required('target')
      .enum(
        'device',
        ['local', 'usb', 'remote', 'id'],
        'Frida device: local (default) / usb (-U) / remote (-H host) / id (-D id)',
      )
      .string('host', 'Device host:port when device=remote, e.g. 192.168.1.11:27042')
      .string('id', 'Device id when device=id (see frida_list_devices)'),
  ),
  tool('frida_enumerate_modules', (t) =>
    t
      .desc(
        'List loaded modules in an attached Frida session, with an isSystem tag and a summary (total/system/nonSystem). Use filter to focus on non-system modules for broker-vs-agent diffing.',
      )
      .string('sessionId', 'Session id returned by frida_attach')
      .enum('filter', ['all', 'system', 'non-system'], 'Module filter (default: all)')
      .required('sessionId')
      .query(),
  ),
  tool('ghidra_analyze', (t) =>
    t
      .desc(
        'Run Ghidra headless analysis on a native binary to extract the function list, import address table, export symbols, and printable strings — the first step in native reverse engineering before decompiling individual functions.',
      )
      .string('binaryPath', 'Path to the binary file')
      .number('timeout', 'Optional timeout in milliseconds for headless analysis')
      .required('binaryPath'),
  ),
  tool('generate_hooks', (t) =>
    t
      .desc('Generate a Frida interceptor script for a list of symbols.')
      .array('symbols', { type: 'string' }, 'Symbol names to hook')
      .object(
        'options',
        {
          includeArgs: { type: 'boolean', description: 'Emit argument logging on function entry' },
          includeRetAddr: {
            type: 'boolean',
            description: 'Emit return-address logging on function entry',
          },
        },
        'Optional Frida hook generation flags',
      )
      .required('symbols'),
  ),
  tool('unidbg_emulate', (t) =>
    t
      .desc('Emulate a native function with Unidbg when available.')
      .string('binaryPath', 'Path to the binary file')
      .string('functionName', 'Function name to emulate')
      .array('args', { type: 'string' }, 'Optional string arguments forwarded to emulation')
      .required('binaryPath', 'functionName'),
  ),
  tool('frida_run_script', (t) =>
    t
      .desc(
        'Execute a Frida JavaScript snippet inside an attached Frida session. By default each call spawns a fresh frida CLI that tears down when the script returns, so hooks and timer callbacks do NOT survive — pass keepAliveMs (sync, clamped to 25s) or async:true + keepAlive:true (background task) to park the script with recv().wait() so hooks stay armed for the window. A frida 17 API compatibility shim (Module.findExportByName, Process.getCurrentPid) is injected automatically; scripts that need file writes on Windows must use send() instead of new File().',
      )
      .string('sessionId', 'Session id returned by frida_attach')
      .string('script', 'Frida JavaScript to execute')
      .boolean(
        'async',
        'Run as a background task and return a taskId immediately (poll with tasks_get/tasks_result)',
        { default: false },
      )
      .number(
        'timeoutMs',
        'CLI timeout in milliseconds for async mode (default 300000, capped at 600000)',
      )
      .number(
        'keepAliveMs',
        'Sync mode only: park the script with recv().wait() for this window (1000-25000ms) so setTimeout/hook callbacks actually fire; the CLI kill captures all console output. Clamped to 25s — the frida CLI script-load timeout bounds sync windows.',
      )
      .boolean(
        'keepAlive',
        'Async mode only: park the script with recv().wait() so hooks stay armed until the task timeout/cancel; poll tasks_get for captured output.',
      )
      .required('sessionId', 'script'),
  ),
  tool('frida_breakpoint_address', (t) =>
    t
      .desc(
        'Install a Frida Interceptor breakpoint at an absolute address, an exported symbol (optionally module-scoped), or moduleName+offset. Captures argument pointers, register context (pc/sp/lr/x0-x7), and an ACCURATE backtrace per hit for the keepAliveMs window.',
      )
      .string('sessionId', 'Session id returned by frida_attach')
      .string('address', 'Absolute address expression, e.g. 0x7a0b74a000+0x5cb1c0')
      .string('symbol', 'Exported symbol/function name to break on')
      .string('moduleName', 'Module name for symbol lookup or for moduleName+offset')
      .number('offset', 'Module-relative offset (decimal) used with moduleName')
      .number('argCount', 'Number of argument pointers to capture (0-16)', { default: 8 })
      .boolean('captureRegisters', 'Capture pc/sp/lr/x0-x7', { default: true })
      .boolean('captureBacktrace', 'Capture an ACCURATE Thread.backtrace per hit', {
        default: true,
      })
      .number('keepAliveMs', 'Hook window in ms (1000-25000; CLI load timeout bounds it)', {
        default: 12000,
      })
      .required('sessionId'),
  ),
  tool('frida_backtrace', (t) =>
    t
      .desc(
        'Break on an address/symbol/moduleName+offset and return an ACCURATE mapped backtrace (module+offset per frame) for each hit. Use it when you only need the call stack, not a full Stalker trace.',
      )
      .string('sessionId', 'Session id returned by frida_attach')
      .string('address', 'Absolute address expression')
      .string('symbol', 'Exported symbol/function name')
      .string('moduleName', 'Module name for symbol lookup or moduleName+offset')
      .number('offset', 'Module-relative offset (decimal) used with moduleName')
      .number('maxFrames', 'Maximum frames per backtrace (1-128)', { default: 32 })
      .number('keepAliveMs', 'Hook window in ms (1000-25000)', { default: 12000 })
      .required('sessionId'),
  ),
  tool('frida_stalker_trace', (t) =>
    t
      .desc(
        'Break on an address/symbol/moduleName+offset and Stalker-follow the hitting thread, emitting annotated call/ret/exec/block events until maxEvents or handler return. Addresses are annotated with module/symbol by Frida (annotate+stringify).',
      )
      .string('sessionId', 'Session id returned by frida_attach')
      .string('address', 'Absolute address expression')
      .string('symbol', 'Exported symbol/function name')
      .string('moduleName', 'Module name for symbol lookup or moduleName+offset')
      .number('offset', 'Module-relative offset (decimal) used with moduleName')
      .number('maxEvents', 'Stop Stalker after this many events (1-20000)', { default: 2000 })
      .number('keepAliveMs', 'Hook window in ms (1000-25000)', { default: 12000 })
      .required('sessionId'),
  ),
  tool('frida_resume', (t) =>
    t
      .desc('Resume a target previously spawned for early Frida instrumentation.')
      .string('sessionId', 'Session id returned by frida_spawn')
      .required('sessionId'),
  ),
  tool('frida_detach', (t) =>
    t
      .desc('Detach from a Frida session and clean up resources.')
      .string('sessionId', 'Session id returned by frida_attach')
      .required('sessionId'),
  ),
  tool('frida_list_sessions', (t) =>
    t.desc('List all active Frida attach sessions with target info.').query(),
  ),
  tool('frida_list_devices', (t) =>
    t
      .desc(
        'List frida-visible devices (local, USB, remote) via frida-ls-devices. Use the returned id with frida_attach device=id, or connect directly with device=remote + host.',
      )
      .query(),
  ),
  tool('frida_list_processes', (t) =>
    t
      .desc(
        'List processes on a Frida device via frida-ps (defaults to the local device; pass device+host for USB/remote). On Android the process name is the App Label, not the package name — attach by the returned pid.',
      )
      .enum(
        'device',
        ['local', 'usb', 'remote', 'id'],
        'Frida device: local (default) / usb (-U) / remote (-H host) / id (-D id)',
      )
      .string('host', 'Device host:port when device=remote, e.g. 192.168.1.11:27042')
      .string('id', 'Device id when device=id (see frida_list_devices)')
      .query(),
  ),
  tool('frida_dex_dump', (t) =>
    t
      .desc(
        'Run frida-dexdump as a high-level Android DEX dump helper by package/process name or PID.',
      )
      .string('target', 'Package/process name for -n, for example com.example.app.')
      .number('pid', 'Optional process id for -p. Overrides target when provided.')
      .string('outputDir', 'Required output directory for dumped DEX files.')
      .enum(
        'device',
        ['local', 'usb', 'remote', 'id'],
        'Device to dump from: local (no flag) / usb (-U) / remote (-H host) / id (-D id). Overrides the usb boolean when provided.',
      )
      .string('host', 'Device host:port when device=remote, e.g. 192.168.1.11:27042')
      .string('id', 'Device id when device=id (see frida_list_devices)')
      .boolean('usb', 'Use USB device mode (-U). Ignored when device is provided.', {
        default: true,
      })
      .number('timeoutMs', 'Optional timeout in milliseconds.', {
        default: fridaConfig.dexDumpTimeoutMs,
      })
      .required('outputDir'),
  ),
  tool('android_runtime_dump_session', (t) =>
    t
      .desc(
        'Create or inspect a managed Android runtime dump session from Frida/ADB dump artifacts, DEX files, and /proc/PID/maps snapshots.',
      )
      .string('action', 'Session action: start, status, or list. Defaults to start.')
      .string('packageName', 'Android package name for the runtime target.')
      .number('pid', 'Runtime process id when known.')
      .string('outputDir', 'Directory containing dumped DEX/CDEX artifacts for action=start.')
      .string('mapsPath', 'Optional local file containing a /proc/PID/maps snapshot.')
      .string('sessionId', 'Session id for action=status.')
      .number('maxDexFiles', 'Maximum dumped DEX/CDEX files to summarize.', {
        default: dexConfig.artifactDefaultLimit,
      })
      .number('maxDexFileBytes', 'Maximum bytes to read from each dumped DEX/CDEX file.', {
        default: dexConfig.artifactDefaultMaxFileBytes,
      })
      .number('maxTotalDexBytes', 'Maximum total dumped DEX/CDEX bytes to read.', {
        default: dexConfig.artifactDefaultMaxTotalBytes,
      })
      .number('maxMapsBytes', 'Maximum bytes to read from the maps snapshot.')
      .number('maxMapsModules', 'Maximum distinct mapped module paths to return.')
      .query(),
  ),
  tool('frida_generate_script', (t) =>
    t
      .desc('Generate a Frida interceptor or hook script from built-in templates.')
      .string('target', 'Target binary or module name')
      .string('template', 'Hook template type: trace, intercept, replace, log')
      .string('functionName', 'Function name to generate hook for')
      .string('moduleName', 'Optional module name for Module.findExportByName')
      .string('address', 'Optional absolute address expression used as ptr(address)')
      .array(
        'argSpec',
        {
          type: 'object',
          description: 'Argument descriptor: {index?:number,name?:string,type?:string}',
        },
        'Optional argument descriptors to log in the interceptor body.',
      )
      .string('onEnterBody', 'Optional custom Frida JavaScript inserted into onEnter(args)')
      .string('onLeaveBody', 'Optional custom Frida JavaScript inserted into onLeave(retval)')
      .required('target', 'template'),
  ),
  tool('frida_attach_interceptor', (t) =>
    t
      .desc(
        'Generate a real Frida Interceptor.attach block for a symbol and optionally install it in a session. Pass keepAliveMs to keep the hook armed so intercepted calls are actually captured — without it the frida CLI exits right after load and the hook prints nothing.',
      )
      .string('symbol', 'Exported symbol or function name to intercept')
      .string('moduleName', 'Optional module name for Module.findExportByName')
      .string('address', 'Optional absolute address expression used as ptr(address)')
      .array(
        'argSpec',
        {
          type: 'object',
          description: 'Argument descriptor: {index?:number,name?:string,type?:string}',
        },
        'Optional argument descriptors to log in the interceptor body.',
      )
      .string('onEnterBody', 'Optional custom Frida JavaScript inserted into onEnter(args)')
      .string('onLeaveBody', 'Optional custom Frida JavaScript inserted into onLeave(retval)')
      .boolean('install', 'Run the generated script in the supplied Frida session.', {
        default: false,
      })
      .number(
        'keepAliveMs',
        'install=true only: park the hook with recv().wait() for this window so intercepted calls are captured (1000-25000ms; the frida CLI bounds script load at ~30s).',
        { minimum: 1000, maximum: 25000 },
      )
      .string('sessionId', 'Required when install=true; session from frida_attach or frida_spawn')
      .required('symbol'),
  ),
  tool('get_available_plugins', (t) => t.desc('List installed binary analysis plugins.').query()),
  tool('ghidra_decompile', (t) =>
    t
      .desc(
        'Decompile a single named function via a stateless Ghidra headless run (no bridge server or plugin needed; ~5-10s per call). ' +
          'Run ghidra_analyze first to list function names — the name must match exactly.',
      )
      .string('binaryPath', 'Path to the binary file')
      .string(
        'functionName',
        'Function name to decompile (exact match, from ghidra_analyze output)',
      )
      .number(
        'timeout',
        'Headless timeout in milliseconds (default 120000; use 600000 for large/complex functions)',
      )
      .required('binaryPath', 'functionName'),
  ),
  tool('ida_decompile', (t) =>
    t
      .desc('Decompile a function using IDA Pro.')
      .string('binaryPath', 'Path to the binary file')
      .string('functionName', 'Function name to decompile')
      .required('binaryPath', 'functionName'),
  ),
  tool('jadx_decompile', (t) =>
    t
      .desc('Decompile an APK class or method with JADX CLI.')
      .string('apkPath', 'Path to the APK file')
      .string('className', 'Fully qualified class name')
      .string('methodName', 'Method name to decompile')
      .required('apkPath', 'className'),
  ),
  tool('jadx_decompile_apk', (t) =>
    t
      .desc(
        'High-level JADX APK decompile: decompile the whole APK to a stable output directory and return sourcesDir for jadx_search_code. Large APKs routinely exceed 60s; set timeoutMs and allow a long client request timeout (or poll outputDir) so the client does not cancel while JADX is still writing sources.',
      )
      .string('apkPath', 'Path to the APK, DEX, or CDEX file')
      .string('outputDir', 'Optional output directory. Defaults to a temp directory.')
      .boolean('noResources', 'Skip resources with --no-res.', { default: false })
      .boolean('force', 'Clear outputDir before decompilation if it exists.', { default: false })
      .boolean(
        'deobfuscate',
        'Pass --deobf so JADX heuristically renames obfuscated members. Cannot restore original R8/ProGuard names without a mapping file.',
        { default: false },
      )
      .number('timeoutMs', 'JADX process timeout in milliseconds (default from config).', {
        minimum: 1000,
      })
      .number('threadsCount', 'JADX worker thread count (default from config).', {
        minimum: 1,
        maximum: 128,
      })
      .required('apkPath'),
  ),
  tool('apktool_decode', (t) =>
    t
      .desc('Decode an APK using apktool to inspect resources, manifest, and smali output.')
      .string('apkPath', 'Path to the APK file')
      .string('outputDir', 'Optional output directory for decoded contents')
      .boolean('force', 'Overwrite output directory if it already exists', { default: false })
      .required('apkPath'),
  ),
  tool('apktool_build', (t) =>
    t
      .desc(
        'Rebuild an APK from a decoded apktool source directory (closes the patch-and-repack loop with apk_sign).',
      )
      .string('sourceDir', 'Path to the decoded apktool source directory')
      .string('outputPath', 'Optional output APK path (defaults to sourceDir/dist/*.apk)')
      .boolean('force', 'Force build, overwriting any previous build output', { default: false })
      .required('sourceDir'),
  ),
  tool('apk_sign', (t) =>
    t
      .desc(
        'Sign an APK with apksigner using a caller-supplied keystore. Pairs with apktool_build for a full repack-and-sign workflow.',
      )
      .string('apkPath', 'Path to the APK file to sign')
      .string(
        'keystore',
        'Path to the keystore (.jks/.keystore). Required — without it the tool honestly refuses rather than silently debug-signing.',
      )
      .string('keystorePassword', 'Keystore password')
      .string('keyAlias', 'Key alias inside the keystore')
      .string('keyPassword', 'Password for the key (defaults to keystorePassword when omitted)')
      .string('outputPath', 'Optional signed output APK path (defaults to in-place signing)')
      .required('apkPath'),
  ),
  tool('apk_manifest_dump', (t) =>
    t
      .desc('Extract AndroidManifest.xml from an APK for quick inspection.')
      .string('apkPath', 'Path to the APK file')
      .required('apkPath'),
  ),
  tool('apk_manifest_query', (t) =>
    t
      .desc(
        'Return a compact structured AndroidManifest summary: package, launcher activity, app class, SDKs, permissions, components, providers, and SDK/surface hints.',
      )
      .string('apkPath', 'Path to the APK file')
      .boolean('includeRawManifest', 'Include decoded manifest XML in the response.', {
        default: false,
      })
      .array(
        'customSurfaceHints',
        {
          type: 'object',
          description:
            'Caller-supplied literal surface hint rule: {name, patterns:string[], kind?:"protector"|"sdk"}. Patterns are substring matches, not regex.',
        },
        'Optional caller-supplied hint rules. No rule table is bundled by this parameter.',
      )
      .required('apkPath')
      .query(),
  ),
  tool('apk_static_triage', (t) =>
    t
      .desc(
        'One-shot APK triage: ZIP metadata, manifest summary, native libs, asset hints, likely packers/protectors, and recommended next steps.',
      )
      .string('apkPath', 'Path to the APK file')
      .number('maxEntries', 'Maximum ZIP entries to summarize.', {
        default: apkConfig.staticTriageDefaultEntries,
      })
      .array(
        'customSurfaceHints',
        {
          type: 'object',
          description:
            'Caller-supplied literal surface hint rule: {name, patterns:string[], kind?:"protector"|"sdk"}. Patterns are substring matches, not regex.',
        },
        'Optional caller-supplied hint rules. No rule table is bundled by this parameter.',
      )
      .required('apkPath')
      .query(),
  ),
  tool('apk_dex_intake', (t) =>
    t
      .desc(
        'Build a cohesive APK/DEX intake evidence packet: ZIP entries, manifest summary, DEX headers, native libraries, generic surface hints, caller-supplied hint matches, and next actions.',
      )
      .string('apkPath', 'Path to the APK file')
      .number('maxEntries', 'Maximum ZIP entries to include in the evidence packet.', {
        default: apkConfig.staticTriageDefaultEntries,
      })
      .number('maxDexFiles', 'Maximum DEX/CDEX entries to read and summarize.', {
        default: apkConfig.dexIntakeDefaultDexFiles,
      })
      .number('maxDexBytes', 'Maximum bytes to read from each DEX/CDEX entry.', {
        default: dexConfig.artifactDefaultMaxFileBytes,
      })
      .number('maxTotalDexBytes', 'Maximum total DEX/CDEX bytes to read from the APK.', {
        default: dexConfig.artifactDefaultMaxTotalBytes,
      })
      .boolean('includeRawManifest', 'Include decoded manifest XML in the response.', {
        default: false,
      })
      .array(
        'customSurfaceHints',
        {
          type: 'object',
          description:
            'Caller-supplied literal surface hint rule: {name, patterns:string[], kind?:"protector"|"sdk"}. Patterns are substring matches, not regex.',
        },
        'Optional caller-supplied hint rules. No rule table is bundled by this parameter.',
      )
      .required('apkPath')
      .query(),
  ),
  tool('dex_scan_file', (t) =>
    t
      .desc(
        'Scan a binary/memory-dump file for DEX or CompactDex magic and optionally extract hits.',
      )
      .string('filePath', 'Path to a binary, memory dump, DEX, CDEX, VDEX, or APK-extracted blob.')
      .string('outputDir', 'Optional output directory for extracted DEX/CDEX hits.')
      .number('maxHits', 'Maximum DEX/CDEX headers to report.', {
        default: dexConfig.scanDefaultMaxHits,
      })
      .boolean('extract', 'Write discovered hits to outputDir when file sizes are plausible.', {
        default: false,
      })
      .required('filePath')
      .query(),
  ),
  tool('binary_strings_extract', (t) =>
    t
      .desc('Extract printable ASCII/UTF-16LE strings from a binary file with regex filtering.')
      .string('filePath', 'Path to the binary file.')
      .number('minLength', 'Minimum string length.', {
        default: BINARY_STRINGS_MIN_LENGTH_DEFAULT,
      })
      .number('maxResults', 'Maximum strings to return.', {
        default: BINARY_STRINGS_MAX_RESULTS_DEFAULT,
      })
      .string('pattern', 'Optional JavaScript regex filter.')
      .required('filePath')
      .query(),
  ),
  tool('binary_entropy_profile', (t) =>
    t
      .desc(
        'Compute Shannon entropy across fixed-size chunks of a binary file to locate ' +
          'encrypted / packed / compressed sections. High-entropy regions (>=7.0 bits/byte) ' +
          'are likely encrypted or compressed; low-entropy (<4.0) are typically code or text. ' +
          'Pure-compute, no external tools.',
      )
      .string('filePath', 'Path to the binary file.')
      .number('chunkSize', 'Bytes per entropy sample. Default 256.', {
        default: 256,
        minimum: 64,
        maximum: 65536,
      })
      .number('maxChunks', 'Maximum chunks to analyze (caps large files). Default 2000.', {
        default: 2000,
        minimum: 1,
        maximum: 50000,
      })
      .required('filePath')
      .query(),
  ),
  tool('apk_native_libs_list', (t) =>
    t
      .desc('List packaged native shared libraries (.so) inside an APK.')
      .string('apkPath', 'Path to the APK file')
      .required('apkPath')
      .query(),
  ),
  tool('unidbg_launch', (t) =>
    t
      .desc('Emulate a native shared library in Unidbg.')
      .string('soPath', 'Path to the .so library file')
      .string('arch', 'Architecture: arm or arm64')
      .required('soPath'),
  ),
  tool('unidbg_call', (t) =>
    t
      .desc('Call a JNI function in a running Unidbg emulator session.')
      .string('sessionId', 'Session id from unidbg_launch')
      .string('functionName', 'JNI function name to call')
      .prop('args', {
        type: 'object',
        additionalProperties: true,
        description: 'Optional named arguments object forwarded to the JNI function',
      })
      .required('sessionId', 'functionName'),
  ),
  tool('unidbg_trace', (t) =>
    t
      .desc('Get execution trace from Unidbg session with configurable detail.')
      .string('sessionId', 'Session id from unidbg_launch')
      .required('sessionId'),
  ),
  tool('export_hook_script', (t) =>
    t
      .desc('Export generated hook templates as a complete, runnable Frida script.')
      .string('hookTemplates', 'JSON array of hook template objects'),
  ),
  tool('frida_enumerate_functions', (t) =>
    t
      .desc('Enumerate exported functions for a specific module in a Frida session.')
      .string('sessionId', 'Session id returned by frida_attach')
      .string('moduleName', 'Module name to enumerate exports from')
      .required('sessionId', 'moduleName')
      .query(),
  ),
  tool('frida_find_symbols', (t) =>
    t
      .desc('Search for symbols matching a pattern in a Frida session.')
      .string('sessionId', 'Session id returned by frida_attach')
      .string('pattern', 'Symbol search pattern (e.g. "exports:*libssl*SSL*")')
      .required('sessionId', 'pattern')
      .query(),
  ),
  tool('frida_memory_scan', (t) =>
    t
      .desc(
        'Scan process memory for a byte pattern via Frida Memory.scanSync. Searches a named module, an explicit address range, or all readable ranges by default. Pass async:true to scan in a background task (MCP 2.0 Tasks) and poll with tasks_get/tasks_result — broad scans survive past the default 15s CLI timeout.',
      )
      .string('sessionId', 'Session id returned by frida_attach')
      .string('pattern', 'Frida byte pattern, e.g. "DE AD BE EF" or "cafebabe"')
      .string('moduleName', 'Optional module name to scope the scan to that module range.')
      .string(
        'address',
        'Optional absolute start address (used with size) to scan an explicit range.',
      )
      .number('size', 'Optional number of bytes to scan when address is given.')
      .number('max', 'Maximum matches to return (default 1000, capped at 10000).')
      .boolean(
        'async',
        'Run as a background task and return a taskId immediately (poll with tasks_get/tasks_result)',
        { default: false },
      )
      .number(
        'timeoutMs',
        'CLI timeout in milliseconds for async mode (default 300000, capped at 600000)',
      )
      .required('sessionId', 'pattern')
      .query(),
  ),
  tool('frida_memory_read', (t) =>
    t
      .desc(
        'Read raw bytes from a Frida session via ptr(address).readByteArray. Returns hex; capped at 65536 bytes per call.',
      )
      .string('sessionId', 'Session id returned by frida_attach')
      .string('address', 'Absolute address to read from (hex or decimal)')
      .number('size', 'Number of bytes to read (1-65536)')
      .required('sessionId', 'address', 'size')
      .query(),
  ),
  tool('jadx_search_code', (t) =>
    t
      .desc(
        'Ripgrep-backed search over jadx output. Pass decompileDir for read-only search, or apkPath to auto-decompile into a content-addressed cache (reused across calls). The two are mutually exclusive.',
      )
      .string('decompileDir', 'Absolute path to an existing jadx decompile output directory.')
      .string('apkPath', 'Optional APK path. Used only when decompileDir is omitted.')
      .string('query', 'Search query (regex unless `literal:true`)')
      .boolean('literal', 'Treat `query` as a literal string, not a regex', { default: false })
      .boolean('caseInsensitive', 'Case-insensitive matching', { default: false })
      .boolean('multiline', 'Multiline mode: dot matches newlines (ripgrep -U)', { default: false })
      .integer('contextLines', 'Lines of context around each match', {
        default: 2,
        minimum: 0,
        maximum: 50,
      })
      .integer('maxMatchesPerFile', 'Cap on matches recorded per file', { minimum: 1 })
      .integer('maxResults', 'Hard ceiling on total matches across all files', { minimum: 1 })
      .array(
        'globs',
        { type: 'string', description: 'Glob pattern (negative globs may start with !)' },
        'File globs applied during enumeration. Defaults to `**/*.java`, `**/*.kt`.',
      )
      .required('query')
      .query(),
  ),
  tool('binary_find_xrefs', (t) =>
    t
      .desc(
        'Find ARM64 code references (ADRP+ADD / ADR) to a target virtual address in an ELF or raw binary. Useful for locating string/table users in stripped natives without exports.',
      )
      .string('filePath', 'Path to the ELF or raw binary file')
      .string('target', 'Target virtual address in hex, e.g. 0x29e08')
      .number('maxResults', 'Maximum xrefs to return', { default: 50, minimum: 1, maximum: 500 })
      .required('filePath', 'target')
      .query(),
  ),
  ...apkPackerTools,
  ...binarySecretsTools,
];
