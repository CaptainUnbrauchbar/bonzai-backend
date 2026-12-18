// The printer's MQTT messages as JSON, before they mean anything: telling a status report from the answer to a
// command, and merging partial reports into one state. Pure functions, no I/O.
//
// What the printer sends on `device/<serial>/report` (scope section 4, item 2; spike B):
//   { "print": { "command": "push_status", … } }   a status report, full or partial; the P2S on firmware 01.03 sent
//                                                  full ones (99 keys) about once a second, but the protocol allows
//                                                  partial ones, so they are merged
//   { "print": { "command": "<name>", … } }        the answer to a command (`project_file`, `gcode_line`, …). It
//                                                  carries fields with the same names as a report (`subtask_name`,
//                                                  `tray_type`, …) and must never be merged into the state
//   { "info": { "command": "get_version", "module": [ … ] } }   the firmware of every module
//   { "system": { … } }, { "pushing": { … } }      answers that hold no state

import type { FirmwareModule } from '../../shared/printer.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merges a partial report into the state and returns the new state; neither argument is changed. Objects merge
 * key by key, arrays and values replace. Arrays replace on purpose: the printer sends a tray list or the HMS list
 * whole, and an AMS tray that was pulled comes as `{ id, state }` alone – merged element by element, it would keep
 * the material of the spool that left.
 */
export function mergeReport(state: JsonObject, patch: JsonObject): JsonObject {
  const merged: JsonObject = { ...state };
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key];
    merged[key] = isObject(current) && isObject(value) ? mergeReport(current, value) : structuredClone(value);
  }
  return merged;
}

export type PrinterMessage =
  { kind: 'status'; report: JsonObject } | { kind: 'version'; modules: FirmwareModule[] } | { kind: 'other' };

const text = (value: Json | undefined): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/** Tells what a message on the report topic is. Anything it does not know is `other` and changes nothing. */
export function classifyMessage(payload: unknown): PrinterMessage {
  if (!isObject(payload)) return { kind: 'other' };
  const { print, info } = payload;
  // A report without `command` is taken as a status report too: older firmware sent partial ones like that.
  if (isObject(print) && (print.command === 'push_status' || print.command === undefined)) {
    return { kind: 'status', report: print };
  }
  if (isObject(info) && info.command === 'get_version' && Array.isArray(info.module)) {
    // The module's serial number (`sn`) is left out on purpose.
    const modules: FirmwareModule[] = [];
    for (const entry of info.module) {
      if (!isObject(entry)) continue;
      const name = text(entry.name);
      const version = text(entry.sw_ver);
      if (name && version) modules.push({ name, product: text(entry.product_name), version });
    }
    return { kind: 'version', modules };
  }
  return { kind: 'other' };
}

export type CommandReply = {
  namespace: 'print' | 'system';
  command: string;
  sequence_id: string | null;
  /** True when the printer answered `result: "SUCCESS"` / `"success"`. */
  ok: boolean;
  reason: string | null;
  error_code: number | null;
  /**
   * The whole answer as the printer sent it, for the commands whose answer carries data (`extrusion_cali_get`
   * lists the K profiles in `filaments`). Never merged into the state.
   */
  body: JsonObject;
};

function parseReplyBody(namespace: 'print' | 'system', body: JsonObject): CommandReply | null {
  const command = text(body.command);
  if (!command || (namespace === 'print' && command === 'push_status')) return null;
  const result = text(body.result);
  if (result === null) return null;
  const seqRaw = body.sequence_id;
  const sequence_id =
    typeof seqRaw === 'string' && seqRaw.trim() !== ''
      ? seqRaw.trim()
      : typeof seqRaw === 'number' && Number.isFinite(seqRaw)
        ? String(seqRaw)
        : null;
  const errCode = typeof body.err_code === 'number' && Number.isFinite(body.err_code) ? body.err_code : null;
  return {
    namespace,
    command,
    sequence_id,
    ok: result.toLowerCase() === 'success',
    reason: text(body.reason),
    error_code: errCode,
    body,
  };
}

/**
 * Extracts a command reply from a printer report message (`print.<command>` except `push_status`, or
 * `system.<command>`). Never merged into the printer state; used by the control service to detect immediate
 * refusals such as `result: "FAIL", reason: "ERROR STATE"`.
 */
export function parseCommandReply(payload: unknown): CommandReply | null {
  if (!isObject(payload)) return null;
  if (isObject(payload.print)) {
    const reply = parseReplyBody('print', payload.print);
    if (reply) return reply;
  }
  if (isObject(payload.system)) {
    const reply = parseReplyBody('system', payload.system);
    if (reply) return reply;
  }
  return null;
}
