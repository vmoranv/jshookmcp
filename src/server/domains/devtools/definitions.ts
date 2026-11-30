import type { Tool } from '@modelcontextprotocol/server';
import { a11yToolDefinitions } from '@server/domains/devtools/definitions.a11y';
import { appsToolDefinitions } from '@server/domains/devtools/definitions.apps';
import { consoleToolDefinitions } from '@server/domains/devtools/definitions.console';
import { emulationToolDefinitions } from '@server/domains/devtools/definitions.emulation';
import { gatewayToolDefinitions } from '@server/domains/devtools/definitions.gateway';
import { logpointTools } from '@server/domains/devtools/definitions.logpoints';
import { performanceToolDefinitions } from '@server/domains/devtools/definitions.performance';

export const devtoolsTools: Tool[] = [
  ...gatewayToolDefinitions,
  ...a11yToolDefinitions,
  ...emulationToolDefinitions,
  ...appsToolDefinitions,
  ...consoleToolDefinitions,
  ...performanceToolDefinitions,
  ...logpointTools,
];
