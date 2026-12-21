import { describe, expect, it } from 'vitest';
import {
  JSVMPOpcode,
  JSVMPSymbolicExecutor,
  type JSVMPInstruction,
} from '@modules/symbolic/JSVMPSymbolicExecutor';

describe('JSVMPSymbolicExecutor SSA expression compaction & empty confidence guard', () => {
  it('compacts repeated DUP + ADD chains into bounded SSA symbols without O(2^S) string blowup', async () => {
    const executor = new JSVMPSymbolicExecutor();
    const instructions: JSVMPInstruction[] = [
      { opcode: JSVMPOpcode.PUSH, operands: [7], location: 0 },
    ];

    // 40 rounds of DUP + ADD would attempt to allocate > 2^40 characters without SSA compaction
    let loc = 1;
    for (let round = 0; round < 40; round++) {
      instructions.push({ opcode: JSVMPOpcode.DUP, operands: [], location: loc++ });
      instructions.push({ opcode: JSVMPOpcode.ADD, operands: [], location: loc++ });
    }
    instructions.push({ opcode: JSVMPOpcode.HALT, operands: [], location: loc });

    const result = await executor.executeJSVMP({ instructions, maxSteps: 200 });
    const top = result.finalState.stack.at(0);

    expect(top).toBeDefined();
    expect(top?.name).toMatch(/^ssa_\d+$/);
    expect((top?.name.length ?? 0) <= 96).toBe(true);
    expect(result.constraints.some((c) => c.expression.startsWith('ssa_1 = '))).toBe(true);
  });

  it('returns 0 confidence instead of NaN when instructions array is empty', async () => {
    const executor = new JSVMPSymbolicExecutor();
    const result = await executor.executeJSVMP({ instructions: [] });

    expect(Number.isNaN(result.confidence)).toBe(false);
    expect(result.confidence).toBe(0);
  });
});
