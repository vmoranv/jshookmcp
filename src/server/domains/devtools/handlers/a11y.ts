/**
 * Accessibility snapshot plus uid-addressed input handlers.
 *
 * `devtools_snapshot` stores a per-page uid → backendNodeId map in
 * `ctx.state.uidMaps`; the other tools resolve uids through that map, so a uid
 * is only valid until the next snapshot of the same page.
 */

import { ToolError } from '@errors/ToolError';
import { getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
import {
  argArray,
  argBool,
  argEnum,
  argNumber,
  argString,
  argStringArray,
  argStringRequired,
} from '@server/domains/shared/parse-args';
import { handleSafe, R } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsPage } from '../cdp';
import { asArray, asRecord, cdpError, readNumber, readString, withSession } from '../cdp';

const CLICK_BUTTONS = new Set(['left', 'right', 'middle'] as const);
type ClickButton = 'left' | 'right' | 'middle';

const BUTTON_MASKS: Record<ClickButton, number> = {
  left: 1,
  right: 2,
  middle: 4,
};

/**
 * ARIA roles that accept user input or otherwise represent an actionable
 * control. Container roles (list, menu, tree, ...) are included because they
 * are commonly what a caller wants to target when filtering a full tree.
 */
const INTERACTIVE_ROLES: Readonly<Record<string, true>> = {
  alertdialog: true,
  button: true,
  cell: true,
  checkbox: true,
  columnheader: true,
  combobox: true,
  dialog: true,
  'doc-backlink': true,
  'doc-biblioref': true,
  'doc-glossref': true,
  'doc-noteref': true,
  gridcell: true,
  link: true,
  list: true,
  listbox: true,
  menu: true,
  menubar: true,
  menuitem: true,
  menuitemcheckbox: true,
  menuitemradio: true,
  option: true,
  radio: true,
  radiogroup: true,
  row: true,
  rowheader: true,
  scrollbar: true,
  searchbox: true,
  separator: true,
  slider: true,
  spinbutton: true,
  switch: true,
  tab: true,
  tablist: true,
  textbox: true,
  toolbar: true,
  tree: true,
  treegrid: true,
  treeitem: true,
};

interface Point {
  x: number;
  y: number;
}

interface Box extends Point {
  width: number;
  height: number;
}

interface SnapshotNode {
  uid: string;
  role: string;
  name: string;
  ignored: boolean;
  backendNodeId?: number;
  properties?: Record<string, string>;
  box?: Box;
}

/**
 * Render the structured snapshot as stable line-oriented text for callers that
 * want a file on disk (chrome-devtools-mcp's snapshot output is textual too).
 */
function renderSnapshotText(
  url: string,
  nodes: readonly SnapshotNode[],
  truncated: boolean,
): string {
  const lines: string[] = [`url: ${url}`, `count: ${nodes.length}`, `truncated: ${truncated}`];
  for (const node of nodes) {
    const name = node.name === '' ? '' : ` ${JSON.stringify(node.name)}`;
    lines.push(`- ${node.uid} ${node.role}${name}${node.ignored ? ' (ignored)' : ''}`);
    if (node.backendNodeId !== undefined) {
      lines.push(`    backendNodeId: ${node.backendNodeId}`);
    }
    if (node.box !== undefined) {
      lines.push(
        `    box: x=${node.box.x} y=${node.box.y} width=${node.box.width} height=${node.box.height}`,
      );
    }
    const properties = Object.entries(node.properties ?? {}).toSorted(([a], [b]) =>
      a.localeCompare(b),
    );
    for (const [key, value] of properties) {
      lines.push(`    ${key}: ${value}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

interface FillOutcome {
  ok: boolean;
  tagName: string;
  reason?: string;
  checked?: boolean;
}

const SUBMIT_KEYS = new Set(['Enter', 'Tab', 'Escape'] as const);
type SubmitKey = 'Enter' | 'Tab' | 'Escape';

interface SubmitKeyDefinition {
  key: SubmitKey;
  code: SubmitKey;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  text?: string;
}

const SUBMIT_KEY_DEFINITIONS: Record<SubmitKey, SubmitKeyDefinition> = {
  Enter: {
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: '\r',
  },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
};

type ClickTarget = { kind: 'uid'; uid: string } | { kind: 'point'; x: number; y: number };

/**
 * Runs inside the page via Runtime.callFunctionOn. Returns a plain object so
 * `returnByValue` can carry the outcome; every failure is reported instead of
 * thrown so the tool can surface a per-element reason.
 */
const FILL_FUNCTION = `function (value) {
  try {
    const element = this;
    const tag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : '';
    const notify = () => {
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const parseToggle = (raw) => {
      const normalized = String(raw).trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
      return undefined;
    };
    const role = String((element.getAttribute && element.getAttribute('role')) || '').toLowerCase();
    const isToggle = role === 'switch' || role === 'checkbox';
    const readChecked = () => {
      if (typeof element.checked === 'boolean') return element.checked;
      return String((element.getAttribute && element.getAttribute('aria-checked')) || '') === 'true';
    };
    if (tag === 'input' || tag === 'textarea') {
      const type = typeof element.type === 'string' ? element.type.toLowerCase() : '';
      if (type === 'checkbox') {
        const wanted = parseToggle(value);
        if (wanted !== undefined) {
          if (readChecked() !== wanted) {
            element.checked = wanted;
            notify();
          }
          return { ok: true, tagName: tag, checked: element.checked === true };
        }
      }
      if (type === 'radio') {
        const wanted = parseToggle(value);
        if (wanted !== undefined) {
          if (wanted && element.checked !== true) element.click();
          return { ok: true, tagName: tag, checked: element.checked === true };
        }
      }
      element.value = String(value);
      notify();
      return { ok: true, tagName: tag };
    }
    if (isToggle) {
      const wanted = parseToggle(value);
      if (wanted !== undefined) {
        if (readChecked() !== wanted) {
          if (element.setAttribute) {
            element.setAttribute('aria-checked', wanted ? 'true' : 'false');
          }
          notify();
        }
        return { ok: true, tagName: tag || 'toggle', checked: readChecked() };
      }
    }
    if (tag === 'select') {
      const wanted = String(value);
      const options = Array.from(element.options || []);
      const match =
        options.find((option) => option.value === wanted) ||
        options.find((option) => (option.textContent || '').trim() === wanted);
      if (!match) {
        return { ok: false, reason: 'No <option> matches value or text "' + wanted + '".' };
      }
      element.value = match.value;
      notify();
      return { ok: true, tagName: tag };
    }
    if (element.isContentEditable) {
      element.textContent = String(value);
      notify();
      return { ok: true, tagName: tag || 'contenteditable' };
    }
    return {
      ok: false,
      reason:
        'Unsupported element <' + (tag || 'unknown') +
        '>; expected input, textarea, select, or contenteditable.',
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}`;

function readAxProperties(value: unknown): Record<string, string> | undefined {
  const properties: Record<string, string> = {};
  for (const entry of asArray(value)) {
    const name = readString(entry, 'name');
    if (name === undefined) continue;
    const raw = asRecord(asRecord(entry)['value'])['value'];
    if (typeof raw === 'string') {
      properties[name] = raw;
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      properties[name] = String(raw);
    }
  }
  return Object.keys(properties).length > 0 ? properties : undefined;
}

function shapeNode(raw: unknown): SnapshotNode {
  const record = asRecord(raw);
  const backendNodeId = readNumber(record, 'backendDOMNodeId');
  const properties = readAxProperties(record['properties']);
  return {
    uid: '',
    role: readString(record['role'], 'value') ?? '',
    name: readString(record['name'], 'value') ?? '',
    ignored: record['ignored'] === true,
    ...(backendNodeId === undefined ? {} : { backendNodeId }),
    ...(properties === undefined ? {} : { properties }),
  };
}

function resolveUid(ctx: DevtoolsContext, page: DevtoolsPage, uid: string): number {
  const backendNodeId = ctx.state.uidMaps.get(page)?.get(uid);
  if (backendNodeId === undefined) {
    throw new ToolError(
      'NOT_FOUND',
      `Unknown element uid "${uid}". Run devtools_snapshot first and use a uid from that snapshot.`,
      { details: { uid } },
    );
  }
  return backendNodeId;
}

async function readBoxModel(
  session: DevtoolsCdpSession,
  backendNodeId: number,
): Promise<Record<string, unknown>> {
  const response = await session.send('DOM.getBoxModel', { backendNodeId }).catch((error) => {
    throw cdpError('DOM.getBoxModel', error);
  });
  const model = asRecord(asRecord(response)['model']);
  if (Object.keys(model).length === 0) {
    throw new ToolError('RUNTIME', `No layout box for backendNodeId ${backendNodeId}.`, {
      details: { backendNodeId },
    });
  }
  return model;
}

/** Bounding rect of the model's content quad, or undefined when it has none. */
function rectFromModel(model: Record<string, unknown>): Box | undefined {
  const numbers = asArray(model['content']).filter(
    (entry): entry is number => typeof entry === 'number' && Number.isFinite(entry),
  );
  if (numbers.length < 8) return undefined;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let index = 0; index + 1 < numbers.length; index += 2) {
    const x = numbers[index];
    const y = numbers[index + 1];
    if (x === undefined || y === undefined) continue;
    xs.push(x);
    ys.push(y);
  }
  if (xs.length === 0 || ys.length === 0) return undefined;
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

async function boxCenter(session: DevtoolsCdpSession, backendNodeId: number): Promise<Point> {
  const rect = rectFromModel(await readBoxModel(session, backendNodeId));
  if (rect === undefined) {
    throw new ToolError('RUNTIME', `Element backendNodeId ${backendNodeId} has no layout box.`, {
      details: { backendNodeId },
    });
  }
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

async function attachBoxes(session: DevtoolsCdpSession, nodes: SnapshotNode[]): Promise<void> {
  let attempts = 0;
  for (const node of nodes) {
    if (attempts >= 100) break;
    if (node.backendNodeId === undefined) continue;
    attempts += 1;
    try {
      const rect = rectFromModel(await readBoxModel(session, node.backendNodeId));
      if (rect !== undefined) node.box = rect;
    } catch {
      // Detached or display:none nodes have no box model; their box stays absent.
    }
  }
}

async function fetchAxNodes(
  session: DevtoolsCdpSession,
  selector: string | undefined,
): Promise<unknown[]> {
  if (selector === undefined) {
    const response = await session
      .send('Accessibility.getFullAXTree', { depth: 20 })
      .catch((error) => {
        throw cdpError('Accessibility.getFullAXTree', error);
      });
    return asArray(asRecord(response)['nodes']);
  }

  const document = await session.send('DOM.getDocument', { depth: 0 }).catch((error) => {
    throw cdpError('DOM.getDocument', error);
  });
  const rootNodeId = readNumber(asRecord(document)['root'], 'nodeId');
  if (rootNodeId === undefined) {
    throw new ToolError('RUNTIME', 'DOM.getDocument returned no root nodeId.');
  }

  const query = await session
    .send('DOM.querySelector', { nodeId: rootNodeId, selector })
    .catch((error) => {
      throw cdpError('DOM.querySelector', error);
    });
  const nodeId = readNumber(query, 'nodeId');
  if (nodeId === undefined || nodeId === 0) {
    throw new ToolError('NOT_FOUND', `No element matches selector "${selector}".`, {
      details: { selector },
    });
  }

  const partial = await session
    .send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })
    .catch((error) => {
      throw cdpError('Accessibility.getPartialAXTree', error);
    });
  return asArray(asRecord(partial)['nodes']);
}

function readClickTarget(args: ToolArgs): ClickTarget {
  const uid = argString(args, 'uid');
  if (uid !== undefined) return { kind: 'uid', uid };
  const x = argNumber(args, 'x');
  const y = argNumber(args, 'y');
  if (x === undefined || y === undefined) {
    throw new ToolError('VALIDATION', 'Provide either "uid" or both "x" and "y" coordinates.');
  }
  return { kind: 'point', x, y };
}

function readFillEntries(args: ToolArgs): { uid: string; value: string }[] {
  const raw = argArray(args, 'elements');
  if (raw === undefined || raw.length === 0) {
    throw new ToolError('VALIDATION', '"elements" must be a non-empty array of { uid, value }.');
  }
  return raw.map((entry, index) => {
    const uid = readString(entry, 'uid');
    const value = asRecord(entry)['value'];
    if (uid === undefined || typeof value !== 'string') {
      throw new ToolError(
        'VALIDATION',
        `elements[${index}] must include a string "uid" and a string "value".`,
      );
    }
    return { uid, value };
  });
}

async function sendMouse(
  session: DevtoolsCdpSession,
  type: string,
  params: Record<string, unknown>,
): Promise<void> {
  await session.send('Input.dispatchMouseEvent', { type, ...params }).catch((error) => {
    throw cdpError('Input.dispatchMouseEvent', error);
  });
}

async function fillByBackendNodeId(
  session: DevtoolsCdpSession,
  backendNodeId: number,
  value: string,
): Promise<FillOutcome> {
  const resolved = await session.send('DOM.resolveNode', { backendNodeId }).catch((error) => {
    throw cdpError('DOM.resolveNode', error);
  });
  const objectId = readString(asRecord(resolved)['object'], 'objectId');
  if (objectId === undefined) {
    throw new ToolError(
      'NOT_FOUND',
      `No DOM object for backendNodeId ${backendNodeId}; the node may be detached.`,
      { details: { backendNodeId } },
    );
  }

  const response = await session
    .send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: FILL_FUNCTION,
      arguments: [{ value }],
      returnByValue: true,
      awaitPromise: true,
    })
    .catch((error) => {
      throw cdpError('Runtime.callFunctionOn', error);
    });
  const outcome = asRecord(asRecord(asRecord(response)['result'])['value']);
  const reason = readString(outcome, 'reason');
  const checked = outcome['checked'];
  return {
    ok: outcome['ok'] === true,
    tagName: readString(outcome, 'tagName') ?? '',
    ...(reason === undefined ? {} : { reason }),
    ...(typeof checked === 'boolean' ? { checked } : {}),
  };
}

async function insertTypedText(session: DevtoolsCdpSession, text: string): Promise<void> {
  try {
    await session.send('Input.insertText', { text });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/focus|editable|caret|selection|not an input|no element/i.test(message)) {
      throw new ToolError(
        'PREREQUISITE',
        `CDP Input.insertText failed: no focused editable element (${message}).`,
        {
          cause: error instanceof Error ? error : undefined,
          details: { method: 'Input.insertText' },
        },
      );
    }
    throw new ToolError('CONNECTION', `CDP Input.insertText failed: ${message}`, {
      cause: error instanceof Error ? error : undefined,
      details: { method: 'Input.insertText' },
    });
  }
}

async function pressSubmitKey(session: DevtoolsCdpSession, submitKey: SubmitKey): Promise<void> {
  const definition = SUBMIT_KEY_DEFINITIONS[submitKey];
  const base = {
    key: definition.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
    nativeVirtualKeyCode: definition.nativeVirtualKeyCode,
  };
  const down =
    definition.text === undefined
      ? base
      : { ...base, text: definition.text, unmodifiedText: definition.text };
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...down }).catch((error) => {
    throw cdpError('Input.dispatchKeyEvent', error);
  });
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }).catch((error) => {
    throw cdpError('Input.dispatchKeyEvent', error);
  });
}

function buildWaitExpression(texts: string[], visible: boolean): string {
  return `(async () => {
  const texts = ${JSON.stringify(texts)};
  const requireVisible = ${visible ? 'true' : 'false'};
  const normalize = (value) => (value ?? '').replace(/\\s+/g, ' ').trim();
  const isVisible = (element) => {
    if (!element) return false;
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (element === document.body || element === document.documentElement) return true;
    return element.offsetParent !== null || style.position === 'fixed';
  };
  const accessibleName = (element) => {
    const ariaLabel = element.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.trim()) return normalize(ariaLabel);
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const resolved = labelledBy
        .split(/\\s+/)
        .map((id) => document.getElementById(id))
        .filter((target) => target !== null)
        .map((target) => normalize(target.textContent))
        .join(' ');
      if (resolved) return resolved;
    }
    const tag = element.tagName.toLowerCase();
    if (tag === 'img') return normalize(element.getAttribute('alt'));
    if (tag === 'input' && ['button', 'submit', 'reset'].includes((element.type || '').toLowerCase())) {
      return normalize(element.value);
    }
    return normalize(element.textContent);
  };
  for (const text of texts) {
    const target = normalize(text);
    if (!target) continue;
    for (const element of document.querySelectorAll('*')) {
      if (accessibleName(element) === target && (!requireVisible || isVisible(element))) {
        return text;
      }
    }
    if (document.body) {
      if (
        normalize(document.body.innerText).includes(target) &&
        (!requireVisible || isVisible(document.body))
      ) {
        return text;
      }
    }
  }
  return null;
})()`;
}

async function pollForText(
  session: DevtoolsCdpSession,
  expression: string,
  texts: string[],
  timeoutMs: number,
  pollMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | undefined;
  let matched: string | undefined;
  while (matched === undefined) {
    try {
      const response = await session.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      const value = asRecord(asRecord(response)['result'])['value'];
      if (typeof value === 'string' && value.length > 0) matched = value;
      lastError = undefined;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (matched !== undefined) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, Math.min(pollMs, remaining));
    await promise;
  }
  if (matched === undefined) {
    const suffix = lastError === undefined ? '' : ` Last error: ${lastError}`;
    throw new ToolError(
      'TIMEOUT',
      `Timed out after ${timeoutMs}ms waiting for text ${JSON.stringify(texts)}.${suffix}`,
      { details: { texts, timeoutMs } },
    );
  }
  return matched;
}

async function closeActivePage(session: DevtoolsCdpSession): Promise<void> {
  try {
    await session.send('Page.close');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Closing a target commonly rejects with "Target closed" after the close
    // succeeded; only surface errors that indicate the close did not happen.
    if (!/target closed|session closed|detached|not attached/i.test(message)) {
      throw cdpError('Page.close', error);
    }
  }
}

export async function handleDevtoolsSnapshot(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const selector = argString(args, 'selector');
    const interactiveOnly = argBool(args, 'interactiveOnly', false);
    const maxNodes = Math.max(1, Math.floor(argNumber(args, 'maxNodes', 300)));
    const includeBox = argBool(args, 'includeBox', false);
    const requestedPath = argString(args, 'filePath')?.trim();
    const filePath =
      requestedPath === undefined || requestedPath === '' ? undefined : requestedPath;

    return withSession(ctx.deps, async (session, page) => {
      await session.send('Accessibility.enable').catch((error) => {
        throw cdpError('Accessibility.enable', error);
      });

      const rawNodes = await fetchAxNodes(session, selector);
      const uidMap = new Map<string, number>();
      const nodes: SnapshotNode[] = [];
      let truncated = false;

      for (const raw of rawNodes) {
        const node = shapeNode(raw);
        if (interactiveOnly && (node.ignored || INTERACTIVE_ROLES[node.role] !== true)) continue;
        if (nodes.length >= maxNodes) {
          truncated = true;
          break;
        }
        node.uid = `ax-${nodes.length}`;
        if (node.backendNodeId !== undefined) uidMap.set(node.uid, node.backendNodeId);
        nodes.push(node);
      }

      ctx.state.uidMaps.set(page, uidMap);
      if (includeBox) await attachBoxes(session, nodes);

      const snapshot = { url: page.url(), count: nodes.length, truncated, nodes };
      if (filePath === undefined) return snapshot;

      const text = renderSnapshotText(snapshot.url, nodes, truncated);
      let absolutePath: string;
      try {
        absolutePath = await writeOutputFile(filePath, text, {
          allowedRoots: getSafeOutputRoots(),
          allowedRootsDescription: 'project root or system temp directory',
        });
      } catch (error) {
        throw new ToolError(
          'RUNTIME',
          `Failed to write snapshot to "${filePath}": ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error instanceof Error ? error : undefined },
        );
      }

      // Keep the inline tree as well: uids stay usable without re-reading the file.
      return { ...snapshot, filePath: absolutePath, sizeBytes: Buffer.byteLength(text, 'utf8') };
    });
  });
}

export async function handleDevtoolsClick(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const target = readClickTarget(args);
    const dblClick = argBool(args, 'dblClick', false);
    const button = argEnum(args, 'button', CLICK_BUTTONS, 'left');
    const clickCount = dblClick ? 2 : 1;
    const buttons = BUTTON_MASKS[button];

    return withSession(ctx.deps, async (session, page) => {
      const point =
        target.kind === 'uid'
          ? await boxCenter(session, resolveUid(ctx, page, target.uid))
          : { x: target.x, y: target.y };
      const params = { x: point.x, y: point.y, button, buttons, clickCount };
      await sendMouse(session, 'mousePressed', params);
      await sendMouse(session, 'mouseReleased', params);
      return { clicked: true, x: point.x, y: point.y, button, clickCount };
    });
  });
}

export async function handleDevtoolsFill(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const uid = argStringRequired(args, 'uid');
    const value = argString(args, 'value');
    if (value === undefined) {
      throw new ToolError('VALIDATION', '"value" must be a string.');
    }

    return withSession(ctx.deps, async (session, page) => {
      const outcome = await fillByBackendNodeId(session, resolveUid(ctx, page, uid), value);
      return {
        uid,
        tagName: outcome.tagName,
        ok: outcome.ok,
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        ...(outcome.checked === undefined ? {} : { checked: outcome.checked }),
      };
    });
  });
}

export async function handleDevtoolsTypeText(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const text = argStringRequired(args, 'text');
    const submitKey = argEnum(args, 'submitKey', SUBMIT_KEYS);

    return withSession(ctx.deps, async (session) => {
      await insertTypedText(session, text);
      if (submitKey !== undefined) await pressSubmitKey(session, submitKey);
      return {
        typed: text,
        ok: true,
        ...(submitKey === undefined ? {} : { submitKey }),
      };
    });
  });
}

export async function handleDevtoolsUploadFiles(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const uid = argStringRequired(args, 'uid');
    const filePaths = argStringArray(args, 'filePaths').filter((path) => path.length > 0);
    if (filePaths.length === 0) {
      throw new ToolError('VALIDATION', '"filePaths" must contain at least one non-empty path.');
    }

    return withSession(ctx.deps, async (session, page) => {
      const backendNodeId = resolveUid(ctx, page, uid);
      await session.send('DOM.enable').catch((error) => {
        throw cdpError('DOM.enable', error);
      });
      try {
        await session.send('DOM.setFileInputFiles', { files: filePaths, backendNodeId });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/file input|not a file|input element/i.test(message)) {
          return R.fail(
            new ToolError(
              'PREREQUISITE',
              `Node uid "${uid}" is not a file input; DOM.setFileInputFiles supports only file inputs: ${message}`,
              { cause: error instanceof Error ? error : undefined, details: { uid } },
            ),
          ).json();
        }
        throw cdpError('DOM.setFileInputFiles', error);
      }
      return { uploaded: filePaths, uid };
    });
  });
}

export async function handleDevtoolsFillForm(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const elements = readFillEntries(args);

    return withSession(ctx.deps, async (session, page) => {
      const results: {
        uid: string;
        ok: boolean;
        checked?: boolean;
        error?: string;
      }[] = [];
      let filled = 0;
      for (const entry of elements) {
        try {
          const outcome = await fillByBackendNodeId(
            session,
            resolveUid(ctx, page, entry.uid),
            entry.value,
          );
          if (outcome.ok) filled += 1;
          results.push({
            uid: entry.uid,
            ok: outcome.ok,
            ...(outcome.checked === undefined ? {} : { checked: outcome.checked }),
            ...(outcome.reason === undefined ? {} : { error: outcome.reason }),
          });
        } catch (error) {
          results.push({
            uid: entry.uid,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { filled, results };
    });
  });
}

export async function handleDevtoolsHover(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const uid = argStringRequired(args, 'uid');

    return withSession(ctx.deps, async (session, page) => {
      const point = await boxCenter(session, resolveUid(ctx, page, uid));
      await sendMouse(session, 'mouseMoved', { x: point.x, y: point.y });
      return { hovered: true, uid, x: point.x, y: point.y };
    });
  });
}

export async function handleDevtoolsDrag(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const fromUid = argStringRequired(args, 'fromUid');
    const toUid = argStringRequired(args, 'toUid');
    const steps = Math.min(100, Math.max(1, Math.floor(argNumber(args, 'steps', 10))));

    return withSession(ctx.deps, async (session, page) => {
      const from = await boxCenter(session, resolveUid(ctx, page, fromUid));
      const to = await boxCenter(session, resolveUid(ctx, page, toUid));

      await sendMouse(session, 'mousePressed', {
        x: from.x,
        y: from.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      for (let step = 1; step <= steps; step += 1) {
        await sendMouse(session, 'mouseMoved', {
          x: from.x + ((to.x - from.x) * step) / steps,
          y: from.y + ((to.y - from.y) * step) / steps,
          button: 'left',
          buttons: 1,
        });
      }
      await sendMouse(session, 'mouseReleased', {
        x: to.x,
        y: to.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });

      return { from, to, steps };
    });
  });
}

export async function handleDevtoolsWaitFor(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const texts = argStringArray(args, 'text').filter((text) => text.length > 0);
    if (texts.length === 0) {
      throw new ToolError('VALIDATION', '"text" must contain at least one non-empty string.');
    }
    const visible = argBool(args, 'visible', false);
    const timeoutMs = Math.max(1, Math.floor(argNumber(args, 'timeoutMs', 10000)));
    const pollMs = Math.max(1, Math.floor(argNumber(args, 'pollMs', 200)));
    const expression = buildWaitExpression(texts, visible);
    const startedAt = Date.now();

    return withSession(ctx.deps, async (session, page) => {
      const matched = await pollForText(session, expression, texts, timeoutMs, pollMs);
      return { matched, elapsedMs: Date.now() - startedAt, url: page.url() };
    });
  });
}

export async function handleDevtoolsClosePage(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const pageId = argNumber(args, 'pageId');
    if (pageId !== undefined && (!Number.isInteger(pageId) || pageId < 0)) {
      throw new ToolError('VALIDATION', '"pageId" must be a non-negative integer index.');
    }

    if (pageId === undefined) {
      await withSession(ctx.deps, async (session) => {
        await closeActivePage(session);
      });
      return { closed: true };
    }

    return withSession(ctx.deps, async (session) => {
      const response = await session.send('Target.getTargets').catch((error) => {
        throw cdpError('Target.getTargets', error);
      });
      const targetIds = asArray(asRecord(response)['targetInfos'])
        .map((info) => asRecord(info))
        .filter((info) => info['type'] === 'page')
        .map((info) => readString(info, 'targetId'))
        .filter((targetId): targetId is string => targetId !== undefined);

      const targetId = targetIds[pageId];
      if (targetId === undefined) {
        throw new ToolError(
          'NOT_FOUND',
          `No page target at index ${pageId}; ${targetIds.length} page target(s) are open.`,
          { details: { pageId, count: targetIds.length } },
        );
      }

      await session.send('Target.closeTarget', { targetId }).catch((error) => {
        throw cdpError('Target.closeTarget', error);
      });
      return { closed: true, targetId };
    });
  });
}
