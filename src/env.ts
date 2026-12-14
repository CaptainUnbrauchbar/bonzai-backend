// Types of the Hono app: what middleware sets on the context for the routes.

import type { Role } from './shared/roles.ts';

export type AppEnv = {
  /** `role` is set by `authenticate` for every request under /api/. */
  Variables: { role: Role };
};
