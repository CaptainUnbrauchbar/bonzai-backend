import { describe, expect, it } from 'vitest';
import { createLogger, type LogLevel } from '../src/lib/log.ts';
import { as, capturingLogger, testApp } from './helpers.ts';

function collect(level: LogLevel = 'debug') {
  const lines: string[] = [];
  const log = createLogger({
    level,
    write: (line) => lines.push(line),
    now: () => new Date('2026-12-14T19:03:00.250Z'),
  });
  return { log, lines, parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe('createLogger', () => {
  it('writes one JSON object per line with time, level and message', () => {
    const { log, lines, parsed } = collect();

    log.info('Listening', { port: 8787 });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(parsed()[0]).toEqual({
      time: '2026-12-14T19:03:00.250Z',
      level: 'info',
      msg: 'Listening',
      port: 8787,
    });
  });

  it.each([
    ['debug', ['debug', 'info', 'warn', 'error']],
    ['info', ['info', 'warn', 'error']],
    ['warn', ['warn', 'error']],
    ['error', ['error']],
  ] as const)('at level %s writes %j', (level, expected) => {
    const { log, parsed } = collect(level);

    log.debug('a');
    log.info('b');
    log.warn('c');
    log.error('d');

    expect(parsed().map((line) => line.level)).toEqual(expected);
  });

  it('writes an error with its name, message, stack and cause', () => {
    const { log, parsed } = collect();

    log.error('Failed', { err: new TypeError('bad state', { cause: new Error('timeout') }) });

    expect(parsed()[0]?.err).toMatchObject({
      name: 'TypeError',
      message: 'bad state',
      stack: expect.stringContaining('TypeError: bad state'),
      cause: { name: 'Error', message: 'timeout' },
    });
  });

  it('replaces the value of every field whose name looks like a secret', () => {
    const { log, lines } = collect();

    log.info('Config', {
      token: 'tok-1',
      ADMIN_TOKEN: 'tok-2',
      accessCode: 'code-3',
      access_code: 'code-4',
      headers: { Authorization: 'Bearer tok-5', accept: 'application/json' },
      printer: { password: 'pw-6', host: 'printer.example' },
    });

    for (const secret of ['tok-1', 'tok-2', 'code-3', 'code-4', 'tok-5', 'pw-6']) {
      expect(lines[0]).not.toContain(secret);
    }
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      token: '[redacted]',
      headers: { Authorization: '[redacted]', accept: 'application/json' },
      printer: { password: '[redacted]', host: 'printer.example' },
    });
  });

  it('does not let a field replace time, level or message', () => {
    const { log, parsed } = collect();

    log.warn('Real', { msg: 'fake', level: 'debug', time: 'never' });

    expect(parsed()[0]).toEqual({ time: '2026-12-14T19:03:00.250Z', level: 'warn', msg: 'Real' });
  });

  it('copes with big integers, arrays and deep or circular values', () => {
    const { log, parsed } = collect();
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;

    log.info('Values', { id: 12n, list: [1, { token: 'x' }], circular });

    expect(parsed()[0]).toMatchObject({ id: '12', list: [1, { token: '[redacted]' }] });
    expect(JSON.stringify(parsed()[0])).toContain('[nested]');
  });
});

describe('request log', () => {
  it('writes one line per request with method, path, status, duration and the kind of token', async () => {
    const { log, lines } = capturingLogger();

    await testApp({}, log).request('/api/openapi.json?probe=1', { headers: as('panel') });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'info',
      msg: 'request',
      method: 'GET',
      path: '/api/openapi.json',
      status: 200,
      role: 'panel',
    });
    expect(lines[0]?.ms).toEqual(expect.any(Number));
  });

  it('never writes the token or the query string', async () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'debug', write: (line) => lines.push(line) });

    await testApp({}, log).request('/api/does-not-exist?ticket=secret-ticket', { headers: as() });
    await testApp({}, log).request('/api/health', { headers: { Authorization: 'Bearer wrong-token-value' } });

    const all = lines.join('\n');
    expect(lines).toHaveLength(2);
    expect(all).not.toContain('secret-ticket');
    expect(all).not.toContain('wrong-token-value');
    expect(all).not.toContain(as().Authorization?.replace('Bearer ', ''));
  });

  it('logs a refused request without a kind of token', async () => {
    const { log, lines } = capturingLogger();

    await testApp({}, log).request('/api/health');

    expect(lines[0]).toMatchObject({ level: 'info', status: 401, role: null });
  });

  it('logs the health check at debug only, so that it does not fill the journal', async () => {
    const quiet = capturingLogger('info');
    const verbose = capturingLogger('debug');

    await testApp({}, quiet.log).request('/api/health', { headers: as() });
    await testApp({}, verbose.log).request('/api/health', { headers: as() });

    expect(quiet.lines).toEqual([]);
    expect(verbose.lines[0]).toMatchObject({ level: 'debug', path: '/api/health', status: 200 });
  });

  it('logs a request that ends in an unexpected error at error level', async () => {
    const { log, lines } = capturingLogger();
    const app = testApp({}, log);
    app.get('/api/test/boom', () => {
      throw new Error('boom');
    });

    await app.request('/api/test/boom', { headers: as() });

    expect(lines.map((line) => [line.level, line.msg])).toEqual([
      ['error', 'Unexpected error'],
      ['error', 'request'],
    ]);
    expect(lines[1]).toMatchObject({ status: 500, path: '/api/test/boom' });
  });
});
