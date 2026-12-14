import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { AppError, conflict, notFound, validationError } from '../src/lib/errors.ts';
import { API_MESSAGES } from '../src/shared/i18n/api/index.ts';
import { ErrorResponseSchema, type ErrorResponse } from '../src/shared/schemas.ts';
import { as, testConfig } from './helpers.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const messageOf = async (res: Response) => ((await res.json()) as ErrorResponse).error.message;

describe('AppError', () => {
  it('builds its body in the language asked for and keeps an English message for logs', () => {
    const error = notFound((m) => m.errors.unknownPath('GET', '/api/x'));

    expect(error.status).toBe(404);
    expect(error.message).toBe('There is no GET /api/x.');
    expect(error.toBody(API_MESSAGES.en)).toEqual({
      error: { code: 'not_found', message: 'There is no GET /api/x.' },
    });
    expect(error.toBody(API_MESSAGES.de)).toEqual({
      error: { code: 'not_found', message: 'GET /api/x gibt es nicht.' },
    });
  });

  it('translates the details of a validation error too', () => {
    const error = validationError(
      (m) => m.errors.invalidInput('plate'),
      [{ path: 'plate', message: (m) => m.errors.requestFailed }],
    );

    expect(error.toBody(API_MESSAGES.de)).toEqual({
      error: {
        code: 'validation_error',
        message: 'Ungültige Eingabe: plate',
        details: [{ path: 'plate', message: 'Die Anfrage ist fehlgeschlagen.' }],
      },
    });
  });
});

describe('error responses', () => {
  it('answers an unknown path with 404 in the uniform shape', async () => {
    const res = await createApp(testConfig()).request('/api/does-not-exist', { headers: as() });
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(ErrorResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({ error: { code: 'not_found', message: 'There is no GET /api/does-not-exist.' } });
  });

  it('answers in the language of Accept-Language', async () => {
    const res = await createApp(testConfig()).request('/api/does-not-exist', {
      headers: as('admin', { 'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8' }),
    });

    expect(await res.json()).toEqual({
      error: { code: 'not_found', message: 'GET /api/does-not-exist gibt es nicht.' },
    });
  });

  it('falls back to the default language of the instance', async () => {
    const app = createApp(testConfig({ defaultLanguage: 'de' }));

    const withoutHeader = await app.request('/api/does-not-exist', { headers: as() });
    const unsupported = await app.request('/api/does-not-exist', {
      headers: as('admin', { 'Accept-Language': 'fr' }),
    });

    expect(await messageOf(withoutHeader)).toBe('GET /api/does-not-exist gibt es nicht.');
    expect(await messageOf(unsupported)).toBe('GET /api/does-not-exist gibt es nicht.');
  });

  it('turns an AppError from a handler into its status and body', async () => {
    const app = createApp(testConfig());
    app.get('/api/test/conflict', () => {
      throw conflict((m) => m.errors.requestFailed);
    });

    const res = await app.request('/api/test/conflict', {
      headers: as('admin', { 'Accept-Language': 'de' }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: 'conflict', message: 'Die Anfrage ist fehlgeschlagen.' },
    });
  });

  it('hides the cause of an unexpected error from the caller and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp(testConfig());
    const cause = new Error('access code 12345678 rejected');
    app.get('/api/test/boom', () => {
      throw cause;
    });

    const res = await app.request('/api/test/boom', { headers: as() });
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(JSON.parse(text)).toEqual({
      error: { code: 'internal', message: 'Something went wrong in the bridge. Its log has the details.' },
    });
    expect(text).not.toContain('12345678');
    expect(logged).toHaveBeenCalledWith('Unexpected error', cause);
  });

  it('is an Error with a name of its own', () => {
    expect(conflict((m) => m.errors.requestFailed)).toBeInstanceOf(AppError);
    expect(conflict((m) => m.errors.requestFailed).name).toBe('AppError');
  });
});
