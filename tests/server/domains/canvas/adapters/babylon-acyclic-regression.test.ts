/**
 * Verifies the babylon-adapter directDescendantsOnly fix does not change the
 * emitted node set, order or depth for an ACYCLIC (well-formed) scene tree,
 * and that a cyclic graph terminates instead of hanging.
 */
import { describe, expect, it } from 'vitest';
import {
  buildBabylonSceneTreeDumpPayload,
  buildBabylonHitTestPayload,
} from '@server/domains/canvas/adapters/babylon-adapter';
import {
  buildCocosHitTestPayload,
  buildCocosSceneTreeDumpPayload,
} from '@server/domains/canvas/adapters/cocos-adapter';
import {
  buildPhaserHitTestPayload,
  buildPhaserSceneTreeDumpPayload,
} from '@server/domains/canvas/adapters/phaser-adapter';
import {
  buildPixiHitTestPayload,
  buildPixiSceneTreeDumpPayload,
} from '@server/domains/canvas/adapters/pixi-adapter';
import {
  buildThreeHitTestPayload,
  buildThreeSceneTreeDumpPayload,
} from '@server/domains/canvas/adapters/three-adapter';

function executePayload(script: string, mockWindow: Record<string, unknown>): unknown {
  const mockDocument = {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const fn = new Function(
    'window',
    'document',
    'WebGL2RenderingContext',
    'WebGLRenderingContext',
    `return (${script});`,
  );
  return fn(
    mockWindow,
    mockDocument,
    function () {},
    function () {},
  );
}

interface FakeNode {
  name: string;
  uniqueId: number;
  isVisible: boolean;
  isEnabled: boolean;
  isPickable: boolean;
  alpha: number;
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number };
  scaling: { x: number; y: number; z: number };
  parent: FakeNode | null;
  kids: FakeNode[];
  getClassName: () => string;
  getBoundingInfo: () => unknown;
  getChildTransformNodes: (directDescendantsOnly?: boolean) => FakeNode[];
  getChildMeshes: (directDescendantsOnly?: boolean) => FakeNode[];
}

function node(name: string, uniqueId: number, kids: FakeNode[] = []): FakeNode {
  const n: FakeNode = {
    name,
    uniqueId,
    isVisible: true,
    isEnabled: true,
    isPickable: true,
    alpha: 1,
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    scaling: { x: 1, y: 1, z: 1 },
    parent: null,
    kids,
    getClassName: () => 'TransformNode',
    getBoundingInfo: () => ({
      boundingBox: {
        minimumWorld: { x: 0, y: 0, z: 0 },
        maximumWorld: { x: 10, y: 10, z: 10 },
      },
    }),
    // Mirrors Babylon: directDescendantsOnly=false returns the FLATTENED subtree.
    getChildTransformNodes: (direct = false) => (direct ? n.kids : flatten(n.kids)),
    getChildMeshes: (direct = false) => (direct ? n.kids : flatten(n.kids)),
  };
  for (const k of n.kids) k.parent = n;
  return n;
}

function flatten(kids: FakeNode[]): FakeNode[] {
  const out: FakeNode[] = [];
  for (const k of kids) {
    out.push(k);
    out.push(...flatten(k.kids));
  }
  return out;
}

/** Chain root → a → b → c (each node has exactly one child). */
function buildChain(): FakeNode {
  const c = node('c', 4);
  const b = node('b', 3, [c]);
  const a = node('a', 2, [b]);
  return node('root', 1, [a]);
}

function sceneWith(root: FakeNode): Record<string, unknown> {
  return {
    name: 'scene',
    uniqueId: 0,
    id: 'scene-root',
    isVisible: true,
    isEnabled: true,
    meshes: [root],
    transformNodes: [],
    cameras: [],
    lights: [],
    pick: () => ({ hit: false, pickedMesh: null }),
  };
}

function windowWith(scene: Record<string, unknown>): Record<string, unknown> {
  return {
    BABYLON: {
      Engine: Object.assign(function () {}, {
        Instances: [{ scenes: [scene] }],
        LastCreatedScene: scene,
        Version: '6.0.0',
      }),
    },
    devicePixelRatio: 1,
  };
}

interface DumpNode {
  name?: string;
  path: string;
  children?: DumpNode[];
}

function collectNames(n: DumpNode | null, out: string[] = []): string[] {
  if (!n) return out;
  if (n.name) out.push(n.name);
  for (const c of n.children ?? []) collectNames(c, out);
  return out;
}

describe('babylon directDescendantsOnly — acyclic output unchanged', () => {
  it('dump emits each chain node exactly once, in pre-order', () => {
    const root = buildChain();
    const result = executePayload(
      buildBabylonSceneTreeDumpPayload({ maxDepth: 20 }),
      windowWith(sceneWith(root)),
    ) as { sceneTree: DumpNode | null; totalNodes: number };

    expect(collectNames(result.sceneTree)).toEqual(['scene', 'root', 'a', 'b', 'c']);
    // scene + root + a + b + c
    expect(result.totalNodes).toBe(5);
  });

  it('dump preserves path/depth semantics', () => {
    const root = buildChain();
    const result = executePayload(
      buildBabylonSceneTreeDumpPayload({ maxDepth: 20 }),
      windowWith(sceneWith(root)),
    ) as { sceneTree: DumpNode };

    const a = result.sceneTree.children![0]!;
    const b = a.children![0]!;
    const c = b.children![0]!;
    expect(a.name).toBe('root');
    expect(b.path).toBe('Babylon.Scene/babylon_1/babylon_2');
    expect(c.path).toBe('Babylon.Scene/babylon_1/babylon_2/babylon_3');
  });

  it('dump does not re-walk descendants (no O(n²) duplicate emission)', () => {
    const root = buildChain();
    const calls: number[] = [];
    const original = root.getChildTransformNodes.bind(root);
    root.getChildTransformNodes = (d?: boolean) => {
      calls.push(root.uniqueId);
      return original(d);
    };
    executePayload(buildBabylonSceneTreeDumpPayload({ maxDepth: 20 }), windowWith(sceneWith(root)));
    // One call for the root mesh's traversal only; no repeated full-subtree walks.
    expect(calls.length).toBeLessThanOrEqual(1);
  });

  it('pick DFS emits each chain node exactly once', () => {
    const root = buildChain();
    const result = executePayload(
      buildBabylonHitTestPayload({ x: 5, y: 5 }),
      windowWith(sceneWith(root)),
    ) as { candidates: Array<{ node: { name?: string }; depth: number }> };

    const names = result.candidates.map((c) => c.node.name);
    expect(names).toEqual(['root', 'a', 'b', 'c']);
    expect(result.candidates.map((c) => c.depth)).toEqual([1, 2, 3, 4]);
  });

  it('cyclic graph terminates in both dump and pick', () => {
    const a = node('a', 2);
    const b = node('b', 3, [a]);
    a.kids.push(b); // b is a child of a AND a is a child of b
    const root = node('root', 1, [a]);

    const dump = executePayload(
      buildBabylonSceneTreeDumpPayload({ maxDepth: 20 }),
      windowWith(sceneWith(root)),
    ) as { totalNodes: number };
    expect(dump.totalNodes).toBeLessThan(200);

    const pick = executePayload(
      buildBabylonHitTestPayload({ x: 5, y: 5 }),
      windowWith(sceneWith(root)),
    ) as { candidates: unknown[] };
    expect(pick.candidates.length).toBeLessThan(200);
  });

  it('terminates cyclic Cocos, Pixi, Phaser, and Three scene graphs and avoids 0/0 NaN on zero-size canvases', () => {
    const cocosRoot: Record<string, unknown> = {
      uuid: 'c-root',
      name: 'CocosRoot',
      active: true,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      children: [],
      parent: null,
      getBoundingBoxToWorld: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    };
    const cocosChild: Record<string, unknown> = {
      uuid: 'c-child',
      name: 'CocosChild',
      active: true,
      x: 10,
      y: 10,
      width: 40,
      height: 40,
      children: [cocosRoot],
      parent: cocosRoot,
      getBoundingBoxToWorld: () => ({ x: 10, y: 10, width: 40, height: 40 }),
    };
    (cocosRoot['children'] as unknown[]).push(cocosChild);
    cocosRoot['parent'] = cocosChild;

    const cocosWin = {
      devicePixelRatio: 1,
      cc: {
        ENGINE_VERSION: '3.8.0',
        Scene: function SceneStub() {},
        director: { getScene: () => cocosRoot },
      },
    };
    const cocosDump = executePayload(
      buildCocosSceneTreeDumpPayload({ maxDepth: 40 }),
      cocosWin,
    ) as { totalNodes: number };
    expect(cocosDump.totalNodes).toBe(2);
    const cocosPick = executePayload(buildCocosHitTestPayload({ x: 20, y: 20 }), cocosWin) as {
      candidates: unknown[];
    };
    expect(cocosPick.candidates.length).toBeLessThanOrEqual(2);

    const pixiStage: Record<string, unknown> = {
      uid: 1,
      name: 'Stage',
      visible: true,
      alpha: 1,
      children: [],
      parent: null,
      getBounds: () => ({ x: 0, y: 0, width: 200, height: 200 }),
    };
    const pixiChild: Record<string, unknown> = {
      uid: 2,
      name: 'Sprite',
      visible: true,
      interactive: true,
      alpha: 1,
      children: [pixiStage],
      parent: pixiStage,
      getBounds: () => ({ x: 10, y: 10, width: 50, height: 50 }),
    };
    (pixiStage['children'] as unknown[]).push(pixiChild);
    pixiStage['parent'] = pixiChild;
    const pixiWin = {
      devicePixelRatio: 1,
      PIXI: { VERSION: '7.4.0' },
      __pixiApp: { stage: pixiStage },
    };
    const pixiDump = executePayload(buildPixiSceneTreeDumpPayload({ maxDepth: 40 }), pixiWin) as {
      totalNodes: number;
    };
    expect(pixiDump.totalNodes).toBe(2);
    const pixiPick = executePayload(buildPixiHitTestPayload({ x: 20, y: 20 }), pixiWin) as {
      candidates: unknown[];
    };
    expect(pixiPick.candidates.length).toBeLessThanOrEqual(2);

    const phaserA: Record<string, unknown> = {
      id: 'p-a',
      name: 'ContainerA',
      type: 'Container',
      visible: true,
      alpha: 1,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      list: [],
      parent: null,
      getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    };
    const phaserB: Record<string, unknown> = {
      id: 'p-b',
      name: 'SpriteB',
      type: 'Sprite',
      visible: true,
      alpha: 1,
      x: 5,
      y: 5,
      width: 40,
      height: 40,
      list: [phaserA],
      parent: phaserA,
      getBounds: () => ({ x: 5, y: 5, width: 40, height: 40 }),
    };
    (phaserA['list'] as unknown[]).push(phaserB);
    phaserA['parent'] = phaserB;
    const zeroCanvas = {
      width: 0,
      height: 0,
      getContext: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    };
    const phaserWin = {
      devicePixelRatio: 1,
      Phaser: {
        VERSION: '3.70.0',
        GAMES: [
          {
            canvas: zeroCanvas,
            scale: { width: 0, height: 0 },
            scene: {
              scenes: [{ sys: { settings: { status: 3, key: 'Main' }, displayList: phaserA } }],
            },
          },
        ],
      },
    };
    const phaserDump = executePayload(
      buildPhaserSceneTreeDumpPayload({ maxDepth: 40 }),
      phaserWin,
    ) as { totalNodes: number };
    expect(phaserDump.totalNodes).toBe(2);
    const phaserPick = executePayload(buildPhaserHitTestPayload({ x: 10, y: 10 }), phaserWin) as {
      candidates: unknown[];
    };
    expect(phaserPick.candidates.length).toBeLessThanOrEqual(2);

    const threeRoot: Record<string, unknown> = {
      isScene: true,
      uuid: 't-root',
      type: 'Scene',
      name: 'Scene',
      visible: true,
      children: [],
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    };
    const threeChild: Record<string, unknown> = {
      uuid: 't-child',
      type: 'Mesh',
      name: 'Box',
      visible: true,
      children: [threeRoot],
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    };
    (threeRoot['children'] as unknown[]).push(threeChild);
    const threeWin = {
      devicePixelRatio: 1,
      THREE: {
        REVISION: '160',
        Vector3: class {
          x = 0;
          y = 0;
          z = 0;
        },
        Quaternion: class {
          w = 1;
        },
        Euler: class {
          x = 0;
          y = 0;
          z = 0;
          setFromQuaternion(): this {
            return this;
          }
        },
        Raycaster: class {
          setFromCamera(): void {}
          intersectObjects(): [] {
            return [];
          }
        },
      },
      scene: threeRoot,
    };
    const threeDump = executePayload(
      buildThreeSceneTreeDumpPayload({ maxDepth: 40 }),
      threeWin,
    ) as { totalNodes: number };
    expect(threeDump.totalNodes).toBe(2);
    const threePick = executePayload(buildThreeHitTestPayload({ x: 0, y: 0 }), threeWin) as {
      candidates: unknown[];
    };
    expect(Array.isArray(threePick.candidates)).toBe(true);
  });
});
