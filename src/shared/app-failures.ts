// Why a request of the bridge to the app failed (`src/adapters/app/client.ts`). Its own module, so that the
// schemas of the app access (`spools.ts`) and of the outbox (`outbox.ts`) can both use it.

/** Why a request to the app failed, as the status names it. */
export const APP_FAILURES = [
  'network',
  'timeout',
  'server_error',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rejected',
  'invalid_response',
  'aborted',
] as const;
export type AppFailure = (typeof APP_FAILURES)[number];
