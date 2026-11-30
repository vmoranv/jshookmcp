/**
 * Platform CDP handlers: Storage, ServiceWorker lifecycle, FedCM, Security,
 * Preload, Bluetooth, SmartCard and DeviceAccess.
 *
 * FedCM, Security and Preload keep their enable/override state on a persistent
 * per-page session (feature key), because detaching the session would drop it.
 * Every other surface is a one-shot command on a fresh session.
 */

import { ToolError } from '@errors/ToolError';
import { argBool, argEnum, argString } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsPage } from '../cdp';
import {
  asArray,
  asRecord,
  cdpError,
  readNumber,
  readString,
  withFeatureSession,
  withSession,
} from '../cdp';

const STORAGE_ACTIONS = [
  'usage',
  'clear',
  'shared_list',
  'shared_set',
  'shared_clear',
  'trust_tokens',
  'clear_trust_tokens',
] as const;
const STORAGE_ACTION_SET = new Set(STORAGE_ACTIONS);
const STORAGE_TYPES: ReadonlySet<string> = new Set([
  'cookies',
  'file_systems',
  'indexeddb',
  'local_storage',
  'shader_cache',
  'websql',
  'service_workers',
  'cache_storage',
  'storage_buckets',
  'all',
  'other',
]);

const SERVICE_WORKER_ACTIONS = [
  'start',
  'stop',
  'skip_waiting',
  'deliver_push',
  'dispatch_sync',
] as const;
const SERVICE_WORKER_ACTION_SET = new Set(SERVICE_WORKER_ACTIONS);

const FEDCM_ACTIONS = ['enable', 'disable', 'dialog', 'reset'] as const;
const FEDCM_ACTION_SET = new Set(FEDCM_ACTIONS);
const FEDCM_BUTTONS = ['confirm', 'continue', 'cancel'] as const;
const FEDCM_BUTTON_SET = new Set(FEDCM_BUTTONS);

const SECURITY_ACTIONS = [
  'ignore_cert_errors',
  'override_cert_errors',
  'handle_cert_error',
] as const;
const SECURITY_ACTION_SET = new Set(SECURITY_ACTIONS);
const CERTIFICATE_ACTIONS = ['continue', 'cancel'] as const;
const CERTIFICATE_ACTION_SET = new Set(CERTIFICATE_ACTIONS);

const PRELOAD_ACTIONS = ['set_rules', 'clear', 'enable', 'disable'] as const;
const PRELOAD_ACTION_SET = new Set(PRELOAD_ACTIONS);

const BLUETOOTH_ACTIONS = [
  'enable',
  'disable',
  'simulate_central',
  'simulate_peripheral',
  'advertisement',
  'gatt_service',
  'gatt_characteristic',
  'gatt_operation',
] as const;
const BLUETOOTH_ACTION_SET = new Set(BLUETOOTH_ACTIONS);
const CENTRAL_STATES = ['absent', 'powered-off', 'powered-on'] as const;
const CENTRAL_STATE_SET = new Set(CENTRAL_STATES);
const GATT_OPERATION_TYPES = ['connection', 'discovery'] as const;
const GATT_OPERATION_TYPE_SET = new Set(GATT_OPERATION_TYPES);
const CHARACTERISTIC_OPERATION_TYPES = [
  'read',
  'write',
  'subscribe-to-notifications',
  'unsubscribe-from-notifications',
] as const;
const CHARACTERISTIC_OPERATION_TYPE_SET = new Set(CHARACTERISTIC_OPERATION_TYPES);
const DESCRIPTOR_OPERATION_TYPES = ['read', 'write'] as const;
const DESCRIPTOR_OPERATION_TYPE_SET = new Set(DESCRIPTOR_OPERATION_TYPES);
const CHARACTERISTIC_PROPERTY_NAMES: ReadonlySet<string> = new Set([
  'broadcast',
  'read',
  'writeWithoutResponse',
  'write',
  'notify',
  'indicate',
  'authenticatedSignedWrites',
  'extendedProperties',
]);

const SMART_CARD_ACTIONS = [
  'enable',
  'disable',
  'establish',
  'connect',
  'transmit',
  'disconnect',
  'cancel',
  'release',
] as const;
const SMART_CARD_ACTION_SET = new Set(SMART_CARD_ACTIONS);
const SMART_CARD_PROTOCOLS = ['t0', 't1', 'raw'] as const;
const SMART_CARD_PROTOCOL_SET = new Set(SMART_CARD_PROTOCOLS);

const DEVICE_ACCESS_ACTIONS = [
  'enable',
  'disable',
  'select_prompt',
  'cancel_prompt',
  'set_preference',
] as const;
const DEVICE_ACCESS_ACTION_SET = new Set(DEVICE_ACCESS_ACTIONS);

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

interface PreloadRule {
  readonly url: string;
  readonly ruleType?: string;
}

interface SharedTarget {
  readonly label: Record<string, string>;
  readonly params: Record<string, string>;
}

function invalid(message: string): ToolError {
  return new ToolError('VALIDATION', message);
}

async function sendCdp(
  session: DevtoolsCdpSession,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  try {
    return params === undefined ? await session.send(method) : await session.send(method, params);
  } catch (error) {
    throw cdpError(method, error);
  }
}

function requireAction<T extends string>(
  args: ToolArgs,
  allowed: ReadonlySet<T>,
  toolName: string,
): T {
  const action = argEnum(args, 'action', allowed);
  if (action === undefined) {
    throw invalid(`${toolName} requires "action" (one of: ${[...allowed].join(', ')}).`);
  }
  return action;
}

function requireEnum<T extends string>(args: ToolArgs, key: string, allowed: ReadonlySet<T>): T {
  const value = argEnum(args, key, allowed);
  if (value === undefined) {
    throw invalid(`Missing required argument "${key}" (one of: ${[...allowed].join(', ')}).`);
  }
  return value;
}

function requiredString(args: ToolArgs, key: string): string {
  const value = argString(args, key);
  if (value === undefined || value.trim() === '') {
    throw invalid(`Missing required string argument: "${key}".`);
  }
  return value.trim();
}

function optionalString(args: ToolArgs, key: string): string | undefined {
  const value = argString(args, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function requiredBoolean(args: ToolArgs, key: string): boolean {
  const value = args[key];
  if (typeof value !== 'boolean') {
    throw invalid(`Missing required boolean argument: "${key}".`);
  }
  return value;
}

function integerArg(args: ToolArgs, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid(`"${key}" must be an integer.`);
  }
  return value;
}

function requiredInteger(args: ToolArgs, key: string): number {
  const value = integerArg(args, key);
  if (value === undefined) {
    throw invalid(`Missing required integer argument: "${key}".`);
  }
  return value;
}

function normalizeOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid(`Invalid origin "${raw}": expected scheme://host[:port].`);
  }
  if (parsed.host === '') {
    throw invalid(`Invalid origin "${raw}": missing host.`);
  }
  return `${parsed.protocol}//${parsed.host}`;
}

/** Resolve the `origin` argument, defaulting to the active page origin. */
function resolveOrigin(args: ToolArgs, page: DevtoolsPage): string {
  const provided = optionalString(args, 'origin');
  if (provided !== undefined) return normalizeOrigin(provided);
  const pageUrl = page.url();
  if (pageUrl.trim() === '') {
    throw invalid('origin is required: the active page has no URL.');
  }
  return normalizeOrigin(pageUrl);
}

function normalizeBase64(raw: string, label: string): string {
  const value = raw.trim();
  if (value === '') return '';
  if (!BASE64_PATTERN.test(value) || value.length % 4 !== 0) {
    throw invalid(`${label} must be a base64-encoded string.`);
  }
  return value;
}

function optionalBase64(args: ToolArgs, key: string): string | undefined {
  const value = argString(args, key);
  if (value === undefined) return undefined;
  return normalizeBase64(value, `"${key}"`);
}

function requiredBase64(args: ToolArgs, key: string): string {
  const value = argString(args, key);
  if (value === undefined) {
    throw invalid(`Missing required base64 argument: "${key}".`);
  }
  return normalizeBase64(value, `"${key}"`);
}

function assertAbsoluteUrl(value: string, label: string): void {
  try {
    void new URL(value);
  } catch {
    throw invalid(`${label} must be an absolute URL.`);
  }
}

function parseStringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw invalid(`${label} must be an array of strings.`);
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw invalid(`${label} entries must be non-empty strings.`);
    }
    return entry.trim();
  });
}

function parseStorageTypes(value: unknown): string[] {
  if (value === undefined || value === null) return ['all'];
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid('storageTypes must be a non-empty array of storage type names.');
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || !STORAGE_TYPES.has(entry)) {
      throw invalid(
        `Invalid storage type "${String(entry)}". Expected one of: ` +
          `${[...STORAGE_TYPES].join(', ')}.`,
      );
    }
    return entry;
  });
}

function resolveSharedTarget(args: ToolArgs, page: DevtoolsPage): SharedTarget {
  const storageKey = optionalString(args, 'storageKey');
  if (storageKey !== undefined) {
    return { label: { storageKey }, params: { storageKey } };
  }
  const ownerOrigin = resolveOrigin(args, page);
  return { label: { origin: ownerOrigin }, params: { ownerOrigin } };
}

async function listTrustTokenIssuers(session: DevtoolsCdpSession): Promise<string[]> {
  const result = asRecord(await sendCdp(session, 'Storage.getTrustTokens'));
  const issuers = new Set<string>();
  for (const entry of asArray(result['tokens'])) {
    const issuerOrigin = readString(asRecord(entry), 'issuerOrigin');
    if (issuerOrigin !== undefined) issuers.add(issuerOrigin);
  }
  return [...issuers];
}

/* ── Storage ────────────────────────────────────────────────────────────── */

export async function handleDevtoolsStorage(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(args, STORAGE_ACTION_SET, 'devtools_storage');

    switch (action) {
      case 'usage':
        return withSession(ctx.deps, async (session, page) => {
          const origin = resolveOrigin(args, page);
          const result = asRecord(await sendCdp(session, 'Storage.getUsageAndQuota', { origin }));
          return {
            action,
            origin,
            usage: readNumber(result, 'usage') ?? 0,
            quota: readNumber(result, 'quota') ?? 0,
            overrideActive: result['overrideActive'] === true,
            usageBreakdown: asArray(result['usageBreakdown']).map((entry) => {
              const record = asRecord(entry);
              return {
                storageType: readString(record, 'storageType') ?? 'other',
                usage: readNumber(record, 'usage') ?? 0,
              };
            }),
          };
        });

      case 'clear': {
        const storageTypes = parseStorageTypes(args['storageTypes']);
        return withSession(ctx.deps, async (session, page) => {
          const origin = resolveOrigin(args, page);
          await sendCdp(session, 'Storage.clearDataForOrigin', {
            origin,
            storageTypes: storageTypes.join(','),
          });
          return { action, origin, storageTypes, cleared: true };
        });
      }

      case 'shared_list':
        return withSession(ctx.deps, async (session, page) => {
          const target = resolveSharedTarget(args, page);
          const result = asRecord(
            await sendCdp(session, 'Storage.getSharedStorageEntries', target.params),
          );
          const entries = asArray(result['entries']).map((entry) => {
            const record = asRecord(entry);
            return {
              key: readString(record, 'key') ?? '',
              value: readString(record, 'value') ?? '',
            };
          });
          return { action, ...target.label, entries };
        });

      case 'shared_set': {
        const key = requiredString(args, 'key');
        const value = args['value'];
        if (typeof value !== 'string') {
          throw invalid('shared_set requires a string "value" (it may be empty).');
        }
        const ignoreIfPresent = argBool(args, 'ignoreIfPresent');
        return withSession(ctx.deps, async (session, page) => {
          const target = resolveSharedTarget(args, page);
          const params: Record<string, unknown> = { ...target.params, key, value };
          if (ignoreIfPresent !== undefined) params['ignoreIfPresent'] = ignoreIfPresent;
          await sendCdp(session, 'Storage.setSharedStorageEntry', params);
          return {
            action,
            ...target.label,
            key,
            value,
            ...(ignoreIfPresent === undefined ? {} : { ignoreIfPresent }),
            stored: true,
          };
        });
      }

      case 'shared_clear':
        return withSession(ctx.deps, async (session, page) => {
          const target = resolveSharedTarget(args, page);
          await sendCdp(session, 'Storage.clearSharedStorageEntries', target.params);
          return { action, ...target.label, cleared: true };
        });

      case 'trust_tokens':
        return withSession(ctx.deps, async (session) => {
          const result = asRecord(await sendCdp(session, 'Storage.getTrustTokens'));
          return {
            action,
            tokens: asArray(result['tokens']).map((entry) => {
              const record = asRecord(entry);
              return {
                issuerOrigin: readString(record, 'issuerOrigin') ?? '',
                count: readNumber(record, 'count') ?? 0,
              };
            }),
          };
        });

      case 'clear_trust_tokens': {
        const issuerArg = optionalString(args, 'issuer');
        const issuerOrigin = issuerArg === undefined ? undefined : normalizeOrigin(issuerArg);
        return withSession(ctx.deps, async (session) => {
          const issuers =
            issuerOrigin === undefined ? await listTrustTokenIssuers(session) : [issuerOrigin];
          const clearedIssuers: string[] = [];
          let didDeleteTokens = false;
          for (const issuer of issuers) {
            const result = asRecord(
              await sendCdp(session, 'Storage.clearTrustTokens', { issuerOrigin: issuer }),
            );
            if (result['didDeleteTokens'] === true) {
              didDeleteTokens = true;
              clearedIssuers.push(issuer);
            }
          }
          return { action, issuers, clearedIssuers, didDeleteTokens };
        });
      }

      default:
        throw invalid(`Unsupported storage action "${String(action)}".`);
    }
  });
}

/* ── ServiceWorker lifecycle ────────────────────────────────────────────── */

export async function handleDevtoolsServiceWorkerLifecycle(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(
      args,
      SERVICE_WORKER_ACTION_SET,
      'devtools_service_worker_lifecycle',
    );

    switch (action) {
      case 'start': {
        const scopeURL = requiredString(args, 'scopeURL');
        assertAbsoluteUrl(scopeURL, 'scopeURL');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'ServiceWorker.startWorker', { scopeURL }),
        );
        return { action, scopeURL, started: true };
      }

      case 'stop': {
        const versionId = requiredString(args, 'versionId');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'ServiceWorker.stopWorker', { versionId }),
        );
        return { action, versionId, stopped: true };
      }

      case 'skip_waiting': {
        const scopeURL = requiredString(args, 'scopeURL');
        assertAbsoluteUrl(scopeURL, 'scopeURL');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'ServiceWorker.skipWaiting', { scopeURL }),
        );
        return { action, scopeURL, skipped: true };
      }

      case 'deliver_push': {
        const registrationId = requiredString(args, 'registrationId');
        const data = optionalBase64(args, 'data') ?? '';
        return withSession(ctx.deps, async (session, page) => {
          const origin = resolveOrigin(args, page);
          await sendCdp(session, 'ServiceWorker.deliverPushMessage', {
            origin,
            registrationId,
            data,
          });
          return { action, origin, registrationId, delivered: true };
        });
      }

      case 'dispatch_sync': {
        const registrationId = requiredString(args, 'registrationId');
        const tag = requiredString(args, 'tag');
        const lastChance = argBool(args, 'lastChance', false);
        return withSession(ctx.deps, async (session, page) => {
          const origin = resolveOrigin(args, page);
          await sendCdp(session, 'ServiceWorker.dispatchSyncEvent', {
            origin,
            registrationId,
            tag,
            lastChance,
          });
          return { action, origin, registrationId, tag, lastChance, dispatched: true };
        });
      }

      default:
        throw invalid(`Unsupported ServiceWorker action "${String(action)}".`);
    }
  });
}

/* ── FedCM ──────────────────────────────────────────────────────────────── */

export async function handleDevtoolsFedcm(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(args, FEDCM_ACTION_SET, 'devtools_fedcm');

    return withFeatureSession(ctx, 'fedcm', async (session) => {
      switch (action) {
        case 'enable': {
          const disableRejectionDelay = argBool(args, 'disableRejectionDelay');
          const params = disableRejectionDelay === undefined ? {} : { disableRejectionDelay };
          await sendCdp(session, 'FedCm.enable', params);
          return {
            action,
            method: 'FedCm.enable',
            enabled: true,
            ...(disableRejectionDelay === undefined ? {} : { disableRejectionDelay }),
          };
        }

        case 'disable':
          await sendCdp(session, 'FedCm.disable');
          return { action, method: 'FedCm.disable', enabled: false };

        case 'dialog': {
          const dialogId = requiredString(args, 'dialogId');
          const button = requireEnum(args, 'button', FEDCM_BUTTON_SET);
          if (button === 'cancel') {
            const triggerCooldown = argBool(args, 'triggerCooldown');
            const params: Record<string, unknown> = { dialogId };
            if (triggerCooldown !== undefined) params['triggerCooldown'] = triggerCooldown;
            await sendCdp(session, 'FedCm.dismissDialog', params);
            return {
              action,
              dialogId,
              button,
              method: 'FedCm.dismissDialog',
              dismissed: true,
            };
          }
          await sendCdp(session, 'FedCm.clickDialogButton', {
            dialogId,
            dialogButton: 'ConfirmIdpLoginContinue',
          });
          return {
            action,
            dialogId,
            button,
            method: 'FedCm.clickDialogButton',
            dialogButton: 'ConfirmIdpLoginContinue',
            clicked: true,
          };
        }

        case 'reset':
          await sendCdp(session, 'FedCm.resetCooldown');
          return { action, reset: true };

        default:
          throw invalid(`Unsupported FedCM action "${String(action)}".`);
      }
    });
  });
}

/* ── Security ───────────────────────────────────────────────────────────── */

export async function handleDevtoolsSecurity(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(args, SECURITY_ACTION_SET, 'devtools_security');

    return withFeatureSession(ctx, 'security', async (session) => {
      switch (action) {
        case 'ignore_cert_errors': {
          const ignore = requiredBoolean(args, 'ignore');
          await sendCdp(session, 'Security.setIgnoreCertificateErrors', { ignore });
          return { action, ignore };
        }

        case 'override_cert_errors': {
          const override = requiredBoolean(args, 'override');
          await sendCdp(session, 'Security.setOverrideCertificateErrors', { override });
          return { action, override };
        }

        case 'handle_cert_error': {
          const eventId = requiredInteger(args, 'eventId');
          const certificateAction = requireEnum(args, 'certificateAction', CERTIFICATE_ACTION_SET);
          await sendCdp(session, 'Security.handleCertificateError', {
            eventId,
            action: certificateAction,
          });
          return { action, eventId, certificateAction };
        }

        default:
          throw invalid(`Unsupported security action "${String(action)}".`);
      }
    });
  });
}

/* ── Preload ────────────────────────────────────────────────────────────── */

function parsePreloadRules(value: unknown): PreloadRule[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid('set_rules requires a non-empty "rules" array.');
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw invalid(`rules[${index}] must be an object with a url.`);
    }
    const record = asRecord(entry);
    const url = readString(record, 'url');
    if (url === undefined || url.trim() === '') {
      throw invalid(`rules[${index}].url is required.`);
    }
    assertAbsoluteUrl(url, `rules[${index}].url`);
    const ruleType = readString(record, 'ruleType');
    if (record['ruleType'] !== undefined && ruleType === undefined) {
      throw invalid(`rules[${index}].ruleType must be a string.`);
    }
    return ruleType === undefined ? { url } : { url, ruleType };
  });
}

export async function handleDevtoolsPreload(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(args, PRELOAD_ACTION_SET, 'devtools_preload');

    return withFeatureSession(ctx, 'preload', async (session) => {
      switch (action) {
        case 'set_rules': {
          const rules = parsePreloadRules(args['rules']);
          await sendCdp(session, 'Preload.setRuleSet', { rules });
          return { action, rules, applied: true };
        }

        case 'clear':
          await sendCdp(session, 'Preload.setRuleSet', { rules: [] });
          return { action, rules: [], cleared: true };

        case 'enable':
          await sendCdp(session, 'Preload.enable');
          return { action, method: 'Preload.enable', enabled: true };

        case 'disable':
          await sendCdp(session, 'Preload.disable');
          return { action, method: 'Preload.disable', enabled: false };

        default:
          throw invalid(`Unsupported Preload action "${String(action)}".`);
      }
    });
  });
}

/* ── Bluetooth emulation ────────────────────────────────────────────────── */

function parseManufacturerData(
  value: unknown,
  label: string,
): Array<{ key: number; data: string }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw invalid(`${label} must be an array of {key,data} entries.`);
  }
  return value.map((entry, index) => {
    const record = asRecord(entry);
    const key = record['key'];
    if (typeof key !== 'number' || !Number.isInteger(key) || key < 0) {
      throw invalid(`${label}[${index}].key must be a non-negative integer.`);
    }
    const data = record['data'];
    if (typeof data !== 'string') {
      throw invalid(`${label}[${index}].data must be a base64 string.`);
    }
    return { key, data: normalizeBase64(data, `${label}[${index}].data`) };
  });
}

function parseScanRecord(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid('entry.scanRecord must be an object.');
  }
  const record = asRecord(value);
  const scanRecord: Record<string, unknown> = {};
  if (record['name'] !== undefined) {
    const name = readString(record, 'name');
    if (name === undefined) throw invalid('entry.scanRecord.name must be a string.');
    scanRecord['name'] = name;
  }
  if (record['uuids'] !== undefined) {
    scanRecord['uuids'] = parseStringArray(record['uuids'], 'entry.scanRecord.uuids');
  }
  for (const key of ['appearance', 'txPower'] as const) {
    const numberValue = record[key];
    if (numberValue === undefined) continue;
    if (typeof numberValue !== 'number' || !Number.isInteger(numberValue)) {
      throw invalid(`entry.scanRecord.${key} must be an integer.`);
    }
    scanRecord[key] = numberValue;
  }
  if (record['manufacturerData'] !== undefined) {
    scanRecord['manufacturerData'] = parseManufacturerData(
      record['manufacturerData'],
      'entry.scanRecord.manufacturerData',
    );
  }
  return scanRecord;
}

function parseAdvertisement(value: unknown): {
  deviceAddress: string;
  rssi: number;
  scanRecord: Record<string, unknown>;
} {
  if (value === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid('advertisement requires an "entry" object with deviceAddress and rssi.');
  }
  const entry = asRecord(value);
  const deviceAddress = readString(entry, 'deviceAddress');
  if (deviceAddress === undefined || deviceAddress.trim() === '') {
    throw invalid('entry.deviceAddress is required.');
  }
  const rssi = readNumber(entry, 'rssi');
  if (rssi === undefined || !Number.isInteger(rssi)) {
    throw invalid('entry.rssi must be an integer.');
  }
  return {
    deviceAddress: deviceAddress.trim(),
    rssi,
    scanRecord: parseScanRecord(entry['scanRecord']),
  };
}

function parseCharacteristicProperties(value: unknown): Record<string, boolean> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('properties must be an object of boolean characteristic flags.');
  }
  const properties: Record<string, boolean> = {};
  for (const [name, flag] of Object.entries(asRecord(value))) {
    if (!CHARACTERISTIC_PROPERTY_NAMES.has(name)) {
      throw invalid(
        `Unknown characteristic property "${name}". Expected one of: ` +
          `${[...CHARACTERISTIC_PROPERTY_NAMES].join(', ')}.`,
      );
    }
    if (typeof flag !== 'boolean') {
      throw invalid(`properties.${name} must be a boolean.`);
    }
    properties[name] = flag;
  }
  return properties;
}

export async function handleDevtoolsBluetooth(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(args, BLUETOOTH_ACTION_SET, 'devtools_bluetooth');

    switch (action) {
      case 'enable': {
        const state = argEnum(args, 'state', CENTRAL_STATE_SET, 'powered-on');
        const leSupported = argBool(args, 'leSupported', true);
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'BluetoothEmulation.enable', { state, leSupported }),
        );
        return { action, method: 'BluetoothEmulation.enable', state, leSupported };
      }

      case 'disable':
        await withSession(ctx.deps, (session) => sendCdp(session, 'BluetoothEmulation.disable'));
        return { action, method: 'BluetoothEmulation.disable', enabled: false };

      case 'simulate_central': {
        const state = requireEnum(args, 'state', CENTRAL_STATE_SET);
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'BluetoothEmulation.setSimulatedCentralState', { state }),
        );
        return { action, method: 'BluetoothEmulation.setSimulatedCentralState', state };
      }

      case 'simulate_peripheral': {
        const address = requiredString(args, 'address');
        const name = requiredString(args, 'name');
        const manufacturerData = parseManufacturerData(
          args['manufacturerData'],
          'manufacturerData',
        );
        const knownServiceUuids = parseStringArray(args['knownServiceUuids'], 'knownServiceUuids');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'BluetoothEmulation.simulatePreconnectedPeripheral', {
            address,
            name,
            manufacturerData,
            knownServiceUuids,
          }),
        );
        return {
          action,
          method: 'BluetoothEmulation.simulatePreconnectedPeripheral',
          address,
          name,
        };
      }

      case 'advertisement': {
        const entry = parseAdvertisement(args['entry']);
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'BluetoothEmulation.simulateAdvertisement', { entry }),
        );
        return {
          action,
          method: 'BluetoothEmulation.simulateAdvertisement',
          deviceAddress: entry.deviceAddress,
        };
      }

      case 'gatt_service': {
        const remove = argBool(args, 'remove', false);
        if (remove) {
          const serviceId = requiredString(args, 'serviceId');
          await withSession(ctx.deps, (session) =>
            sendCdp(session, 'BluetoothEmulation.removeService', { serviceId }),
          );
          return {
            action,
            method: 'BluetoothEmulation.removeService',
            serviceId,
            removed: true,
          };
        }
        const address = requiredString(args, 'address');
        const serviceUuid = requiredString(args, 'serviceUuid');
        return withSession(ctx.deps, async (session) => {
          const result = asRecord(
            await sendCdp(session, 'BluetoothEmulation.addService', { address, serviceUuid }),
          );
          return {
            action,
            method: 'BluetoothEmulation.addService',
            address,
            serviceUuid,
            serviceId: readString(result, 'serviceId'),
          };
        });
      }

      case 'gatt_characteristic': {
        const remove = argBool(args, 'remove', false);
        const descriptorUuid = optionalString(args, 'descriptorUuid');
        const descriptorId = optionalString(args, 'descriptorId');
        if (remove) {
          if (descriptorId !== undefined) {
            await withSession(ctx.deps, (session) =>
              sendCdp(session, 'BluetoothEmulation.removeDescriptor', { descriptorId }),
            );
            return {
              action,
              method: 'BluetoothEmulation.removeDescriptor',
              descriptorId,
              removed: true,
            };
          }
          const characteristicId = requiredString(args, 'characteristicId');
          await withSession(ctx.deps, (session) =>
            sendCdp(session, 'BluetoothEmulation.removeCharacteristic', { characteristicId }),
          );
          return {
            action,
            method: 'BluetoothEmulation.removeCharacteristic',
            characteristicId,
            removed: true,
          };
        }
        if (descriptorId !== undefined && descriptorUuid === undefined) {
          throw invalid('descriptorId selects a removal; pass remove=true.');
        }
        if (descriptorUuid !== undefined) {
          const characteristicId = requiredString(args, 'characteristicId');
          return withSession(ctx.deps, async (session) => {
            const result = asRecord(
              await sendCdp(session, 'BluetoothEmulation.addDescriptor', {
                characteristicId,
                descriptorUuid,
              }),
            );
            return {
              action,
              method: 'BluetoothEmulation.addDescriptor',
              characteristicId,
              descriptorUuid,
              descriptorId: readString(result, 'descriptorId'),
            };
          });
        }
        const serviceId = requiredString(args, 'serviceId');
        const characteristicUuid = requiredString(args, 'characteristicUuid');
        const properties = parseCharacteristicProperties(args['properties']);
        return withSession(ctx.deps, async (session) => {
          const result = asRecord(
            await sendCdp(session, 'BluetoothEmulation.addCharacteristic', {
              serviceId,
              characteristicUuid,
              properties,
            }),
          );
          return {
            action,
            method: 'BluetoothEmulation.addCharacteristic',
            serviceId,
            characteristicUuid,
            characteristicId: readString(result, 'characteristicId'),
          };
        });
      }

      case 'gatt_operation': {
        const code = integerArg(args, 'code') ?? 0;
        const data = optionalBase64(args, 'data');
        const characteristicId = optionalString(args, 'characteristicId');
        if (characteristicId !== undefined) {
          const type = requireEnum(args, 'type', CHARACTERISTIC_OPERATION_TYPE_SET);
          const params: Record<string, unknown> = { characteristicId, type, code };
          if (data !== undefined) params['data'] = data;
          await withSession(ctx.deps, (session) =>
            sendCdp(session, 'BluetoothEmulation.simulateCharacteristicOperationResponse', params),
          );
          return {
            action,
            method: 'BluetoothEmulation.simulateCharacteristicOperationResponse',
            characteristicId,
            type,
            code,
          };
        }
        const descriptorId = optionalString(args, 'descriptorId');
        if (descriptorId !== undefined) {
          const type = requireEnum(args, 'type', DESCRIPTOR_OPERATION_TYPE_SET);
          const params: Record<string, unknown> = { descriptorId, type, code };
          if (data !== undefined) params['data'] = data;
          await withSession(ctx.deps, (session) =>
            sendCdp(session, 'BluetoothEmulation.simulateDescriptorOperationResponse', params),
          );
          return {
            action,
            method: 'BluetoothEmulation.simulateDescriptorOperationResponse',
            descriptorId,
            type,
            code,
          };
        }
        const address = requiredString(args, 'address');
        const type = requireEnum(args, 'type', GATT_OPERATION_TYPE_SET);
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'BluetoothEmulation.simulateGATTOperationResponse', {
            address,
            type,
            code,
          }),
        );
        return {
          action,
          method: 'BluetoothEmulation.simulateGATTOperationResponse',
          address,
          type,
          code,
        };
      }

      default:
        throw invalid(`Unsupported Bluetooth action "${String(action)}".`);
    }
  });
}

/* ── SmartCard emulation ────────────────────────────────────────────────── */

export async function handleDevtoolsSmartCard(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(args, SMART_CARD_ACTION_SET, 'devtools_smart_card');

    switch (action) {
      case 'enable':
        await withSession(ctx.deps, (session) => sendCdp(session, 'SmartCardEmulation.enable'));
        return { action, method: 'SmartCardEmulation.enable', enabled: true };

      case 'disable':
        await withSession(ctx.deps, (session) => sendCdp(session, 'SmartCardEmulation.disable'));
        return { action, method: 'SmartCardEmulation.disable', enabled: false };

      case 'establish': {
        const requestId = requiredString(args, 'requestId');
        const contextId = requiredInteger(args, 'contextId');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'SmartCardEmulation.reportEstablishContextResult', {
            requestId,
            contextId,
          }),
        );
        return {
          action,
          method: 'SmartCardEmulation.reportEstablishContextResult',
          requestId,
          contextId,
        };
      }

      case 'connect': {
        const requestId = requiredString(args, 'requestId');
        const handle = requiredInteger(args, 'handle');
        const activeProtocol = argEnum(args, 'activeProtocol', SMART_CARD_PROTOCOL_SET);
        const params: Record<string, unknown> = { requestId, handle };
        if (activeProtocol !== undefined) params['activeProtocol'] = activeProtocol;
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'SmartCardEmulation.reportConnectResult', params),
        );
        return {
          action,
          method: 'SmartCardEmulation.reportConnectResult',
          requestId,
          handle,
          ...(activeProtocol === undefined ? {} : { activeProtocol }),
        };
      }

      case 'transmit': {
        const requestId = requiredString(args, 'requestId');
        const data = requiredBase64(args, 'data');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'SmartCardEmulation.reportDataResult', { requestId, data }),
        );
        return {
          action,
          method: 'SmartCardEmulation.reportDataResult',
          requestId,
          byteLength: data.length,
        };
      }

      case 'disconnect':
      case 'cancel': {
        const requestId = requiredString(args, 'requestId');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'SmartCardEmulation.reportPlainResult', { requestId }),
        );
        return {
          action,
          method: 'SmartCardEmulation.reportPlainResult',
          requestId,
          acknowledged: true,
        };
      }

      case 'release': {
        const requestId = requiredString(args, 'requestId');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'SmartCardEmulation.reportReleaseContextResult', { requestId }),
        );
        return {
          action,
          method: 'SmartCardEmulation.reportReleaseContextResult',
          requestId,
          released: true,
        };
      }

      default:
        throw invalid(`Unsupported smart card action "${String(action)}".`);
    }
  });
}

/* ── DeviceAccess ───────────────────────────────────────────────────────── */

export async function handleDevtoolsDeviceAccess(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requireAction(args, DEVICE_ACCESS_ACTION_SET, 'devtools_device_access');

    switch (action) {
      case 'enable':
        await withSession(ctx.deps, (session) => sendCdp(session, 'DeviceAccess.enable'));
        return { action, method: 'DeviceAccess.enable', enabled: true };

      case 'disable':
        await withSession(ctx.deps, (session) => sendCdp(session, 'DeviceAccess.disable'));
        return { action, method: 'DeviceAccess.disable', enabled: false };

      case 'select_prompt': {
        const id = requiredString(args, 'id');
        const deviceId = requiredString(args, 'deviceId');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'DeviceAccess.selectPrompt', { id, deviceId }),
        );
        return { action, method: 'DeviceAccess.selectPrompt', id, deviceId, selected: true };
      }

      case 'cancel_prompt': {
        const id = requiredString(args, 'id');
        await withSession(ctx.deps, (session) =>
          sendCdp(session, 'DeviceAccess.cancelPrompt', { id }),
        );
        return { action, method: 'DeviceAccess.cancelPrompt', id, cancelled: true };
      }

      case 'set_preference':
        throw new ToolError(
          'PREREQUISITE',
          'DeviceAccess.set_preference is unavailable: this protocol version exposes only ' +
            'enable, disable, selectPrompt and cancelPrompt.',
          { details: { domain: 'DeviceAccess', action } },
        );

      default:
        throw invalid(`Unsupported device access action "${String(action)}".`);
    }
  });
}
