import { createDevtoolsState, type DevtoolsContext, type DevtoolsDeps } from './cdp';
import {
  handleDevtoolsClick,
  handleDevtoolsClosePage,
  handleDevtoolsDrag,
  handleDevtoolsFill,
  handleDevtoolsFillForm,
  handleDevtoolsHover,
  handleDevtoolsSnapshot,
  handleDevtoolsTypeText,
  handleDevtoolsUploadFiles,
  handleDevtoolsWaitFor,
} from './handlers/a11y';
import {
  handleDevtoolsEmulate,
  handleDevtoolsGetCssStyles,
  handleDevtoolsScreencastStart,
  handleDevtoolsScreencastStop,
} from './handlers/emulation';
import {
  handleDevtoolsExecute3pTool,
  handleDevtoolsExtensionsInstall,
  handleDevtoolsExtensionsList,
  handleDevtoolsExtensionsReload,
  handleDevtoolsExtensionsTriggerAction,
  handleDevtoolsExtensionsUninstall,
  handleDevtoolsList3pTools,
  handleDevtoolsPwaInstall,
  handleDevtoolsPwaLaunch,
  handleDevtoolsPwaOsAppState,
  handleDevtoolsPwaUninstall,
  handleDevtoolsWebauthnConfigure,
  handleDevtoolsWebmcpExecuteTool,
  handleDevtoolsWebmcpListTools,
} from './handlers/apps';
import {
  handleDevtoolsCdpProtocol,
  handleDevtoolsCdpSend,
  handleDevtoolsCdpSubscribe,
} from './handlers/gateway';
import { handleDevtoolsGetConsoleMessage } from './handlers/console';
import { handleDevtoolsDomSnapshot, handleDevtoolsGetEventListeners } from './handlers/dom';
import { handleDevtoolsScreenshot, handleDevtoolsSetLogpoints } from './handlers/logpoints';
import { handleDevtoolsEvaluateScript } from './handlers/script';
import { handleDevtoolsResizePage } from './handlers/window';
import { handleDevtoolsServiceWorkers } from './handlers/service-worker';
import {
  handleDevtoolsAnimation,
  handleDevtoolsEmulationSensors,
  handleDevtoolsEventBreakpoints,
  handleDevtoolsMediaMonitor,
  handleDevtoolsOverlay,
} from './handlers/cdp-graphics';
import {
  handleDevtoolsBluetooth,
  handleDevtoolsDeviceAccess,
  handleDevtoolsFedcm,
  handleDevtoolsPreload,
  handleDevtoolsSecurity,
  handleDevtoolsServiceWorkerLifecycle,
  handleDevtoolsSmartCard,
  handleDevtoolsStorage,
} from './handlers/cdp-platform';
import { handleDevtoolsGpuInfo } from './handlers/cdp-gpu';
import {
  handleDevtoolsLighthouseAudit,
  handleDevtoolsPerformanceInsight,
} from './handlers/performance';
import type { ToolArgs } from '@server/types';

/**
 * Facade for the devtools domain.
 *
 * Slice handlers are plain functions `(ctx, args) => ToolResponse`; the facade
 * exposes them as stable `handle*` methods for `defineMethodRegistrations`.
 */
export class DevtoolsToolHandlers {
  private readonly ctx: DevtoolsContext;

  constructor(deps: DevtoolsDeps) {
    this.ctx = { deps, state: createDevtoolsState() };
  }

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsCdpSend = (args: ToolArgs) => handleDevtoolsCdpSend(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsCdpProtocol = (args: ToolArgs) => handleDevtoolsCdpProtocol(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsCdpSubscribe = (args: ToolArgs) => handleDevtoolsCdpSubscribe(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsSnapshot = (args: ToolArgs) => handleDevtoolsSnapshot(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsClick = (args: ToolArgs) => handleDevtoolsClick(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsFill = (args: ToolArgs) => handleDevtoolsFill(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsFillForm = (args: ToolArgs) => handleDevtoolsFillForm(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsTypeText = (args: ToolArgs) => handleDevtoolsTypeText(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsUploadFiles = (args: ToolArgs) => handleDevtoolsUploadFiles(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsHover = (args: ToolArgs) => handleDevtoolsHover(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsDrag = (args: ToolArgs) => handleDevtoolsDrag(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsWaitFor = (args: ToolArgs) => handleDevtoolsWaitFor(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsClosePage = (args: ToolArgs) => handleDevtoolsClosePage(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsEmulate = (args: ToolArgs) => handleDevtoolsEmulate(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsGetCssStyles = (args: ToolArgs) => handleDevtoolsGetCssStyles(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsScreencastStart = (args: ToolArgs) => handleDevtoolsScreencastStart(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsScreencastStop = (args: ToolArgs) => handleDevtoolsScreencastStop(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsSetLogpoints = (args: ToolArgs) => handleDevtoolsSetLogpoints(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsScreenshot = (args: ToolArgs) => handleDevtoolsScreenshot(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsExtensionsList = (args: ToolArgs) => handleDevtoolsExtensionsList(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsExtensionsInstall = (args: ToolArgs) =>
    handleDevtoolsExtensionsInstall(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsExtensionsUninstall = (args: ToolArgs) =>
    handleDevtoolsExtensionsUninstall(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsExtensionsReload = (args: ToolArgs) =>
    handleDevtoolsExtensionsReload(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsExtensionsTriggerAction = (args: ToolArgs) =>
    handleDevtoolsExtensionsTriggerAction(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsPwaInstall = (args: ToolArgs) => handleDevtoolsPwaInstall(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsPwaLaunch = (args: ToolArgs) => handleDevtoolsPwaLaunch(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsPwaUninstall = (args: ToolArgs) => handleDevtoolsPwaUninstall(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsPwaOsAppState = (args: ToolArgs) => handleDevtoolsPwaOsAppState(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsWebmcpListTools = (args: ToolArgs) => handleDevtoolsWebmcpListTools(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsWebmcpExecuteTool = (args: ToolArgs) =>
    handleDevtoolsWebmcpExecuteTool(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsWebauthnConfigure = (args: ToolArgs) =>
    handleDevtoolsWebauthnConfigure(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsList3pTools = (args: ToolArgs) => handleDevtoolsList3pTools(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsExecute3pTool = (args: ToolArgs) => handleDevtoolsExecute3pTool(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsGetConsoleMessage = (args: ToolArgs) =>
    handleDevtoolsGetConsoleMessage(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsPerformanceInsight = (args: ToolArgs) =>
    handleDevtoolsPerformanceInsight(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsLighthouseAudit = (args: ToolArgs) => handleDevtoolsLighthouseAudit(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsEvaluateScript = (args: ToolArgs) => handleDevtoolsEvaluateScript(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsOverlay = (args: ToolArgs) => handleDevtoolsOverlay(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsAnimation = (args: ToolArgs) => handleDevtoolsAnimation(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsEmulationSensors = (args: ToolArgs) =>
    handleDevtoolsEmulationSensors(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsEventBreakpoints = (args: ToolArgs) =>
    handleDevtoolsEventBreakpoints(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsMediaMonitor = (args: ToolArgs) => handleDevtoolsMediaMonitor(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsStorage = (args: ToolArgs) => handleDevtoolsStorage(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsServiceWorkerLifecycle = (args: ToolArgs) =>
    handleDevtoolsServiceWorkerLifecycle(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsFedcm = (args: ToolArgs) => handleDevtoolsFedcm(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsSecurity = (args: ToolArgs) => handleDevtoolsSecurity(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsPreload = (args: ToolArgs) => handleDevtoolsPreload(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsBluetooth = (args: ToolArgs) => handleDevtoolsBluetooth(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsSmartCard = (args: ToolArgs) => handleDevtoolsSmartCard(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsDeviceAccess = (args: ToolArgs) => handleDevtoolsDeviceAccess(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsGpuInfo = (args: ToolArgs) => handleDevtoolsGpuInfo(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsResizePage = (args: ToolArgs) => handleDevtoolsResizePage(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsServiceWorkers = (args: ToolArgs) => handleDevtoolsServiceWorkers(this.ctx, args);

  // fallow-ignore-next-line unused-class-member
  handleDevtoolsDomSnapshot = (args: ToolArgs) => handleDevtoolsDomSnapshot(this.ctx, args);
  // fallow-ignore-next-line unused-class-member
  handleDevtoolsGetEventListeners = (args: ToolArgs) =>
    handleDevtoolsGetEventListeners(this.ctx, args);
}
