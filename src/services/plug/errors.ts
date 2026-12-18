// The errors of the smart plug (AP-44): the generic `unavailable` (503) and `conflict` (409) with one `details` entry
// whose `path` names the plug's own reason (`plug.not_configured`, `plug.off_hot`), as the pre-flight's blockers do.
// No Hono.

import { AppError } from '../../lib/errors.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import {
  PLUG_ERROR_PATH_PREFIX,
  type PlugOffRefusal,
  type PlugUnavailableReason,
} from '../../shared/plug.ts';

const UNAVAILABLE_TEXT: Record<PlugUnavailableReason, Msg> = {
  not_configured: (m) => m.plug.notConfigured,
  broker_unreachable: (m) => m.plug.brokerUnreachable,
  unavailable: (m) => m.plug.unavailable,
};

const REFUSAL_TEXT: Record<PlugOffRefusal, Msg> = {
  off_job_active: (m) => m.plug.offJobActive,
  off_printing: (m) => m.plug.offPrinting,
  off_hot: (m) => m.plug.offHot,
  off_power_high: (m) => m.plug.offPowerHigh,
  off_unverified: (m) => m.plug.offUnverified,
};

/** The text of a refused `off`, for the panel and the app as for the error. */
export const refusalText = (refusal: PlugOffRefusal): Msg => REFUSAL_TEXT[refusal];

/** 503: the plug cannot be switched at all. */
export function plugUnavailable(reason: PlugUnavailableReason): AppError {
  const text = UNAVAILABLE_TEXT[reason];
  return new AppError('unavailable', 503, text, [
    { path: `${PLUG_ERROR_PATH_PREFIX}${reason}`, message: text },
  ]);
}

/** 409: an `off` the safety rule refuses; the message is the reason's text, which the panel and the app show. */
export function plugOffRefused(refusal: PlugOffRefusal): AppError {
  const text = REFUSAL_TEXT[refusal];
  return new AppError('conflict', 409, text, [
    { path: `${PLUG_ERROR_PATH_PREFIX}${refusal}`, message: text },
  ]);
}
