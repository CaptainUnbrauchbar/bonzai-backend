import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHeatHoldFile, HEAT_HOLDS_FILE } from '../../src/services/printer/heat-holds.ts';
import { capturingLogger } from '../helpers.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-heat-holds-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the heater holds file', () => {
  it('keeps the holds across a new instance, as across a restart', () => {
    const { log } = capturingLogger();
    const path = join(dir, HEAT_HOLDS_FILE);
    const holds = [
      { heater: 'nozzle' as const, expected: 220, off_at: '2026-12-18T12:30:00.000Z' },
      { heater: 'bed' as const, expected: null, off_at: '2026-12-18T12:31:00.000Z' },
    ];
    createHeatHoldFile(path, log).save(holds);
    expect(createHeatHoldFile(path, log).load()).toEqual(holds);
    createHeatHoldFile(path, log).save([]);
    expect(createHeatHoldFile(path, log).load()).toEqual([]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([]);
  });

  it('counts no file as no holds, without a warning', () => {
    const { log, lines } = capturingLogger();
    expect(createHeatHoldFile(join(dir, HEAT_HOLDS_FILE), log).load()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it.each([
    ['not JSON', '{'],
    ['not a list', '{"heater":"nozzle"}'],
    ['an unknown heater', '[{"heater":"chamber","expected":40,"off_at":"2026-12-18T12:30:00.000Z"}]'],
    ['no time', '[{"heater":"nozzle","expected":220,"off_at":"soon"}]'],
  ])('counts a file with %s as no holds and says so', (_name, content) => {
    const { log, lines } = capturingLogger();
    const path = join(dir, HEAT_HOLDS_FILE);
    writeFileSync(path, content);
    expect(createHeatHoldFile(path, log).load()).toEqual([]);
    expect(lines).toContainEqual(expect.objectContaining({ level: 'warn' }));
  });

  it('logs a failed write and does not throw', () => {
    const { log, lines } = capturingLogger();
    const file = createHeatHoldFile(join(dir, 'missing-folder', HEAT_HOLDS_FILE), log);
    expect(() =>
      file.save([{ heater: 'bed', expected: 60, off_at: '2026-12-18T12:30:00.000Z' }]),
    ).not.toThrow();
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: expect.stringContaining('could not be written') as unknown,
      }),
    );
  });
});
