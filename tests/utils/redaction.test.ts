import { describe, expect, it } from 'vitest';
import { redactCommandLineArgs } from '@utils/redaction';

describe('redactCommandLineArgs', () => {
  it('redacts the value of an equals-form credential switch', () => {
    const redacted = redactCommandLineArgs('svc.exe --user=admin --password=hunter2 --port=8080');

    expect(redacted).toBe('svc.exe --user=admin --password=[REDACTED] --port=8080');
  });

  it('redacts the argument that follows a separated-form credential switch', () => {
    const redacted = redactCommandLineArgs('svc.exe --token abcd1234 --verbose');

    expect(redacted).toBe('svc.exe --token [REDACTED] --verbose');
  });

  it('handles the Windows /name:value form', () => {
    const redacted = redactCommandLineArgs('setup.exe /user:bob /pwd:s3cr3t /S');

    expect(redacted).toBe('setup.exe /user:bob /pwd:[REDACTED] /S');
  });

  it('handles single-dash and access-key forms', () => {
    const redacted = redactCommandLineArgs('aws -access-key AKIAEXAMPLE -secret-key shhh');

    expect(redacted).toBe('aws -access-key [REDACTED] -secret-key [REDACTED]');
  });

  it('handles camelCase and separator-joined switch names', () => {
    const redacted = redactCommandLineArgs('svc.exe --apiKey=abc --client-secret=def');

    expect(redacted).toBe('svc.exe --apiKey=[REDACTED] --client-secret=[REDACTED]');
  });

  it('leaves look-alike plurals and unrelated switches alone', () => {
    const commandLine = 'chrome.exe --type=renderer --max-tokens=1024 --author=someone --tokens=8';

    expect(redactCommandLineArgs(commandLine)).toBe(commandLine);
  });

  it('is deliberately conservative and also redacts compound names containing a credential word', () => {
    // A false positive costs a flag; a false negative costs the secret, so the
    // word-wise match intentionally catches `--secret-sauce` as well.
    expect(redactCommandLineArgs('app.exe --secret-sauce=bbq')).toBe(
      'app.exe --secret-sauce=[REDACTED]',
    );
  });

  it('keeps a value-less credential switch usable for classification', () => {
    expect(redactCommandLineArgs('app.exe --token=')).toBe('app.exe --token=');
  });

  it('preserves the original spacing', () => {
    const commandLine = 'app.exe   --token   value   --type=renderer';

    expect(redactCommandLineArgs(commandLine)).toBe(
      'app.exe   --token   [REDACTED]   --type=renderer',
    );
  });

  it('consumes only one token after a separated-form switch', () => {
    // `--password --type=renderer` is a degenerate argv; the helper treats the
    // next token as the value either way, which is the safe direction.
    expect(redactCommandLineArgs('app.exe --password --type=renderer')).toBe(
      'app.exe --password [REDACTED]',
    );
  });

  it.each([
    ['svc.exe --password "secret phrase" --verbose', 'svc.exe --password [REDACTED] --verbose'],
    ["svc.exe --token 'secret phrase' --verbose", 'svc.exe --token [REDACTED] --verbose'],
    ['svc.exe --password="secret phrase" --verbose', 'svc.exe --password=[REDACTED] --verbose'],
    ['svc.exe /pwd:"secret phrase" /S', 'svc.exe /pwd:[REDACTED] /S'],
    ['svc.exe "--password=secret phrase" --verbose', 'svc.exe --password=[REDACTED] --verbose'],
    ['svc.exe --password "unfinished secret', 'svc.exe --password [REDACTED]'],
    [
      String.raw`svc.exe --password "secret \"phrase\" value" --verbose`,
      'svc.exe --password [REDACTED] --verbose',
    ],
    [
      String.raw`svc.exe --password "secret\\" --token other`,
      'svc.exe --password [REDACTED] --token [REDACTED]',
    ],
    [
      String.raw`svc.exe --password secret\ --token other`,
      'svc.exe --password [REDACTED] --token [REDACTED]',
    ],
  ])('redacts the complete credential in %s', (commandLine, expected) => {
    expect(redactCommandLineArgs(commandLine)).toBe(expected);
  });

  it('preserves quoted executable paths and ordinary quoted arguments', () => {
    const commandLine = String.raw`"C:\Program Files\svc.exe" --label="some words" --verbose`;
    expect(redactCommandLineArgs(commandLine)).toBe(commandLine);
  });

  it('returns command lines without switches untouched', () => {
    const commandLine = 'C:/Windows/System32/notepad.exe C:/notes.txt';

    expect(redactCommandLineArgs(commandLine)).toBe(commandLine);
  });
});
