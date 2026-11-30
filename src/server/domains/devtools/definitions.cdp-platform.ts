import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/**
 * Platform CDP surfaces the other devtools slices do not cover: origin storage,
 * ServiceWorker lifecycle, FedCM, certificate policy, speculation rules,
 * Bluetooth/SmartCard/DeviceAccess emulation.
 */
export const cdpPlatformToolDefinitions: Tool[] = [
  tool('devtools_storage', (t) =>
    t
      .desc(
        'Inspect and mutate origin-scoped browser storage through the Storage domain. ' +
          'action=usage reports quota and the per-type breakdown; action=clear wipes the listed ' +
          'storageTypes for an origin; shared_list/shared_set/shared_clear operate on Shared ' +
          'Storage entries; trust_tokens lists stored Trust Tokens and clear_trust_tokens ' +
          'removes them for one issuer or for every issuer that currently has tokens. The ' +
          'origin defaults to the active page origin.',
      )
      .enum(
        'action',
        [
          'usage',
          'clear',
          'shared_list',
          'shared_set',
          'shared_clear',
          'trust_tokens',
          'clear_trust_tokens',
        ],
        'Storage operation',
      )
      .string(
        'origin',
        'Security origin (scheme://host[:port]) to operate on. Defaults to the active page ' +
          'origin. Ignored by trust_tokens and by shared_* when storageKey is set.',
      )
      .array(
        'storageTypes',
        { type: 'string' },
        'Storage types cleared by action=clear (default ["all"]). Valid: cookies, file_systems, ' +
          'indexeddb, local_storage, shader_cache, websql, service_workers, cache_storage, ' +
          'storage_buckets, all, other.',
      )
      .string(
        'storageKey',
        'Shared Storage storage key for shared_* actions; when set it is forwarded instead of ' +
          'the owner origin.',
      )
      .string('key', 'Shared Storage entry key (shared_set).')
      .string('value', 'Shared Storage entry value, possibly empty (shared_set).')
      .boolean(
        'ignoreIfPresent',
        'Do not overwrite an existing Shared Storage entry (shared_set, default false).',
      )
      .string(
        'issuer',
        'Trust Token issuer origin for clear_trust_tokens. Omit to clear every issuer that ' +
          'currently has tokens.',
      )
      .required('action')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_service_worker_lifecycle', (t) =>
    t
      .desc(
        'Drive ServiceWorker lifecycle events through the ServiceWorker domain. start/skip_waiting ' +
          'address a registration by scopeURL, stop addresses a running worker by versionId, and ' +
          'deliver_push/dispatch_sync inject a push message or sync event into a registration ' +
          'identified by origin and registrationId. Push data is base64-encoded.',
      )
      .enum(
        'action',
        ['start', 'stop', 'skip_waiting', 'deliver_push', 'dispatch_sync'],
        'Lifecycle operation',
      )
      .string('scopeURL', 'Service worker registration scope URL (start, skip_waiting).')
      .string('versionId', 'Service worker version id to stop (stop).')
      .string('origin', 'Registration origin (deliver_push, dispatch_sync); defaults to the page.')
      .string('registrationId', 'Service worker registration id (deliver_push, dispatch_sync).')
      .string('data', 'Push message payload, base64-encoded (deliver_push).')
      .string('tag', 'Sync event tag (dispatch_sync).')
      .boolean(
        'lastChance',
        'Mark the sync event as the last chance (dispatch_sync, default false).',
      )
      .required('action')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_fedcm', (t) =>
    t
      .desc(
        'Control the FedCM (Federated Credentials Management) browser UI. enable/disable keep ' +
          'the emulation state on a persistent session; dialog resolves a dialog raised by ' +
          'FedCm.dialogShown, where button=confirm or continue accepts the IDP login dialog and ' +
          'button=cancel dismisses it (optionally triggering the cooldown); reset clears any ' +
          'FedCM cooldown so the next sign-in attempt can prompt again.',
      )
      .enum('action', ['enable', 'disable', 'dialog', 'reset'], 'FedCM operation')
      .boolean(
        'disableRejectionDelay',
        'Resolve FedCM promise rejections immediately instead of after the browser delay (enable).',
      )
      .string('dialogId', 'Dialog id reported by FedCm.dialogShown (dialog).')
      .enum(
        'button',
        ['confirm', 'continue', 'cancel'],
        'Dialog button to activate: confirm/continue accept, cancel dismisses (dialog).',
      )
      .boolean('triggerCooldown', 'Start the FedCM cooldown when dismissing (dialog, cancel).')
      .required('action')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_security', (t) =>
    t
      .desc(
        'Adjust certificate error policy through the Security domain. ignore_cert_errors toggles ' +
          'Security.setIgnoreCertificateErrors; override_cert_errors toggles client-side handling ' +
          'of certificate error events; handle_cert_error answers one certificateError event with ' +
          'certificateAction=continue or cancel. State is kept on a persistent session.',
      )
      .enum(
        'action',
        ['ignore_cert_errors', 'override_cert_errors', 'handle_cert_error'],
        'Security operation',
      )
      .boolean('ignore', 'Ignore every certificate error (ignore_cert_errors).')
      .boolean('override', 'Override certificate errors so the client handles them (override).')
      .integer(
        'eventId',
        'Certificate error event id from a Security.certificateError event (handle_cert_error).',
        { minimum: 0 },
      )
      .enum(
        'certificateAction',
        ['continue', 'cancel'],
        'Action for the certificate error (handle_cert_error).',
      )
      .required('action')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_preload', (t) =>
    t
      .desc(
        'Manage speculation rules and the Preload domain. set_rules installs a rule set built ' +
          'from url/ruleType entries, clear removes every installed rule, and enable/disable ' +
          'toggle Preload. Requires a browser build that exposes Preload.setRuleSet; otherwise ' +
          'the call fails with PREREQUISITE. State is kept on a persistent session.',
      )
      .enum('action', ['set_rules', 'clear', 'enable', 'disable'], 'Preload operation')
      .array(
        'rules',
        {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Target URL of the speculation rule.' },
            ruleType: {
              type: 'string',
              description:
                'Optional rule type forwarded to the browser, e.g. prefetch or prerender.',
            },
          },
          required: ['url'],
        },
        'Speculation rules installed by set_rules (at least one required).',
      )
      .required('action')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_bluetooth', (t) =>
    t
      .desc(
        'Emulate the Web Bluetooth environment through BluetoothEmulation. enable takes the ' +
          'simulated central state and LE support; simulate_central changes the central state; ' +
          'simulate_peripheral registers a preconnected peripheral; advertisement injects a scan ' +
          'entry; gatt_service adds/removes a service (remove=true selects removeService); ' +
          'gatt_characteristic adds/removes a characteristic or descriptor; gatt_operation ' +
          'simulates the response for a GATT, characteristic or descriptor operation. Every ' +
          'response names the CDP method used; unsupported builds fail with PREREQUISITE.',
      )
      .enum(
        'action',
        [
          'enable',
          'disable',
          'simulate_central',
          'simulate_peripheral',
          'advertisement',
          'gatt_service',
          'gatt_characteristic',
          'gatt_operation',
        ],
        'Bluetooth emulation operation',
      )
      .enum('state', ['absent', 'powered-off', 'powered-on'], 'Simulated central state.')
      .boolean('leSupported', 'Simulated central supports low-energy (enable, default true).')
      .string('address', 'Peripheral device address, e.g. "09:09:09:09:09:09".')
      .string('name', 'Peripheral display name (simulate_peripheral).')
      .array(
        'manufacturerData',
        {
          type: 'object',
          properties: {
            key: { type: 'integer', description: 'Bluetooth company identifier.' },
            data: { type: 'string', description: 'Manufacturer-specific bytes, base64-encoded.' },
          },
          required: ['key', 'data'],
        },
        'Manufacturer data entries (simulate_peripheral).',
      )
      .array(
        'knownServiceUuids',
        { type: 'string' },
        'Service UUIDs the preconnected peripheral exposes (simulate_peripheral).',
      )
      .object(
        'entry',
        {
          deviceAddress: { type: 'string', description: 'Address of the advertising device.' },
          rssi: { type: 'integer', description: 'Received signal strength in dBm.' },
          scanRecord: {
            type: 'object',
            description:
              'Scan record: optional name, uuids, appearance, txPower and manufacturerData.',
            properties: {
              name: { type: 'string', description: 'Advertised device name.' },
              uuids: { type: 'array', items: { type: 'string' }, description: 'Service UUIDs.' },
              appearance: { type: 'integer', description: 'Device appearance code.' },
              txPower: { type: 'integer', description: 'Transmission power.' },
              manufacturerData: {
                type: 'array',
                description: 'Manufacturer data entries.',
                items: { type: 'object' },
              },
            },
          },
        },
        'Scan entry reported by advertisement.',
        { required: ['deviceAddress', 'rssi'] },
      )
      .string('serviceUuid', 'Service UUID to add (gatt_service).')
      .string('serviceId', 'Service id returned by an earlier add (gatt_service remove).')
      .boolean('remove', 'Remove instead of add (gatt_service, gatt_characteristic).')
      .string('characteristicUuid', 'Characteristic UUID to add (gatt_characteristic).')
      .string(
        'characteristicId',
        'Characteristic id for remove, descriptor add, or characteristic operation.',
      )
      .object(
        'properties',
        {
          broadcast: { type: 'boolean', description: 'Supports broadcast.' },
          read: { type: 'boolean', description: 'Supports reads.' },
          writeWithoutResponse: {
            type: 'boolean',
            description: 'Supports writes without response.',
          },
          write: { type: 'boolean', description: 'Supports writes with response.' },
          notify: { type: 'boolean', description: 'Supports notifications.' },
          indicate: { type: 'boolean', description: 'Supports indications.' },
          authenticatedSignedWrites: { type: 'boolean', description: 'Supports signed writes.' },
          extendedProperties: { type: 'boolean', description: 'Supports extended properties.' },
        },
        'Characteristic properties (gatt_characteristic add).',
      )
      .string('descriptorUuid', 'Descriptor UUID to add (gatt_characteristic).')
      .string('descriptorId', 'Descriptor id for remove or descriptor operation.')
      .enum(
        'type',
        [
          'connection',
          'discovery',
          'read',
          'write',
          'subscribe-to-notifications',
          'unsubscribe-from-notifications',
        ],
        'GATT/characteristic/descriptor operation type (gatt_operation).',
      )
      .integer('code', 'HCI or GATT error code, 0 for success (gatt_operation, default 0).', {
        minimum: 0,
      })
      .string('data', 'Operation payload, base64-encoded (gatt_operation read/write).')
      .required('action')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_smart_card', (t) =>
    t
      .desc(
        'Answer SmartCardEmulation requests from the browser. enable/disable toggle the domain; ' +
          'establish/connect/transmit/disconnect/cancel/release report the result of the matching ' +
          'PC/SC call (SCardEstablishContext, SCardConnect, SCardTransmit, SCardDisconnect, ' +
          'SCardCancel, SCardReleaseContext) for a requestId. Transmit data is base64-encoded. ' +
          'Requires a Chrome build with the experimental SmartCardEmulation domain.',
      )
      .enum(
        'action',
        [
          'enable',
          'disable',
          'establish',
          'connect',
          'transmit',
          'disconnect',
          'cancel',
          'release',
        ],
        'Smart card emulation operation',
      )
      .string('requestId', 'Request id from a SmartCardEmulation event.')
      .integer('contextId', 'PC/SC context id returned by SCardEstablishContext (establish).', {
        minimum: 0,
      })
      .integer('handle', 'Card handle returned by SCardConnect (connect).', { minimum: 0 })
      .enum('activeProtocol', ['t0', 't1', 'raw'], 'Active protocol (connect).')
      .string('data', 'APDU response bytes, base64-encoded (transmit).')
      .required('action')
      .destructive()
      .openWorld(),
  ),

  tool('devtools_device_access', (t) =>
    t
      .desc(
        'Handle DeviceAccess permission prompts. enable/disable toggle the domain, select_prompt ' +
          'answers a DeviceAccess.deviceRequestPrompted event with a chosen device id, and ' +
          'cancel_prompt dismisses it. set_preference is rejected with PREREQUISITE because this ' +
          'protocol version exposes no preference setter.',
      )
      .enum(
        'action',
        ['enable', 'disable', 'select_prompt', 'cancel_prompt', 'set_preference'],
        'Device access operation',
      )
      .string('id', 'Prompt request id from DeviceAccess.deviceRequestPrompted.')
      .string('deviceId', 'Device id chosen from the prompted device list (select_prompt).')
      .required('action')
      .destructive()
      .openWorld(),
  ),
];
