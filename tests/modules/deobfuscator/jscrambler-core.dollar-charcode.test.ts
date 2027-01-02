import * as parser from '@babel/parser';
import traverse from '@babel/traverse';
import { generate } from '@babel/generator';
import * as t from '@babel/types';
import { describe, expect, it } from 'vitest';
import {
  createJscramblerCore,
  type JscramblerCoreBabel,
} from '@modules/deobfuscator/jscrambler-core';

const babel: JscramblerCoreBabel = { parser, traverse, generate, types: t };
const core = createJscramblerCore(babel);

describe('jscrambler-core $ identifier boundary and chunked fromCharCode', () => {
  it('detects literal-only array hints without matching identifier suffixes', () => {
    const source =
      'var $arr = ["x"]; function f(){return "$arr[0]"} function g(){return "a$arr[0]"} f();g();';
    const ast = parser.parse(source);
    expect(core.decryptStrings(ast, [])).toBe(1);
    expect(generate(ast).code).toContain('g();');
  });
  it('preserves $-prefixed string arrays referenced inside dynamic string literals', () => {
    const source = [
      'var $arr = ["alpha", "beta", "gamma", "delta"];',
      'function _dec(i) { return $arr[i]; }',
      'var first = _dec(0);',
      'eval("return $arr[1]");',
    ].join('\n');

    const result = core.deobfuscate(source, {
      decryptStrings: true,
      removeDeadCode: false,
      restoreControlFlow: false,
      simplifyExpressions: false,
    });

    expect(result.code).toContain('"alpha"');
    expect(result.code).toContain('var $arr');
  });

  it('evaluates large String.fromCharCode calls in chunks without overflowing the call stack', () => {
    const count = 150_000;
    const args = Array.from({ length: count }, () => 65).join(',');
    const source = [
      'var _arr = ["prefix:"];',
      `function _dec(i) { return _arr[i] + String.fromCharCode(${args}); }`,
      'var huge = _dec(0);',
    ].join('\n');

    const result = core.deobfuscate(source, {
      decryptStrings: true,
      removeDeadCode: false,
      restoreControlFlow: false,
      simplifyExpressions: false,
    });

    expect(result.code).toContain(`"prefix:${'A'.repeat(count)}"`);
  });
});
