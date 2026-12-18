// The plug's spike as a whole (spikes/plug/spike.ts) against the fake BlueZ: what it prints, what it refuses, that
// it switches only after the typed word, and that the PIN and the plug's address never appear in its output.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CliError } from '../../spikes/lib/cli.ts';
import {
  type SpikeIo,
  type SpikeOptions,
  checkSwitchRequest,
  confirmationWord,
  maskAddress,
  parseAddress,
  parseOptions,
  redact,
  runSpike,
} from '../../spikes/plug/spike.ts';
import { CMD } from '../../spikes/plug/protocol.ts';
import {
  FakeBluez,
  HISTORY_SUMS,
  OTHER_ADDRESS,
  PLUG_ADDRESS,
  PLUG_PATH,
  type FakeOptions,
} from './fake-bluez.ts';

const PIN = '8251';

class FakeIo implements SpikeIo {
  readonly lines: string[] = [];
  readonly questions: string[] = [];
  readonly answers: string[];
  readonly secret: string;
  interactive: boolean;
  cleanup: (() => Promise<void>) | undefined;
  cleanupWasSet = false;
  constructor(answers: string[] = [], secret = PIN, interactive = true) {
    this.answers = [...answers];
    this.secret = secret;
    this.interactive = interactive;
  }
  print(line: string): void {
    this.lines.push(line);
  }
  async ask(question: string): Promise<string> {
    this.questions.push(question);
    return this.answers.shift() ?? '';
  }
  async askSecret(question: string): Promise<string> {
    this.questions.push(question);
    return this.secret;
  }
  setCleanup = (fn: (() => Promise<void>) | undefined): void => {
    if (fn !== undefined) this.cleanupWasSet = true;
    this.cleanup = fn;
  };
  get text(): string {
    return this.lines.join('\n');
  }
}

const defaults: SpikeOptions = {
  seconds: 2,
  scanOnly: false,
  switchTo: undefined,
  printerIdleAndCold: false,
  adapter: 'hci0',
  help: false,
};

async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 4000 && !done; i++) await vi.advanceTimersByTimeAsync(50);
  return promise;
}

function run(
  fakeOptions: Partial<FakeOptions>,
  options: Partial<SpikeOptions> = {},
  io = new FakeIo(),
  inputs: { address?: string; pin?: string } = { pin: PIN },
) {
  const fake = new FakeBluez({ pin: PIN, ...fakeOptions });
  const result = settle(
    runSpike(fake, { ...defaults, ...options }, { address: inputs.address, pin: inputs.pin }, io),
  );
  return { fake, io, result };
}

function expectNoSecrets(io: FakeIo): void {
  const all = [...io.lines, ...io.questions].join('\n');
  expect(all).not.toContain(PIN);
  for (const address of [PLUG_ADDRESS, OTHER_ADDRESS]) {
    expect(all.toUpperCase()).not.toContain(address);
    expect(all.toUpperCase()).not.toContain(address.replace(/:/g, '_'));
    expect(all.toUpperCase()).not.toContain(address.replace(/:/g, '-'));
  }
}

describe('options and refusals', () => {
  it('reads the flags', () => {
    expect(parseOptions([])).toEqual({ ...defaults, seconds: 10 });
    expect(parseOptions(['--seconds', '30', '--switch', 'off', '--printer-idle-and-cold'])).toMatchObject({
      seconds: 30,
      switchTo: 'off',
      printerIdleAndCold: true,
    });
    expect(parseOptions(['--scan-only']).scanOnly).toBe(true);
  });

  it('refuses unknown or wrong flags', () => {
    expect(() => parseOptions(['--pin', '1234'])).toThrow(CliError);
    expect(() => parseOptions(['--switch', 'toggle'])).toThrow(/"on" or "off"/);
    expect(() => parseOptions(['--seconds', '0'])).toThrow(/1 to 120/);
    expect(() => parseOptions(['--adapter', '/dev/x'])).toThrow(/hci0/);
    expect(() => parseOptions(['--scan-only', '--switch', 'on'])).toThrow(/exclude/);
    expect(() => parseOptions(['extra'])).toThrow(CliError);
  });

  it('refuses to switch off without --printer-idle-and-cold, and any switch without a terminal', () => {
    expect(() => checkSwitchRequest({ ...defaults, switchTo: 'off' }, true)).toThrow(
      /cuts the printer's power/,
    );
    expect(() =>
      checkSwitchRequest({ ...defaults, switchTo: 'off', printerIdleAndCold: true }, true),
    ).not.toThrow();
    expect(() => checkSwitchRequest({ ...defaults, switchTo: 'on' }, false)).toThrow(/needs a terminal/);
    expect(() => checkSwitchRequest(defaults, false)).not.toThrow();
    expect(confirmationWord('off')).toBe('OFF');
  });

  it('checks an address without echoing it, masks and redacts addresses', () => {
    expect(parseAddress(' aa-bb-cc-dd-ee-01 ')).toBe(PLUG_ADDRESS);
    expect(() => parseAddress('12:34:56:78:9A')).toThrow(CliError);
    expect(() => parseAddress('12:34:56:78:9A')).not.toThrow(/12:34/);
    expect(maskAddress(PLUG_ADDRESS)).toBe('…:EE:01');
    expect(maskAddress('nonsense')).toBe('…');
    expect(redact(`Failed ${PLUG_PATH} and ${OTHER_ADDRESS.toLowerCase()} and AA-BB-CC-DD-EE-01`)).toBe(
      'Failed /org/bluez/hci0/dev_<address> and <address> and <address>',
    );
  });
});

describe('the flow against the fake BlueZ', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('scans, connects, signs in, reads once and disconnects', async () => {
    const { fake, io, result } = run({ ignoreFirstCommand: true });
    expect(await result).toBe(0);
    expect(io.text).toContain('Controller hci0: on');
    expect(io.text).toMatch(/heard 2 device\(s\), 1 candidate\(s\) \(the others are not listed\)/);
    expect(io.text).toContain('[1] Voltcraft  address …:EE:01  RSSI -52 dBm  service fff0: yes');
    expect(io.text).toContain('Writes to fff3: without response (flags write-without-response), MTU 23');
    expect(io.text).toContain('vendor VOLCFT, firmware 1.15, hardware 2.0');
    expect(io.text).toContain('Signed in with the PIN (attempt 2');
    expect(io.text).toContain('Power:            24.344 W');
    expect(io.text).toContain('Lifetime counter: 0 Wh (hardware below 3 always reports 0)');
    expect(io.text).toContain(`sum ${HISTORY_SUMS.hourly} Wh`);
    expect(io.text).toContain(`sum ${HISTORY_SUMS.daily} Wh`);
    expect(io.text).toContain(`sum ${HISTORY_SUMS.monthly} Wh`);
    expect(io.lines.at(-1)).toBe('Disconnected.');
    expect(fake.connected).toBe(false);
    expect(fake.discovering).toBe(false);
    expect(fake.written).not.toContain(CMD.switch);
    expect(io.cleanupWasSet).toBe(true);
    expect(io.cleanup).toBeUndefined();
    expectNoSecrets(io);
  });

  it('asks for the PIN without showing it when PLUG_PIN is not set, before the scan', async () => {
    const io = new FakeIo();
    const { result, fake } = run({}, {}, io, {});
    expect(await result).toBe(0);
    expect(io.questions[0]).toMatch(/PIN of the plug \(4 digits, not shown\)/);
    expect(fake.calls.findIndex((c) => c.member === 'StartDiscovery')).toBeGreaterThan(-1);
    expectNoSecrets(io);
  });

  it('reads the lifetime counter of hardware 3', async () => {
    const { io, result } = run({ hardware: 3 });
    expect(await result).toBe(0);
    expect(io.text).toContain('hardware 3.0');
    expect(io.text).toContain('Lifetime counter: 103 Wh');
    expectNoSecrets(io);
  });

  it('says what to check when the plug is not heard', async () => {
    const { io, result, fake } = run({ advertising: false });
    expect(await result).toBe(1);
    expect(io.text).toContain('The plug was not found');
    expect(io.text).toContain('its own app closed');
    expect(fake.members()).not.toContain('Connect');
  });

  it('only lists with --scan-only and asks for no PIN', async () => {
    const io = new FakeIo();
    const { result, fake } = run({}, { scanOnly: true }, io, {});
    expect(await result).toBe(0);
    expect(io.questions).toEqual([]);
    expect(fake.members()).not.toContain('Connect');
  });

  it('looks for PLUG_ADDRESS and shows it masked', async () => {
    const { io, result } = run({}, {}, new FakeIo(), { address: PLUG_ADDRESS.toLowerCase(), pin: PIN });
    expect(await result).toBe(0);
    expect(io.text).toContain('looking for PLUG_ADDRESS …:EE:01');
    expectNoSecrets(io);
  });

  it('lets the person choose between two plugs', async () => {
    const io = new FakeIo(['1']);
    const { result } = run({ secondPlug: true }, {}, io);
    expect(await result).toBe(0);
    expect(io.questions).toContain('Which one (1-2)? ');
    expectNoSecrets(io);
  });

  it('explains a rejected PIN and still disconnects', async () => {
    const { io, result, fake } = run({ pin: '1111' });
    await expect(result).rejects.toThrow(/rejected the PIN/);
    expect(fake.connected).toBe(false);
    expect(io.lines.at(-1)).toBe('Disconnected.');
    expectNoSecrets(io);
  });

  it("points at the plug's app when the plug does not answer", async () => {
    const { result, fake } = run({ silent: true });
    await expect(result).rejects.toThrow(/app connected/);
    expect(fake.connected).toBe(false);
  });

  it('refuses --switch off without --printer-idle-and-cold before any Bluetooth traffic', async () => {
    const { result, fake } = run({}, { switchTo: 'off' });
    await expect(result).rejects.toThrow(/refusing to switch off/);
    expect(fake.calls).toEqual([]);
  });

  it('switches off only after OFF is typed, with the warning first', async () => {
    const io = new FakeIo(['OFF']);
    const { result, fake } = run({}, { switchTo: 'off', printerIdleAndCold: true }, io);
    expect(await result).toBe(0);
    expect(io.text).toContain("WARNING: SWITCHING THE PLUG OFF CUTS THE PRINTER'S POWER AT ONCE");
    expect(io.text).toContain('The plug measures 24.3 W right now');
    expect(io.questions).toContain('Type OFF to switch the plug off, anything else cancels: ');
    expect(fake.written).toContain(CMD.switch);
    expect(fake.relayOn).toBe(false);
    expect(io.text).toContain('Switch command answered: success');
    expect(io.text).toMatch(/Measurement 2 s later:\n {2}State: {12}off/);
    expectNoSecrets(io);
  });

  it('cancels on anything but the exact word', async () => {
    const io = new FakeIo(['off']);
    const { result, fake } = run({}, { switchTo: 'off', printerIdleAndCold: true }, io);
    expect(await result).toBe(0);
    expect(io.text).toContain('Cancelled; nothing switched.');
    expect(fake.written).not.toContain(CMD.switch);
    expect(fake.relayOn).toBe(true);
  });

  it('does not ask when the plug is already in the wanted state', async () => {
    const io = new FakeIo();
    const { result, fake } = run({ relayOn: true }, { switchTo: 'on' }, io);
    expect(await result).toBe(0);
    expect(io.text).toContain('The plug is already on; nothing to switch.');
    expect(io.questions).toEqual([]);
    expect(fake.written).not.toContain(CMD.switch);
  });

  it('switches on after ON is typed', async () => {
    const io = new FakeIo(['ON']);
    const { result, fake } = run({ relayOn: false }, { switchTo: 'on' }, io);
    expect(await result).toBe(0);
    expect(fake.relayOn).toBe(true);
    expect(io.text).toMatch(/Measurement 2 s later:\n {2}State: {12}on/);
  });

  it('stops when the controller is off', async () => {
    const { result, fake } = run({ powered: false });
    await expect(result).rejects.toThrow(/is off: run the Ansible role bluetooth/);
    expect(fake.members()).not.toContain('StartDiscovery');
  });
});
