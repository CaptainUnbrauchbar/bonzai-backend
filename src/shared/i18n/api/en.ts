// API texts in English: the source catalog. `de.ts` must have the same shape (a missing key is a type error).
// Texts for people never stand in the code; add them here first, then in `de.ts`.

export const en = {
  errors: {
    unknownPath: (method: string, path: string) => `There is no ${method} ${path}.`,
    invalidInput: (details: string) => `Invalid input: ${details}`,
    invalidJson: 'The request body is not valid JSON.',
    unsupportedContentType: 'The request needs the header Content-Type: application/json.',
    requestFailed: 'The request failed.',
    internal: 'Something went wrong in the bridge. Its log has the details.',
    tokenRequired: 'This request needs a token: Authorization: Bearer <token>.',
    invalidToken: 'The token is not valid.',
    tokenNotAllowed: 'This kind of token may not do that.',
    originNotAllowed: 'Requests from this web page are not accepted.',
    invalidTicket: 'The ticket is not valid: it is unknown, used or expired. Fetch a new one.',
    upgradeRequired: 'This address only opens a WebSocket.',
    liveUnavailable: 'The bridge takes no further live connections right now. Try again later.',
    cameraOff: 'This bridge has no camera set up.',
    cameraUnavailable: 'The bridge takes no further camera connections right now. Try again later.',
  },
  queue: {
    jobNotFound: (id: number) => `There is no job ${id}.`,
    notCancellable: 'Only a job that is being started or printed can be cancelled.',
    /** Why something a person wanted to do with a job is refused. */
    refusals: {
      job_not_queued: 'This job is no longer waiting in the queue.',
      job_is_active: 'This job is being started or printed. Cancel it first.',
      job_not_ended: 'Only a job that has ended can be queued again.',
      preflight_not_passed: 'A job can only be released once its pre-flight check has passed.',
      printer_unknown: 'The bridge does not see the state of the printer.',
      printer_printing: 'The printer is printing.',
    },
    /** Why the confirmation of the plate is refused. */
    plateRefusals: {
      job_is_active: 'A job is being started or printed. The plate cannot be confirmed now.',
      printer_unknown:
        'The bridge does not see the state of the printer, so the plate cannot be confirmed now.',
      printer_printing: 'The printer is printing. The plate cannot be confirmed now.',
    },
  },
  threemf: {
    invalidArchive: 'This file is not a valid .gcode.3mf archive.',
    notSliced: 'This file contains no sliced plates. Export it from the slicer as a .gcode.3mf.',
    missingSliceInfo: 'This file is missing slice metadata (Metadata/slice_info.config).',
    corruptMetadata: (entry: string) => `The metadata entry ${entry} in this file is unreadable or broken.`,
    entryTooLarge: (entry: string) => `The entry ${entry} in this file is larger than allowed.`,
    tooManyEntries: 'This archive contains more entries than allowed.',
    invalidThumbnail: (plate: number) => `The thumbnail for plate ${plate} is not a valid PNG image.`,
  },
  ftps: {
    invalidRemoteName: 'The remote file name must be a plain name in the root of the USB stick.',
    localFileMissing: 'The local file to upload could not be read.',
    noStick: 'No USB stick is inserted in the printer.',
    noStickOrPathRefused:
      'The printer refused writing to the USB stick (FTP 553). Check that a USB stick is inserted.',
    stickFull: 'Not enough free space on the printer USB stick.',
    authFailed: 'The printer refused the FTPS login. Check the access code and LAN-only mode.',
    connectionLost: 'The FTPS connection to the printer failed or dropped during the upload.',
    sizeMismatch: 'The file size on the printer did not match the uploaded file. Try again.',
    uploadFailed: 'Uploading the file to the printer failed.',
  },
  /** Texts for the schemas' own zod messages, by key. */
  validation: {},
};

export type ApiMessages = typeof en;
