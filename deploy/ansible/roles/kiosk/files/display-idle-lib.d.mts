export type DisplayPowerState = 'active' | 'dimmed' | 'standby' | 'off';

export interface IdleControllerOptions {
  dimSeconds?: number;
  offSeconds?: number;
  standbyMaxSeconds?: number;
  initialPrinterReachable?: boolean;
  applyState: (target: DisplayPowerState, prev: DisplayPowerState | null) => Promise<void> | void;
  onStateChange?: (state: DisplayPowerState) => void;
  onError?: (error: unknown, target: DisplayPowerState) => void;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

export interface IdleController {
  readonly state: DisplayPowerState;
  readonly appliedState: DisplayPowerState | null;
  readonly printerReachable: boolean;
  readonly standbyExpired: boolean;
  start(): Promise<void>;
  activity(): void;
  setPrinterReachable(reachable: boolean): void;
  flush(): Promise<void>;
  stop(): Promise<void>;
}

export function findTouchEventDevices(procContent: string | null | undefined, nameMatch?: string): string[];
export function parseDdcBus(terseOutput: string | null | undefined, preferMonitor?: string): number | null;
export interface WlrRandrOutput {
  name: string;
  enabled: boolean;
  scale: number | null;
}

export function parseWlrRandrOutputs(stdout: string | null | undefined): WlrRandrOutput[];
export function findScaleCorrection(
  stdout: string | null | undefined,
  wantedScale: number | string,
  preferredOutput?: string | null,
): { name: string; current: number } | null;
export function createIdleController(options: IdleControllerOptions): IdleController;
