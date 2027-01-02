import type { DomainManifest, MCPServerContext } from '@server/domains/shared/registry';
import {
  defineMethodRegistrations,
  ensureBrowserCore,
  toolLookup,
} from '@server/domains/shared/registry';
import { adaptPage } from '@server/domains/devtools/cdp';
import { devtoolsTools } from '@server/domains/devtools/definitions';
import type { DevtoolsToolHandlers } from '@server/domains/devtools/index';

const DOMAIN = 'devtools' as const;
const DEP_KEY = 'devtoolsHandlers' as const;
type H = DevtoolsToolHandlers;
const toolDefinitions = devtoolsTools;
const t = toolLookup(toolDefinitions);
const registrations = defineMethodRegistrations<H, (typeof toolDefinitions)[number]['name']>({
  domain: DOMAIN,
  depKey: DEP_KEY,
  lookup: t,
  entries: [
    { tool: 'devtools_cdp_protocol', method: 'handleDevtoolsCdpProtocol' },
    { tool: 'devtools_cdp_send', method: 'handleDevtoolsCdpSend' },
    { tool: 'devtools_cdp_subscribe', method: 'handleDevtoolsCdpSubscribe' },
    { tool: 'devtools_snapshot', method: 'handleDevtoolsSnapshot' },
    { tool: 'devtools_dom_snapshot', method: 'handleDevtoolsDomSnapshot' },
    { tool: 'devtools_get_event_listeners', method: 'handleDevtoolsGetEventListeners' },
    { tool: 'devtools_click', method: 'handleDevtoolsClick' },
    { tool: 'devtools_fill', method: 'handleDevtoolsFill' },
    { tool: 'devtools_fill_form', method: 'handleDevtoolsFillForm' },
    { tool: 'devtools_type_text', method: 'handleDevtoolsTypeText' },
    { tool: 'devtools_upload_files', method: 'handleDevtoolsUploadFiles' },
    { tool: 'devtools_hover', method: 'handleDevtoolsHover' },
    { tool: 'devtools_drag', method: 'handleDevtoolsDrag' },
    { tool: 'devtools_wait_for', method: 'handleDevtoolsWaitFor' },
    { tool: 'devtools_close_page', method: 'handleDevtoolsClosePage' },
    { tool: 'devtools_emulate', method: 'handleDevtoolsEmulate' },
    { tool: 'devtools_get_css_styles', method: 'handleDevtoolsGetCssStyles' },
    { tool: 'devtools_screencast_start', method: 'handleDevtoolsScreencastStart' },
    { tool: 'devtools_screencast_stop', method: 'handleDevtoolsScreencastStop' },
    { tool: 'devtools_set_logpoints', method: 'handleDevtoolsSetLogpoints' },
    { tool: 'devtools_screenshot', method: 'handleDevtoolsScreenshot' },
    { tool: 'devtools_extensions_list', method: 'handleDevtoolsExtensionsList' },
    { tool: 'devtools_extensions_install', method: 'handleDevtoolsExtensionsInstall' },
    { tool: 'devtools_extensions_uninstall', method: 'handleDevtoolsExtensionsUninstall' },
    { tool: 'devtools_extensions_reload', method: 'handleDevtoolsExtensionsReload' },
    { tool: 'devtools_extensions_trigger_action', method: 'handleDevtoolsExtensionsTriggerAction' },
    { tool: 'devtools_pwa_install', method: 'handleDevtoolsPwaInstall' },
    { tool: 'devtools_pwa_launch', method: 'handleDevtoolsPwaLaunch' },
    { tool: 'devtools_pwa_uninstall', method: 'handleDevtoolsPwaUninstall' },
    { tool: 'devtools_pwa_os_app_state', method: 'handleDevtoolsPwaOsAppState' },
    { tool: 'devtools_webmcp_list_tools', method: 'handleDevtoolsWebmcpListTools' },
    { tool: 'devtools_webmcp_execute_tool', method: 'handleDevtoolsWebmcpExecuteTool' },
    { tool: 'devtools_webauthn_configure', method: 'handleDevtoolsWebauthnConfigure' },
    { tool: 'devtools_list_3p_tools', method: 'handleDevtoolsList3pTools' },
    { tool: 'devtools_execute_3p_tool', method: 'handleDevtoolsExecute3pTool' },
    { tool: 'devtools_get_console_message', method: 'handleDevtoolsGetConsoleMessage' },
    { tool: 'devtools_performance_insight', method: 'handleDevtoolsPerformanceInsight' },
    { tool: 'devtools_lighthouse_audit', method: 'handleDevtoolsLighthouseAudit' },
    { tool: 'devtools_evaluate_script', method: 'handleDevtoolsEvaluateScript' },
    { tool: 'devtools_overlay', method: 'handleDevtoolsOverlay' },
    { tool: 'devtools_animation', method: 'handleDevtoolsAnimation' },
    { tool: 'devtools_emulation_sensors', method: 'handleDevtoolsEmulationSensors' },
    { tool: 'devtools_event_breakpoints', method: 'handleDevtoolsEventBreakpoints' },
    { tool: 'devtools_media_monitor', method: 'handleDevtoolsMediaMonitor' },
    { tool: 'devtools_storage', method: 'handleDevtoolsStorage' },
    { tool: 'devtools_service_worker_lifecycle', method: 'handleDevtoolsServiceWorkerLifecycle' },
    { tool: 'devtools_fedcm', method: 'handleDevtoolsFedcm' },
    { tool: 'devtools_security', method: 'handleDevtoolsSecurity' },
    { tool: 'devtools_preload', method: 'handleDevtoolsPreload' },
    { tool: 'devtools_bluetooth', method: 'handleDevtoolsBluetooth' },
    { tool: 'devtools_smart_card', method: 'handleDevtoolsSmartCard' },
    { tool: 'devtools_device_access', method: 'handleDevtoolsDeviceAccess' },
    { tool: 'devtools_gpu_info', method: 'handleDevtoolsGpuInfo' },
    { tool: 'devtools_resize_page', method: 'handleDevtoolsResizePage' },
    { tool: 'devtools_service_workers', method: 'handleDevtoolsServiceWorkers' },
  ],
});

async function ensure(ctx: MCPServerContext): Promise<H> {
  const { DevtoolsToolHandlers } = await import('@server/domains/devtools/index');
  await ensureBrowserCore(ctx);
  if (!ctx.devtoolsHandlers) {
    if (!ctx.collector) {
      throw new Error('Browser collector is not available for the devtools domain');
    }
    const collector = ctx.collector;
    ctx.devtoolsHandlers = new DevtoolsToolHandlers({
      getPage: async () => adaptPage(await collector.getActivePage()),
      getConsoleMessage: async (id) => {
        const monitor = ctx.consoleMonitor;
        if (!monitor) return null;
        const found = monitor
          .getLogs({ includePreservedMessages: true })
          .find((message) => message.id === id);
        if (!found) return null;
        return {
          id,
          type: found.type,
          text: found.text,
          timestamp: found.timestamp,
          url: found.url,
          lineNumber: found.lineNumber,
          columnNumber: found.columnNumber,
          args: found.args,
          stackTrace: found.stackTrace,
        };
      },
      recordConsoleMessage: (message) => {
        ctx.consoleMonitor?.recordExternalMessage(message);
      },
    });
  }
  return ctx.devtoolsHandlers;
}

const manifest = {
  kind: 'domain-manifest',
  version: 1,
  domain: DOMAIN,
  depKey: DEP_KEY,
  profiles: ['workflow', 'full'],
  ensure,
  registrations,
} satisfies DomainManifest<typeof DEP_KEY, H, typeof DOMAIN>;

export default manifest;
