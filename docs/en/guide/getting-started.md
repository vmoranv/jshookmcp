# Getting Started

A minimalist guide for successfully configuring `jshookmcp` for the first time.

## 1. Install Node.js

Ensure **Node.js 22.22.2+** or **24.15+** is installed on your system.

## 2. Update MCP Client Configuration

Append the following server definition to your MCP client configuration file (e.g., Claude Desktop or Cursor):

```json
{
  "mcpServers": {
    "jshook": {
      "command": "npx",
      "args": ["-y", "@jshookmcp/jshook"],
      "env": {
        "MCP_TOOL_PROFILE": "search",
        "npm_config_omit": "optional"
      }
    }
  }
}
```

::: warning Note
The `-y` flag in the arguments is strictly required. Omitting it causes `npx` to await user prompt confirmation, resulting in an indefinite client timeout lock.
:::

This lightweight install omits optional ONNX, Z3, Binaryen, Camoufox, and Playwright packages.
Remove `npm_config_omit` when those runtimes are needed.

### Windows Process Debugging

On Windows, process probing and debug launches hide the extra console window; the GUI
application's own window remains under the application's control. When using
`process_launch_debug`, choose a program that exposes a remote debugging interface — a
hidden console does not imply that an arbitrary executable supports remote debugging.

## 3. Restart and Verify

Restart your MCP client and verify that the `jshook` tools are available. Send the following test prompt to your AI:

> "Please use the `page_navigate` tool from jshook to visit `https://example.com` and parse the page title."

::: tip The `search` profile and tool discovery
`MCP_TOOL_PROFILE=search` loads only the meta tools (`search_tools`, `plan`, `call_tool`, ...); business tools are not in `tools/list`.
The model describes the task first (`search_tools` or `plan`) and executes with `call_tool` — which needs no prior activation.
Search is read-only by design: it never rewrites the tool list as a side effect, because the host's prompt cache is prefixed by `tools/list` and one rewrite invalidates all of it.
If you want the tools visible from the start, set `MCP_TOOL_PROFILE` to `workflow` (17 common domains) or `full` (all 36).
:::

Congratulations! The configuration is complete.

---

For advanced cache tuning or behavior modification, proceed to the [Configuration Guide](/en/guide/configuration).
