// The printer's smart plug (AP-44): its state and switching it, for the touch panel and the app (admin); never for
// the slicer. The plug belongs to an MQTT bridge on the server that Home Assistant shares; the bridge only publishes
// `ON` or `OFF` to it and reads what it reports. The live WebSocket sends the same status as a `plug` message.

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { createRouter, jsonBody, jsonContent } from '../lib/openapi.ts';
import { plugUnavailable } from '../services/plug/errors.ts';
import type { PlugService } from '../services/plug/types.ts';
import {
  offPlugStatus,
  PlugStatusSchema,
  PlugSwitchBodySchema,
  PlugSwitchResultSchema,
} from '../shared/plug.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';

/** The kinds of token that see and switch the plug; the live feed sends them the `plug` messages too. */
export const PLUG_ROLES = ['admin', 'panel'] as const;

export type PlugRouteDeps = {
  /** `null`: the bridge has no plug (`PLUG_MQTT_URL` unset and no mock hardware). */
  plug: PlugService | null;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

const SAFETY =
  "An `off` is refused (409 `conflict`, the reason's text as `message`, `details[0].path` `plug.<code>`) while a " +
  'queue job is being uploaded, started, printed or paused (`off_job_active`), while the printer prepares, prints ' +
  'or pauses a print (`off_printing`), while the nozzle is above 50 °C or the bed above 45 °C (`off_hot`; with the ' +
  'printer out of sight, as it last reported them less than 20 min ago), while the plug drew more than 60 W in the ' +
  'last 3 min (`off_power_high`; its highest fresh report, never one sample; the P2S draws about 13 W idle and well ' +
  'over 100 W while it heats or prints), and – with the printer out of sight – while the plug gave fewer than 6 ' +
  'fresh power reports in those 3 min (`off_unverified`; also for the first minute after a start of the bridge). ' +
  "Switching on is never refused for safety. A switch never changes the plate's state.";

export function plugRoutes({ plug }: PlugRouteDeps) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/plug',
      ...allow(...PLUG_ROLES),
      tags: ['Plug'],
      summary: "The printer's smart plug",
      description:
        'Whether the plug is on, what it draws, its energy counter of today and whether it can be switched now ' +
        '(`switch`: `can_on`, `can_off`, why not). The values come from the MQTT bridge that owns the plug: the ' +
        'state every 10 s and right after each switch, the energy every 60 s; values older than 60 s (state) or 5 ' +
        'min (energy) are marked stale. After an `on` the printer needs about a minute to boot and stays out of ' +
        `sight until its first report. ${SAFETY} Without a plug \`configured\` is \`false\`. The live WebSocket ` +
        '(`GET /api/printer/live`) sends the same status as a `plug` message.',
      responses: { 200: jsonContent(PlugStatusSchema, 'The plug') },
    }),
    (c) => c.json(plug ? plug.status() : offPlugStatus(), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/plug/switch',
      ...allow(...PLUG_ROLES),
      tags: ['Plug'],
      summary: 'Switch the plug on or off',
      description:
        'Publishes `ON` or `OFF` to the MQTT bridge that owns the plug (not retained) and waits up to 5 s for the ' +
        'plug to report the new state: 200 when it did, 202 when not yet – the switch was published, ' +
        '`plug.switch.pending` names it, and the state follows on `GET /api/plug` and the live `plug` message. ' +
        `${SAFETY} 503 \`unavailable\` with \`details[0].path\` \`plug.not_configured\` (no plug), ` +
        '`plug.broker_unreachable` (no connection to the broker) or `plug.unavailable` (the MQTT bridge or the plug ' +
        'is offline). Switching to the state the plug is in already publishes it again and is harmless.',
      request: { body: jsonBody(PlugSwitchBodySchema) },
      responses: {
        200: jsonContent(PlugSwitchResultSchema, 'Switched: the plug reported the new state'),
        202: jsonContent(PlugSwitchResultSchema, 'Published; the plug has not reported the new state yet'),
        400: {
          description: 'The body is not `{"state":"on"|"off"}` (`validation_error`)',
          content: errorContent,
        },
        409: {
          description: 'An `off` the safety rule refuses (`conflict`, `details[0].path` `plug.off_…`)',
          content: errorContent,
        },
        503: {
          description:
            'The plug cannot be switched (`unavailable`, `details[0].path` `plug.not_configured`, ' +
            '`plug.broker_unreachable` or `plug.unavailable`)',
          content: errorContent,
        },
      },
    }),
    async (c) => {
      if (!plug) throw plugUnavailable('not_configured');
      const { state } = c.req.valid('json');
      const result = await plug.switchTo(state, 'person');
      return c.json(result, result.followed ? 200 : 202);
    },
  );

  return app;
}
