// Types of logic.js for the tests; the page itself loads logic.js as it is. Keep the two together.

export const SNAPSHOT_VERSION: number;
export const SILENCE_MS: number;
export const HOLD_CANCEL_MS: number;
export const WARM_BED_C: number;
export const DEFAULT_IDLE_DIM_S: number;
export const DEFAULT_IDLE_OFF_S: number;
export const PRINT_ERROR_PLATE_MISMATCH: number;
export const PRINT_ERROR_PLATE_MARKER_MISSING: number;
export const PLATE_TYPES: readonly string[];
export const TEXTS: Record<'en' | 'de', Record<string, unknown>>;

export function pickLanguage(search: string, languages: readonly string[] | undefined): 'en' | 'de';
export function pickIdleTimeouts(search: string): { dimSeconds: number; offSeconds: number };

export type LiveMessage =
  | { type: 'snapshot'; snapshot: Record<string, unknown> }
  | { type: 'heartbeat' }
  | { type: 'ignored' }
  | { type: 'invalid' };
export function parseLiveMessage(text: string): LiveMessage;

export function checkVersion(snapshot: unknown): 'ok' | 'newer' | 'invalid';
export function reconnectDelay(attempt: number): number;
export function formatDuration(minutes: number): string;
export function formatSeconds(seconds: number | null | undefined): string | null;
export function formatGrams(grams: number | null | undefined, lang: string): string | null;
export function formatTemperature(
  temperature: { current: number | null; target: number | null } | null | undefined,
): string | null;
export function formatPercent(value: number, lang: string): string;
export function formatClock(
  value: string | Date | null | undefined,
  now: Date,
  lang: string,
  timeZone?: string,
): string | null;
export function expectedEnd(generatedAt: string, remainingMinutes: number | null): Date | null;
export function slotLabel(unitId: number, slot: number): string;
export function unitLabel(unitId: number, totalUnits: number, t: Record<string, unknown>): string;
export function formatMappingTarget(
  entry: { ams_id: number; slot_id: number } | null | undefined,
  t: Record<string, unknown>,
): string | null;
export function cssColor(hex: unknown): string | null;
export function isDarkColor(hex: unknown): boolean;
export function printerDisplayName(snapshot: unknown): string;
export function jobDisplayName(
  job: { filename?: string; plate?: number } | null | undefined,
  t: Record<string, unknown>,
): string;
export function selectActiveJob(queue: unknown): Record<string, unknown> | null;
export function selectQueuedJobs(queue: unknown): Record<string, unknown>[];
export function selectNextJob(queue: unknown): Record<string, unknown> | null;
export function willStartAfterConfirm(queue: unknown): Record<string, unknown> | null;
export function selectLastJob(queue: unknown): Record<string, unknown> | null;
export type PanelMode = 'loading' | 'offline' | 'printing' | 'plate_clearance' | 'idle';
export function derivePanelMode(snapshot: unknown, queue: unknown): PanelMode;
export function activeFilamentInfo(
  snapshot: unknown,
  t: Record<string, unknown>,
): { slot: string; material: string | null; colorHex: string | null } | null;
export function actualPrintDurationSeconds(job: unknown): number | null;
export function slotDisplayLines(
  tray:
    | {
        material?: string | null;
        name?: string | null;
        remain_percent?: number | null;
        bambu_spool?: boolean | null;
        filament_id?: string | null;
      }
    | null
    | undefined,
  t: Record<string, unknown>,
  lang: string,
): {
  title: string;
  meta: string | null;
  remainPercent: number | null;
  remainText: string | null;
  low: boolean;
};
export function plateTypeName(
  type: string | null | undefined,
  t: Record<string, unknown>,
  short?: boolean,
): string | null;
export function formatPrintErrorCode(code: number | null | undefined): string | null;
export function describePrintWarning(
  snapshot: unknown,
  t: Record<string, unknown>,
): { codeText: string; text: string; ignorable: boolean } | null;
export type JobFilamentChip = {
  material: string;
  colorHex: string | null;
  grams: string | null;
  slot: string | null;
};
export function jobFilamentChips(job: unknown, t: Record<string, unknown>, lang: string): JobFilamentChip[];
export type PreflightCheckLine = { tone: 'pass' | 'warn' | 'fail'; text: string; colorHex: string | null };
export function summarizePreflightChecks(
  job: unknown,
  plateType: string | null | undefined,
  t: Record<string, unknown>,
): PreflightCheckLine[];
