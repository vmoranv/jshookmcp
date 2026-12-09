# Process

Domain: `process`

Process, module, memory diagnostics, and controlled injection domain for host-level inspection, troubleshooting, and Windows process experimentation workflows.

## Profiles

- full

## Typical scenarios

- Enumerate processes and inspect modules
- Diagnose memory failures and export audit trails
- Perform controlled DLL/shellcode injection in opt-in environments

## Common combinations

- process + debugger
- process + platform

## Full tool list (29)

| Tool | Description |
| --- | --- |
| `process_find` | Search for processes by name pattern. Returns a list of matching processes with PID, name, path, and window information. |
| `process_list` | List all running processes. This is an alias for process_find with an empty pattern. |
| `process_get` | Get detailed information about a specific process by PID: name, executable path, command line, parent PID, main window title and handle, runtime memory/CPU usage, and debug port status. Returns process details only — for the loaded DLL/module list use enumerate_modules, for thread enumeration use process_enum_threads, and for the full list of windows the process owns use process_windows. |
| `process_runtime_info` | Read /proc/{pid} runtime info on Linux: full command line, the complete environment block (paths, API keys, device IDs), and the status summary (VmRSS/VmPeak, thread count, capability set). Complements process_get, which returns only the command line. Fail-soft per source: an unreadable file (permission, process gone) leaves that field empty instead of failing the whole call. |
| `process_kill` | Terminate a process by PID. Requires appropriate privileges. |
| `process_windows` | Get all window handles for a process. |
| `process_check_debug_port` | Check if a process has a debug port enabled for CDP attachment. |
| `process_launch_debug` | Launch an executable with remote debugging port enabled. |
| `electron_attach` | Attach to an Electron CDP port and optionally evaluate in a matching page. |
| `memory_read` | Read memory from a process at a specific address. Requires elevated privileges. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. |
| `memory_write` | Write data to process memory at a given address. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. Requires JSHOOK_INJECTION_ENABLE=1. |
| `memory_scan` | Scan process memory for a pattern or value. Requires elevated privileges. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. |
| `memory_check_protection` | Check memory protection flags at a specific address. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. |
| `memory_scan_filtered` | Refine a previous memory scan with filtered addresses. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. |
| `memory_batch_write` | Write multiple memory patches at once. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. Requires JSHOOK_INJECTION_ENABLE=1. |
| `memory_dump_region` | Dump a process memory region to a binary file for offline analysis. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. |
| `memory_list_regions` | List memory regions in a process with state and protection flags. Free (unmapped) holes are skipped by default because they dominate a 64-bit address space and carry no useful data; the summary reports totals for every state. If pid is omitted, the active browser renderer PID is auto-discovered from the current browser session. The returned list is capped — check truncation.truncated and summary.totalRegions before assuming you have every region. |
| `memory_audit_export` | Export the in-memory audit trail for memory operations as JSON. |
| `inject_dll` | Inject a DLL into a target process. Requires elevated privileges and JSHOOK_INJECTION_ENABLE=1. Target process and payload are validated before injection. |
| `inject_shellcode` | Allocate and execute raw shellcode in a target process. Requires elevated privileges and JSHOOK_INJECTION_ENABLE=1. Target process and payload are validated before injection. |
| `check_debug_port` | Check if a process is being debugged using NtQueryInformationProcess (ProcessDebugPort). |
| `enumerate_modules` | List all loaded modules (DLLs) in a process with their base addresses. |
| `process_enum_threads` | Enumerate all threads in a process. Returns thread IDs, with optional per-thread context and diagnostics. Cross-platform: Win32 uses CreateToolhelp32Snapshot; Linux reads /proc/{pid}/task; macOS uses `ps -M`. |
| `process_detect_hollowing` | Detect process hollowing (malware technique that unmaps original process image and injects malicious code). Compares process memory sections (.text, .data, .rdata) with on-disk PE file using SHA-256 hashes. Returns detection result with confidence score and list of differing sections. WARNING: autoRestore=true is HIGH RISK, may crash the target process, and is Win32-only. Cross-platform: Win32 compares PE sections; Linux/macOS compare ELF/Mach-O executable sections via IntegrityScanner (autoRestore unavailable). |
| `process_hollowing_scan` | Pure-TS static hollowing indicator scan. Analyses /proc/pid/maps (RWX regions), /proc/pid/exe (deleted backing file), and PE headers (suspicious section names, RWX sections, entry point anomalies, mismatched binary path) without requiring native OS APIs. Complements process_detect_hollowing (which does live memory comparison). Provide at least one of: mapsContent, exeLink, peHex, or expectedImagePath. Honest boundary: Win32 live detection needs native API — use process_detect_hollowing for confirmed detection. |
| `process_enum_handles` | Enumerate open handles for a process using NtQuerySystemInformation. Resolves handle type and object name, decodes access masks, identifies security risks (high-privilege handles to sensitive processes, dangerous Token handles, inheritable sensitive handles, Section handles to executables). Skips name resolution for File/EtwRegistration types (known to hang). Requires elevated privileges (run as Administrator). Win32 only. |
| `process_detect_apc` | Detect APC (Asynchronous Procedure Call) injection in a process. Enumerates threads, probes each thread APC queue via NtQueryInformationThread(ThreadApcState), and detects threads in alertable wait state (SleepEx/WaitForMultipleObjectsEx). Returns verdict (clean/suspicious/infected), confidence score, and risk reasons. Requires elevated privileges (run as Administrator). Win32 only. |
| `process_suspend` | Freeze this process for now: suspend a process for forensic snapshotting. Cross-platform: NtSuspendProcess (Win32), SIGSTOP (Linux), task_suspend (macOS). Pair with process_resume to restore. Use before memory_scan/dump for a consistent snapshot. Requires admin/root on most platforms. |
| `process_resume` | Resume a previously suspended process. Cross-platform: NtResumeProcess (Win32), SIGCONT (Linux), task_resume (macOS). |
