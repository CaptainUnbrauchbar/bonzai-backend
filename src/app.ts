import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Config } from './config.ts';
import { API_KEY_HEADER, API_KEY_SCHEME, authenticate, SECURITY_SCHEME } from './lib/auth.ts';
import { AppError } from './lib/errors.ts';
import { requestMessages } from './lib/language.ts';
import type { Logger } from './lib/log.ts';
import { createRouter } from './lib/openapi.ts';
import { originRules } from './lib/origin.ts';
import { requestLog } from './lib/requestLog.ts';
import { createTicketStore, type TicketStore } from './lib/tickets.ts';
import { cameraRoutes } from './routes/camera.ts';
import { deviceRoutes } from './routes/device.ts';
import { healthRoutes } from './routes/health.ts';
import { historyRoutes } from './routes/history.ts';
import { jobRoutes } from './routes/jobs.ts';
import { nfcRoutes } from './routes/nfc.ts';
import { outboxRoutes } from './routes/outbox.ts';
import { panelRoutes } from './routes/panel.ts';
import { plateRoutes } from './routes/plate.ts';
import { plugRoutes } from './routes/plug.ts';
import { printerRoutes } from './routes/printer.ts';
import { printerControlRoutes } from './routes/printer-control.ts';
import { slicerRoutes } from './routes/slicer.ts';
import { slotRoutes } from './routes/slots.ts';
import { spoolLoadRoutes } from './routes/spool-load.ts';
import { spoolRoutes } from './routes/spools.ts';
import type { MockNfcControls } from './adapters/nfc/mock.ts';
import type { MockSlotControls } from './adapters/printer/control-mock.ts';
import type { CameraRelay } from './services/camera/relay.ts';
import type { PrintHistory } from './services/history/service.ts';
import type { NfcService } from './services/nfc/service.ts';
import type { Outbox } from './services/outbox/service.ts';
import type { PlugService } from './services/plug/types.ts';
import { createReadOnlyPrinterControl, type PrinterControlService } from './services/printer/control.ts';
import type { PrinterLive } from './services/printer/live.ts';
import type { PrinterService } from './services/printer/snapshot.ts';
import type { JobFileStore } from './services/queue/files.ts';
import type { QueueRunner } from './services/queue/runner.ts';
import type { QueueService } from './services/queue/service.ts';
import { createHmsCatalogue, type HmsCatalogue } from './services/hms/catalogue.ts';
import type { SlotService } from './services/slots/service.ts';
import type { SpoolLoadService } from './services/spool-load/service.ts';
import { offSpoolService, type SpoolService } from './services/spools/service.ts';
import type { ErrorCode, ErrorResponse } from './shared/schemas.ts';
import { VERSION } from './version.ts';

function errorJson(code: ErrorCode, message: string): ErrorResponse {
  return { error: { code, message } };
}

const HTTP_ERROR_CODES: Partial<Record<number, ErrorCode>> = {
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
};

/** What the app needs besides its configuration. Grows with the services. */
export type AppDeps = {
  log: Logger;
  printer: PrinterService;
  /** The live feed of the printer snapshot behind the WebSocket; `src/index.ts` closes it at the stop. */
  live: PrinterLive;
  /** Printer commands (pause, resume, stop, speed, light, start, the extended control); read-only unless given. */
  control?: PrinterControlService;
  /** The machine queue and plate state (AP-22). */
  queue: QueueService;
  /**
   * The queue runner (AP-24): a cancel of a printing job and the printer's stop go through it, so that the printer
   * stops and the job ends CANCELLED. Without one (tests, the read-only replay) the queue only notes a cancel.
   */
  runner?: Pick<QueueRunner, 'cancel' | 'stopPrinter'> | null;
  /** Local storage for uploaded `.gcode.3mf` files and thumbnails. */
  jobFiles: JobFileStore;
  /** Tickets for WebSockets, in memory; a fresh store unless given (tests pass one with a clock). */
  tickets?: TicketStore;
  /** The camera relay; `null` or not given: the bridge offers no camera. `src/index.ts` closes it at the stop. */
  camera?: CameraRelay | null;
  /** The NFC service (AP-30); `null` or not given: NFC is off. `src/index.ts` closes it at the stop. */
  nfc?: NfcService | null;
  /** The mock reader's controls, with mock hardware only: they add the routes under `/api/nfc/mock`. */
  nfcMock?: MockNfcControls | null;
  /** The app access and the spool copy; off unless given. `src/index.ts` closes it at the stop. */
  spools?: SpoolService;
  /** The spools in the slots (AP-33); `null` or not given: the slot routes answer 503. */
  slots?: SlotService | null;
  /** The simulated AMS's controls, with the simulated printer only: they add the routes under `/api/slots/mock`. */
  slotMock?: MockSlotControls | null;
  /** The load window after an NFC scan (AP-33, step 2); `null` or not given: none. `src/index.ts` closes it. */
  spoolLoad?: SpoolLoadService | null;
  /** The print records (AP-27); `null` or not given: `GET /api/history` answers 503. */
  history?: PrintHistory | null;
  /** The outbox to the app (AP-27); `null` or not given: `GET /api/outbox` answers 503. */
  outbox?: Outbox | null;
  /** The printer's smart plug (AP-44); `null` or not given: no plug. `src/index.ts` closes it at the stop. */
  plug?: PlugService | null;
  /** The texts of the printer's codes read at the start (AP-43), for `GET /api/health`; none unless given. */
  hms?: HmsCatalogue;
};

/** Builds the HTTP app without starting a server, so tests can call it directly. */
export function createApp(
  config: Config,
  {
    log,
    printer,
    live,
    queue,
    jobFiles,
    control = createReadOnlyPrinterControl(log),
    tickets = createTicketStore(),
    camera = null,
    runner = null,
    nfc = null,
    nfcMock = null,
    spools = offSpoolService(config.appSyncMinutes, config.appMissing),
    slots = null,
    slotMock = null,
    spoolLoad = null,
    history = null,
    outbox = null,
    plug = null,
    hms = createHmsCatalogue(),
  }: AppDeps,
) {
  const app = createRouter();
  const messages = (c: Context) => requestMessages(c, config.defaultLanguage);

  // Register before all routes: Hono runs middleware in the order of registration. The preflight of a browser
  // carries no token, so the CORS answer comes first.
  app.use(requestLog(log));
  const origin = originRules(config);
  app.use('/api/*', origin.cors);
  app.use('/api/*', origin.guard);
  app.use('/api/*', authenticate(config.tokens, tickets));

  app.route('/', healthRoutes(config, hms));
  app.route(
    '/',
    printerRoutes({
      printer,
      live,
      control,
      tickets,
      log,
      stop: runner ? () => runner.stopPrinter() : undefined,
      defaultLanguage: config.defaultLanguage,
    }),
  );
  app.route('/', printerControlRoutes({ control }));
  app.route('/', plateRoutes({ queue, control }));
  app.route(
    '/',
    jobRoutes({
      queue,
      files: jobFiles,
      printer,
      defaultLanguage: config.defaultLanguage,
      hms,
      cancel: runner ? (id) => runner.cancel(id) : undefined,
    }),
  );
  app.route(
    '/',
    slicerRoutes({ queue, files: jobFiles, printer, log, defaultLanguage: config.defaultLanguage }),
  );
  app.route('/', cameraRoutes({ camera, tickets, log }));
  app.route('/', nfcRoutes({ nfc, mock: nfcMock }));
  app.route('/', spoolRoutes({ spools, outbox, defaultLanguage: config.defaultLanguage }));
  app.route('/', slotRoutes({ slots, mock: slotMock }));
  app.route('/', spoolLoadRoutes({ spoolLoad }));
  app.route('/', historyRoutes({ history }));
  app.route('/', outboxRoutes({ outbox, defaultLanguage: config.defaultLanguage }));
  app.route('/', plugRoutes({ plug }));
  // The pages outside /api and without a token; their requests to /api carry one (OrcaSlicer or the kiosk proxy).
  app.route('/', deviceRoutes());
  app.route('/', panelRoutes());

  app.openAPIRegistry.registerComponent('securitySchemes', SECURITY_SCHEME, {
    type: 'http',
    scheme: 'bearer',
    description:
      'One of three tokens from the configuration of the bridge: admin, panel or slicer. `x-roles` of an ' +
      'operation names the kinds it accepts.',
  });
  app.openAPIRegistry.registerComponent('securitySchemes', API_KEY_SCHEME, {
    type: 'apiKey',
    in: 'header',
    name: API_KEY_HEADER,
    description:
      'The same tokens in `X-API-Key`, as OctoPrint-style clients such as OrcaSlicer send them. With both ' +
      'headers, both must carry the same token (401 otherwise).',
  });

  // The contract with the app. Generated from the zod schemas of the routes, in English.
  app.doc31('/api/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: 'bruno-bridge API',
      version: VERSION,
      description:
        'Bridge to a Bambu Lab printer in the home network. Every request needs `Authorization: Bearer <token>` ' +
        'or `X-API-Key: <token>` (with both, the same token in both); a token is of the kind admin, panel or slicer, and `x-roles` of an operation names the kinds it accepts ' +
        '(401 without a valid token, 403 for the wrong kind); a WebSocket handshake from a browser carries a ' +
        'ticket instead (`POST /api/printer/live/ticket`, `POST /api/camera/live/ticket`). JSON in snake_case, timestamps as ISO 8601 in UTC. ' +
        'Errors as `{ "error": { "code", "message", "details"? } }`, the message in the language of ' +
        '`Accept-Language` (English or German), otherwise in the default language of the instance.',
    },
  });

  app.notFound((c) =>
    c.json(errorJson('not_found', messages(c).errors.unknownPath(c.req.method, c.req.path)), 404),
  );

  // Every error leaves in the same shape and in the language of the request.
  app.onError((err, c) => {
    const m = messages(c);
    if (err instanceof AppError) {
      if (err.status === 401) c.header('WWW-Authenticate', 'Bearer');
      return c.json(err.toBody(m), err.status);
    }
    if (err instanceof HTTPException) {
      // Errors from Hono itself, for example a body that is not JSON.
      const status = err.status as ContentfulStatusCode;
      if (status === 400) return c.json(errorJson('validation_error', m.errors.invalidJson), 400);
      if (status === 415) return c.json(errorJson('validation_error', m.errors.unsupportedContentType), 415);
      const code = HTTP_ERROR_CODES[status] ?? 'internal';
      return c.json(errorJson(code, err.message || m.errors.requestFailed), status);
    }
    // The cause goes to the log, never to the caller.
    log.error('Unexpected error', { method: c.req.method, path: c.req.path, err });
    return c.json(errorJson('internal', m.errors.internal), 500);
  });

  return app;
}
