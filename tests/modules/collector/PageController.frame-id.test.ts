import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

/**
 * Guards the `shortcut:` in `readFrameId()` (src/modules/collector/PageController.ts):
 * `_id` is stripped from the published Puppeteer types, so the compiler cannot
 * notice when an upgrade removes or renames it. This fails instead.
 */
describe('Puppeteer internal frame id', () => {
  const root = dirname(require.resolve('rebrowser-puppeteer-core'));

  it.each(['cdp', 'bidi'])('still assigns `_id` in the %s Frame implementation', (impl) => {
    const source = readFileSync(join(root, impl, 'Frame.js'), 'utf8');
    expect(source).toMatch(/this\._id\s*=/);
  });
});
