// A tiny OctoPrint look-alike for the OrcaSlicer spike (AP-03): GET /api/version and
// POST /api/files/local. Logs everything the slicer sends and looks into the received file.
//
// Response shapes follow the public OctoPrint REST API documentation (no OctoPrint or slicer code):
//   https://docs.octoprint.org/en/master/api/version.html
//   https://docs.octoprint.org/en/master/api/files.html  ("Upload file or create folder")
// The "text" field starts with "OctoPrint"; the OctoPrint docs say clients use it to recognise a
// genuine OctoPrint instance.

import { createWriteStream, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebStream } from 'node:stream/web';
import { inspectZip } from './zip-inspect.ts';

export const OCTOPRINT_VERSION = '1.10.2';
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const LOGGED_HEADERS = ['x-api-key', 'authorization', 'content-type', 'content-length', 'user-agent', 'host'];

export interface UploadServerOptions {
  outDir: string;
  /** If set, requests whose X-Api-Key differs get 403. */
  apiKey?: string;
  log: (line: string) => void;
}

export interface StoredUpload {
  path: string;
  originalName: string;
  size: number;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

/** Keeps only the base name and harmless characters. */
export function safeFileName(name: string): string {
  const base = basename(name.replace(/\\/g, '/'))
    .replace(/[^A-Za-z0-9._ -]+/g, '_')
    .trim();
  return base === '' || base === '.' || base === '..' ? 'upload.bin' : base;
}

function logRequest(req: IncomingMessage, log: (line: string) => void): void {
  log(
    `${new Date().toISOString()} ${req.method ?? '?'} ${req.url ?? '?'} from ${req.socket.remoteAddress ?? '?'}`,
  );
  for (const name of LOGGED_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) log(`  header ${name}: ${Array.isArray(value) ? value.join(', ') : value}`);
  }
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith('x-') && !LOGGED_HEADERS.includes(name)) log(`  header ${name}: ${String(value)}`);
  }
}

async function handleUpload(
  req: IncomingMessage,
  res: ServerResponse,
  opts: UploadServerOptions,
): Promise<StoredUpload[]> {
  const { log } = opts;
  const contentType = req.headers['content-type'] ?? '';
  const length = Number(req.headers['content-length'] ?? '0');
  if (length > MAX_UPLOAD_BYTES) {
    sendJson(res, 413, { error: 'File too large' });
    return [];
  }
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    log(`  not multipart/form-data -> 400`);
    sendJson(res, 400, { error: 'Expected multipart/form-data' });
    return [];
  }
  // The spike parses the form with the built-in fetch Response (buffers the file in memory).
  // The bridge (AP-25) will stream instead.
  const webBody = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
  const form = await new Response(webBody, { headers: { 'content-type': contentType } }).formData();
  const stored: StoredUpload[] = [];
  const fields: Record<string, string> = {};
  mkdirSync(opts.outDir, { recursive: true });
  for (const [name, value] of form.entries()) {
    if (typeof value === 'string') {
      fields[name] = value;
      log(`  field ${name} = ${JSON.stringify(value)}`);
      continue;
    }
    const target = join(
      opts.outDir,
      `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeFileName(value.name)}`,
    );
    const webStream = value.stream() as unknown as NodeWebStream<Uint8Array>;
    await pipeline(Readable.fromWeb(webStream), createWriteStream(target));
    log(
      `  file part "${name}": name=${JSON.stringify(value.name)} size=${value.size} type=${value.type || '-'}`,
    );
    log(`  stored as ${target}`);
    stored.push({ path: target, originalName: value.name, size: value.size });
  }
  if (stored.length === 0) {
    log('  no file part in the form -> 400');
    sendJson(res, 400, { error: 'No file included' });
    return [];
  }
  const wantsPrint = fields.print === 'true';
  const wantsSelect = fields.select === 'true';
  if (wantsPrint)
    log('  the slicer asked to PRINT after upload: ignored (the bridge never starts by itself)');
  const first = stored[0];
  const name = first ? safeFileName(first.originalName) : 'upload.bin';
  const host = req.headers.host ?? 'localhost';
  const resource = `http://${host}/api/files/local/${encodeURIComponent(name)}`;
  // Pre-2.0 OctoPrint response body (the slicer talks to "OctoPrint 1.x").
  sendJson(
    res,
    201,
    {
      files: {
        local: {
          name,
          display: name,
          path: fields.path ? `${fields.path.replace(/\/+$/, '')}/${name}` : name,
          origin: 'local',
          refs: { resource, download: `http://${host}/downloads/files/local/${encodeURIComponent(name)}` },
        },
      },
      done: true,
      effectiveSelect: false,
      effectivePrint: false,
    },
    { Location: resource },
  );
  log(`  -> 201 (select requested: ${wantsSelect}, print requested: ${wantsPrint}; both reported as false)`);
  return stored;
}

export async function describeStoredFile(file: StoredUpload, log: (line: string) => void): Promise<void> {
  try {
    const report = await inspectZip(file.path);
    log(`  ZIP with ${report.entries.length} entries:`);
    for (const e of report.entries)
      log(`    ${e.name}  ${e.size} bytes (stored ${e.compressedSize}, method ${e.method})`);
    log(`  Metadata/slice_info.config present: ${report.hasSliceInfo ? 'yes' : 'NO'}`);
    log(`  Metadata/plate_N.gcode present: ${report.plates.length > 0 ? 'yes' : 'NO'}`);
    log(`  plates found: ${report.plates.length > 0 ? report.plates.join(', ') : 'none'}`);
    if (report.sliceInfo) log(`  slice_info: ${report.sliceInfo}`);
  } catch (err) {
    log(`  NOT a readable ZIP (${(err as Error).message}). Plain G-code? Check "Use 3MF instead of G-code".`);
  }
}

export function createUploadServer(opts: UploadServerOptions): Server {
  const { log } = opts;
  return createServer((req, res) => {
    logRequest(req, log);
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (opts.apiKey !== undefined && req.headers['x-api-key'] !== opts.apiKey) {
      log('  X-Api-Key does not match --api-key -> 403');
      req.resume();
      sendJson(res, 403, { error: 'Invalid API key' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/version') {
      sendJson(res, 200, { api: '0.1', server: OCTOPRINT_VERSION, text: `OctoPrint ${OCTOPRINT_VERSION}` });
      log('  -> 200 version');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/files/local') {
      handleUpload(req, res, opts)
        .then(async (stored) => {
          for (const file of stored) await describeStoredFile(file, log);
        })
        .catch((err: unknown) => {
          log(`  upload failed: ${(err as Error).message}`);
          if (!res.headersSent) sendJson(res, 500, { error: 'Upload failed' });
        });
      return;
    }
    log('  not implemented here -> 404 (note this request in the findings)');
    req.resume();
    sendJson(res, 404, { error: 'Not found' });
  });
}
