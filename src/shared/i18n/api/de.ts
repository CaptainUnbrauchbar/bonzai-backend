// API texts in German, informal "du". Same shape as `en.ts`.

import type { ApiMessages } from './en.ts';

export const de = {
  errors: {
    unknownPath: (method: string, path: string) => `${method} ${path} gibt es nicht.`,
    invalidInput: (details: string) => `Ungültige Eingabe: ${details}`,
    invalidJson: 'Der Inhalt der Anfrage ist kein gültiges JSON.',
    bodyTooLarge: 'Der Inhalt der Anfrage ist zu groß.',
    unsupportedContentType: 'Die Anfrage braucht den Header Content-Type: application/json.',
    requestFailed: 'Die Anfrage ist fehlgeschlagen.',
    internal: 'In der Bridge ist etwas schiefgegangen. Details stehen in ihrem Log.',
    tokenRequired: 'Diese Anfrage braucht ein Token: Authorization: Bearer <Token>.',
    invalidToken: 'Das Token ist nicht gültig.',
    tokenNotAllowed: 'Mit dieser Art von Token geht das nicht.',
    originNotAllowed: 'Anfragen von dieser Webseite werden nicht angenommen.',
    invalidTicket:
      'Das Ticket ist nicht gültig: unbekannt, schon benutzt oder abgelaufen. Hol dir ein neues.',
    upgradeRequired: 'Diese Adresse öffnet nur einen WebSocket.',
    liveUnavailable:
      'Die Bridge nimmt gerade keine weiteren Live-Verbindungen an. Versuch es später noch einmal.',
    cameraOff: 'Für diese Bridge ist keine Kamera eingerichtet.',
    cameraUnavailable:
      'Die Bridge nimmt gerade keine weiteren Kamera-Verbindungen an. Versuch es später noch einmal.',
  },
  queue: {
    jobNotFound: (id: number) => `Den Job ${id} gibt es nicht.`,
    thumbnailNotFound: (id: number) => `Job ${id} hat kein Vorschaubild.`,
    notCancellable: 'Abbrechen kannst du nur einen Job, der gerade gestartet oder gedruckt wird.',
    multipartRequired: 'Die Anfrage muss Content-Type: multipart/form-data verwenden.',
    fileRequired: 'Im Formularfeld `file` muss eine .gcode.3mf-Datei mitgeschickt werden.',
    fileTooLarge: (maxMb: number) => `Die hochgeladene Datei ist größer als das Limit von ${maxMb} MiB.`,
    plateRequired: (available: string) =>
      `Diese Datei enthält mehrere Druckplatten (${available}). Wähle eine im Feld \`plate\`.`,
    plateNotInFile: (plate: number, available: string) =>
      `Platte ${plate} ist in dieser Datei nicht enthalten (vorhanden: ${available}).`,
    invalidFormField: (field: string) => `Das Formularfeld \`${field}\` muss eine positive ganze Zahl sein.`,
    refusals: {
      job_not_queued: 'Dieser Job wartet nicht mehr in der Warteschlange.',
      job_is_active: 'Dieser Job wird gerade gestartet oder gedruckt. Brich ihn zuerst ab.',
      job_not_ended: 'Nur ein beendeter Job kann erneut eingereiht werden.',
      preflight_not_passed: 'Ein Job kann erst freigegeben werden, wenn seine Vorabprüfung bestanden ist.',
      printer_unknown: 'Die Bridge sieht den Zustand des Druckers nicht.',
      printer_printing: 'Der Drucker druckt gerade.',
    },
    plateRefusals: {
      job_is_active:
        'Ein Job wird gerade gestartet oder gedruckt. Die Platte kann jetzt nicht bestätigt werden.',
      printer_unknown:
        'Die Bridge sieht den Zustand des Druckers nicht. Die Platte kann deshalb jetzt nicht bestätigt werden.',
      printer_printing: 'Der Drucker druckt gerade. Die Platte kann jetzt nicht bestätigt werden.',
    },
  },
  threemf: {
    invalidArchive: 'Diese Datei ist kein gültiges .gcode.3mf-Archiv.',
    notSliced: 'Diese Datei enthält keine geslicten Druckplatten. Exportiere sie im Slicer als .gcode.3mf.',
    missingSliceInfo: 'In dieser Datei fehlen die Slice-Metadaten (Metadata/slice_info.config).',
    corruptMetadata: (entry: string) =>
      `Der Metadaten-Eintrag ${entry} in dieser Datei ist unlesbar oder beschädigt.`,
    entryTooLarge: (entry: string) => `Der Eintrag ${entry} in dieser Datei ist größer als erlaubt.`,
    tooManyEntries: 'Dieses Archiv enthält mehr Einträge als erlaubt.',
    invalidThumbnail: (plate: number) => `Das Vorschaubild für Platte ${plate} ist kein gültiges PNG-Bild.`,
  },
  validation: {},
} satisfies ApiMessages;
