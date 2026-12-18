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
  plugOnBlock,
  plugReading,
  plugSheet,
  plugUnavailable,
  plugWentOn,
  POWER_OFF_HOLD_MS,
  POWER_ON_HOLD_MS,
  powerOffView,
  powerReasonText,
  PRINTER_BOOT_MS,
  printerPower,
  slotReasonText,
  TEXTS,
} from '../public/panel/logic.js';
import {
  offPlugStatus,
  PLUG_OFF_REFUSALS,
  PLUG_UNAVAILABLE_REASONS,
  type PlugStatus,
} from '../src/shared/plug.ts';

const en = TEXTS.en as unknown as {
  power: Record<string, string>;
  plug: Record<string, string> & {
    offRefused: Record<string, string>;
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
      off_refused: null,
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
      expect(Object.keys(t.plug.offRefused).sort()).toEqual([...PLUG_OFF_REFUSALS].sort());
      expect(Object.keys(t.plug.unavailable).sort()).toEqual([...PLUG_UNAVAILABLE_REASONS].sort());
    }
    expect(POWER_OFF_HOLD_MS).toBe(2_000);
    expect(POWER_ON_HOLD_MS).toBe(2_000);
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

    it('may be held only while the plug is on, nothing prints and the bridge would take it', () => {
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
      expect(plugOffBlock(ctx({ mode: 'printing' }))).toBe('printing');
      for (const code of ['off_job_active', 'off_printing'] as const) {
        expect(plugOffBlock(ctx({ plug: plug({ switch: { can_off: false, off_refused: code } }) }))).toBe(
          'printing',
        );
      }
      for (const code of ['off_hot', 'off_power_high', 'off_unverified'] as const) {
        expect(plugOffBlock(ctx({ plug: plug({ switch: { can_off: false, off_refused: code } }) }))).toBe(
          'refused',
        );
      }
      // A print that begins during the hold stops it.
      expect(plugOffBlock(ctx({ mode: 'printing' }), 'keep')).toBe('printing');
    });

    const sheetCtx = {
      mode: 'idle',
      stopped: false,
      busy: false,
      failure: null,
      now: new Date('2026-12-18T14:05:00Z'),
    };

    it('shows the readings and offers the hold when the plug may go off', () => {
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
      expect(sheet.note).toBeNull();
      expect(sheet).toMatchObject({ offShown: true, offEnabled: true });
      // A switch under way: the button waits.
      expect(plugSheet(plug(), { ...sheetCtx, busy: true }, en, 'en')).toMatchObject({
        offShown: true,
        offEnabled: false,
      });
    });

    it('never offers it while printing, and says why', () => {
      const printing = plugSheet(
        plug({ power_w: 180, switch: { can_off: false, off_refused: 'off_printing' } }),
        sheetCtx,
        en,
        'en',
      );
      expect(printing).toMatchObject({
        offShown: false,
        offEnabled: false,
        note: { text: en.plug.offRefused.off_printing, tone: 'muted' },
      });
      // The panel's own mode says printing before the bridge's reason does.
      expect(plugSheet(plug(), { ...sheetCtx, mode: 'printing' }, en, 'en')).toMatchObject({
        offShown: false,
        note: { text: en.plug.offRefused.off_printing },
      });
      expect(
        plugSheet(plug({ switch: { can_off: false, off_refused: 'off_job_active' } }), sheetCtx, en, 'en'),
      ).toMatchObject({ offShown: false, note: { text: en.plug.offRefused.off_job_active } });
    });

    it('shows the button disabled with the reason before a hold when the bridge would refuse it', () => {
      for (const code of ['off_hot', 'off_power_high', 'off_unverified'] as const) {
        expect(
          plugSheet(plug({ switch: { can_off: false, off_refused: code } }), sheetCtx, TEXTS.de, 'de'),
          code,
        ).toMatchObject({
          offShown: true,
          offEnabled: false,
          note: { text: (TEXTS.de as typeof en).plug.offRefused[code], tone: 'warn' },
        });
      }
      expect(
        plugSheet(
          plug({ switch: { can_off: false, can_on: false, unavailable: 'unavailable' } }),
          sheetCtx,
          en,
          'en',
        ),
      ).toMatchObject({ offShown: true, offEnabled: false, note: { text: en.plug.unavailable.unavailable } });
      // The bridge's text of a switch that failed wins.
      expect(plugSheet(plug(), { ...sheetCtx, failure: 'Refused.' }, en, 'en').note).toEqual({
        text: 'Refused.',
        tone: 'bad',
      });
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
