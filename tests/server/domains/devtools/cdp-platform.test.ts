import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import {
  handleDevtoolsBluetooth,
  handleDevtoolsDeviceAccess,
  handleDevtoolsFedcm,
  handleDevtoolsPreload,
  handleDevtoolsSecurity,
  handleDevtoolsServiceWorkerLifecycle,
  handleDevtoolsSmartCard,
  handleDevtoolsStorage,
} from '@server/domains/devtools/handlers/cdp-platform';
import { cdpPlatformToolDefinitions } from '@server/domains/devtools/definitions.cdp-platform';
import type { ToolArgs, ToolResponse } from '@server/types';
import { TEST_URLS } from '@tests/shared/test-urls';

const ORIGIN = TEST_URLS.test;
const ISSUER = TEST_URLS.other;
import { getResponseText, parseJson } from '@tests/test-utils';

type SendHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface FakeSession {
  readonly session: DevtoolsCdpSession;
  readonly send: Mock;
  readonly detach: Mock;
}

function createFakeSession(handler?: SendHandler): FakeSession {
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler ? handler(method, params) : {},
  );
  const detach = vi.fn(async () => undefined);
  const session: DevtoolsCdpSession = {
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on: () => undefined,
    detach: () => detach(),
  };
  return { session, send, detach };
}

function createContext(session: DevtoolsCdpSession): {
  ctx: DevtoolsContext;
  createSession: Mock;
} {
  const createSession = vi.fn(async () => session);
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: createSession,
    evaluate: async () => undefined,
  };
  return {
    ctx: {
      deps: { getPage: async () => page },
      state: createDevtoolsState(),
    },
    createSession,
  };
}

interface Payload {
  success: boolean;
  code?: string;
  error?: string;
  [key: string]: unknown;
}

type Handler = (ctx: DevtoolsContext, args: ToolArgs) => Promise<ToolResponse>;

async function call(
  handler: Handler,
  ctx: DevtoolsContext,
  args: Record<string, unknown> = {},
): Promise<Payload> {
  return parseJson<Payload>(getResponseText(await handler(ctx, args)));
}

function expectValidation(payload: Payload): void {
  expect(payload.success).toBe(false);
  expect(payload.code).toBe('VALIDATION');
}

describe('devtools_storage', () => {
  it('reports usage and quota for the active page origin', async () => {
    const fake = createFakeSession(async (method) => {
      if (method !== 'Storage.getUsageAndQuota') return {};
      return {
        usage: 1024,
        quota: 4096,
        overrideActive: true,
        usageBreakdown: [{ storageType: 'local_storage', usage: 512 }],
      };
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(handleDevtoolsStorage, ctx, { action: 'usage' });

    expect(payload.success).toBe(true);
    expect(fake.send).toHaveBeenCalledWith('Storage.getUsageAndQuota', {
      origin: TEST_URLS.root,
    });
    expect(payload['origin']).toBe(TEST_URLS.root);
    expect(payload['usage']).toBe(1024);
    expect(payload['quota']).toBe(4096);
    expect(payload['overrideActive']).toBe(true);
    expect(payload['usageBreakdown']).toEqual([{ storageType: 'local_storage', usage: 512 }]);
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it('clears the requested storage types, normalizing the origin', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call(handleDevtoolsStorage, ctx, {
      action: 'clear',
      origin: `${ORIGIN}:443/some/path`,
      storageTypes: ['cookies', 'local_storage'],
    });

    expect(payload.success).toBe(true);
    expect(fake.send).toHaveBeenCalledWith('Storage.clearDataForOrigin', {
      origin: ORIGIN,
      storageTypes: 'cookies,local_storage',
    });
    expect(payload['cleared']).toBe(true);
  });

  it('defaults clear to every storage type', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    await call(handleDevtoolsStorage, ctx, { action: 'clear' });

    expect(fake.send).toHaveBeenCalledWith('Storage.clearDataForOrigin', {
      origin: TEST_URLS.root,
      storageTypes: 'all',
    });
  });

  it('lists Shared Storage entries by owner origin or storage key', async () => {
    const fake = createFakeSession(async (method) => {
      if (method !== 'Storage.getSharedStorageEntries') return {};
      return { entries: [{ key: 'alpha', value: 'one' }] };
    });
    const { ctx } = createContext(fake.session);

    const byOrigin = await call(handleDevtoolsStorage, ctx, {
      action: 'shared_list',
      origin: ORIGIN,
    });
    expect(fake.send).toHaveBeenCalledWith('Storage.getSharedStorageEntries', {
      ownerOrigin: ORIGIN,
    });
    expect(byOrigin['entries']).toEqual([{ key: 'alpha', value: 'one' }]);

    await call(handleDevtoolsStorage, ctx, {
      action: 'shared_list',
      storageKey: `${ORIGIN}/^0`,
    });
    expect(fake.send).toHaveBeenLastCalledWith('Storage.getSharedStorageEntries', {
      storageKey: `${ORIGIN}/^0`,
    });
  });

  it('writes and clears Shared Storage entries', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    await call(handleDevtoolsStorage, ctx, {
      action: 'shared_set',
      origin: ORIGIN,
      key: 'alpha',
      value: '',
      ignoreIfPresent: true,
    });
    expect(fake.send).toHaveBeenCalledWith('Storage.setSharedStorageEntry', {
      ownerOrigin: ORIGIN,
      key: 'alpha',
      value: '',
      ignoreIfPresent: true,
    });

    await call(handleDevtoolsStorage, ctx, {
      action: 'shared_clear',
      origin: ORIGIN,
    });
    expect(fake.send).toHaveBeenCalledWith('Storage.clearSharedStorageEntries', {
      ownerOrigin: ORIGIN,
    });
  });

  it('lists Trust Tokens and clears one issuer or all issuers', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Storage.getTrustTokens') {
        return { tokens: [{ issuerOrigin: ISSUER, count: 3 }] };
      }
      if (method === 'Storage.clearTrustTokens') return { didDeleteTokens: true };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const listed = await call(handleDevtoolsStorage, ctx, { action: 'trust_tokens' });
    expect(listed['tokens']).toEqual([{ issuerOrigin: ISSUER, count: 3 }]);

    const one = await call(handleDevtoolsStorage, ctx, {
      action: 'clear_trust_tokens',
      issuer: ISSUER,
    });
    expect(fake.send).toHaveBeenCalledWith('Storage.clearTrustTokens', {
      issuerOrigin: ISSUER,
    });
    expect(one['didDeleteTokens']).toBe(true);

    const all = await call(handleDevtoolsStorage, ctx, { action: 'clear_trust_tokens' });
    expect(all['issuers']).toEqual([ISSUER]);
    expect(all['clearedIssuers']).toEqual([ISSUER]);
  });

  it('rejects invalid origins, storage types and missing values', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    expectValidation(
      await call(handleDevtoolsStorage, ctx, { action: 'usage', origin: 'about:blank' }),
    );
    expectValidation(
      await call(handleDevtoolsStorage, ctx, { action: 'clear', storageTypes: ['bogus'] }),
    );
    expectValidation(
      await call(handleDevtoolsStorage, ctx, {
        action: 'shared_set',
        origin: ORIGIN,
        key: 'alpha',
      }),
    );
    expectValidation(await call(handleDevtoolsStorage, ctx, { action: 'unknown' }));
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_service_worker_lifecycle', () => {
  it('maps every lifecycle action to its ServiceWorker method', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);
    const scopeURL = `${ORIGIN}/sw.js`;

    await call(handleDevtoolsServiceWorkerLifecycle, ctx, { action: 'start', scopeURL });
    expect(fake.send).toHaveBeenCalledWith('ServiceWorker.startWorker', { scopeURL });

    await call(handleDevtoolsServiceWorkerLifecycle, ctx, {
      action: 'stop',
      versionId: 'v1',
    });
    expect(fake.send).toHaveBeenCalledWith('ServiceWorker.stopWorker', { versionId: 'v1' });

    await call(handleDevtoolsServiceWorkerLifecycle, ctx, { action: 'skip_waiting', scopeURL });
    expect(fake.send).toHaveBeenCalledWith('ServiceWorker.skipWaiting', { scopeURL });

    await call(handleDevtoolsServiceWorkerLifecycle, ctx, {
      action: 'deliver_push',
      origin: ORIGIN,
      registrationId: 'reg-1',
      data: 'aGVsbG8=',
    });
    expect(fake.send).toHaveBeenCalledWith('ServiceWorker.deliverPushMessage', {
      origin: ORIGIN,
      registrationId: 'reg-1',
      data: 'aGVsbG8=',
    });

    await call(handleDevtoolsServiceWorkerLifecycle, ctx, {
      action: 'dispatch_sync',
      registrationId: 'reg-1',
      tag: 'sync-tag',
    });
    expect(fake.send).toHaveBeenCalledWith('ServiceWorker.dispatchSyncEvent', {
      origin: TEST_URLS.root,
      registrationId: 'reg-1',
      tag: 'sync-tag',
      lastChance: false,
    });
  });

  it('validates scope, version, registration and Base64 payloads', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    expectValidation(await call(handleDevtoolsServiceWorkerLifecycle, ctx, { action: 'start' }));
    expectValidation(await call(handleDevtoolsServiceWorkerLifecycle, ctx, { action: 'stop' }));
    expectValidation(
      await call(handleDevtoolsServiceWorkerLifecycle, ctx, {
        action: 'start',
        scopeURL: 'not-a-url',
      }),
    );
    expectValidation(
      await call(handleDevtoolsServiceWorkerLifecycle, ctx, {
        action: 'deliver_push',
        registrationId: 'reg-1',
        data: '***',
      }),
    );
    expectValidation(
      await call(handleDevtoolsServiceWorkerLifecycle, ctx, { action: 'dispatch_sync' }),
    );
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_fedcm', () => {
  it('keeps one feature session for enable and dialog actions', async () => {
    const fake = createFakeSession();
    const { ctx, createSession } = createContext(fake.session);

    await call(handleDevtoolsFedcm, ctx, { action: 'enable', disableRejectionDelay: true });
    expect(fake.send).toHaveBeenCalledWith('FedCm.enable', { disableRejectionDelay: true });

    await call(handleDevtoolsFedcm, ctx, {
      action: 'dialog',
      dialogId: 'dialog-1',
      button: 'confirm',
    });
    expect(fake.send).toHaveBeenCalledWith('FedCm.clickDialogButton', {
      dialogId: 'dialog-1',
      dialogButton: 'ConfirmIdpLoginContinue',
    });

    await call(handleDevtoolsFedcm, ctx, {
      action: 'dialog',
      dialogId: 'dialog-2',
      button: 'cancel',
      triggerCooldown: true,
    });
    expect(fake.send).toHaveBeenCalledWith('FedCm.dismissDialog', {
      dialogId: 'dialog-2',
      triggerCooldown: true,
    });

    await call(handleDevtoolsFedcm, ctx, { action: 'reset' });
    expect(fake.send).toHaveBeenCalledWith('FedCm.resetCooldown');

    await call(handleDevtoolsFedcm, ctx, { action: 'disable' });
    expect(fake.send).toHaveBeenCalledWith('FedCm.disable');

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('validates dialog ids and buttons', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    expectValidation(await call(handleDevtoolsFedcm, ctx, { action: 'dialog', button: 'confirm' }));
    expectValidation(
      await call(handleDevtoolsFedcm, ctx, {
        action: 'dialog',
        dialogId: 'dialog-1',
        button: 'ok',
      }),
    );
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_security', () => {
  it('maps certificate policy actions on a persistent session', async () => {
    const fake = createFakeSession();
    const { ctx, createSession } = createContext(fake.session);

    await call(handleDevtoolsSecurity, ctx, { action: 'ignore_cert_errors', ignore: true });
    expect(fake.send).toHaveBeenCalledWith('Security.setIgnoreCertificateErrors', {
      ignore: true,
    });

    await call(handleDevtoolsSecurity, ctx, { action: 'override_cert_errors', override: false });
    expect(fake.send).toHaveBeenCalledWith('Security.setOverrideCertificateErrors', {
      override: false,
    });

    await call(handleDevtoolsSecurity, ctx, {
      action: 'handle_cert_error',
      eventId: 7,
      certificateAction: 'cancel',
    });
    expect(fake.send).toHaveBeenCalledWith('Security.handleCertificateError', {
      eventId: 7,
      action: 'cancel',
    });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('requires ignore/override booleans and an event id', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    expectValidation(await call(handleDevtoolsSecurity, ctx, { action: 'ignore_cert_errors' }));
    expectValidation(await call(handleDevtoolsSecurity, ctx, { action: 'override_cert_errors' }));
    expectValidation(
      await call(handleDevtoolsSecurity, ctx, {
        action: 'handle_cert_error',
        certificateAction: 'continue',
      }),
    );
    expectValidation(
      await call(handleDevtoolsSecurity, ctx, {
        action: 'handle_cert_error',
        eventId: 7,
        certificateAction: 'later',
      }),
    );
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_preload', () => {
  it('installs and clears speculation rules', async () => {
    const fake = createFakeSession();
    const { ctx, createSession } = createContext(fake.session);

    const rules = [{ url: `${ORIGIN}/next`, ruleType: 'prefetch' }];
    await call(handleDevtoolsPreload, ctx, { action: 'set_rules', rules });
    expect(fake.send).toHaveBeenCalledWith('Preload.setRuleSet', { rules });

    await call(handleDevtoolsPreload, ctx, { action: 'clear' });
    expect(fake.send).toHaveBeenLastCalledWith('Preload.setRuleSet', { rules: [] });

    await call(handleDevtoolsPreload, ctx, { action: 'enable' });
    expect(fake.send).toHaveBeenCalledWith('Preload.enable');

    await call(handleDevtoolsPreload, ctx, { action: 'disable' });
    expect(fake.send).toHaveBeenCalledWith('Preload.disable');

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('rejects empty rule sets and relative rule URLs', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    expectValidation(await call(handleDevtoolsPreload, ctx, { action: 'set_rules', rules: [] }));
    expectValidation(
      await call(handleDevtoolsPreload, ctx, {
        action: 'set_rules',
        rules: [{ url: '/relative' }],
      }),
    );
    expectValidation(
      await call(handleDevtoolsPreload, ctx, {
        action: 'set_rules',
        rules: [{ url: `${ORIGIN}/a`, ruleType: 4 }],
      }),
    );
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_bluetooth', () => {
  it('enables, disables and changes the simulated central', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    await call(handleDevtoolsBluetooth, ctx, { action: 'enable' });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.enable', {
      state: 'powered-on',
      leSupported: true,
    });

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'simulate_central',
      state: 'powered-off',
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.setSimulatedCentralState', {
      state: 'powered-off',
    });

    await call(handleDevtoolsBluetooth, ctx, { action: 'disable' });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.disable');
  });

  it('registers a preconnected peripheral and injects an advertisement', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'simulate_peripheral',
      address: '09:09:09:09:09:09',
      name: 'Test device',
      manufacturerData: [{ key: 76, data: 'AQID' }],
      knownServiceUuids: ['0000180f-0000-1000-8000-00805f9b34fb'],
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.simulatePreconnectedPeripheral', {
      address: '09:09:09:09:09:09',
      name: 'Test device',
      manufacturerData: [{ key: 76, data: 'AQID' }],
      knownServiceUuids: ['0000180f-0000-1000-8000-00805f9b34fb'],
    });

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'advertisement',
      entry: {
        deviceAddress: '09:09:09:09:09:09',
        rssi: -40,
        scanRecord: { name: 'Test device', uuids: ['180f'] },
      },
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.simulateAdvertisement', {
      entry: {
        deviceAddress: '09:09:09:09:09:09',
        rssi: -40,
        scanRecord: { name: 'Test device', uuids: ['180f'] },
      },
    });
  });

  it('adds and removes GATT services and characteristics', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'BluetoothEmulation.addService') return { serviceId: 'service-1' };
      if (method === 'BluetoothEmulation.addCharacteristic') {
        return { characteristicId: 'characteristic-1' };
      }
      if (method === 'BluetoothEmulation.addDescriptor') return { descriptorId: 'descriptor-1' };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const added = await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_service',
      address: '09:09:09:09:09:09',
      serviceUuid: '180f',
    });
    expect(added['serviceId']).toBe('service-1');

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_service',
      remove: true,
      serviceId: 'service-1',
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.removeService', {
      serviceId: 'service-1',
    });

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_characteristic',
      serviceId: 'service-1',
      characteristicUuid: '2a19',
      properties: { read: true, notify: true },
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.addCharacteristic', {
      serviceId: 'service-1',
      characteristicUuid: '2a19',
      properties: { read: true, notify: true },
    });

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_characteristic',
      characteristicId: 'characteristic-1',
      descriptorUuid: '2902',
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.addDescriptor', {
      characteristicId: 'characteristic-1',
      descriptorUuid: '2902',
    });

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_characteristic',
      remove: true,
      descriptorId: 'descriptor-1',
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.removeDescriptor', {
      descriptorId: 'descriptor-1',
    });

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_characteristic',
      remove: true,
      characteristicId: 'characteristic-1',
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.removeCharacteristic', {
      characteristicId: 'characteristic-1',
    });
  });

  it('simulates GATT, characteristic and descriptor operation responses', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_operation',
      address: '09:09:09:09:09:09',
      type: 'connection',
      code: 3,
    });
    expect(fake.send).toHaveBeenCalledWith('BluetoothEmulation.simulateGATTOperationResponse', {
      address: '09:09:09:09:09:09',
      type: 'connection',
      code: 3,
    });

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_operation',
      characteristicId: 'characteristic-1',
      type: 'read',
      data: 'AQID',
    });
    expect(fake.send).toHaveBeenCalledWith(
      'BluetoothEmulation.simulateCharacteristicOperationResponse',
      {
        characteristicId: 'characteristic-1',
        type: 'read',
        code: 0,
        data: 'AQID',
      },
    );

    await call(handleDevtoolsBluetooth, ctx, {
      action: 'gatt_operation',
      descriptorId: 'descriptor-1',
      type: 'write',
      data: 'BAUG',
    });
    expect(fake.send).toHaveBeenCalledWith(
      'BluetoothEmulation.simulateDescriptorOperationResponse',
      {
        descriptorId: 'descriptor-1',
        type: 'write',
        code: 0,
        data: 'BAUG',
      },
    );
  });

  it('validates central state, characteristic properties and operation targets', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    expectValidation(await call(handleDevtoolsBluetooth, ctx, { action: 'enable', state: 'on' }));
    expectValidation(
      await call(handleDevtoolsBluetooth, ctx, {
        action: 'gatt_characteristic',
        serviceId: 'service-1',
        characteristicUuid: '2a19',
        properties: { telepathy: true },
      }),
    );
    expectValidation(await call(handleDevtoolsBluetooth, ctx, { action: 'advertisement' }));
    expectValidation(
      await call(handleDevtoolsBluetooth, ctx, { action: 'gatt_operation', type: 'read' }),
    );
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_smart_card', () => {
  it('reports the result of each PC/SC operation', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    await call(handleDevtoolsSmartCard, ctx, { action: 'enable' });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.enable');

    await call(handleDevtoolsSmartCard, ctx, {
      action: 'establish',
      requestId: 'req-1',
      contextId: 1,
    });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.reportEstablishContextResult', {
      requestId: 'req-1',
      contextId: 1,
    });

    await call(handleDevtoolsSmartCard, ctx, {
      action: 'connect',
      requestId: 'req-2',
      handle: 2,
      activeProtocol: 't1',
    });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.reportConnectResult', {
      requestId: 'req-2',
      handle: 2,
      activeProtocol: 't1',
    });

    await call(handleDevtoolsSmartCard, ctx, {
      action: 'transmit',
      requestId: 'req-3',
      data: 'AQID',
    });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.reportDataResult', {
      requestId: 'req-3',
      data: 'AQID',
    });

    await call(handleDevtoolsSmartCard, ctx, { action: 'disconnect', requestId: 'req-4' });
    await call(handleDevtoolsSmartCard, ctx, { action: 'cancel', requestId: 'req-5' });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.reportPlainResult', {
      requestId: 'req-4',
    });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.reportPlainResult', {
      requestId: 'req-5',
    });

    await call(handleDevtoolsSmartCard, ctx, { action: 'release', requestId: 'req-6' });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.reportReleaseContextResult', {
      requestId: 'req-6',
    });

    await call(handleDevtoolsSmartCard, ctx, { action: 'disable' });
    expect(fake.send).toHaveBeenCalledWith('SmartCardEmulation.disable');
  });

  it('requires request ids, integer context/handle values and Base64 data', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    expectValidation(await call(handleDevtoolsSmartCard, ctx, { action: 'establish' }));
    expectValidation(
      await call(handleDevtoolsSmartCard, ctx, {
        action: 'connect',
        requestId: 'req-1',
        handle: 1.5,
      }),
    );
    expectValidation(
      await call(handleDevtoolsSmartCard, ctx, {
        action: 'transmit',
        requestId: 'req-1',
        data: 'not base64!',
      }),
    );
    expectValidation(await call(handleDevtoolsSmartCard, ctx, { action: 'release' }));
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_device_access', () => {
  it('selects and cancels device prompts', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    await call(handleDevtoolsDeviceAccess, ctx, { action: 'enable' });
    expect(fake.send).toHaveBeenCalledWith('DeviceAccess.enable');

    await call(handleDevtoolsDeviceAccess, ctx, {
      action: 'select_prompt',
      id: 'prompt-1',
      deviceId: 'device-1',
    });
    expect(fake.send).toHaveBeenCalledWith('DeviceAccess.selectPrompt', {
      id: 'prompt-1',
      deviceId: 'device-1',
    });

    await call(handleDevtoolsDeviceAccess, ctx, {
      action: 'cancel_prompt',
      id: 'prompt-2',
    });
    expect(fake.send).toHaveBeenCalledWith('DeviceAccess.cancelPrompt', { id: 'prompt-2' });

    await call(handleDevtoolsDeviceAccess, ctx, { action: 'disable' });
    expect(fake.send).toHaveBeenCalledWith('DeviceAccess.disable');
  });

  it('reports set_preference as unavailable and validates prompt ids', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const unsupported = await call(handleDevtoolsDeviceAccess, ctx, {
      action: 'set_preference',
    });
    expect(unsupported.success).toBe(false);
    expect(unsupported.code).toBe('PREREQUISITE');

    expectValidation(
      await call(handleDevtoolsDeviceAccess, ctx, { action: 'select_prompt', id: 'prompt-1' }),
    );
    expectValidation(await call(handleDevtoolsDeviceAccess, ctx, { action: 'cancel_prompt' }));
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('cdp platform definitions', () => {
  it('exposes each platform tool with a required action enum', () => {
    const names = cdpPlatformToolDefinitions.map((definition) => definition.name);
    expect(names).toEqual([
      'devtools_storage',
      'devtools_service_worker_lifecycle',
      'devtools_fedcm',
      'devtools_security',
      'devtools_preload',
      'devtools_bluetooth',
      'devtools_smart_card',
      'devtools_device_access',
    ]);

    for (const definition of cdpPlatformToolDefinitions) {
      const schema = definition.inputSchema as {
        properties?: Record<string, { enum?: readonly string[] }>;
        required?: string[];
      };
      expect(schema.required).toContain('action');
      expect(schema.properties?.['action']?.enum?.length).toBeGreaterThan(0);
    }
  });
});
