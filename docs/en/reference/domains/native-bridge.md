# Native Bridge

Domain: `native-bridge`

Native analysis bridge domain for local loopback HTTP bridges to Ghidra, IDA, Rizin/r2, and Binary Ninja, covering function listing, decompilation/disassembly, string search, xrefs, and symbol sync.

## Profiles

- full

## Typical scenarios

- Check local disassembler bridge health
- Open binaries and list functions, segments, and strings
- Decompile functions through Ghidra, IDA, or Binary Ninja
- Run analysis commands through Rizin/r2
- Synchronize native symbols across backends

## Common combinations

- native-bridge + binary-instrument
- native-bridge + process

## Full tool list (6)

| Tool | Description |
| --- | --- |
| `native_bridge_status` | Check native bridge backend health. Endpoints are fixed at server startup (loopback-only; configure via GHIDRA_BRIDGE_URL / IDA_BRIDGE_URL env vars or default loopback ports 18080-18083). |
| `ghidra_bridge` | Send a command to a Ghidra bridge. Two backends: the pip ghidra_bridge server (TCP 127.0.0.1:4768 — pip install ghidra_bridge, then in Ghidra run ghidra_bridge_server.py) or a REST bridge (HTTP 18080, configured via GHIDRA_BRIDGE_URL env var; caller endpoint overrides are disabled). Auto mode prefers the pip TCP server when it answers. |
| `ida_bridge` | Send a command to an IDA Pro plugin bridge. Endpoint is configured via IDA_BRIDGE_URL env var (default HTTP 127.0.0.1:18081; caller endpoint overrides are disabled). |
| `rizin_bridge` | Send a command to a local Rizin/r2 analysis bridge (fixed loopback endpoint HTTP 127.0.0.1:18082; caller endpoint overrides are disabled). |
| `binary_ninja_bridge` | Send a command to a local Binary Ninja analysis bridge (fixed loopback endpoint HTTP 127.0.0.1:18083; caller endpoint overrides are disabled). |
| `native_symbol_sync` | Export native symbols to connected analysis backends using server-configured loopback bridge endpoints (GHIDRA_BRIDGE_URL / IDA_BRIDGE_URL or default loopback ports; caller endpoint overrides are disabled). Supports json/csv/idc/sqlite output; an optional sinceHash requests an incremental export (only changed symbols) from backends that support it. |
