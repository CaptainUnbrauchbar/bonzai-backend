// Domain errors. Thrown in services and turned into `{ error: { code, message } }` in `app.onError`.
// Deliberately without a Hono import, so that services stay usable outside HTTP.
// Instead of a finished text the error carries a function on the catalog (`(m) => m.errors.unknownPath(…)`);
// the text in the language of the request is only built by `toBody(m)`. `Error.message` (for logs) is English.

import { API_MESSAGES, type ApiMessages, type Msg } from '../shared/i18n/api/index.ts';
import type { ErrorCode, ErrorResponse } from '../shared/schemas.ts';

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 426 | 500 | 503 | 504;

export type ErrorDetail = { path: string; message: Msg };

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: ErrorStatus;
  readonly text: Msg;
  readonly details?: ErrorDetail[];

  constructor(code: ErrorCode, status: ErrorStatus, text: Msg, details?: ErrorDetail[]) {
    super(text(API_MESSAGES.en));
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.text = text;
    this.details = details;
  }

  toBody(m: ApiMessages): ErrorResponse {
    const details = this.details?.map((d) => ({ path: d.path, message: d.message(m) }));
    return { error: { code: this.code, message: this.text(m), ...(details ? { details } : {}) } };
  }
}

export const notFound = (text: Msg) => new AppError('not_found', 404, text);
export const validationError = (text: Msg, details?: ErrorDetail[]) =>
  new AppError('validation_error', 400, text, details);
export const conflict = (text: Msg) => new AppError('conflict', 409, text);
export const unauthorized = (text: Msg) => new AppError('unauthorized', 401, text);
export const forbidden = (text: Msg) => new AppError('forbidden', 403, text);
export const payloadTooLarge = (text: Msg) => new AppError('payload_too_large', 413, text);
export const upgradeRequired = (text: Msg) => new AppError('upgrade_required', 426, text);
export const unavailable = (text: Msg) => new AppError('unavailable', 503, text);
export const gatewayTimeout = (text: Msg) => new AppError('timeout', 504, text);
