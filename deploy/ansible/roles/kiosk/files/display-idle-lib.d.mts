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
  /** How long after a switch out of `off` the page hears of it (HDMI sync); 0 by default. */
  offSettleMs?: number;
  /** One event wake per kind in this time (default 10 min). */
  eventWindowMs?: number;
  nowMs?: () => number;
}

export interface IdleController {
  readonly state: DisplayPowerState;
  readonly appliedState: DisplayPowerState | null;
  readonly printerReachable: boolean;
  readonly standbyExpired: boolean;
  start(): Promise<void>;
  activity(): void;
  /** A wake event of `kind`; false when an event of that kind woke the display less than `eventWindowMs` ago. */
  wake(kind?: string): boolean;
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

export type WakeEventKind = 'print_finished' | 'print_failed' | 'print_paused' | 'nfc_tag' | 'new_job';
export const WAKE_EVENT_SWITCHES: Readonly<Record<WakeEventKind, string>>;
export const WAKE_EVENT_KINDS: readonly WakeEventKind[];
export const WAKE_ON_EVENTS_SWITCH: string;
export function parseSwitch(raw: string | null | undefined, fallback: boolean): boolean | null;
export function parseWakeSwitches(env?: Record<string, string | undefined>): {
  enabled: WakeEventKind[];
  invalid: string[];
};

export interface WakeEventDetector {
  readonly printerState: string | null;
  readonly highestJobId: number | null;
  liveMessage(message: unknown): WakeEventKind[];
  queue(body: unknown): WakeEventKind[];
}
export function createWakeEventDetector(options?: { enabled?: readonly WakeEventKind[] }): WakeEventDetector;
export function dispatchLiveMessage(
  message: unknown,
  detector: WakeEventDetector,
  handlers: { wake: (kind: WakeEventKind) => void; reachable: (reachable: boolean) => void },
): void;
