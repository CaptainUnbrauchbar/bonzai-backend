// Merges report messages into one state and renders a one-line status. Pure functions, no I/O.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deep merge of a partial report into the state. Objects merge key by key, arrays and values replace. */
export function mergeInto(target: JsonObject, patch: JsonObject): JsonObject {
  for (const [key, value] of Object.entries(patch)) {
    const current = target[key];
    if (isObject(current) && isObject(value)) mergeInto(current, value);
    else target[key] = structuredClone(value);
  }
  return target;
}

function num(value: Json | undefined): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    return Number(value);
  return undefined;
}

function path(obj: Json | undefined, ...keys: (string | number)[]): Json | undefined {
  let cur: Json | undefined = obj;
  for (const key of keys) {
    if (typeof key === 'number') cur = Array.isArray(cur) ? cur[key] : undefined;
    else cur = isObject(cur) ? cur[key] : undefined;
  }
  return cur;
}

/**
 * Newer firmware (seen in the P2S sample report of ha-bambulab, MIT) also packs temperatures into one
 * integer, e.g. device.extruder.info[0].temp = 16711934 = 0x00FF00FE: target 255 in the high 16 bits,
 * current 254 in the low 16 bits. This decoding is inferred from that sample only – to verify.
 */
function unpackTemp(value: Json | undefined): { cur: number; target: number } | undefined {
  const n = num(value);
  if (n === undefined || n < 0) return undefined;
  return { cur: n & 0xffff, target: (n >>> 16) & 0xffff };
}

function temp(cur: Json | undefined, target: Json | undefined, packed: Json | undefined): string {
  const c = num(cur);
  const t = num(target);
  if (c !== undefined) return `${Math.round(c)}/${t === undefined ? '?' : Math.round(t)}C`;
  const p = unpackTemp(packed);
  return p ? `${p.cur}/${p.target}C*` : '?';
}

/** One compact line from the merged state; identical lines mean nothing relevant changed. */
export function statusLine(state: JsonObject): string {
  const p = state.print;
  if (!isObject(p)) return 'no print state yet';
  const parts: string[] = [];
  parts.push(`state=${String(p.gcode_state ?? '?')}`);
  const percent = num(p.mc_percent);
  parts.push(`${percent === undefined ? '?' : percent}%`);
  const layer = num(p.layer_num);
  const total = num(p.total_layer_num);
  parts.push(`layer ${layer ?? '?'}/${total ?? '?'}`);
  const remaining = num(p.mc_remaining_time);
  parts.push(`remaining ${remaining === undefined ? '?' : `${remaining} min`}`);
  parts.push(
    `nozzle ${temp(p.nozzle_temper, p.nozzle_target_temper, path(p, 'device', 'extruder', 'info', 0, 'temp'))}`,
  );
  parts.push(`bed ${temp(p.bed_temper, p.bed_target_temper, path(p, 'device', 'bed', 'info', 'temp'))}`);
  const trayNow = path(p, 'ams', 'tray_now');
  if (trayNow !== undefined) parts.push(`tray_now=${String(trayNow)}`);
  const stage = num(p.stg_cur);
  if (stage !== undefined) parts.push(`stg_cur=${stage}`);
  const hms = p.hms;
  if (Array.isArray(hms) && hms.length > 0) parts.push(`hms=${hms.length}`);
  return parts.join(' ');
}

/** Short description of a message that is not a status push, e.g. the answer to a command. */
export function describeMessage(payload: Json): string | undefined {
  if (!isObject(payload)) return undefined;
  for (const [ns, body] of Object.entries(payload)) {
    if (!isObject(body)) continue;
    const command = body.command;
    if (command === 'push_status') continue;
    const fields = ['sequence_id', 'result', 'reason', 'err_code', 'error', 'param']
      .filter((key) => body[key] !== undefined)
      .map((key) => `${key}=${JSON.stringify(body[key])}`);
    return `${ns}.${String(command ?? '(no command)')} ${fields.join(' ')}`.trim();
  }
  return undefined;
}
