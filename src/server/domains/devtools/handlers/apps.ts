import { isAbsolute } from 'node:path';
import { ToolError } from '@errors/ToolError';
import {
  argBool,
  argEnum,
  argObject,
  argString,
  argStringRequired,
} from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsPage } from '../cdp';
import { asArray, asRecord, cdpError, readNumber, readString, withSession } from '../cdp';

const WEBMCP_COLLECTION_MS = 500;
const WEBMCP_RESPONSE_TIMEOUT_MS = 30_000;
const PAGE_EVALUATION_TIMEOUT_MS = 10_000;

const PWA_DISPLAY_MODES = new Set(['browser', 'standalone'] as const);
const WEBAUTHN_PROTOCOLS = new Set(['ctap2', 'u2f'] as const);
const WEBAUTHN_TRANSPORTS = new Set(['internal', 'usb', 'nfc', 'ble', 'hybrid'] as const);

/** Virtual authenticator id per page, so a re-configure can replace it. */
const authenticators = new WeakMap<DevtoolsPage, string>();

interface DiscoveredTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

interface DiscoveredToolGroup {
  name: string;
  description: string;
  tools: DiscoveredTool[];
}

/** In-page helper that turns arbitrary tool results into JSON-safe values. */
const SANITIZE_SOURCE = `  const sanitize = (value, depth) => {
    if (depth > 20) return null;
    const type = typeof value;
    if (type === 'function' || type === 'symbol' || type === 'undefined') return undefined;
    if (type === 'bigint') return String(value);
    if (value === null || type !== 'object') return value;
    if (Array.isArray(value)) {
      return value.map((entry) => {
        const next = sanitize(entry, depth + 1);
        return next === undefined ? null : next;
      });
    }
    const out = {};
    for (const key of Object.keys(value)) {
      const next = sanitize(value[key], depth + 1);
      if (next !== undefined) out[key] = next;
    }
    return out;
  };`;

/**
 * Dispatches `devtoolstooldiscovery` on the page and returns the tool groups
 * collected through `event.respondWith`, with functions stripped.
 */
const DISCOVERY_EXPRESSION = `(async () => {
${SANITIZE_SOURCE}
  const host = (window.__dtmcp = window.__dtmcp || {});
  host.toolGroups = [];
  const collected = [];
  const event = new CustomEvent('devtoolstooldiscovery');
  event.respondWith = (group) => {
    if (!group || typeof group.name !== 'string' || !Array.isArray(group.tools)) return;
    const tools = group.tools.filter((tool) => tool && typeof tool.name === 'string');
    if (tools.length !== group.tools.length) return;
    host.toolGroups.push(group);
    collected.push(group);
    if (typeof host.executeTool !== 'function') {
      host.executeTool = async (toolName, args) => {
        for (const current of host.toolGroups || []) {
          const found = (current.tools || []).find((tool) => tool && tool.name === toolName);
          if (found) return await found.execute(args);
        }
        throw new Error('Tool ' + toolName + ' not found');
      };
    }
  };
  window.dispatchEvent(event);
  if (collected.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return (host.toolGroups || []).map((group) => ({
    name: group.name,
    description: typeof group.description === 'string' ? group.description : '',
    tools: (group.tools || [])
      .filter((tool) => tool && typeof tool.name === 'string')
      .map((tool) => ({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: sanitize(tool.inputSchema === undefined ? {} : tool.inputSchema, 0),
      })),
  }));
})()`;

function executeExpression(toolName: string, params: Record<string, unknown>): string {
  return `(async () => {
${SANITIZE_SOURCE}
  if (!window.__dtmcp || typeof window.__dtmcp.executeTool !== 'function') {
    return { ok: false, error: 'No tools found on the page' };
  }
  try {
    const value = await window.__dtmcp.executeTool(${JSON.stringify(toolName)}, ${JSON.stringify(params)});
    const cleaned = sanitize(value, 0);
    if (cleaned === undefined) return { ok: true, result: null };
    try {
      return { ok: true, result: JSON.parse(JSON.stringify(cleaned)) };
    } catch {
      return { ok: true, result: String(value) };
    }
  } catch (error) {
    return { ok: false, error: error && error.message ? String(error.message) : String(error) };
  }
})()`;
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

function requiredString(args: ToolArgs, key: string): string {
  const value = argStringRequired(args, key).trim();
  if (value.length === 0) {
    throw new ToolError('VALIDATION', `Argument "${key}" must not be empty.`);
  }
  return value;
}

function requiredAbsolutePath(args: ToolArgs, key: string): string {
  const value = requiredString(args, key);
  if (!isAbsolute(value)) {
    throw new ToolError('VALIDATION', `Argument "${key}" must be an absolute path.`, {
      details: { [key]: value },
    });
  }
  return value;
}

function webmcpPrerequisite(error: unknown): ToolError {
  const message = error instanceof Error ? error.message : String(error);
  return new ToolError('PREREQUISITE', `WebMCP is unavailable: ${message}`, {
    cause: error instanceof Error ? error : undefined,
    details: { method: 'WebMCP.enable' },
  });
}

/* ── Extensions ─────────────────────────────────────────────────────────── */

export async function handleDevtoolsExtensionsList(
  ctx: DevtoolsContext,
  _args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const result = await withSession(ctx.deps, (session) =>
      sendCdp(session, 'Extensions.getExtensions'),
    );
    const extensions = asArray(asRecord(result)['extensions']).map((entry) => {
      const record = asRecord(entry);
      const enabled = record['enabled'];
      return {
        id: readString(record, 'id') ?? '',
        name: readString(record, 'name') ?? '',
        version: readString(record, 'version') ?? '',
        path: readString(record, 'path') ?? '',
        ...(typeof enabled === 'boolean' ? { enabled } : {}),
      };
    });
    return { extensions };
  });
}

export async function handleDevtoolsExtensionsInstall(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const path = requiredAbsolutePath(args, 'path');
    const result = await withSession(ctx.deps, (session) =>
      sendCdp(session, 'Extensions.loadUnpacked', { path }),
    );
    const id = readString(result, 'id');
    if (!id) {
      throw new ToolError('RUNTIME', 'Extensions.loadUnpacked did not return an extension id.');
    }
    return { id };
  });
}

export async function handleDevtoolsExtensionsUninstall(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const id = requiredString(args, 'id');
    await withSession(ctx.deps, (session) => sendCdp(session, 'Extensions.uninstall', { id }));
    return { id, uninstalled: true };
  });
}

export async function handleDevtoolsExtensionsReload(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const id = requiredString(args, 'id');
    const reloadedId = await withSession(ctx.deps, async (session) => {
      const listed = await sendCdp(session, 'Extensions.getExtensions');
      const extension = asArray(asRecord(listed)['extensions'])
        .map((entry) => asRecord(entry))
        .find((entry) => readString(entry, 'id') === id);
      if (!extension) {
        throw new ToolError('NOT_FOUND', `Extension "${id}" is not loaded.`, { details: { id } });
      }
      const path = readString(extension, 'path');
      if (!path) {
        throw new ToolError('RUNTIME', `Extension "${id}" does not report a load path.`, {
          details: { id },
        });
      }
      await sendCdp(session, 'Extensions.uninstall', { id });
      const loaded = await sendCdp(session, 'Extensions.loadUnpacked', { path });
      return readString(loaded, 'id') ?? id;
    });
    return { id: reloadedId };
  });
}

export async function handleDevtoolsExtensionsTriggerAction(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const id = requiredString(args, 'id');
    await withSession(ctx.deps, (session) => sendCdp(session, 'Extensions.triggerAction', { id }));
    return { id, triggered: true };
  });
}

/* ── PWA ────────────────────────────────────────────────────────────────── */

export async function handleDevtoolsPwaInstall(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const manifestId = requiredString(args, 'manifestId');
    const installUrlOrBundleUrl = argString(args, 'installUrlOrBundleUrl')?.trim() || undefined;
    const displayMode = argEnum(args, 'displayMode', PWA_DISPLAY_MODES);

    await withSession(ctx.deps, async (session) => {
      const params: Record<string, unknown> = { manifestId };
      if (installUrlOrBundleUrl !== undefined) {
        params['installUrlOrBundleUrl'] = installUrlOrBundleUrl;
      }
      await sendCdp(session, 'PWA.install', params);
      if (displayMode !== undefined) {
        await sendCdp(session, 'PWA.changeAppUserSettings', { manifestId, displayMode });
      }
    });

    return { manifestId, displayMode: displayMode ?? null };
  });
}

export async function handleDevtoolsPwaLaunch(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const manifestId = requiredString(args, 'manifestId');
    const url = argString(args, 'url')?.trim() || undefined;
    const result = await withSession(ctx.deps, (session) => {
      const params: Record<string, unknown> = { manifestId };
      if (url !== undefined) {
        params['url'] = url;
      }
      return sendCdp(session, 'PWA.launch', params);
    });
    return { targetId: readString(result, 'targetId') ?? null };
  });
}

export async function handleDevtoolsPwaUninstall(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const manifestId = requiredString(args, 'manifestId');
    await withSession(ctx.deps, (session) => sendCdp(session, 'PWA.uninstall', { manifestId }));
    return { manifestId, uninstalled: true };
  });
}

export async function handleDevtoolsPwaOsAppState(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const manifestId = requiredString(args, 'manifestId');
    const result = await withSession(ctx.deps, (session) =>
      sendCdp(session, 'PWA.getOsAppState', { manifestId }),
    );
    const record = asRecord(result);
    return {
      manifestId,
      badgeCount: readNumber(record, 'badgeCount') ?? 0,
      fileHandlers: asArray(record['fileHandlers']),
    };
  });
}

/* ── WebMCP ─────────────────────────────────────────────────────────────── */

export async function handleDevtoolsWebmcpListTools(
  ctx: DevtoolsContext,
  _args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    ctx.state.webmcpTools.clear();
    const tools = await withSession(ctx.deps, async (session) => {
      session.on('WebMCP.toolsAdded', (payload) => {
        for (const entry of asArray(asRecord(payload)['tools'])) {
          const record = asRecord(entry);
          const id = readString(record, 'toolId') ?? readString(record, 'id');
          const name = readString(record, 'name');
          if (!id || !name) continue;
          ctx.state.webmcpTools.set(id, {
            id,
            name,
            description: readString(record, 'description'),
            inputSchema: record['inputSchema'],
          });
        }
      });
      session.on('WebMCP.toolsRemoved', (payload) => {
        for (const entry of asArray(asRecord(payload)['tools'])) {
          const record = asRecord(entry);
          const id = readString(record, 'toolId') ?? readString(record, 'id');
          if (id) ctx.state.webmcpTools.delete(id);
        }
      });

      try {
        await session.send('WebMCP.enable');
      } catch (error) {
        throw webmcpPrerequisite(error);
      }

      const { promise: collected, resolve: finishCollection } = Promise.withResolvers<void>();
      setTimeout(finishCollection, WEBMCP_COLLECTION_MS);
      await collected;
      return [...ctx.state.webmcpTools.values()];
    });

    return { count: tools.length, tools };
  });
}

export async function handleDevtoolsWebmcpExecuteTool(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const toolName = requiredString(args, 'toolName');
    const input = argObject(args, 'input') ?? {};

    const result = await withSession(ctx.deps, async (session) => {
      const cached = [...ctx.state.webmcpTools.values()].find((tool) => tool.name === toolName);

      const frameTree = await sendCdp(session, 'Page.getFrameTree');
      const frameId = readString(
        asRecord(asRecord(asRecord(frameTree)['frameTree'])['frame']),
        'id',
      );
      if (!frameId) {
        throw new ToolError(
          'RUNTIME',
          'Unable to resolve the main frame id for WebMCP.invokeTool.',
        );
      }

      const events: Record<string, unknown>[] = [];
      let wake: (() => void) | undefined;
      session.on('WebMCP.toolResponded', (payload) => {
        const record = asRecord(payload);
        if (typeof record['status'] !== 'string') return;
        events.push(record);
        wake?.();
      });

      try {
        await session.send('WebMCP.enable');
      } catch (error) {
        throw webmcpPrerequisite(error);
      }

      const params: Record<string, unknown> = { frameId, input };
      if (cached) {
        params['toolId'] = cached.id;
      } else {
        params['toolName'] = toolName;
      }
      const invocation = await sendCdp(session, 'WebMCP.invokeTool', params);
      const invocationId = readString(invocation, 'invocationId');

      const pick = (): Record<string, unknown> | undefined =>
        invocationId === undefined
          ? events.at(-1)
          : events.find((event) => readString(event, 'invocationId') === invocationId);

      let responded = pick();
      if (!responded) {
        const {
          promise: respondedPromise,
          resolve: resolveResponse,
          reject: rejectResponse,
        } = Promise.withResolvers<Record<string, unknown>>();
        const responseTimer = setTimeout(() => {
          wake = undefined;
          rejectResponse(
            new ToolError(
              'TIMEOUT',
              `WebMCP tool "${toolName}" did not respond within ${WEBMCP_RESPONSE_TIMEOUT_MS}ms.`,
            ),
          );
        }, WEBMCP_RESPONSE_TIMEOUT_MS);
        responseTimer.unref?.();
        wake = () => {
          const hit = pick();
          if (!hit) return;
          clearTimeout(responseTimer);
          wake = undefined;
          resolveResponse(hit);
        };
        responded = await respondedPromise;
      }

      const exception = asRecord(responded['exception']);
      const exceptionValue = exception['value'];
      const error =
        readString(exception, 'description') ??
        (typeof exceptionValue === 'string' ? exceptionValue : undefined) ??
        readString(responded, 'errorText') ??
        null;

      return {
        toolName,
        status: readString(responded, 'status') ?? 'Error',
        output: responded['output'] ?? null,
        error,
      };
    });

    return result;
  });
}

/* ── WebAuthn ───────────────────────────────────────────────────────────── */

export async function handleDevtoolsWebauthnConfigure(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const enabled = argBool(args, 'enabled');
    if (enabled === undefined) {
      throw new ToolError('VALIDATION', 'Missing required boolean argument: "enabled"');
    }
    const protocol = argEnum(args, 'protocol', WEBAUTHN_PROTOCOLS, 'ctap2');
    const transport = argEnum(args, 'transport', WEBAUTHN_TRANSPORTS, 'internal');
    const isUserVerified = argBool(args, 'isUserVerified', true);
    const hasResidentKey = argBool(args, 'hasResidentKey');
    const hasUserVerification = argBool(args, 'hasUserVerification');

    if (protocol === 'u2f' && (hasResidentKey === true || hasUserVerification === true)) {
      throw new ToolError(
        'VALIDATION',
        "protocol 'u2f' does not support hasResidentKey or hasUserVerification; set them to false or omit them.",
      );
    }

    return withSession(ctx.deps, async (session, page) => {
      if (!enabled) {
        await sendCdp(session, 'WebAuthn.disable');
        authenticators.delete(page);
        return { enabled: false };
      }

      await sendCdp(session, 'WebAuthn.enable', { enableUI: false });

      const previous = authenticators.get(page);
      if (previous) {
        try {
          await session.send('WebAuthn.removeVirtualAuthenticator', {
            authenticatorId: previous,
          });
        } catch {
          // The authenticator is already gone; proceed with a fresh one.
        }
      }

      const options = {
        protocol,
        transport,
        hasResidentKey: protocol === 'u2f' ? false : (hasResidentKey ?? true),
        hasUserVerification: protocol === 'u2f' ? false : (hasUserVerification ?? true),
        isUserVerified,
        automaticPresenceSimulation: true,
      };
      const added = await sendCdp(session, 'WebAuthn.addVirtualAuthenticator', { options });
      const authenticatorId = readString(added, 'authenticatorId');
      if (!authenticatorId) {
        throw new ToolError(
          'RUNTIME',
          'WebAuthn.addVirtualAuthenticator did not return an authenticator id.',
        );
      }

      await sendCdp(session, 'WebAuthn.setUserVerified', { authenticatorId, isUserVerified });
      await sendCdp(session, 'WebAuthn.setAutomaticPresenceSimulation', {
        authenticatorId,
        enabled: true,
      });

      authenticators.set(page, authenticatorId);
      return { authenticatorId, protocol, transport };
    });
  });
}

/* ── Third-party developer tools ────────────────────────────────────────── */

async function evaluateInPage(
  session: DevtoolsCdpSession,
  expression: string,
  timeoutMs = PAGE_EVALUATION_TIMEOUT_MS,
): Promise<unknown> {
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new ToolError('TIMEOUT', `Page evaluation timed out after ${timeoutMs}ms.`));
  }, timeoutMs + 1000);
  timer.unref?.();

  try {
    const response = await Promise.race([
      session.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: timeoutMs,
      }),
      expired,
    ]);

    const record = asRecord(response);
    const details = asRecord(record['exceptionDetails']);
    if (Object.keys(details).length > 0) {
      const description = readString(asRecord(details['exception']), 'description');
      const message = description ?? readString(details, 'text') ?? 'Page evaluation failed.';
      const code = /terminated|timed out/i.test(message) ? 'TIMEOUT' : 'RUNTIME';
      throw new ToolError(code, message, { details: { method: 'Runtime.evaluate' } });
    }
    return asRecord(record['result'])['value'];
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw cdpError('Runtime.evaluate', error);
  } finally {
    clearTimeout(timer);
  }
}

function normalizeToolGroups(value: unknown): DiscoveredToolGroup[] {
  const groups: DiscoveredToolGroup[] = [];
  for (const entry of asArray(value)) {
    const group = asRecord(entry);
    const name = readString(group, 'name');
    if (!name) continue;
    const tools: DiscoveredTool[] = [];
    for (const toolEntry of asArray(group['tools'])) {
      const tool = asRecord(toolEntry);
      const toolName = readString(tool, 'name');
      if (!toolName) continue;
      tools.push({
        name: toolName,
        description: readString(tool, 'description') ?? '',
        inputSchema: tool['inputSchema'] ?? {},
      });
    }
    groups.push({
      name,
      description: readString(group, 'description') ?? '',
      tools,
    });
  }
  return groups;
}

export async function handleDevtoolsList3pTools(
  ctx: DevtoolsContext,
  _args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const discovered = await withSession(ctx.deps, (session) =>
      evaluateInPage(session, DISCOVERY_EXPRESSION),
    );
    const toolGroups = normalizeToolGroups(discovered);
    const count = toolGroups.reduce((total, group) => total + group.tools.length, 0);
    return { count, toolGroups };
  });
}

export async function handleDevtoolsExecute3pTool(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const toolName = requiredString(args, 'toolName');
    const params = argObject(args, 'params') ?? {};

    const result = await withSession(ctx.deps, async (session) => {
      const discovered = normalizeToolGroups(await evaluateInPage(session, DISCOVERY_EXPRESSION));
      const exists = discovered.some((group) => group.tools.some((tool) => tool.name === toolName));
      if (!exists) {
        throw new ToolError(
          'NOT_FOUND',
          `Third-party developer tool "${toolName}" was not found on the page.`,
          { details: { toolName } },
        );
      }
      return evaluateInPage(session, executeExpression(toolName, params));
    });

    const outcome = asRecord(result);
    if (outcome['ok'] !== true) {
      throw new ToolError(
        'RUNTIME',
        readString(outcome, 'error') ?? 'Third-party developer tool execution failed.',
        { details: { toolName } },
      );
    }
    return { toolName, result: outcome['result'] ?? null };
  });
}
