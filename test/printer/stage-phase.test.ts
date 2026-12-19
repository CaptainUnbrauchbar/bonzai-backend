import { describe, expect, it } from 'vitest';
import { namedStage, STAGES, stagePhase } from '../../src/services/printer/model.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import type { PrinterStateSource } from '../../src/services/printer/source.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { LANGUAGES } from '../../src/shared/i18n/core.ts';
import {
  PRINTER_PHASES,
  PRINTER_STAGES,
  PrinterSnapshotSchema,
  type PrinterPhase,
  type PrinterStateName,
} from '../../src/shared/printer.ts';
import { recordingFiles, replay, stepAt } from './recordings.ts';

// The stage's phase (stagePhase) against the recordings of spike B (test/fixtures/printer; times are the UTC time of
// day) and the stage table of docs/ARCHITECTURE.md.

describe('every stg_cur value of the recordings', () => {
  it('is exactly the 14 numbers the model names, none unknown', () => {
    const seen = new Set<number>();
    for (const file of recordingFiles()) {
      for (const step of replay(file)) {
        if (step.reading.stage) seen.add(step.reading.stage.code);
        expect(step.reading.stage?.name).not.toBe('unknown');
      }
    }
    expect([...seen].sort((a, b) => a - b)).toEqual([...STAGES.keys()].sort((a, b) => a - b));
    expect([...seen].sort((a, b) => a - b)).toEqual([-1, 0, 1, 2, 3, 4, 7, 8, 11, 13, 14, 51, 54, 66]);
  });

  it.each([
    // recording, time, state, stage code, phase: the evidence of the table in docs/ARCHITECTURE.md
    ['session', '22:10:20', 'finished', -1, 'idle'],
    ['print-ams', '22:29:20', 'printing', 13, 'preparing'],
    ['pause-resume-stop', '23:13:14', 'printing', 2, 'preparing'],
    ['print-ams', '22:30:13', 'printing', 11, 'preparing'],
    ['print-ams', '22:31:00', 'printing', 4, 'changing_filament'],
    ['print-ams', '22:32:18', 'printing', 8, 'preparing'],
    ['print-ams', '22:33:00', 'printing', 14, 'preparing'],
    ['print-ams', '22:35:50', 'printing', 3, 'preparing'],
    ['print-ams', '22:35:56', 'printing', 54, 'preparing'],
    ['print-ams', '22:36:20', 'printing', 1, 'preparing'],
    ['print-ams', '22:37:20', 'printing', 7, 'preparing'],
    ['print-ams', '22:37:40', 'printing', 51, 'preparing'],
    ['print-ams', '22:40:00', 'printing', 0, 'printing'],
    ['print-external', '00:27:00', 'printing', 66, 'finishing'],
    ['print-external', '00:30:00', 'finished', -1, 'idle'],
    // A paused printer keeps its stage (here: the layers), the phase is `paused`.
    ['pause-resume-stop', '23:21:40', 'paused', 0, 'paused'],
    // The second of a stop: no stage, the state still says a print runs.
    ['pause-resume-stop', '23:22:32', 'printing', -1, 'preparing'],
    ['pause-resume-stop', '23:23:00', 'failed', -1, 'idle'],
  ] as const)('%s at %s: %s, stage %i is the phase %s', (label, time, state, code, phase) => {
    const { reading } = stepAt(replay(label), time);

    expect(reading.state).toBe(state);
    expect(reading.stage?.code).toBe(code);
    expect(reading.stage && stagePhase(reading.stage, reading.state)).toBe(phase);
  });

  it('keeps the air purification at the end a phase of its own, after the last layer', () => {
    const phases = replay('print-external')
      .filter((step) => step.reading.stage)
      .map((step) => stagePhase(step.reading.stage!, step.reading.state))
      .filter((phase, i, all) => i === 0 || all[i - 1] !== phase);

    expect(phases).toEqual([
      'idle',
      'preparing',
      'changing_filament',
      'preparing',
      'printing',
      'finishing',
      'idle',
    ]);
  });
});

describe('the phase of a stage and a state', () => {
  const phaseOf = (code: number, state: PrinterStateName): PrinterPhase => {
    const stage = namedStage(code);
    if (!stage) throw new Error('no stage');
    return stagePhase(stage, state);
  };

  it('gives every named stage a phase while printing', () => {
    for (const code of STAGES.keys()) {
      expect(PRINTER_PHASES, `stage ${code}`).toContain(phaseOf(code, 'printing'));
    }
    expect(phaseOf(66, 'printing')).toBe('finishing');
    expect(phaseOf(0, 'printing')).toBe('printing');
    expect(phaseOf(4, 'printing')).toBe('changing_filament');
  });

  it('lets the state win: paused, idle, finished, failed and unknown', () => {
    expect(phaseOf(13, 'paused')).toBe('paused');
    expect(phaseOf(66, 'paused')).toBe('paused');
    expect(phaseOf(99, 'paused')).toBe('paused');
    expect(phaseOf(0, 'idle')).toBe('idle');
    expect(phaseOf(66, 'finished')).toBe('idle');
    expect(phaseOf(13, 'failed')).toBe('idle');
    expect(phaseOf(0, 'unknown')).toBe('unknown');
  });

  it('keeps a stage number never seen as unknown, with its code', () => {
    expect(phaseOf(99, 'printing')).toBe('unknown');
    expect(namedStage(99)).toEqual({ code: 99, name: 'unknown' });
  });

  it('treats no stage while a print runs as preparing (a start or a stop)', () => {
    expect(phaseOf(-1, 'printing')).toBe('preparing');
    expect(phaseOf(-1, 'preparing')).toBe('preparing');
    expect(phaseOf(-1, 'idle')).toBe('idle');
  });

  it('covers every stage name the schema has', () => {
    expect(PRINTER_STAGES.filter((name) => name !== 'unknown' && name !== 'none')).toHaveLength(
      STAGES.size - 1,
    );
  });

  it('has a text for every phase in every language', () => {
    for (const language of LANGUAGES) {
      for (const phase of PRINTER_PHASES) {
        expect(API_MESSAGES[language].printer.phases[phase], `${language} ${phase}`).toMatch(/\S/);
      }
    }
  });
});

describe('the phase in the snapshot', () => {
  const serviceAt = (label: string, time: string, state?: PrinterStateName) => {
    const reading = { ...stepAt(replay(label), time).reading, ...(state ? { state } : {}) };
    const source: PrinterStateSource = { kind: 'printer', current: () => reading };
    return createPrinterService({
      source,
      plate: () => ({ state: 'unknown', since: '2026-12-17T00:00:00Z', type: null }),
    });
  };

  it('shows the air purification as finishing, in both languages, next to the unchanged state', () => {
    const service = serviceAt('print-external', '00:27:00');
    const en = service.snapshot('en');

    expect(en.state).toBe('printing');
    expect(en.job?.progress_percent).toBe(64);
    expect(en.stage).toEqual({
      code: 66,
      name: 'purifying_chamber_air',
      phase: 'finishing',
      phase_label: 'Finishing',
      label: 'Purifying the chamber air',
    });
    expect(service.snapshot('de').stage).toMatchObject({ phase: 'finishing', phase_label: 'Abschluss' });
    expect(PrinterSnapshotSchema.safeParse(en).success).toBe(true);
    expect(PrinterSnapshotSchema.safeParse(service.snapshot('de')).success).toBe(true);
  });

  it('shows a paused printer as paused and keeps its stage', () => {
    const snapshot = serviceAt('pause-resume-stop', '23:21:40').snapshot('en');

    expect(snapshot.state).toBe('paused');
    expect(snapshot.stage).toMatchObject({
      code: 0,
      name: 'printing',
      phase: 'paused',
      phase_label: 'Paused',
    });
  });

  it('shows an unseen stage as unknown with its number and an unknown phase', () => {
    const reading = {
      ...stepAt(replay('print-ams'), '22:40:00').reading,
      stage: { code: 99, name: 'unknown' as const },
    };
    const service = createPrinterService({
      source: { kind: 'printer', current: () => reading },
      plate: () => ({ state: 'unknown', since: '2026-12-17T00:00:00Z', type: null }),
    });

    expect(service.snapshot('en').stage).toEqual({
      code: 99,
      name: 'unknown',
      phase: 'unknown',
      phase_label: 'Unknown',
      label: 'Unknown stage (99)',
    });
  });
});
