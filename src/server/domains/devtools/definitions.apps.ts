import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

const MANIFEST_ID_DESCRIPTION =
  'Manifest id of the web app: the resolved `id` member of its manifest (defaults to the ' +
  'resolved `start_url` when omitted).';

export const appsToolDefinitions: Tool[] = [
  tool('devtools_extensions_list', (t) =>
    t
      .desc(
        'List unpacked extensions loaded in the browser with id, name, version, path and ' +
          'enabled state. Uses the experimental Extensions CDP domain; extensions installed ' +
          'from the Web Store are not included.',
      )
      .readOnly()
      .openWorld(),
  ),
  tool('devtools_extensions_install', (t) =>
    t
      .desc(
        'Install an unpacked Chrome extension from an absolute local directory and return its ' +
          'id. The extension stays loaded until it is uninstalled or the browser closes.',
      )
      .string('path', 'Absolute path to the unpacked extension directory.')
      .required('path')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_extensions_uninstall', (t) =>
    t
      .desc(
        'Uninstall a loaded unpacked extension by id. Unloading changes browser state; the ' +
          "extension's files on disk are left untouched.",
      )
      .string('id', 'Id of the extension to uninstall.')
      .required('id')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_extensions_reload', (t) =>
    t
      .desc(
        'Reload an unpacked extension by id: look up its load path, uninstall it, then install ' +
          'it again. Fails with NOT_FOUND when the id is not currently loaded.',
      )
      .string('id', 'Id of the extension to reload.')
      .required('id')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_extensions_trigger_action', (t) =>
    t
      .desc(
        'Trigger the default toolbar action of an extension by id, as if the user clicked its ' +
          'action button.',
      )
      .string('id', 'Id of the extension whose action should run.')
      .required('id')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_pwa_install', (t) =>
    t
      .desc(
        'Install a Progressive Web App by manifest id through the experimental PWA CDP ' +
          'domain, without an install prompt. An optional display mode is applied after ' +
          'install; CDP installs otherwise default to browser mode.',
      )
      .string('manifestId', MANIFEST_ID_DESCRIPTION)
      .string(
        'installUrlOrBundleUrl',
        'Location of the app or bundle: the page URL for a normal site, or a file/http(s) ' +
          'signed web bundle for an Isolated Web App. Omit to install from the manifest id.',
      )
      .enum(
        'displayMode',
        ['browser', 'standalone'],
        'Display preference applied after install: "standalone" opens an app window, ' +
          '"browser" opens a tab.',
      )
      .required('manifestId')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_pwa_launch', (t) =>
    t
      .desc(
        'Launch an installed PWA by manifest id using its saved display mode and return the ' +
          'created target id. Optionally opens a specific URL inside the app.',
      )
      .string('manifestId', MANIFEST_ID_DESCRIPTION)
      .string('url', 'URL inside the app to open instead of the default start URL.')
      .required('manifestId')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_pwa_uninstall', (t) =>
    t
      .desc(
        'Uninstall a PWA by manifest id and close any open app windows. Fails when the app is ' +
          'not installed.',
      )
      .string('manifestId', MANIFEST_ID_DESCRIPTION)
      .required('manifestId')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_pwa_os_app_state', (t) =>
    t
      .desc(
        'Read the OS integration state of an installed PWA: badge count and registered file ' +
          'handlers, identified by manifest id.',
      )
      .string('manifestId', MANIFEST_ID_DESCRIPTION)
      .required('manifestId')
      .readOnly()
      .openWorld(),
  ),

  tool('devtools_webmcp_list_tools', (t) =>
    t
      .desc(
        'List the WebMCP tools the page currently exposes with id, name, description and ' +
          'input schema. Enables the experimental WebMCP domain for about 500ms and caches the ' +
          'result for devtools_webmcp_execute_tool.',
      )
      .readOnly()
      .openWorld(),
  ),
  tool('devtools_webmcp_execute_tool', (t) =>
    t
      .desc(
        'Invoke a WebMCP tool by name and wait for its completion, returning status, output ' +
          'and error. Call devtools_webmcp_list_tools first so the cached tool id is used; ' +
          'invocations time out after 30 seconds.',
      )
      .string('toolName', 'Name of the WebMCP tool to invoke.')
      .object('input', {}, 'Input parameters matching the tool input schema.')
      .required('toolName')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_webauthn_configure', (t) =>
    t
      .desc(
        'Enable or disable virtual WebAuthn authenticators for the page. Enabling installs ' +
          'one authenticator with automatic presence simulation; disabling removes all ' +
          'authenticators. The experimental WebAuthn CDP domain is required.',
      )
      .boolean('enabled', 'Set false to remove all virtual authenticators from the page.')
      .enum('protocol', ['ctap2', 'u2f'], 'Authenticator protocol. Default: ctap2.')
      .enum(
        'transport',
        ['internal', 'usb', 'nfc', 'ble', 'hybrid'],
        '"internal" is a platform authenticator (Touch ID, Windows Hello); the others are ' +
          'roaming security keys. Default: internal.',
      )
      .boolean(
        'hasResidentKey',
        'Whether the authenticator can store discoverable credentials (passkeys). ' +
          'Default: true; always false for u2f.',
      )
      .boolean(
        'hasUserVerification',
        'Whether the authenticator supports user verification (PIN or biometrics). ' +
          'Default: true; always false for u2f.',
      )
      .boolean('isUserVerified', 'Whether user verification succeeds. Default: true.')
      .required('enabled')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_list_3p_tools', (t) =>
    t
      .desc(
        'List third-party developer tools registered on the page through the ' +
          "'devtoolstooldiscovery' DOM event. Runs an in-page script and returns tool groups " +
          'with JSON input schemas (functions stripped).',
      )
      .readOnly()
      .openWorld(),
  ),
  tool('devtools_execute_3p_tool', (t) =>
    t
      .desc(
        "Execute a third-party developer tool discovered through 'devtoolstooldiscovery' and " +
          'return its serialized result. Non-serializable results fall back to a string ' +
          'representation. Fails with NOT_FOUND when the page does not expose the tool.',
      )
      .string('toolName', 'Name of the third-party developer tool to execute.')
      .object('params', {}, 'Parameters passed to the tool.')
      .required('toolName')
      .destructive()
      .openWorld(),
  ),
];
