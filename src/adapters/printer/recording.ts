// Recordings of the printer's MQTT traffic, as `spikes/printer/record.ts` writes them and test/fixtures/printer keeps
// them: one JSON object per line – `t` (when the message arrived, ISO 8601), `topic`, `payload` – optionally gzipped.

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export type RecordedMessage = { t: string; topic: string; payload: unknown };

export class RecordingError extends Error {
  override name = 'RecordingError';
}

/** Parses the text of a recording. Blank lines are skipped; anything else that does not fit throws with its line. */
export function parseRecording(text: string): RecordedMessage[] {
  const messages: RecordedMessage[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new RecordingError(`line ${index + 1} is not JSON`);
    }
    const { t, topic, payload } = (value ?? {}) as Partial<RecordedMessage>;
    if (typeof t !== 'string' || Number.isNaN(Date.parse(t)) || typeof topic !== 'string') {
      throw new RecordingError(`line ${index + 1} has no time or no topic`);
    }
    messages.push({ t, topic, payload });
  }
  return messages;
}

/** Reads a recording from a file, gzipped (by its first two bytes) or not. */
export function readRecording(path: string): RecordedMessage[] {
  const bytes = readFileSync(path);
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  return parseRecording((gzipped ? gunzipSync(bytes) : bytes).toString('utf8'));
}
