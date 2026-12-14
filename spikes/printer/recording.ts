// Appends MQTT messages to an NDJSON file: one line per message, { "t", "topic", "payload" }.
// Raw recordings carry the serial number and network data: they stay in printer/raw/ (git-ignored)
// and only enter the repository after scrub.ts.

import { createWriteStream, mkdirSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RAW_DIR = fileURLToPath(new URL('./raw/', import.meta.url));

export interface RecordLine {
  t: string;
  topic: string;
  payload: unknown;
  /** Present only when the payload was not valid JSON; payload is then the raw text. */
  unparsed?: true;
}

/** Parses an MQTT payload; never throws. */
export function parsePayload(raw: Buffer | string): { payload: unknown; unparsed: boolean } {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  try {
    return { payload: JSON.parse(text) as unknown, unparsed: false };
  } catch {
    return { payload: text, unparsed: true };
  }
}

export function safeLabel(label: string): string {
  return label.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);
}

export function recordingFileName(start: Date, label: string | undefined): string {
  const stamp = start.toISOString().replace(/[:.]/g, '-');
  return label ? `${stamp}-${safeLabel(label)}.ndjson` : `${stamp}.ndjson`;
}

export class Recording {
  readonly path: string;
  count = 0;
  private stream: WriteStream;

  constructor(dir: string, fileName: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, fileName);
    this.stream = createWriteStream(this.path, { flags: 'a' });
  }

  write(topic: string, raw: Buffer | string | object): RecordLine {
    const line: RecordLine = { t: new Date().toISOString(), topic, payload: undefined };
    if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
      const parsed = parsePayload(raw);
      line.payload = parsed.payload;
      if (parsed.unparsed) line.unparsed = true;
    } else {
      line.payload = raw;
    }
    this.stream.write(`${JSON.stringify(line)}\n`);
    this.count += 1;
    return line;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.stream.end(resolve));
  }
}
