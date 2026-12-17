// API texts in German, informal "du". Same shape as `en.ts`.

import type { ApiMessages } from './en.ts';

export const de = {
  errors: {
    unknownPath: (method: string, path: string) => `${method} ${path} gibt es nicht.`,
    invalidInput: (details: string) => `Ungültige Eingabe: ${details}`,
    invalidJson: 'Der Inhalt der Anfrage ist kein gültiges JSON.',
    unsupportedContentType: 'Die Anfrage braucht den Header Content-Type: application/json.',
    requestFailed: 'Die Anfrage ist fehlgeschlagen.',
    internal: 'In der Bridge ist etwas schiefgegangen. Details stehen in ihrem Log.',
    tokenRequired: 'Diese Anfrage braucht ein Token: Authorization: Bearer <Token> oder X-API-Key: <Token>.',
    invalidToken: 'Das Token ist nicht gültig.',
    conflictingTokens: 'Authorization und X-API-Key tragen verschiedene Tokens. Schick ein Token.',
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
    notCancellable: 'Abbrechen kannst du nur einen Job, der gerade gestartet oder gedruckt wird.',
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
  validation: {},
} satisfies ApiMessages;
