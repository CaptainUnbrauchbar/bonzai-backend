// Minimal ZIP builder for `.gcode.3mf` tests (uses Node's built-in `node:zlib`).
// Also supports injecting raw/corrupt compressed payloads with arbitrary declared uncompressed sizes so tests
// can prove the parser never reads or decompresses large G-code entries.
import { crc32, deflateRawSync } from 'node:zlib';

export type ZipEntryInput =
  | {
      name: string;
      data: Buffer | string;
      /** true = deflate (method 8), false = store (method 0). Default: true. */
      deflate?: boolean;
    }
  | {
      name: string;
      /** Raw bytes written directly as the entry body (e.g. corrupt deflate bytes). */
      rawBody: Buffer;
      method: number;
      uncompressedSize: number;
      crc?: number;
    };

/** Minimal valid 1x1 transparent PNG (67 bytes) for thumbnail tests. */
export const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

export function buildZip(entries: readonly ZipEntryInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const item of entries) {
    const name = Buffer.from(item.name, 'utf8');
    let body: Buffer;
    let method: number;
    let uncompressedSize: number;
    let crc: number;

    if ('rawBody' in item) {
      body = item.rawBody;
      method = item.method;
      uncompressedSize = item.uncompressedSize;
      crc = item.crc ?? 0;
    } else {
      const data = typeof item.data === 'string' ? Buffer.from(item.data, 'utf8') : item.data;
      const useDeflate = item.deflate ?? true;
      body = useDeflate ? deflateRawSync(data) : data;
      method = useDeflate ? 8 : 0;
      uncompressedSize = data.length;
      crc = crc32(data);
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }

  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, end]);
}
