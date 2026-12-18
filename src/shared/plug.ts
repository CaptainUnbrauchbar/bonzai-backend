// The printer's smart plug (AP-44): a Voltcraft SEM6000 that an MQTT bridge on the server owns – Home Assistant uses
// the plug too, and the plug takes one Bluetooth connection at a time, so bruno never connects to it itself (owner,
// 2026-12-18). The bridge is a client of the server's local broker: it reads the plug's state and energy and switches
// it by publishing `ON` or `OFF`. Pure zod, no Hono; the single source for the types and the OpenAPI document.
// docs/ARCHITECTURE.md, "Smart plug".
import { z } from 'zod';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

/** The plug's state values older than this count as stale (the MQTT bridge publishes them every 10 s). */
export const PLUG_STATE_STALE_MS = 60_000;
/** The plug's energy counter older than this counts as stale (published every 60 s). */
export const PLUG_ENERGY_STALE_MS = 5 * 60_000;
/** How long `POST /api/plug/switch` waits for the plug's state to follow before it answers 202. */
export const PLUG_SWITCH_WAIT_MS = 5000;

/** The nozzle above this many °C is hot: the plug is not switched off. */
export const PLUG_OFF_MAX_NOZZLE_C = 50;
/** The bed above this many °C is hot: the plug is not switched off. */
export const PLUG_OFF_MAX_BED_C = 45;
/**
 * A plug that drew more than this many watts in the last three minutes feeds a printer that heats or prints, and is
 * not switched off. The P2S draws about 13 W idle and well over 100 W while it heats or prints.
 */
export const PLUG_OFF_MAX_POWER_W = 60;
/**
 * The plug's power is judged over this window: its highest fresh report, never one sample (a bed heater between two
 * pulses draws little for a few seconds).
 */
export const PLUG_POWER_WINDOW_MS = 3 * 60_000;
/** With the printer out of sight, at least this many fresh power reports in the window (a minute of them). */
export const PLUG_POWER_MIN_REPORTS = 6;
/**
 * With the printer out of sight: its last temperatures count this long after it was last seen. A nozzle cools from
 * printing heat below 50 °C within about ten minutes; the last look is trusted for twice that.
 */
export const PLUG_LAST_SEEN_HOT_MS = 20 * 60_000;

export const PLUG_STATES = ['on', 'off'] as const;
export type PlugState = (typeof PLUG_STATES)[number];

/**
 * Why the plug is not switched off now (`plug.<code>` in the 409's `details`):
 * - `off_job_active`: a queue job is being uploaded, started, printed or paused.
 * - `off_printing`: the printer prepares, prints or pauses a print (also one from its screen).
 * - `off_hot`: the nozzle is above 50 °C or the bed above 45 °C – as the printer reports it, or as it last reported
 *   it less than 20 min ago while it is out of sight.
 * - `off_power_high`: the plug drew more than 60 W in the last 3 min (it heats or prints) – with the printer out of
 *   sight, and with it in sight as a second guard.
 * - `off_unverified`: the printer is out of sight and the plug gave fewer than 6 fresh power reports in the last
 *   3 min (after a start of the bridge, a stale or missing value), so nothing shows that it is safe.
 */
export const PLUG_OFF_REFUSALS = [
  'off_job_active',
  'off_printing',
  'off_hot',
  'off_power_high',
  'off_unverified',
] as const;
export type PlugOffRefusal = (typeof PLUG_OFF_REFUSALS)[number];

/**
 * Why the plug cannot be switched at all (`plug.<code>` in the 503's `details`):
 * - `not_configured`: the bridge has no plug (`PLUG_MQTT_URL` unset).
 * - `broker_unreachable`: the bridge has no connection to the MQTT broker.
 * - `unavailable`: the MQTT bridge that owns the plug is offline, or it reports the plug unreachable.
 */
export const PLUG_UNAVAILABLE_REASONS = ['not_configured', 'broker_unreachable', 'unavailable'] as const;
export type PlugUnavailableReason = (typeof PLUG_UNAVAILABLE_REASONS)[number];

/** The prefix of the `path` of a plug error's `details` entry: `plug.off_hot`, `plug.not_configured`. */
export const PLUG_ERROR_PATH_PREFIX = 'plug.';

export const PlugSwitchInfoSchema = z
  .object({
    can_on: z.boolean().meta({
      description:
        'Whether `POST /api/plug/switch` with `on` would be taken now: the plug is set up, the broker connected and ' +
        'the plug reachable. Switching on is never refused for safety',
    }),
    can_off: z.boolean().meta({
      description:
        'Whether `POST /api/plug/switch` with `off` would be taken now: as `can_on`, and no refusal',
    }),
    unavailable: z.enum(PLUG_UNAVAILABLE_REASONS).nullable().meta({
      description: 'Why the plug cannot be switched at all now; `null` when it can',
    }),
    off_refused: z
      .enum(PLUG_OFF_REFUSALS)
      .nullable()
      .meta({
        description:
          'Why an `off` would be refused now (the first reason that holds, in the order of the list); `null` when ' +
          'it would be taken. Judged also while the plug cannot be switched',
      }),
    pending: z
      .enum(PLUG_STATES)
      .nullable()
      .meta({
        description:
          'A switch the bridge published whose state the plug has not reported yet; `null` when none. Ends when the ' +
          'state follows or after 30 s',
      }),
  })
  .meta({ id: 'PlugSwitchInfo' });
export type PlugSwitchInfo = z.infer<typeof PlugSwitchInfoSchema>;

export const PlugAutoOffSchema = z
  .object({
    enabled: z
      .boolean()
      .meta({ description: 'Whether the automatic off is set up (`PLUG_AUTO_OFF_MINUTES`)' }),
    minutes: z.number().int().positive().nullable().meta({
      description:
        'After how many minutes of a cold, idle printer without work the plug goes off; `null` when off',
    }),
    due_at: timestamp()
      .nullable()
      .meta({
        description:
          'When the plug goes off if nothing changes: every condition holds since `due_at` minus `minutes`; `null` ' +
          'while a condition does not hold or the automatic off is not set up',
      }),
  })
  .meta({ id: 'PlugAutoOff' });
export type PlugAutoOff = z.infer<typeof PlugAutoOffSchema>;

export const PlugStatusSchema = z
  .object({
    configured: z.boolean().meta({
      description:
        'Whether the bridge has a plug (`PLUG_MQTT_URL`, or the simulated plug with mock hardware)',
    }),
    simulated: z
      .boolean()
      .meta({ description: 'The simulated plug of `MOCK_HARDWARE=true`, not a real one' }),
    broker_connected: z.boolean().meta({ description: 'Whether the bridge is connected to the MQTT broker' }),
    bridge_online: z
      .boolean()
      .nullable()
      .meta({
        description:
          'What the MQTT bridge that owns the plug says of itself (`sem6000/bridge/status`); `null` until it said ' +
          'something',
      }),
    available: z.boolean().nullable().meta({
      description:
        'Whether that MQTT bridge reaches the plug (`sem6000/printer/availability`); `null` until it said something',
    }),
    state: z.enum(PLUG_STATES).nullable().meta({
      description: 'Whether the plug is on, as it last reported; `null` until it reported',
    }),
    power_w: z
      .number()
      .min(0)
      .nullable()
      .meta({ description: 'The power it draws, in watts', example: 13.22 }),
    voltage_v: z
      .number()
      .min(0)
      .nullable()
      .meta({ description: 'The mains voltage, in volts', example: 230 }),
    current_a: z.number().min(0).nullable().meta({ description: 'The current, in amperes', example: 0.185 }),
    freq_hz: z.number().min(0).nullable().meta({ description: 'The mains frequency, in hertz', example: 49 }),
    state_at: timestamp().nullable().meta({
      description: 'When the bridge got the state and the four values above; `null` until then',
    }),
    state_stale: z.boolean().meta({
      description:
        'The state and its values are older than 60 s (the plug reports them every 10 s) or were never reported: ' +
        'shown as they were, not trusted for the safety of an `off`',
    }),
    today_kwh: z.number().min(0).nullable().meta({
      description: "The plug's own energy counter of today, in kWh; it starts again at midnight",
      example: 0.483,
    }),
    energy_at: timestamp()
      .nullable()
      .meta({ description: 'When the bridge got `today_kwh`; `null` until then' }),
    energy_stale: z.boolean().meta({
      description: '`today_kwh` is older than 5 min (reported every 60 s) or was never reported',
    }),
    switch: PlugSwitchInfoSchema,
    auto_off: PlugAutoOffSchema,
  })
  .meta({
    id: 'PlugStatus',
    description:
      "The printer's smart plug as the bridge sees it through the MQTT bridge that owns it. After an `on` the " +
      'printer needs about a minute to boot; the printer stays out of sight until its first report',
  });
export type PlugStatus = z.infer<typeof PlugStatusSchema>;

export const PlugSwitchBodySchema = z
  .strictObject({
    state: z.enum(PLUG_STATES).meta({ description: 'Switch the plug on or off' }),
  })
  .meta({ id: 'PlugSwitchBody' });
export type PlugSwitchBody = z.infer<typeof PlugSwitchBodySchema>;

export const PlugSwitchResultSchema = z
  .object({
    requested: z.enum(PLUG_STATES).meta({ description: 'What was asked for and published' }),
    followed: z.boolean().meta({
      description:
        'Whether the plug reported the state asked for within 5 s (answer 200); `false` with 202: the switch was ' +
        'published and `plug.switch.pending` names it until the state follows',
    }),
    plug: PlugStatusSchema,
  })
  .meta({ id: 'PlugSwitchResult' });
export type PlugSwitchResult = z.infer<typeof PlugSwitchResultSchema>;

/** The plug's status when the bridge has none. */
export function offPlugStatus(): PlugStatus {
  return {
    configured: false,
    simulated: false,
    broker_connected: false,
    bridge_online: null,
    available: null,
    state: null,
    power_w: null,
    voltage_v: null,
    current_a: null,
    freq_hz: null,
    state_at: null,
    state_stale: true,
    today_kwh: null,
    energy_at: null,
    energy_stale: true,
    switch: {
      can_on: false,
      can_off: false,
      unavailable: 'not_configured',
      off_refused: null,
      pending: null,
    },
    auto_off: { enabled: false, minutes: null, due_at: null },
  };
}
