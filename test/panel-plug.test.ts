// The touch panel and the printer's smart plug (AP-44): what the panel shows for each state of the plug, when it
// offers switching off, and how the plug turns "printer unreachable" into "printer off" or "starting".

import { describe, expect, it } from 'vitest';
import {
  derivePanelMode,
  formatKwh,
  formatWatts,
  layoutChanged,
  layoutKey,
  parseLiveMessage,
  plugOffBlock,
  plugOffHold,
  plugOffHoldMs,
  plugOffWarnings,
  plugSwitchFailure,
  EMERGENCY_OFF_HOLD_MS,
  plugOnBlock,
  plugReading,
  plugSheet,
  plugUnavailable,
  plugWentOn,
  PLUG_HOLD_MS,
  powerOffAfterView,
  powerOffView,
  powerReasonText,
  PRINTER_BOOT_MS,
  printerPower,
  slotReasonText,
  TEXTS,
} from '../public/panel/logic.js';
import {
  offPlugStatus,
  PLUG_OFF_BLOCKS,
  PLUG_OFF_WARNINGS,
  PLUG_UNAVAILABLE_REASONS,
  type PlugStatus,
} from '../src/shared/plug.ts';

const en = TEXTS.en as unknown as {
  power: Record<string, string>;
  plug: Record<string, string> & {
    offWarnings: Record<string, string>;
    offBlocked: Record<string, string>;
    emergencyHold: (seconds: number) => string;
    unavailable: Record<string, string>;
  };
  startWaits: Record<string, string>;
  slotReasons: Record<string, string>;
};

type Switch = Partial<PlugStatus['switch']>;

/** A plug that is set up, reachable and on, drawing 13.22 W; `overrides` change it. */
function plug(overrides: Partial<Omit<PlugStatus, 'switch'>> & { switch?: Switch } = {}): PlugStatus {
  const base = offPlugStatus();
  return {
    ...base,
    configured: true,
    broker_connected: true,
    bridge_online: true,
    available: true,
    state: 'on',
    power_w: 13.22,
    voltage_v: 230,
    current_a: 0.185,
    freq_hz: 49,
    state_at: '2026-12-18T14:03:00Z',
    state_stale: false,
    today_kwh: 0.483,
    energy_at: '2026-12-18T14:03:00Z',
    energy_stale: false,
    ...overrides,
    switch: {
      can_on: true,
      can_off: true,
      unavailable: null,
      off_blocked: null,
      off_hold: 'normal',
      off_warnings: [],
      pending: null,
      ...overrides.switch,
    },
  };
}

const reachable = {
  schema_version: 1,
  connection: { reachable: true },
  state: 'idle',
  plate: { state: 'clear' },
};
const unreachable = { schema_version: 1, connection: { reachable: false }, state: 'unknown', plate: null };

describe('the panel and the smart plug', () => {
  it('has a text for every refusal and every reason the bridge names, in both languages', () => {
    for (const lang of ['en', 'de'] as const) {
      const t = TEXTS[lang] as typeof en;
      expect(Object.keys(t.plug.offWarnings).sort()).toEqual([...PLUG_OFF_WARNINGS].sort());
      expect(Object.keys(t.plug.unavailable).sort()).toEqual([...PLUG_UNAVAILABLE_REASONS].sort());
      expect(Object.keys(t.plug.offBlocked).sort()).toEqual([...PLUG_OFF_BLOCKS].sort());
    }
    expect(PLUG_HOLD_MS).toBe(2_000);
    expect(PRINTER_BOOT_MS).toBeGreaterThanOrEqual(120_000);
  });

  it('reads the live plug message', () => {
    const status = plug();
    expect(parseLiveMessage(JSON.stringify({ type: 'plug', plug: status }))).toEqual({
      type: 'plug',
      plug: status,
    });
    for (const bad of ['{"type":"plug"}', '{"type":"plug","plug":null}', '{"type":"plug","plug":[1]}']) {
      expect(parseLiveMessage(bad), bad).toEqual({ type: 'invalid' });
    }
  });

  it('knows why a plug cannot be switched: the bridge first, else from the flags', () => {
    expect(plugUnavailable(null)).toBe('not_configured');
    expect(plugUnavailable(offPlugStatus())).toBe('not_configured');
    expect(plugUnavailable(plug())).toBeNull();
    expect(plugUnavailable(plug({ switch: { unavailable: 'broker_unreachable' } }))).toBe(
      'broker_unreachable',
    );
    // An answer without the bridge's own reason.
    const { switch: _sw, ...bare } = plug({ broker_connected: false });
    expect(plugUnavailable(bare)).toBe('broker_unreachable');
    expect(plugUnavailable({ ...bare, broker_connected: true, available: false })).toBe('unavailable');
  });

  describe('the printer power and the panel mode', () => {
    it('waits for the plug before an unreachable printer is an alarm; without a plug nothing changes', () => {
      expect(printerPower(null, unreachable, { loaded: false })).toBe('pending');
      expect(derivePanelMode(unreachable, null, 'pending')).toBe('loading');
      expect(printerPower(null, unreachable)).toBe('none');
      expect(printerPower(offPlugStatus(), unreachable)).toBe('none');
      expect(derivePanelMode(unreachable, null, 'none')).toBe('offline');
      expect(derivePanelMode(unreachable, null)).toBe('offline');
      // A plug that never reported its state: as without one.
      expect(printerPower(plug({ state: null }), unreachable)).toBe('none');
      expect(printerPower(offPlugStatus(), reachable)).toBe('none');
    });

    it('shows the printer off only while it is out of sight and the plug freshly says off – no alarm then', () => {
      const off = plug({ state: 'off', power_w: 0 });
      expect(printerPower(off, unreachable)).toBe('off');
      expect(derivePanelMode(unreachable, null, 'off')).toBe('power_off');
      // A stale "off" explains nothing: as without a plug, an unreachable printer is an alarm.
      expect(printerPower(plug({ state: 'off', state_stale: true }), unreachable)).toBe('none');
      expect(printerPower(plug({ state: 'off', state_stale: true, available: false }), unreachable)).toBe(
        'none',
      );
      expect(derivePanelMode(unreachable, null, 'none')).toBe('offline');
    });

    it('counts a printer that reports as on, whatever the plug says: pause and stop of a print stay', () => {
      // The printer on another socket, or a wrong plug report: it prints at 220 °C while the plug says off.
      const printing = { ...reachable, state: 'printing', nozzle: { temperature: 220 } };
      const occupied = { plate: { state: 'occupied' }, jobs: [] };
      const off = plug({ state: 'off', power_w: 0 });
      expect(printerPower(off, printing)).toBe('on');
      expect(derivePanelMode(printing, occupied, printerPower(off, printing))).toBe('printing');
      expect(printerPower(off, reachable)).toBe('on');
      expect(printerPower(plug({ state: 'off', state_stale: true }), reachable)).toBe('on');
      expect(printerPower(plug({ state: null }), reachable)).toBe('on');
      // Even a mode asked with "off" stays the printer's own while it reports.
      expect(derivePanelMode(printing, occupied, 'off')).toBe('printing');
      expect(derivePanelMode(reachable, { plate: { state: 'clear' }, jobs: [] }, 'off')).toBe('idle');
    });

    it('shows "starting" while a switch on is under way or for PRINTER_BOOT_MS after the plug went on', () => {
      expect(printerPower(plug({ state: 'off', switch: { pending: 'on' } }), unreachable)).toBe('starting');
      expect(printerPower(plug({ state: 'off', switch: { pending: 'on' } }), reachable)).toBe('on');
      const on = plug();
      expect(printerPower(on, unreachable, { onSinceMs: 1_000, nowMs: 61_000 })).toBe('starting');
      expect(derivePanelMode(unreachable, null, 'starting')).toBe('power_starting');
      // The boot took too long: a printer on a plug that is on and does not answer is unreachable.
      expect(printerPower(on, unreachable, { onSinceMs: 1_000, nowMs: 1_000 + PRINTER_BOOT_MS })).toBe('on');
      expect(derivePanelMode(unreachable, null, 'on')).toBe('offline');
      // The page never saw it go on: no guess.
      expect(printerPower(on, unreachable, { onSinceMs: null, nowMs: 5_000 })).toBe('on');
      // The first report: the normal page.
      expect(printerPower(on, reachable, { onSinceMs: 1_000, nowMs: 2_000 })).toBe('on');
      expect(derivePanelMode(reachable, { plate: { state: 'clear' }, jobs: [] }, 'on')).toBe('idle');
    });

    it('notes when the plug goes on: a switch on published, or on after a reported off', () => {
      const off = plug({ state: 'off' });
      expect(plugWentOn(off, plug())).toBe(true);
      expect(plugWentOn(off, plug({ state: 'off', switch: { pending: 'on' } }))).toBe(true);
      expect(plugWentOn(null, plug({ state: 'off', switch: { pending: 'on' } }))).toBe(true);
      expect(plugWentOn(plug({ state: 'off', switch: { pending: 'on' } }), plug())).toBe(false);
      expect(plugWentOn(plug(), plug())).toBe(false);
      expect(plugWentOn(null, plug())).toBe(false);
      expect(plugWentOn(plug({ state: null }), plug())).toBe(false);
      expect(plugWentOn(plug(), off)).toBe(false);
    });

    it('names a printer that is off or starting instead of "offline" in the waits of a start and a slot', () => {
      expect(powerReasonText('printer_offline', 'off', en)).toBe(en.power.waitOff);
      expect(powerReasonText('printer_offline', 'starting', en)).toBe(en.power.waitStarting);
      expect(powerReasonText('printer_offline', 'off', en, 'slot')).toBe(en.power.slotOff);
      expect(powerReasonText('printer_offline', 'on', en)).toBeNull();
      expect(powerReasonText('plate_occupied', 'off', en)).toBeNull();
      const actions = { primary: 'assign', enabled: false, reason: 'printer_offline', release: false };
      expect(slotReasonText(actions as never, null, en)).toBe(en.slotReasons.printer_offline);
      expect(slotReasonText(actions as never, null, en, 'off')).toBe(en.power.slotOff);
      expect(slotReasonText(actions as never, null, en, 'starting')).toBe(en.power.slotStarting);
    });
  });

  describe('the top bar', () => {
    it('shows the power while on, quietly; nothing without a plug or while it is off', () => {
      expect(plugReading(null, en, 'en')).toBeNull();
      expect(plugReading(offPlugStatus(), en, 'en')).toBeNull();
      expect(plugReading(plug(), en, 'en')).toEqual({ text: '13 W', tone: 'quiet', tappable: true });
      expect(plugReading(plug({ power_w: 4.25 }), TEXTS.de, 'de')).toEqual({
        text: '4,3 W',
        tone: 'quiet',
        tappable: true,
      });
      expect(plugReading(plug({ power_w: null }), en, 'en')?.text).toBe('on');
      expect(plugReading(plug({ state_stale: true }), en, 'en')).toEqual({
        text: '13 W',
        tone: 'muted',
        tappable: true,
      });
      expect(plugReading(plug({ state: 'off' }), en, 'en')).toBeNull();
      expect(plugReading(plug({ state: 'off', switch: { pending: 'on' } }), en, 'en')).toBeNull();
      expect(plugReading(plug({ switch: { pending: 'off' } }), en, 'en')).toEqual({
        text: 'switching off',
        tone: 'quiet',
        tappable: true,
      });
      expect(plugReading(plug({ state: null }), en, 'en')).toBeNull();
    });

    it('says "plug offline" muted, without a tap, when the plug or its MQTT bridge cannot be reached', () => {
      for (const reason of ['broker_unreachable', 'unavailable'] as const) {
        expect(plugReading(plug({ switch: { unavailable: reason } }), en, 'en')).toEqual({
          text: 'plug offline',
          tone: 'muted',
          tappable: false,
        });
      }
      expect(
        plugReading(plug({ state: 'off', switch: { unavailable: 'unavailable' } }), TEXTS.de, 'de')?.text,
      ).toBe('Steckdose offline');
    });

    it('formats watts and kilowatt hours by language', () => {
      expect(formatWatts(13.22, 'en')).toBe('13 W');
      expect(formatWatts(0, 'de')).toBe('0 W');
      expect(formatWatts(1234.4, 'de')).toBe('1.234 W');
      expect(formatWatts(null, 'en')).toBeNull();
      expect(formatWatts(-1, 'en')).toBeNull();
      expect(formatKwh(0.483, 'de')).toBe('0,48');
      expect(formatKwh(2, 'en')).toBe('2.00');
      expect(formatKwh(null, 'en')).toBeNull();
    });
  });

  describe('switching off', () => {
    const ctx = (over: Record<string, unknown> = {}) => ({
      plug: plug(),
      mode: 'idle',
      stopped: false,
      busy: false,
      powerState: 'active',
      ...over,
    });

    it('may be held whenever the plug is on and can be switched – heat or high power no longer stop it', () => {
      expect(plugOffBlock(ctx())).toBeNull();
      expect(plugOffBlock(ctx({ stopped: true }))).toBe('stopped');
      expect(plugOffBlock(ctx({ busy: true }))).toBe('busy');
      // A touch on the standby image or the black screen only wakes the display; the dimmed display holds.
      expect(plugOffBlock(ctx({ powerState: 'standby' }))).toBe('waking');
      expect(plugOffBlock(ctx({ powerState: 'off' }), 'start')).toBe('waking');
      expect(plugOffBlock(ctx({ powerState: 'standby' }), 'keep')).toBeNull();
      expect(plugOffBlock(ctx({ powerState: 'dimmed' }))).toBeNull();
      expect(plugOffBlock(ctx({ plug: plug({ state: 'off' }) }))).toBe('off');
      expect(plugOffBlock(ctx({ plug: offPlugStatus() }))).toBe('off');
      expect(plugOffBlock(ctx({ plug: plug({ switch: { pending: 'off' } }) }))).toBe('off');
      for (const code of PLUG_OFF_WARNINGS) {
        expect(plugOffBlock(ctx({ plug: plug({ switch: { off_warnings: [code] } }) })), code).toBeNull();
      }
      // While printing it may be held too – as the emergency stop.
      expect(plugOffBlock(ctx({ mode: 'printing', startedAs: 'emergency' }), 'keep')).toBeNull();
      // The plug cannot be switched at all (or an older bridge refuses): disabled.
      expect(
        plugOffBlock(ctx({ plug: plug({ switch: { can_off: false, unavailable: 'unavailable' } }) })),
      ).toBe('refused');
    });

    it('takes 2 s, and 10 s as the emergency stop while printing; a print beginning stops a 2 s hold', () => {
      expect(EMERGENCY_OFF_HOLD_MS).toBe(10_000);
      expect(plugOffHold(plug(), 'idle')).toBe('normal');
      expect(plugOffHold(plug({ switch: { off_hold: 'emergency' } }), 'idle')).toBe('emergency');
      // The panel's own view of a print is enough.
      expect(plugOffHold(plug(), 'printing')).toBe('emergency');
      expect(plugOffHoldMs('normal')).toBe(PLUG_HOLD_MS);
      expect(plugOffHoldMs('emergency')).toBe(EMERGENCY_OFF_HOLD_MS);
      const printing = plug({ switch: { off_hold: 'emergency', off_warnings: ['off_printing'] } });
      expect(plugOffBlock(ctx({ plug: printing, startedAs: 'normal' }), 'keep')).toBe('hold_changed');
      expect(plugOffBlock(ctx({ plug: printing, startedAs: 'emergency' }), 'keep')).toBeNull();
      // The print ended during a 10 s hold: it may go on (the off is only less urgent).
      expect(plugOffBlock(ctx({ startedAs: 'emergency' }), 'keep')).toBeNull();
    });

    it('lists the warnings as hints, most important first', () => {
      expect(plugOffWarnings(plug({ switch: { off_warnings: ['off_printing', 'off_hot'] } }), en)).toEqual([
        en.plug.offWarnings.off_printing,
        en.plug.offWarnings.off_hot,
      ]);
      const unknown = plug({ switch: { off_warnings: ['off_hot'] } });
      (unknown.switch.off_warnings as string[]).unshift('off_unknown');
      expect(plugOffWarnings(unknown, en)).toEqual([en.plug.offWarnings.off_hot]);
      expect(plugOffWarnings(plug(), en)).toEqual([]);
      expect(plugOffWarnings(null, en)).toEqual([]);
    });

    it('shows the bridge\u2019s "hold for 10 s" after a 409 off_needs_emergency, else its message', () => {
      const details = [
        { path: 'plug.off_needs_emergency', message: 'Hold the button for 10 s.' },
        { path: 'plug.off_printing', message: 'Printing.' },
      ];
      expect(plugSwitchFailure('Printing.', details)).toBe('Hold the button for 10 s.');
      expect(plugSwitchFailure('Unavailable.', [{ path: 'plug.unavailable', message: 'x' }])).toBe(
        'Unavailable.',
      );
      expect(plugSwitchFailure(null, null)).toBeNull();
    });

    const sheetCtx = {
      mode: 'idle',
      stopped: false,
      busy: false,
      failure: null,
      now: new Date('2026-12-18T14:05:00Z'),
    };

    it('shows the readings and offers the 2 s hold, with a hint under it', () => {
      const sheet = plugSheet(plug(), sheetCtx, en, 'en');
      expect(sheet.state).toEqual({ text: 'on', tone: 's-ready', live: false });
      expect(sheet.stale).toBeNull();
      expect(sheet.facts).toEqual([
        { label: 'Power', value: '13 W', mono: true },
        { label: 'Voltage', value: '230 V', mono: true },
        { label: 'Current', value: '0.19 A', mono: true },
        { label: 'Frequency', value: '49 Hz', mono: true },
        { label: 'Today', value: '0.48 kWh', mono: true },
      ]);
      expect(sheet).toMatchObject({ notes: [], offShown: true, offEnabled: true, offHold: 'normal' });
      const hot = plugSheet(plug({ switch: { off_warnings: ['off_hot'] } }), sheetCtx, TEXTS.de, 'de');
      expect(hot).toMatchObject({
        offShown: true,
        offEnabled: true,
        offHold: 'normal',
        notes: [{ text: 'Düse oder Bett ist noch heiß.', tone: 'warn' }],
      });
      // A switch under way: the button waits.
      expect(plugSheet(plug(), { ...sheetCtx, busy: true }, en, 'en')).toMatchObject({
        offShown: true,
        offEnabled: false,
      });
    });

    it('offers it while printing as the 10 s emergency stop, with what it would do as a hint', () => {
      const printing = plugSheet(
        plug({ power_w: 180, switch: { off_hold: 'emergency', off_warnings: ['off_printing', 'off_hot'] } }),
        { ...sheetCtx, mode: 'printing' },
        en,
        'en',
      );
      expect(printing).toMatchObject({
        offShown: true,
        offEnabled: true,
        offHold: 'emergency',
        notes: [
          { text: en.plug.offWarnings.off_printing, tone: 'warn' },
          { text: en.plug.offWarnings.off_hot, tone: 'warn' },
        ],
      });
      expect(en.plug.emergencyHold(10)).toBe('hold for 10 s – emergency stop');
      expect((TEXTS.de as typeof en).plug.emergencyHold(10)).toBe('10 s halten – Not-Aus');
    });

    it('disables it only when the plug cannot be switched, and shows a failed switch first', () => {
      expect(
        plugSheet(
          plug({ switch: { can_off: false, can_on: false, unavailable: 'unavailable' } }),
          sheetCtx,
          en,
          'en',
        ),
      ).toMatchObject({
        offShown: true,
        offEnabled: false,
        notes: [{ text: en.plug.unavailable.unavailable, tone: 'warn' }],
      });
      // The bridge's text of a switch that failed (a 409 off_needs_emergency: a print began during a 2 s hold).
      const failed = plugSheet(
        plug({ switch: { off_warnings: ['off_printing'] } }),
        { ...sheetCtx, failure: 'Needs 10 s.' },
        en,
        'en',
      );
      expect(failed.notes).toEqual([
        { text: 'Needs 10 s.', tone: 'bad' },
        { text: en.plug.offWarnings.off_printing, tone: 'warn' },
      ]);
    });

    it('says why an off is refused during a firmware update, and does not enable the button', () => {
      const updating = plug({ switch: { can_off: false, off_blocked: 'off_updating' } });
      for (const lang of ['en', 'de'] as const) {
        const t = TEXTS[lang] as typeof en;
        expect(plugSheet(updating, sheetCtx, t, lang)).toMatchObject({
          offShown: true,
          offEnabled: false,
          notes: [{ text: t.plug.offBlocked.off_updating, tone: 'bad' }],
        });
      }
      expect(plugOffBlock(ctx({ plug: updating }))).toBe('refused');
    });

    it('marks stale values with their time, names a switch under way and the automatic off', () => {
      const sheet = plugSheet(
        plug({
          state_stale: true,
          switch: { pending: 'off' },
          auto_off: { enabled: true, minutes: 30, due_at: null },
        }),
        sheetCtx,
        TEXTS.de,
        'de',
      );
      expect(sheet.stale).toMatch(/^Stand \d\d:03$/);
      expect(sheet.state).toEqual({ text: 'schaltet aus', tone: 's-wait', live: true });
      expect(sheet.facts.at(-1)).toEqual({
        label: 'Automatisch aus',
        value: 'nach 30 min kalt im Leerlauf',
        mono: false,
      });
      expect(sheet.offShown).toBe(false);
      const due = plugSheet(
        plug({ auto_off: { enabled: true, minutes: 30, due_at: '2026-12-18T14:30:00Z' } }),
        sheetCtx,
        en,
        'en',
      );
      expect(due.facts.at(-1)?.value).toMatch(/^at \d\d:30$/);
    });
  });

  describe('power off after the print', () => {
    const queued = { id: 7, status: 'QUEUED', on_hold: true, power_off_after: false };

    it('shows only with a plug set up and for a job that has not ended, off by default', () => {
      expect(powerOffAfterView(queued, plug())).toMatchObject({ on: false, busy: false });
      expect(powerOffAfterView({ ...queued, power_off_after: true }, plug())).toMatchObject({
        on: true,
        busy: false,
      });
      // A job of an older bridge without the field: off.
      expect(powerOffAfterView({ id: 7, status: 'QUEUED' }, plug())).toMatchObject({
        on: false,
        busy: false,
      });
      for (const status of ['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED']) {
        expect(powerOffAfterView({ ...queued, status }, plug()), status).not.toBeNull();
      }
      for (const status of ['COMPLETED', 'FAILED', 'CANCELLED']) {
        expect(powerOffAfterView({ ...queued, status }, plug()), status).toBeNull();
      }
      expect(powerOffAfterView(queued, offPlugStatus())).toBeNull();
      expect(powerOffAfterView(queued, null)).toBeNull();
      // A plug that is off or offline is still set up: the switch stays.
      expect(powerOffAfterView(queued, plug({ state: 'off', available: false }))).not.toBeNull();
      expect(powerOffAfterView(null, plug())).toBeNull();
    });

    it('shows a change under way at once, for its own job only', () => {
      expect(powerOffAfterView(queued, plug(), { jobId: 7, value: true })).toMatchObject({
        on: true,
        busy: true,
      });
      expect(powerOffAfterView(queued, plug(), { jobId: 8, value: true })).toMatchObject({
        on: false,
        busy: false,
      });
    });

    it('says it is skipped while it is on and another job is released to follow, and only then', () => {
      const printing = { id: 7, status: 'PRINTING', on_hold: false, power_off_after: true };
      const released = { id: 8, status: 'QUEUED', on_hold: false };
      const held = { id: 9, status: 'QUEUED', on_hold: true };
      const view = (job: object, jobs: object[], pending: { jobId: number; value: boolean } | null = null) =>
        powerOffAfterView(job, plug(), pending, { jobs: [job, ...jobs] });
      expect(view(printing, [released, held])?.skipped).toBe(true);
      // Nothing else released: no hint (a held job, an ended one or the job itself does not count).
      expect(view(printing, [held, { id: 10, status: 'COMPLETED', on_hold: false }])?.skipped).toBe(false);
      expect(view({ ...printing, status: 'QUEUED' }, [])?.skipped).toBe(false);
      // Off: nothing to skip; turned on just now: the hint at once.
      expect(view({ ...printing, power_off_after: false }, [released])?.skipped).toBe(false);
      expect(
        view({ ...printing, power_off_after: false }, [released], { jobId: 7, value: true })?.skipped,
      ).toBe(true);
      // A queued job's details: only a released job behind it follows it; one ahead prints first, so at this job's
      // end nothing may follow and the plug goes off.
      const queuedOn = { id: 9, status: 'QUEUED', on_hold: true, queue_position: 2, power_off_after: true };
      expect(view(queuedOn, [{ ...released, queue_position: 3 }])?.skipped).toBe(true);
      expect(view(queuedOn, [{ ...released, queue_position: 1 }])?.skipped).toBe(false);
      expect(
        view(queuedOn, [
          { ...released, queue_position: 1 },
          { id: 11, status: 'QUEUED', on_hold: true, queue_position: 3 },
        ])?.skipped,
      ).toBe(false);
      // The running job: every other released job follows it, whatever its place.
      expect(view(printing, [{ ...released, queue_position: 1 }])?.skipped).toBe(true);
      expect(powerOffAfterView(printing, plug(), null, null)?.skipped).toBe(false);
      expect(TEXTS.de.powerOffAfterSkipped).toBe(
        'Wird übersprungen, solange danach ein Auftrag freigegeben ist.',
      );
      expect(TEXTS.en.powerOffAfterSkipped).toBe('Skipped while another job is released to follow.');
    });

    it('is named in both languages', () => {
      expect(TEXTS.en.powerOffAfter).toBe('Power off after the print');
      expect(TEXTS.de.powerOffAfter).toBe('Nach dem Druck ausschalten');
    });
  });

  describe('switching on', () => {
    const ctx = (over: Record<string, unknown> = {}) => ({
      plug: plug({ state: 'off', power_w: 0, switch: { can_off: false } }),
      mode: 'power_off',
      stopped: false,
      busy: false,
      powerState: 'active',
      ...over,
    });

    it('may be held only in the off view while the plug can be switched, as the other holds', () => {
      expect(plugOnBlock(ctx())).toBeNull();
      expect(plugOnBlock(ctx({ stopped: true }))).toBe('stopped');
      expect(plugOnBlock(ctx({ busy: true }))).toBe('busy');
      expect(plugOnBlock(ctx({ powerState: 'standby' }))).toBe('waking');
      expect(plugOnBlock(ctx({ powerState: 'off' }), 'keep')).toBeNull();
      expect(plugOnBlock(ctx({ powerState: 'dimmed' }))).toBeNull();
      // The view turned away during the hold (the printer reports, or it starts): the hold stops.
      for (const mode of ['power_starting', 'idle', 'printing', 'offline']) {
        expect(plugOnBlock(ctx({ mode }), 'keep'), mode).toBe('not_off');
      }
      expect(
        plugOnBlock(
          ctx({ plug: plug({ state: 'off', switch: { can_on: false, unavailable: 'unavailable' } }) }),
        ),
      ).toBe('refused');
      expect(plugOnBlock(ctx({ plug: plug({ state: 'off', switch: { pending: 'on' } }) }))).toBe('refused');
    });
  });

  describe('the printer off', () => {
    const queue = (over: Record<string, unknown> = {}) => ({ plate: { state: 'clear' }, jobs: [], ...over });

    it('offers the switch-on with today’s energy, and names the job that starts once the printer is ready', () => {
      const off = plug({ state: 'off', power_w: 0 });
      expect(powerOffView(off, queue(), en, 'en')).toEqual({
        facts: 'today 0.48 kWh',
        hint: { text: en.power.offHint, next: false },
        canOn: true,
        reason: null,
      });
      const released = {
        id: 4,
        status: 'QUEUED',
        on_hold: false,
        preflight: 'passed',
        filename: 'clip.gcode.3mf',
        plate: 1,
        queue_position: 1,
      };
      const view = powerOffView(off, queue({ jobs: [released] }), TEXTS.de, 'de');
      expect(view.hint.next).toBe(true);
      expect(view.hint.text).toMatch(/^Startet, sobald der Drucker an und bereit ist: clip/);
      expect(view.facts).toBe('heute 0,48 kWh');
      // An occupied plate: the gate comes first once the printer is on.
      expect(
        powerOffView(off, queue({ jobs: [released], plate: { state: 'occupied' } }), en, 'en').hint.next,
      ).toBe(false);
    });

    it('disables the switch-on with the reason while the plug cannot be reached, and while a switch on runs', () => {
      expect(
        powerOffView(
          plug({
            state: 'off',
            today_kwh: null,
            switch: { can_on: false, can_off: false, unavailable: 'unavailable' },
          }),
          queue(),
          en,
          'en',
        ),
      ).toEqual({
        facts: null,
        hint: { text: en.power.offHint, next: false },
        canOn: false,
        reason: en.plug.unavailable.unavailable,
      });
      expect(powerOffView(plug({ state: 'off', switch: { pending: 'on' } }), queue(), en, 'en').canOn).toBe(
        false,
      );
    });
  });

  it('counts the plug reading and the plug sheet’s parts in the layout key', () => {
    const plain = layoutKey({ top: 'top-power-off' });
    expect(layoutChanged(plain, layoutKey({ top: 'top-power-starting' }))).toBe(true);
    expect(layoutChanged(plain, layoutKey({ top: 'top-power-off', bar: 'plug' }))).toBe(true);
    const sheet = layoutKey({
      top: 'top-idle',
      sheets: ['modal-plug'],
      bar: 'plug',
      plugView: 'note:false|off:true',
    });
    expect(
      layoutChanged(
        sheet,
        layoutKey({ top: 'top-idle', sheets: ['modal-plug'], bar: 'plug', plugView: 'note:true|off:false' }),
      ),
    ).toBe(true);
    expect(layoutChanged(sheet, sheet)).toBe(false);
  });
});
