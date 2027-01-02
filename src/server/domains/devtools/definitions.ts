import type { Tool } from '@modelcontextprotocol/server';
import { a11yToolDefinitions } from '@server/domains/devtools/definitions.a11y';
import { appsToolDefinitions } from '@server/domains/devtools/definitions.apps';
import { cdpGraphicsToolDefinitions } from '@server/domains/devtools/definitions.cdp-graphics';
import { gpuToolDefinitions } from '@server/domains/devtools/definitions.cdp-gpu';
import { cdpPlatformToolDefinitions } from '@server/domains/devtools/definitions.cdp-platform';
import { consoleToolDefinitions } from '@server/domains/devtools/definitions.console';
import { domToolDefinitions } from '@server/domains/devtools/definitions.dom';
import { emulationToolDefinitions } from '@server/domains/devtools/definitions.emulation';
import { gatewayToolDefinitions } from '@server/domains/devtools/definitions.gateway';
import { logpointTools } from '@server/domains/devtools/definitions.logpoints';
import { performanceToolDefinitions } from '@server/domains/devtools/definitions.performance';
import { scriptToolDefinitions } from '@server/domains/devtools/definitions.script';
import { serviceWorkerToolDefinitions } from '@server/domains/devtools/definitions.service-worker';
import { windowToolDefinitions } from '@server/domains/devtools/definitions.window';

export const devtoolsTools: Tool[] = [
  ...gatewayToolDefinitions,
  ...a11yToolDefinitions,
  ...emulationToolDefinitions,
  ...appsToolDefinitions,
  ...consoleToolDefinitions,
  ...domToolDefinitions,
  ...performanceToolDefinitions,
  ...scriptToolDefinitions,
  ...logpointTools,
  ...cdpGraphicsToolDefinitions,
  ...gpuToolDefinitions,
  ...cdpPlatformToolDefinitions,
  ...windowToolDefinitions,
  ...serviceWorkerToolDefinitions,
];
