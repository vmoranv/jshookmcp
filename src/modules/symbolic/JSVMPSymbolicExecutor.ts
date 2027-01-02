import {
  SymbolicExecutor,
  type SymbolicValue,
  type SymbolicState,
  type Constraint,
} from '@modules/symbolic/SymbolicExecutor';
import { logger } from '@utils/logger';
import { JSVMP_SYMBOLIC_MAX_STEPS, JSVMP_SYMBOLIC_TIMEOUT_MS } from '@src/constants';
import type { VMType } from '@internal-types/index';

export const JSVMPOpcode = {
  PUSH: 0x01,
  POP: 0x02,
  DUP: 0x03,

  ADD: 0x10,
  SUB: 0x11,
  MUL: 0x12,
  DIV: 0x13,
  MOD: 0x14,

  AND: 0x20,
  OR: 0x21,
  NOT: 0x22,
  XOR: 0x23,

  EQ: 0x30,
  NE: 0x31,
  LT: 0x32,
  LE: 0x33,
  GT: 0x34,
  GE: 0x35,

  JMP: 0x40,
  JZ: 0x41,
  JNZ: 0x42,
  CALL: 0x43,
  RET: 0x44,

  LOAD: 0x50,
  STORE: 0x51,
  LOAD_CONST: 0x52,

  NOP: 0x00,
  HALT: 0xff,
} as const;

export type JSVMPOpcode = (typeof JSVMPOpcode)[keyof typeof JSVMPOpcode];

export interface JSVMPInstruction {
  opcode: JSVMPOpcode;
  operands: unknown[];
  location: number;
}

export interface JSVMPSymbolicExecutorOptions {
  instructions: JSVMPInstruction[];
  vmType?: VMType;
  maxSteps?: number;
  timeout?: number;
}

export interface JSVMPSymbolicExecutorResult {
  finalState: SymbolicState;
  executionTrace: SymbolicState[];
  inferredLogic: string;
  constraints: Constraint[];
  confidence: number;
  warnings: string[];
}

/** Maximum inline symbolic expression length before allocating an SSA temporary symbol. */
const MAX_SYMBOLIC_EXPRESSION_LENGTH = 96;

export class JSVMPSymbolicExecutor extends SymbolicExecutor {
  private ssaCounter = 0;

  async executeJSVMP(options: JSVMPSymbolicExecutorOptions): Promise<JSVMPSymbolicExecutorResult> {
    const startTime = Date.now();
    this.ssaCounter = 0;
    const {
      instructions,
      vmType = 'custom',
      maxSteps = JSVMP_SYMBOLIC_MAX_STEPS,
      timeout = JSVMP_SYMBOLIC_TIMEOUT_MS,
    } = options;

    logger.info(' JSVMP...');
    logger.info(` : ${instructions.length}`);
    logger.info(`VM type detected: ${vmType}`);

    const warnings: string[] = [];
    const executionTrace: SymbolicState[] = [];

    try {
      let state: SymbolicState = {
        pc: 0,
        stack: [],
        registers: new Map(),
        memory: new Map(),
        pathConstraints: [],
      };

      let steps = 0;
      while (state.pc < instructions.length && steps < maxSteps) {
        if (Date.now() - startTime > timeout) {
          warnings.push('JSVMP');
          break;
        }

        const instruction = instructions[state.pc];
        if (!instruction) {
          warnings.push(`: PC=${state.pc}`);
          break;
        }

        executionTrace.push(this.cloneStateInternal(state));

        state = this.executeInstruction(state, instruction, instructions);

        if (instruction.opcode === JSVMPOpcode.HALT) {
          break;
        }

        steps++;
      }
      const inferredLogic = this.inferLogic(executionTrace, instructions);
      const constraints = this.collectAllConstraints(executionTrace);
      const confidence = this.calculateConfidence(executionTrace, instructions);
      const executionTime = Date.now() - startTime;
      logger.info(`JSVMP symbolic execution complete in ${executionTime}ms`);
      logger.info(` : ${steps}`);
      logger.info(` : ${(confidence * 100).toFixed(1)}%`);

      return {
        finalState: state,
        executionTrace,
        inferredLogic,
        constraints,
        confidence,
        warnings,
      };
    } catch (error) {
      logger.error('JSVMP', error);
      throw error;
    }
  }

  private executeInstruction(
    state: SymbolicState,
    instruction: JSVMPInstruction,
    instructions: JSVMPInstruction[],
  ): SymbolicState {
    const newState = this.cloneStateInternal(state);

    switch (instruction.opcode) {
      case JSVMPOpcode.PUSH:
        this.executePush(newState, instruction.operands[0]);
        break;

      case JSVMPOpcode.POP:
        this.executePop(newState);
        break;

      case JSVMPOpcode.ADD:
        this.executeAdd(newState);
        break;

      case JSVMPOpcode.SUB:
        this.executeSub(newState);
        break;

      case JSVMPOpcode.MUL:
        this.executeMul(newState);
        break;

      case JSVMPOpcode.DIV:
        this.executeDiv(newState);
        break;

      case JSVMPOpcode.MOD:
        this.executeMod(newState);
        break;

      case JSVMPOpcode.AND:
        this.executeAnd(newState);
        break;

      case JSVMPOpcode.OR:
        this.executeOr(newState);
        break;

      case JSVMPOpcode.NOT:
        this.executeNot(newState);
        break;

      case JSVMPOpcode.XOR:
        this.executeXor(newState);
        break;

      case JSVMPOpcode.EQ:
        this.executeEq(newState);
        break;

      case JSVMPOpcode.NE:
        this.executeNe(newState);
        break;

      case JSVMPOpcode.LT:
        this.executeLt(newState);
        break;

      case JSVMPOpcode.LE:
        this.executeLe(newState);
        break;

      case JSVMPOpcode.GT:
        this.executeGt(newState);
        break;

      case JSVMPOpcode.GE:
        this.executeGe(newState);
        break;

      case JSVMPOpcode.JNZ:
        this.executeJnz(newState, this.asNumberOperand(instruction.operands[0]));
        return newState;

      case JSVMPOpcode.RET:
        // RET terminates the current execution context
        newState.pc = instructions.length;
        return newState;

      case JSVMPOpcode.DUP:
        this.executeDup(newState);
        break;

      case JSVMPOpcode.LOAD_CONST:
        this.executePush(newState, instruction.operands[0]);
        newState.pc++;
        return newState;

      case JSVMPOpcode.LOAD:
        this.executeLoad(newState, this.asStringOperand(instruction.operands[0]));
        break;

      case JSVMPOpcode.STORE:
        this.executeStore(newState, this.asStringOperand(instruction.operands[0]));
        break;

      case JSVMPOpcode.JMP:
        newState.pc = this.asNumberOperand(instruction.operands[0]);
        return newState;

      case JSVMPOpcode.JZ:
        this.executeJZ(newState, this.asNumberOperand(instruction.operands[0]));
        return newState;

      case JSVMPOpcode.CALL:
        this.executeCall(newState, this.asStringOperand(instruction.operands[0]));
        break;

      default:
        logger.warn(`: 0x${instruction.opcode.toString(16)}`);
    }

    newState.pc++;
    return newState;
  }

  private executePush(state: SymbolicState, value: unknown): void {
    const symbolicValue = this.createSymbolicValue('unknown', `const_${value}`, String(value));
    symbolicValue.possibleValues = [value];
    state.stack.push(symbolicValue);
  }

  private asNumberOperand(value: unknown): number {
    return typeof value === 'number' ? value : (value as number);
  }

  private asStringOperand(value: unknown): string {
    return typeof value === 'string' ? value : (value as string);
  }

  private executePop(state: SymbolicState): SymbolicValue | undefined {
    return state.stack.pop();
  }

  /**
   * Pop the two operands of a binary operation. On stack underflow the stack is
   * left untouched and undefined is returned — popping first and checking the
   * values afterwards silently dropped the top value when the stack had a
   * single element.
   */
  private popBinaryOperands(
    state: SymbolicState,
    opName: string,
  ): { a: SymbolicValue; b: SymbolicValue } | undefined {
    if (state.stack.length < 2) {
      logger.warn(
        `JSVMP stack underflow at PC=0x${state.pc.toString(16)}: ${opName} requires 2 operands, stack depth ${state.stack.length}`,
      );
      return undefined;
    }
    const b = state.stack.pop()!;
    const a = state.stack.pop()!;
    return { a, b };
  }

  /**
   * Pop the single operand of a unary operation. On stack underflow the stack
   * is left untouched and undefined is returned.
   */
  private popUnaryOperand(state: SymbolicState, opName: string): SymbolicValue | undefined {
    if (state.stack.length < 1) {
      logger.warn(
        `JSVMP stack underflow at PC=0x${state.pc.toString(16)}: ${opName} requires 1 operand, stack depth 0`,
      );
      return undefined;
    }
    return state.stack.pop()!;
  }

  /**
   * Build a symbolic result for a VM arithmetic/logical operation, compacting
   * oversized nested expressions into fresh SSA temporary variables (`ssa_<n>`)
   * so loops containing `DUP` + binary ops cannot trigger O(2^S) string blowup.
   *
   * @param state - Active VM symbolic state whose stack receives the result.
   * @param valueType - Symbolic domain type (`'number'` or `'boolean'`).
   * @param rawExpression - Uncompacted symbolic expression for this step.
   */
  private pushComputedSymbolicValue(
    state: SymbolicState,
    valueType: 'number' | 'boolean',
    rawExpression: string,
  ): void {
    const symbolName =
      rawExpression.length > MAX_SYMBOLIC_EXPRESSION_LENGTH
        ? `ssa_${++this.ssaCounter}`
        : rawExpression;
    const result = this.createSymbolicValue(valueType, symbolName);
    this.addConstraint(result, 'custom', `${result.name} = ${rawExpression}`, '');
    state.stack.push(result);
  }

  private executeAdd(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'ADD');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'number', `${a.name} + ${b.name}`);
  }

  private executeSub(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'SUB');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'number', `${a.name} - ${b.name}`);
  }

  private executeMul(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'MUL');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'number', `${a.name} * ${b.name}`);
  }

  private executeDiv(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'DIV');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'number', `${a.name} / ${b.name}`);
  }

  private executeMod(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'MOD');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'number', `${a.name} % ${b.name}`);
  }

  private executeAnd(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'AND');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} && ${b.name}`);
  }

  private executeOr(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'OR');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} || ${b.name}`);
  }

  private executeNot(state: SymbolicState): void {
    const a = this.popUnaryOperand(state, 'NOT');
    if (!a) return;
    this.pushComputedSymbolicValue(state, 'boolean', `!${a.name}`);
  }

  private executeXor(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'XOR');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} ^ ${b.name}`);
  }

  private executeEq(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'EQ');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} === ${b.name}`);
  }

  private executeNe(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'NE');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} !== ${b.name}`);
  }

  private executeLt(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'LT');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} < ${b.name}`);
  }

  private executeLe(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'LE');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} <= ${b.name}`);
  }

  private executeGt(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'GT');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} > ${b.name}`);
  }

  private executeGe(state: SymbolicState): void {
    const operands = this.popBinaryOperands(state, 'GE');
    if (!operands) return;
    const { a, b } = operands;
    this.pushComputedSymbolicValue(state, 'boolean', `${a.name} >= ${b.name}`);
  }

  private executeJnz(state: SymbolicState, target: number): void {
    const condition = state.stack.pop();
    if (condition) {
      const constraint: Constraint = {
        type: 'inequality',
        expression: `${condition.name} != 0`,
        description: '',
      };
      state.pathConstraints.push(constraint);
      state.pc = target;
    }
  }

  private executeDup(state: SymbolicState): void {
    const value = state.stack[state.stack.length - 1];
    if (value) {
      const dup = this.createSymbolicValue(value.type, value.name, value.source);
      dup.constraints = [...value.constraints];
      if (value.possibleValues) {
        dup.possibleValues = [...value.possibleValues];
      }
      state.stack.push(dup);
    }
  }

  private executeLoad(state: SymbolicState, varName: string): void {
    const value = state.memory.get(varName);
    if (value) {
      state.stack.push(value);
    } else {
      const symbolicValue = this.createSymbolicValue('unknown', varName, varName);
      state.stack.push(symbolicValue);
    }
  }

  private executeStore(state: SymbolicState, varName: string): void {
    const value = state.stack.pop();
    if (value) {
      state.memory.set(varName, value);
    }
  }

  private executeJZ(state: SymbolicState, target: number): void {
    const condition = state.stack.pop();
    if (condition) {
      const constraint: Constraint = {
        type: 'equality',
        expression: `${condition.name} == 0`,
        description: '',
      };
      state.pathConstraints.push(constraint);

      state.pc = target;
    }
  }

  private executeCall(_state: SymbolicState, funcName: string): void {
    logger.info(` : ${funcName}`);
  }

  private inferLogic(trace: SymbolicState[], instructions: JSVMPInstruction[]): string {
    const lines: string[] = [];

    for (let i = 0; i < Math.min(trace.length, 10); i++) {
      const state = trace[i];
      if (!state) continue;

      const instruction = instructions[state.pc];

      if (instruction) {
        lines.push(
          `${instruction.opcode}(${instruction.operands.join(', ')}) at ${instruction.location}`,
        );
      }
    }

    return lines.join('\n') || '';
  }

  private collectAllConstraints(trace: SymbolicState[]): Constraint[] {
    const constraints: Constraint[] = [];

    for (const state of trace) {
      constraints.push(...state.pathConstraints);

      for (const value of state.stack) {
        constraints.push(...value.constraints);
      }
    }

    return constraints;
  }

  /**
   * Compute execution confidence as trace coverage ratio, guarded against
   * empty instruction lists to prevent `0 / 0 = NaN`.
   *
   * @param trace - Recorded symbolic states.
   * @param instructions - Parsed JSVMP instruction list.
   * @returns Confidence ratio clamped to `[0, 1]`.
   */
  private calculateConfidence(trace: SymbolicState[], instructions: JSVMPInstruction[]): number {
    if (instructions.length === 0) {
      return 0;
    }
    const coverage = trace.length / instructions.length;
    return Math.min(coverage, 1.0);
  }

  private cloneStateInternal(state: SymbolicState): SymbolicState {
    return {
      pc: state.pc,
      stack: [...state.stack],
      registers: new Map(state.registers),
      memory: new Map(state.memory),
      pathConstraints: [...state.pathConstraints],
    };
  }
}
