import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/** Browser-window geometry tools. */
export const windowToolDefinitions: Tool[] = [
  tool('devtools_resize_page', (t) =>
    t
      .desc(
        'Resize the real Chrome browser window via the browser target (Browser.setWindowBounds), ' +
          'then read back the window bounds and layout viewport. This is not viewport emulation: ' +
          'the OS window actually changes size. Width/height are ignored by Chrome when ' +
          'windowState is maximized or fullscreen.',
      )
      .integer('width', 'Window width in pixels (1-10000).', { minimum: 1, maximum: 10000 })
      .integer('height', 'Window height in pixels (1-10000).', { minimum: 1, maximum: 10000 })
      .enum(
        'windowState',
        ['normal', 'maximized', 'fullscreen'],
        'Window state to apply along with the size.',
        { default: 'normal' },
      )
      .required('width', 'height')
      .openWorld(),
  ),
];
