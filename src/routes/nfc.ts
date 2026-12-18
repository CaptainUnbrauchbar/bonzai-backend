// The NFC reader at the printer (AP-30, AP-31): its state, and writing OpenSpool data onto a tag. For the app (admin)
// and the touch panel; not for the slicer. The same state comes over the live WebSocket (`nfc` messages,
// src/services/printer/live.ts). With mock hardware three more routes, admin only, plug the mock reader in or pull
// it and put a tag on it or take it off – for development and tests without the reader.

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { unavailable, validationError } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import {
  damagedTagBytes,
  emulatedMifareClassic,
  emulatedNtag,
  uriTagBytes,
  type EmulatedTag,
} from '../adapters/nfc/emulated-tag.ts';
import type { MockNfcControls } from '../adapters/nfc/mock.ts';
import { fromHex, openSpoolTagBytes } from '../services/nfc/ndef.ts';
import { offNfcState, type NfcService } from '../services/nfc/service.ts';
import {
  NfcCancelResultSchema,
  NfcMockReaderRequestSchema,
  NfcMockTagRequestSchema,
  NfcStateSchema,
  NfcWriteRequestSchema,
  NfcWriteResultSchema,
  normalizeOpenSpoolRecord,
  type NfcMockTagRequest,
} from '../shared/nfc.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';

/** The kinds of token that see the reader and may write tags; the live feed sends them the NFC messages too. */
export const NFC_ROLES = ['admin', 'panel'] as const;

export type NfcRouteDeps = {
  /** `null`: NFC is off in the configuration. */
  nfc: NfcService | null;
  /** The mock reader's controls (`MOCK_HARDWARE=true`); without them the mock routes do not exist. */
  mock?: MockNfcControls | null;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

/** The emulated tag a mock request describes. */
function mockTag(request: NfcMockTagRequest): EmulatedTag {
  const uid = request.uid === undefined ? undefined : fromHex(request.uid);
  if (request.chip === 'mifare_classic_1k') return emulatedMifareClassic({ uid });
  const content = request.content ?? 'blank';
  return emulatedNtag({
    model: request.chip ?? 'ntag215',
    uid,
    content: request.openspool
      ? openSpoolTagBytes(normalizeOpenSpoolRecord(request.openspool))
      : content === 'other'
        ? uriTagBytes()
        : content === 'damaged'
          ? damagedTagBytes()
          : undefined,
    unformatted: request.openspool === undefined && content === 'unformatted',
    locked: request.locked,
    readOnly: request.read_only,
  });
}

export function nfcRoutes({ nfc, mock = null }: NfcRouteDeps) {
  const app = createRouter();
  const service = () => {
    if (!nfc) throw unavailable((m) => m.nfc.off);
    return nfc;
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/nfc',
      ...allow(...NFC_ROLES),
      tags: ['NFC'],
      summary: 'NFC reader, tag and write request',
      description:
        'Whether the contactless reader is there, the tag on it (UID, kind, chip, whether the bridge would write ' +
        'it, OpenSpool data) and the current or last write request. The live WebSocket ' +
        '(`GET /api/printer/live`) sends the same state with every NFC event as an `nfc` message.',
      responses: { 200: jsonContent(NfcStateSchema, 'The NFC state') },
    }),
    (c) => c.json(nfc ? nfc.state() : offNfcState(), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/nfc/write',
      ...allow(...NFC_ROLES),
      tags: ['NFC'],
      summary: 'Write OpenSpool data onto a tag',
      description:
        'Writes the record onto the tag on the reader or, without one, onto the next tag placed within ' +
        '`timeout_seconds`, and answers once it is written and read back – or why not. With `expected_uid` only ' +
        'that tag is written. One request at a time; `DELETE /api/nfc/write` cancels one that waits. The bridge ' +
        'never locks a tag and never writes onto a locked, read-only or foreign one (an original Bambu spool). ' +
        'Errors carry the reason in `details[0].path` as `nfc.<reason>`: 409 for `nfc.foreign`, `nfc.locked`, ' +
        '`nfc.read_only`, `nfc.not_formatted`, `nfc.unsupported`, `nfc.too_small`, `nfc.uid_mismatch`, ' +
        '`nfc.cancelled`; 503 for ' +
        '`nfc.unreadable`, `nfc.tag_removed`, `nfc.verify_failed`, `nfc.io_error`, `nfc.stopping`; 504 ' +
        '`nfc.timed_out`. Without a reader 503, with another request under way 409, both without details.',
      request: { body: jsonBody(NfcWriteRequestSchema) },
      responses: {
        200: jsonContent(NfcWriteResultSchema, 'Written and read back'),
        400: errorResponses[400],
        409: {
          description: 'The tag must not be written, or another request is under way',
          content: errorContent,
        },
        503: {
          description: 'No reader, or reading or writing failed (`unavailable`)',
          content: errorContent,
        },
        504: { description: 'No tag placed in time (`timeout`)', content: errorContent },
      },
    }),
    async (c) => c.json(await service().write(c.req.valid('json')), 200),
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/nfc/write',
      ...allow(...NFC_ROLES),
      tags: ['NFC'],
      summary: 'Cancel the write request',
      description:
        'Cancels a write request that waits for a tag; its `POST` answers 409 `nfc.cancelled`. Without one, ' +
        '`cancelled` is `false`. A tag being written right now is not interrupted (409).',
      responses: {
        200: jsonContent(NfcCancelResultSchema, 'Whether a request was cancelled'),
        409: errorResponses[409],
      },
    }),
    (c) => c.json(nfc ? nfc.cancelWrite() : { cancelled: false }, 200),
  );

  if (!mock || !nfc) return app;

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/nfc/mock/tag',
      ...allow('admin'),
      tags: ['NFC'],
      summary: 'Mock reader: put a tag on it',
      description:
        'Only with mock hardware. Puts an emulated tag on the mock reader, taking off the one there, and answers ' +
        'once the bridge has read it.',
      request: { body: jsonBody(NfcMockTagRequestSchema) },
      responses: { 200: jsonContent(NfcStateSchema, 'The NFC state'), 400: errorResponses[400] },
    }),
    async (c) => {
      let tag: EmulatedTag;
      try {
        tag = mockTag(c.req.valid('json'));
      } catch {
        throw validationError((m) => m.nfc.mockTagInvalid);
      }
      mock.placeTag(tag);
      await nfc.idle();
      return c.json(nfc.state(), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/nfc/mock/tag',
      ...allow('admin'),
      tags: ['NFC'],
      summary: 'Mock reader: take the tag off',
      description: 'Only with mock hardware.',
      responses: { 200: jsonContent(NfcStateSchema, 'The NFC state') },
    }),
    async (c) => {
      mock.removeTag();
      await nfc.idle();
      return c.json(nfc.state(), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/nfc/mock/reader',
      ...allow('admin'),
      tags: ['NFC'],
      summary: 'Mock reader: plug it in or pull it',
      description: 'Only with mock hardware. A tag on it comes back with the reader.',
      request: { body: jsonBody(NfcMockReaderRequestSchema) },
      responses: { 200: jsonContent(NfcStateSchema, 'The NFC state'), 400: errorResponses[400] },
    }),
    async (c) => {
      if (c.req.valid('json').connected) mock.connectReader();
      else mock.disconnectReader();
      await nfc.idle();
      return c.json(nfc.state(), 200);
    },
  );

  return app;
}
