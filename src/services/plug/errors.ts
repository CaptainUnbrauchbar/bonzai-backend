// The errors of the smart plug (AP-44): the generic `unavailable` (503) and `conflict` (409) with `details` whose
// `path` names the plug's own reason (`plug.not_configured`, `plug.off_needs_emergency`), as the pre-flight's blockers
// do. No Hono.

import { AppError } from '../../lib/errors.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import {
  PLUG_ERROR_PATH_PREFIX,
  PLUG_OFF_NEEDS_EMERGENCY,
  type PlugOffBlock,
  type PlugOffWarning,
  type PlugUnavailableReason,
} from '../../shared/plug.ts';

const UNAVAILABLE_TEXT: Record<PlugUnavailableReason, Msg> = {
  not_configured: (m) => m.plug.notConfigured,
  broker_unreachable: (m) => m.plug.brokerUnreachable,
  unavailable: (m) => m.plug.unavailable,
};

const WARNING_TEXT: Record<PlugOffWarning, Msg> = {
  off_printing: (m) => m.plug.offPrinting,
  off_job_active: (m) => m.plug.offJobActive,
  off_hot: (m) => m.plug.offHot,
  off_power_high: (m) => m.plug.offPowerHigh,
  off_unverified: (m) => m.plug.offUnverified,
};

const BLOCK_TEXT: Record<PlugOffBlock, Msg> = {
  off_updating: (m) => m.plug.offUpdating,
};

/** The text of a refusal of an off, for the panel and the app as for the error. */
export const blockText = (block: PlugOffBlock): Msg => BLOCK_TEXT[block];

/** The text of a hint about an off, for the panel and the app as for the error. */
export const warningText = (warning: PlugOffWarning): Msg => WARNING_TEXT[warning];

/** 503: the plug cannot be switched at all. */
export function plugUnavailable(reason: PlugUnavailableReason): AppError {
  const text = UNAVAILABLE_TEXT[reason];
  return new AppError('unavailable', 503, text, [
    { path: `${PLUG_ERROR_PATH_PREFIX}${reason}`, message: text },
  ]);
}

/**
 * 409: an off while the printer may be printing, without `"emergency": true`. The message is the text of the first
 * hint (the panel and the app show it); `details` name `plug.off_needs_emergency` and then every hint that applies.
 */
export function plugOffNeedsEmergency(warnings: readonly PlugOffWarning[]): AppError {
  const text: Msg = warnings[0] ? WARNING_TEXT[warnings[0]] : (m) => m.plug.offNeedsEmergency;
  return new AppError('conflict', 409, text, [
    {
      path: `${PLUG_ERROR_PATH_PREFIX}${PLUG_OFF_NEEDS_EMERGENCY}`,
      message: (m) => m.plug.offNeedsEmergency,
    },
    ...warnings.map((warning) => ({
      path: `${PLUG_ERROR_PATH_PREFIX}${warning}`,
      message: WARNING_TEXT[warning],
    })),
  ]);
}

/** 409: the automatic off found something to warn about after all (it only switches when there is nothing). */
export function plugAutoOffWarned(warnings: readonly PlugOffWarning[]): AppError {
  const first = warnings[0] ?? 'off_unverified';
  return new AppError('conflict', 409, WARNING_TEXT[first], [
    { path: `${PLUG_ERROR_PATH_PREFIX}${first}`, message: WARNING_TEXT[first] },
  ]);
}

/**
 * 409: an off while the printer or an AMS installs a firmware update: cutting the power mid-flash can leave the device
 * unusable. Refused for every kind of off but a person's emergency stop (`"emergency": true`), which always stays.
 */
export function plugOffBlocked(block: PlugOffBlock): AppError {
  const text = BLOCK_TEXT[block];
  return new AppError('conflict', 409, text, [{ path: `${PLUG_ERROR_PATH_PREFIX}${block}`, message: text }]);
}
