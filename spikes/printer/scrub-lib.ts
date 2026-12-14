// Turns raw recordings into fixtures that may enter the repository. Pure functions, no I/O.
//
// Replaced, each with a fixed placeholder (the same input value always gets the same placeholder):
// - the values from .env: serial number, access code, host
// - by key: serial numbers (sn, ams_sn, dev_id, ...), access codes and tokens, Wi-Fi names, user ids,
//   RFID tag ids (tag_uid, tray_uuid), cloud task/project/model ids, file and job names, integer IPs
//   in net.info (ip, gw)
// - by pattern in every string: URLs, IPv4 addresses, MAC addresses, serial-like tokens
// Field list from OpenBambuAPI mqtt.md, the P2S sample report of ha-bambulab (MIT) and the redaction
// list in bambu-mcp's spike/make_fixtures.py (MIT, idea only).

import type { Json, JsonObject } from './status.ts';
import { isObject } from './status.ts';

export interface Secrets {
  serial?: string | undefined;
  accessCode?: string | undefined;
  host?: string | undefined;
}

export interface RecordLineLike {
  t?: Json;
  topic?: Json;
  payload?: Json;
  [key: string]: Json | undefined;
}

const SERIAL_KEYS = new Set([
  'sn',
  'ams_sn',
  'dev_id',
  'device_id',
  'serial',
  'serial_number',
  'printer_sn',
  'sn2',
]);
const SECRET_KEYS = new Set([
  'access_code',
  'dev_access_code',
  'password',
  'passwd',
  'token',
  'access_token',
  'refresh_token',
  'secret',
  'ticket',
]);
const WIFI_KEYS = new Set(['ssid', 'wifi_ssid', 'wifi_name', 'ap_name', 'bssid', 'router_name']);
const USER_KEYS = new Set([
  'user_id',
  'uid',
  'userid',
  'user_name',
  'username',
  'nickname',
  'owner',
  'account',
  'email',
]);
const TAG_KEYS = new Set(['tag_uid', 'tray_uuid']);
const CLOUD_ID_KEYS = new Set([
  'task_id',
  'subtask_id',
  'project_id',
  'profile_id',
  'job_id',
  'design_id',
  'model_id',
  'instance_id',
]);
const NAME_KEYS = new Set(['subtask_name', 'dev_name', 'printer_name', 'device_name']);
const FILE_KEYS = new Set(['file', 'gcode_file', 'filename', 'file_name']);
const INT_IP_KEYS = new Set(['ip', 'gw', 'gateway', 'dns']);
const EMPTY_VALUES = new Set(['', 'N/A', 'n/a', 'null', '**REDACTED**', '0', '-1']);

// Octets without leading zeros, so firmware versions such as "01.03.00.00" do not match.
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
export const IPV4 = new RegExp(`(?<![\\d.])${OCTET}(?:\\.${OCTET}){3}(?![\\d.])`, 'g');
export const MAC =
  /(?<![0-9A-Fa-f:-])[0-9A-Fa-f]{2}([:-])[0-9A-Fa-f]{2}(?:\1[0-9A-Fa-f]{2}){4}(?![0-9A-Fa-f:-])/g;
/** 12-20 upper-case letters and digits with at least one letter beyond F and one digit (not plain hex). */
export const SERIAL_LIKE = /(?<![0-9A-Za-z])(?=[0-9A-Z]*[G-Z])(?=[0-9A-Z]*\d)[0-9A-Z]{12,20}(?![0-9A-Za-z])/g;
const IPV4_EXACT = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const URL_PATTERN = /\b([a-z][a-z0-9+.-]*):\/\/([^\s"'<>]*)/gi;
const HARMLESS_IPS = new Set(['0.0.0.0', '127.0.0.1', '255.255.255.255']);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A whole-token match, so an access code inside a longer number is not touched. */
function tokenPattern(value: string): RegExp {
  return new RegExp(`(?<![0-9A-Za-z])${escapeRegExp(value)}(?![0-9A-Za-z])`, 'g');
}

function isZeroish(s: string): boolean {
  return EMPTY_VALUES.has(s) || /^0+$/.test(s);
}

export class Scrubber {
  private readonly maps = new Map<string, Map<string, string>>();
  private readonly secrets: Secrets;
  private readonly keepNames: boolean;

  constructor(secrets: Secrets, options: { keepNames?: boolean } = {}) {
    this.secrets = secrets;
    this.keepNames = options.keepNames === true;
  }

  /** Same value + kind -> same placeholder, e.g. "SN-1". */
  placeholder(kind: string, value: string): string {
    let map = this.maps.get(kind);
    if (!map) {
      map = new Map();
      this.maps.set(kind, map);
    }
    let p = map.get(value);
    if (p === undefined) {
      p = `${kind}-${map.size + 1}`;
      map.set(value, p);
    }
    return p;
  }

  private intIp(value: number): number {
    if (value === 0) return 0;
    // Placeholders 1, 2, 3 ... are not real addresses and keep the field an integer.
    return Number(this.placeholder('IPINT', String(value)).slice('IPINT-'.length));
  }

  private replaceSecrets(s: string): string {
    let out = s;
    const { serial, accessCode, host } = this.secrets;
    if (serial) out = out.replace(tokenPattern(serial), 'PRINTER-SERIAL');
    if (accessCode) out = out.replace(tokenPattern(accessCode), 'ACCESS-CODE');
    // An IP host is left to the IPv4 pattern, so it gets the same IP-n placeholder everywhere.
    if (host && !IPV4_EXACT.test(host)) {
      out = out.replace(tokenPattern(host), 'PRINTER-HOST');
    }
    return out;
  }

  private scrubIps(s: string): string {
    return s.replace(IPV4, (ip) =>
      HARMLESS_IPS.has(ip) || ip.startsWith('255.') ? ip : this.placeholder('IP', ip),
    );
  }

  private scrubUrl(scheme: string, rest: string): string {
    // ftp:///<file> (empty host): only the file name can be personal.
    if (rest.startsWith('/')) return `${scheme}://${this.scrubPath(rest)}`;
    const slash = rest.indexOf('/');
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? '' : rest.slice(slash);
    if (authority.includes('@') || path.includes('?') || path.includes('#')) {
      return `${scheme}://${this.placeholder('URL', `${scheme}://${rest}`)}`;
    }
    const portAt = authority.lastIndexOf(':');
    const hostPart = portAt === -1 ? authority : authority.slice(0, portAt);
    const port = portAt === -1 ? '' : authority.slice(portAt);
    const newHost = IPV4_EXACT.test(hostPart)
      ? this.scrubIps(hostPart)
      : hostPart === 'PRINTER-HOST'
        ? hostPart
        : this.placeholder('HOST', hostPart);
    return `${scheme}://${newHost}${port}${this.scrubPath(path)}`;
  }

  /** Replaces the file name in a path, keeping Metadata/plate_N.gcode and the extension. */
  scrubPath(path: string): string {
    if (this.keepNames) return path;
    const parts = path.split('/');
    const last = parts.pop() ?? '';
    if (last === '' || /^plate_\d+\.gcode(\.md5)?$/.test(last) || !/[A-Za-z]/.test(last)) return path;
    const ext = /(\.gcode\.3mf|\.3mf|\.gcode|\.mp4|\.avi|\.jpg|\.png)$/i.exec(last)?.[1] ?? '';
    const stem = ext ? last.slice(0, -ext.length) : last;
    return [...parts, `${this.placeholder('FILE', stem)}${ext}`].join('/');
  }

  scrubString(s: string): string {
    let out = this.replaceSecrets(s);
    out = out.replace(URL_PATTERN, (_m, scheme: string, rest: string) => this.scrubUrl(scheme, rest));
    out = this.scrubIps(out);
    out = out.replace(MAC, (mac) => this.placeholder('MAC', mac.toUpperCase().replace(/-/g, ':')));
    out = out.replace(SERIAL_LIKE, (token) =>
      token === 'PRINTER-SERIAL' ? token : this.placeholder('SN', token),
    );
    return out;
  }

  private byKey(key: string, value: Json): Json | undefined {
    const k = key.toLowerCase();
    if (INT_IP_KEYS.has(k) && typeof value === 'number') return this.intIp(value);
    if (typeof value === 'number' && CLOUD_ID_KEYS.has(k) && value > 0) {
      return Number(this.placeholder('IDNUM', String(value)).slice('IDNUM-'.length));
    }
    if (typeof value !== 'string') return undefined;
    if (SECRET_KEYS.has(k)) return value === '' ? value : this.placeholder('SECRET', value);
    if (isZeroish(value)) return value;
    if (SERIAL_KEYS.has(k)) {
      return this.secrets.serial && value === this.secrets.serial
        ? 'PRINTER-SERIAL'
        : this.placeholder('SN', value);
    }
    if (WIFI_KEYS.has(k)) return this.placeholder('WIFI', value);
    if (USER_KEYS.has(k)) return this.placeholder('USER', value);
    if (TAG_KEYS.has(k)) return this.placeholder('TAG', value);
    if (CLOUD_ID_KEYS.has(k)) return this.placeholder('ID', value);
    if (NAME_KEYS.has(k)) return this.keepNames ? undefined : this.placeholder('FILE', value);
    if (FILE_KEYS.has(k)) return this.scrubString(this.scrubPath(value));
    return undefined;
  }

  scrubValue(value: Json, key?: string): Json {
    if (key !== undefined) {
      const replaced = this.byKey(key, value);
      if (replaced !== undefined) return replaced;
    }
    if (typeof value === 'string') return this.scrubString(value);
    if (Array.isArray(value)) return value.map((v) => this.scrubValue(v, key));
    if (isObject(value)) {
      const out: JsonObject = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.scrubValue(v, k);
      return out;
    }
    return value;
  }

  /** Scrubs one recording line { t, topic, payload }. The time stays. */
  scrubLine(line: RecordLineLike): RecordLineLike {
    const out: RecordLineLike = {};
    for (const [k, v] of Object.entries(line)) {
      if (v === undefined) continue;
      out[k] = k === 't' ? v : this.scrubValue(v, k === 'payload' || k === 'topic' ? undefined : k);
    }
    return out;
  }

  /** Scrubs an NDJSON text; lines that are not JSON are scrubbed as plain text. */
  scrubNdjson(text: string): string {
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try {
          return JSON.stringify(this.scrubLine(JSON.parse(line) as RecordLineLike));
        } catch {
          return this.scrubString(line);
        }
      })
      .join('\n')
      .concat('\n');
  }
}

export interface Finding {
  line: number;
  kind: 'env value' | 'IPv4 address' | 'MAC address' | 'integer IP' | 'serial-like';
  severity: 'error' | 'warning';
  text: string;
}

function walk(value: Json, visit: (key: string | undefined, v: Json) => void, key?: string): void {
  visit(key, value);
  if (Array.isArray(value)) value.forEach((v) => walk(v, visit, key));
  else if (isObject(value)) for (const [k, v] of Object.entries(value)) walk(v, visit, k);
}

/** Looks for what must not be in a fixture. Errors make --check fail, warnings are for a human look. */
export function checkText(text: string, secrets: Secrets): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((content, i) => {
    const line = i + 1;
    for (const [name, value] of Object.entries(secrets)) {
      if (value && tokenPattern(value).test(content)) {
        findings.push({ line, kind: 'env value', severity: 'error', text: `value of ${name} from .env` });
      }
    }
    for (const m of content.matchAll(IPV4)) {
      if (!HARMLESS_IPS.has(m[0]) && !m[0].startsWith('255.')) {
        findings.push({ line, kind: 'IPv4 address', severity: 'error', text: m[0] });
      }
    }
    for (const m of content.matchAll(MAC))
      findings.push({ line, kind: 'MAC address', severity: 'error', text: m[0] });
    for (const m of content.matchAll(SERIAL_LIKE)) {
      findings.push({ line, kind: 'serial-like', severity: 'warning', text: m[0] });
    }
    if (content.trim() === '') return;
    try {
      walk(JSON.parse(content) as Json, (key, v) => {
        if (key && INT_IP_KEYS.has(key.toLowerCase()) && typeof v === 'number' && v > 255) {
          findings.push({ line, kind: 'integer IP', severity: 'error', text: `${key}=${v}` });
        }
      });
    } catch {
      // not JSON: the text checks above are enough
    }
  });
  return findings;
}
