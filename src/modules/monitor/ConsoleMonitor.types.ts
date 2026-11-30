export type ConsoleMessageType =
  | 'log'
  | 'warn'
  | 'error'
  | 'info'
  | 'debug'
  | 'trace'
  | 'dir'
  | 'table';

export interface CdpRemoteObject {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  objectId?: string;
}

export interface CdpCallFrame {
  functionName?: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export interface CdpStackTrace {
  callFrames?: CdpCallFrame[];
}

export interface RuntimeConsoleApiCalledEvent {
  type: string;
  args: CdpRemoteObject[];
  timestamp: number;
  stackTrace?: CdpStackTrace;
}

export interface ConsoleMessageAddedEvent {
  message: {
    level?: string;
    text: string;
    url?: string;
    line?: number;
    column?: number;
  };
}

export interface RuntimeExceptionDetails {
  text: string;
  exceptionId: number;
  stackTrace?: CdpStackTrace;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  scriptId?: string;
  exception?: {
    description?: string;
  };
}

export interface RuntimeExceptionThrownEvent {
  exceptionDetails: RuntimeExceptionDetails;
}

export interface RuntimeEvaluateResult {
  result: {
    value?: unknown;
  };
  exceptionDetails?: {
    text: string;
  };
}

export interface PlaywrightConsoleMessageLike {
  type(): string;
  text(): string;
}

/** Minimal Playwright frame surface used to detect main-frame navigations. */
export interface PlaywrightFrameLike {
  parentFrame?(): PlaywrightFrameLike | null;
  url?(): string;
}

export interface PlaywrightConsolePageLike {
  on(event: 'console', handler: (msg: PlaywrightConsoleMessageLike) => void): void;
  on(event: 'pageerror', handler: (error: Error) => void): void;
  on(event: 'framenavigated', handler: (frame: PlaywrightFrameLike) => void): void;
  off(event: 'console', handler: (msg: PlaywrightConsoleMessageLike) => void): void;
  off(event: 'pageerror', handler: (error: Error) => void): void;
  off(event: 'framenavigated', handler: (frame: PlaywrightFrameLike) => void): void;
  mainFrame?(): PlaywrightFrameLike;
}

export interface PageFrameLike {
  id?: string;
  /** Present for subframes; absent/undefined for the main frame. */
  parentId?: string;
  url?: string;
}

export interface PageFrameNavigatedEvent {
  frame?: PageFrameLike;
}

export interface ConsoleMessage {
  /** Stable per-monitor id (`msg-1`, `msg-2`, ...) assigned when the message is captured. */
  id?: string;
  type: ConsoleMessageType | string;
  text: string;
  args?: unknown[];
  timestamp: number;
  stackTrace?: StackFrame[];
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

export interface StackFrame {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export interface ExceptionInfo {
  text: string;
  exceptionId: number;
  timestamp: number;
  stackTrace?: StackFrame[];
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  scriptId?: string;
}
