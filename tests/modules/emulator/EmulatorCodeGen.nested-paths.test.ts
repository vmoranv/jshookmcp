import { parse } from '@babel/parser';
import { describe, expect, it } from 'vitest';
import { generateNodeJSCode } from '@modules/emulator/EmulatorCodeGen';

describe('EmulatorCodeGen multi-level ancestor initialization and bracket property quoting', () => {
  it('initializes every intermediate ancestor and quotes non-identifier segments as valid JS', () => {
    const code = generateNodeJSCode(
      {
        'window.deep.nested.leaf': 42,
        'window.custom-ns.user-agent': 'mock-ua',
      },
      false,
    );

    expect(() => parse(code, { sourceType: 'script' })).not.toThrow();
    expect(code).toContain('if (!window.deep) window.deep = {};');
    expect(code).toContain('if (!window.deep.nested) window.deep.nested = {};');
    expect(code).toContain('window.deep.nested.leaf = 42;');
    expect(code).toContain('if (!window["custom-ns"]) window["custom-ns"] = {};');
    expect(code).toContain('window["custom-ns"]["user-agent"] = "mock-ua";');
  });
});
