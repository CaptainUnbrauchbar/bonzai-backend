// Test helpers around the recordings in test/fixtures/printer: read one by its label and run it through the state
// reducer, keeping the state after every message.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  initialPrinterState,
  type PrinterState,
  readingOf,
  reducePrinterState,
} from '../../src/services/printer/state.ts';
import type { PrinterReading } from '../../src/shared/printer.ts';

export const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'printer');

export type RecordedLine = { t: string; topic: string; payload: unknown };

export const recordingFiles = (): string[] =>
  readdirSync(FIXTURES).filter((name) => name.endsWith('.ndjson.gz'));

/** The file whose name ends in `-<label>.ndjson.gz`; the label must name exactly one. */
export function recordingFile(label: string): string {
  const matches = recordingFiles().filter((name) => name.endsWith(`-${label}.ndjson.gz`));
  if (matches.length !== 1) throw new Error(`${matches.length} recordings with the label ${label}`);
  return matches[0] as string;
}

export function readRecording(file: string): RecordedLine[] {
  return gunzipSync(readFileSync(join(FIXTURES, file)))
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RecordedLine);
}

export type Step = { t: string; line: RecordedLine; state: PrinterState; reading: PrinterReading };

/**
 * Every report of a recording (a label or a file name) through the reducer, connected from its first line on; a step
 * per report from the first status report on.
 */
export function replay(label: string): Step[] {
  const lines = readRecording(label.endsWith('.ndjson.gz') ? label : recordingFile(label));
  let state = reducePrinterState(initialPrinterState(null), { type: 'connected', at: lines[0]?.t ?? '' });
  const steps: Step[] = [];
  for (const line of lines) {
    if (!line.topic.endsWith('/report')) continue;
    state = reducePrinterState(state, { type: 'message', at: line.t, payload: line.payload });
    // Before the first status report there is nothing to look at.
    if (state.status) steps.push({ t: line.t, line, state, reading: readingOf(state) });
  }
  return steps;
}

/** The last step at or before the time of day `hh:mm:ss` (UTC) of the recording. */
export function stepAt(steps: Step[], time: string): Step {
  const found = steps.filter((step) => step.t.slice(11, 19) <= time).at(-1);
  if (!found) throw new Error(`no step at or before ${time}`);
  return found;
}

/** The reading's states in order, without repeats. */
export function stateSequence(steps: Step[]): string[] {
  return steps.map((step) => step.reading.state).filter((state, i, all) => i === 0 || all[i - 1] !== state);
}
