// Scope of pre-flight blockers and warnings (AP-23): looked up from the code in one fixed table, never chosen at
// the place that raises it.

import {
  PREFLIGHT_BLOCKER_SCOPES,
  PREFLIGHT_WARNING_SCOPES,
  type PreflightBlocker,
  type PreflightPhase,
  type PreflightWarning,
} from '../../shared/preflight.ts';

/** A blocker before its scope is added. */
export type UnscopedBlocker = Omit<PreflightBlocker, 'scope'>;
/** A warning before its scope is added. */
export type UnscopedWarning = Omit<PreflightWarning, 'scope'>;

export function scopeBlocker(blocker: UnscopedBlocker): PreflightBlocker {
  return { ...blocker, scope: PREFLIGHT_BLOCKER_SCOPES[blocker.code] };
}

export function scopeWarning(warning: UnscopedWarning): PreflightWarning {
  return { ...warning, scope: PREFLIGHT_WARNING_SCOPES[warning.code] };
}

/** Whether a blocker or warning counts in a phase: `release` keeps the job scope only, `start` keeps everything. */
export function countsIn(phase: PreflightPhase, item: { scope: PreflightBlocker['scope'] }): boolean {
  return phase === 'start' || item.scope === 'job';
}
