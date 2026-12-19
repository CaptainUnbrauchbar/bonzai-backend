// The pure part of the touch panel (/panel): texts (en + de), language & idle-timeout parsing, formatting, live
// WebSocket message parsing, mode derivation, AMS & queue selectors, filament mapping chips, pre-flight check
// summaries, running the queue (what a job offers – start, release, hold, move –, why it waits, the history, a
// refused release, the taps swallowed after a layout change, a job action's time limit) and the spools in the slots (AP-33: what a slot shows, which actions it offers, the spool
// picker). No DOM and no network, so Vitest tests every rule directly (test/panel-logic.test.ts). Keep logic.d.ts
// in sync.

/** The major version of the printer snapshot this page reads (`schema_version` of `GET /api/printer`). */
export const SNAPSHOT_VERSION = 1;

/** Without any message for this long, the live WebSocket counts as dead (the bridge sends a heartbeat every 30 s). */
export const SILENCE_MS = 60_000;

/** How long a person has to hold the Cancel button before the stop/cancel request is sent. */
export const HOLD_CANCEL_MS = 1_500;

/**
 * How long a button of the plate gate is held to confirm the plate: the panel stands at the printer, so a hold
 * replaces the second step of a confirmation sheet (owner, 2026-12-18; the app keeps its confirmation sheet). 1 s since
 * the owner's wish of 2026-12-18: the plate is confirmed many times a day, the plug's switches stay at PLUG_HOLD_MS.
 */
export const PLATE_HOLD_MS = 1_000;

/** How long "Switch the printer on" and "Switch the printer off" are held (owner, 2026-12-18). */
export const PLUG_HOLD_MS = 2_000;

/** Bed temperature at or above which plate clearance warns that the bed is still warm. */
export const WARM_BED_C = 45;

/** Default idle timings matching the kiosk display daemon: dim after 30 s, blank after another 60 s. */
export const DEFAULT_IDLE_DIM_S = 30;
export const DEFAULT_IDLE_OFF_S = 60;

/** Bambu `print_error` codes for build-plate warnings confirmed on the P2S (2026-12-17/18). */
export const PRINT_ERROR_PLATE_MISMATCH = 83_918_929;
export const PRINT_ERROR_PLATE_MARKER_MISSING = 83_918_946;

/**
 * Canonical build plate types (matching `src/shared/plate.ts`), ordered with the plates most commonly used on a
 * Bambu Lab P2S first so they sit at the top of the touch picker.
 */
export const PLATE_TYPES = [
  'textured_plate',
  'hot_plate',
  'supertack_plate',
  'cool_plate',
  'textured_cool_plate',
  'eng_plate',
];

const ACTIVE_JOB_STATUSES = new Set(['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED']);
const ENDED_JOB_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
/** Printer states in which the queue may start the next job: idle, or its last print has ended. */
const READY_STATES = new Set(['idle', 'finished', 'failed']);

/**
 * Short texts matching docs/DESIGN.md ("Konsole" in the OrcaSlicer look) and bruno-workshop: calm, factual,
 * sentence case labels, lowercase `[state]` words, units with a space, no greetings or exclamation marks.
 */
/**
 * The plate types by their English original names, in every language of the panel (owner, 2026-12-19): the names the
 * printer, Bambu Studio and OrcaSlicer show, so the panel matches what stands on the plate and in the slicer.
 */
const PLATE_NAMES = {
  textured_plate: 'Textured PEI Plate',
  hot_plate: 'High Temp / Smooth PEI',
  supertack_plate: 'Cool Plate SuperTack',
  cool_plate: 'Cool Plate',
  textured_cool_plate: 'Textured Cool Plate',
  eng_plate: 'Engineering Plate',
};
/** The same, short, for the top bar's plate button and the job cards. */
const PLATE_NAMES_SHORT = {
  textured_plate: 'Textured PEI',
  hot_plate: 'Smooth PEI',
  supertack_plate: 'SuperTack',
  cool_plate: 'Cool Plate',
  textured_cool_plate: 'Textured Cool',
  eng_plate: 'Engineering',
};

export const TEXTS = {
  en: {
    title: 'Panel',
    plateButtonLabel: 'Plate',
    plateUnset: 'Not set',
    lightLabel: 'Chamber light',
    close: 'Close',
    cancelAction: 'Cancel',
    dismiss: 'Dismiss',
    states: {
      idle: 'idle',
      preparing: 'preparing',
      printing: 'printing',
      paused: 'paused',
      finished: 'done',
      failed: 'failed',
      unknown: 'unknown',
    },
    feed: {
      connecting: 'connecting',
      live: 'live',
      polling: 'polling',
      offline: 'offline',
    },
    source: {
      printer: 'printer',
      simulation: 'sim',
      replay: 'replay',
    },
    plates: {
      clear: 'plate clear',
      occupied: 'plate occupied',
      unknown: 'plate unknown',
    },
    plateTypes: PLATE_NAMES,
    plateTypesShort: PLATE_NAMES_SHORT,
    jobStatus: {
      QUEUED: 'queued',
      UPLOADING: 'uploading',
      STARTING: 'starting',
      PRINTING: 'printing',
      PAUSED: 'paused',
      COMPLETED: 'done',
      FAILED: 'failed',
      CANCELLED: 'cancelled',
    },
    preflightState: {
      passed: 'ready',
      blocked: 'blocked',
      pending: 'pending',
    },
    holdBadge: 'On hold',
    releasedBadge: 'Released',
    holdReasons: {
      upload_failed: 'Back on hold: the file did not reach the printer',
      preflight_blocked: 'Back on hold: a pre-flight check is blocked',
      mapping_changed: 'Back on hold: the filaments now map to other slots',
      start_refused: 'Back on hold: the bridge refused the start',
    },
    holdReasonUnknown: 'Back on hold: the start did not go through',
    holdReasonsLong: {
      upload_failed: 'Back on hold: the file did not reach the printer. Nothing was started.',
      preflight_blocked: 'Back on hold: a pre-flight check found a problem (see below).',
      mapping_changed:
        'Back on hold: the filaments now map to other slots than when you released it. Check and release again.',
      start_refused: 'Back on hold: the bridge refused the start. Nothing was started.',
    },
    holdReasonUnknownLong: 'Back on hold: the start did not go through. Nothing was started.',
    failureReasons: {
      upload_failed: 'Upload to printer failed',
      start_timeout: 'Printer did not confirm start',
      print_failed: 'Print failed on printer',
      printer_lost_print: 'Printer no longer reported this print',
      bridge_restarted: 'Interrupted by bridge restart',
    },
    failureReasonUnknown: 'Ended without a finished print',
    waitReasons: {
      job_active: 'A job is active.',
      printer_offline: 'Printer is offline.',
      printer_busy: 'Printer is busy.',
      plate_unknown: 'Plate state is unknown.',
      plate_occupied: 'Plate is occupied.',
      queue_empty: 'Queue is empty.',
      nothing_released: 'No job released.',
    },
    startWaits: {
      job_active: 'Waiting: a job is active',
      printer_offline: 'Waiting: printer offline',
      printer_busy: 'Waiting: printer busy',
      plate_unknown: 'Waiting: plate unknown',
      plate_occupied: 'Waiting: plate occupied',
      usb_stick_missing: 'Waiting: no USB stick in the printer',
      other_job_next: 'Waiting: another job starts first',
    },
    queueTab: 'Queue',
    historyTab: 'History',
    startJob: 'Start',
    releaseJob: 'Release',
    powerOffAfter: 'Power off after the print',
    powerOffAfterSkipped: 'Skipped while another job is released to follow.',
    holdJob: 'Hold',
    reviewWarnings: 'See warnings',
    moveUp: 'Move up',
    moveDown: 'Move down',
    requeueJob: 'Queue again',
    requeueHint: 'Queues a new job on hold, with a fresh pre-flight check.',
    requeueNoFile: 'The file is no longer stored on the bridge. Upload it again to print it.',
    deleteJob: 'Delete',
    deleteTitle: 'Delete job',
    deleteBody: (name) => `The bridge deletes “${name}” and its stored file.`,
    deleteConfirm: 'Delete job',
    runoutTitle: 'A spool will likely run out',
    runoutBody: 'The job can still start: the spool can be swapped during the print.',
    runoutLine: (slot, material, left, needed, queue) =>
      queue
        ? `${slot} · ${material}: about ${left} left, the queue needs about ${needed}`
        : `${slot} · ${material}: about ${left} left, the job needs about ${needed}`,
    runoutEstimated: 'AMS estimate',
    runoutConfirm: { release: 'Release anyway', start: 'Start anyway' },
    jobBusy: {
      start: 'Starting',
      release: 'Releasing',
      hold: 'Holding',
      up: 'Moving',
      down: 'Moving',
      requeue: 'Queuing',
      delete: 'Deleting',
    },
    jobTimedOut: (seconds) =>
      `The bridge did not answer within ${seconds} s. It may still carry the action out.`,
    noJobReleased: 'No job released yet.',
    historyEmpty: 'No ended jobs yet.',
    historyLatest: (n) => `latest ${n}`,
    jobEndedLabel: 'Ended',
    jobOutcomeLabel: 'Outcome',
    jobReasonLabel: 'Reason',
    loadingTitle: 'Connecting to bridge',
    loadingHint: 'Waiting for printer status.',
    offlineTitle: 'Printer unreachable',
    offlineSince: (clock) => `Unreachable since ${clock}`,
    offlineNoSince: 'No connection to the printer',
    offlineHint: 'Controls and plate clearance stay locked.',
    idleStartsSoon: (name) => `Starting next: ${name}`,
    doorOpen: 'door open',
    usbMissing: 'no usb stick',
    firmwareOther: { older: 'older firmware', newer: 'newer firmware' },
    slotsAwaiting: 'waiting for the ams',
    slotsAsOf: (clock) => `as of ${clock}`,
    slotsNoState: 'no state yet',
    amsRefreshLabel: 'Refresh spools',
    amsLoading: 'loading',
    left: (duration) => `${duration} left`,
    approxClock: (clock) => `~${clock}`,
    unnamedPrint: 'Active print',
    plateNumber: (n) => `Plate ${n}`,
    nozzleShort: (mm) => `${mm} mm`,
    pause: 'Pause',
    resume: 'Resume',
    stop: 'Cancel',
    holdHint: 'hold',
    stopping: 'Stopping',
    pausing: 'Pausing',
    resuming: 'Resuming',
    ignoreWarningBtn: 'Ignore issue',
    ignoringWarningBtn: 'Ignoring',
    warnPlateMismatch: (code, plate) =>
      plate
        ? `Build plate mismatch (${code}): detected ${plate}. Swap plate and resume, or ignore.`
        : `Build plate mismatch (${code}). Swap plate and resume, or ignore.`,
    warnPlateMarkerMissing: (code) =>
      `Build plate marker not detected (${code}). Reposition plate and resume, or ignore.`,
    warnPrinterPaused: (code) => `Paused with warning ${code}.`,
    plateClearTitle: 'Clear build plate',
    plateFinishedAt: (clock) => `done ${clock}`,
    plateFailedAt: (clock) => `failed ${clock}`,
    plateCancelledAt: (clock) => `cancelled ${clock}`,
    plateGuideFinished: (name) => `${name}: remove part. Plate empty and clean?`,
    plateGuideFailed: (name) => `${name}: remove debris. Plate empty and clean?`,
    plateGuideOccupied: 'Remove the print. Plate empty and clean?',
    plateGuideUnknown: 'Plate unknown after bridge restart. Check the bed.',
    plateClearBtn: 'Plate is clear',
    plateFailedBtn: 'Print failed',
    plateBedWarm: (temp) => `Bed is still ${temp} °C.`,
    holdFor: (seconds) => `hold for ${seconds} s`,
    plateConfirmOutcomeGood: 'Good',
    plateConfirmOutcomeBad: 'Failed',
    plateConfirmStartsNext: (name) => `Starts right away: ${name}`,
    plateConfirmBusy: 'Confirming',
    platePickerTitle: 'Plate on the bed',
    platePickerHint: 'Only records the plate type. Never confirms the plate clear.',
    platePickerClear: 'Clear selection',
    plateDetectBtn: 'Detect plate',
    plateDetectBusy: 'Detecting',
    plateDetectNeedClear: 'Clear the plate first to scan.',
    plateDetectedInfo: (name, id) => `Last detected: ${name} (${id})`,
    plateDetectedUnread: (id) => `Last scan unread (${id}).`,
    ams: 'AMS',
    amsUnit: (n) => `AMS ${n}`,
    amsHt: (n) => `HT ${n}`,
    humidity: (value) => `${value} RH`,
    active: 'active',
    empty: 'Empty',
    noAms: 'No AMS reported.',
    externalShort: 'Ext',
    externalLabel: 'External spool',
    bambuRfid: 'Bambu RFID',
    thirdParty: 'Third-party',
    slotDetailTitle: (slot) => `Slot ${slot}`,
    slotMaterialLabel: 'Material',
    slotPresetLabel: 'Preset',
    slotTagLabel: 'Spool',
    slotFilamentIdLabel: 'Filament ID',
    slotRemainLabel: 'Remaining',
    slotStatusLabel: 'Status',
    slotStatusInUse: 'Feeding printer',
    slotStatusLoaded: 'Loaded',
    slotStatusEmpty: 'Empty',
    slotAssignedLabel: 'Assigned',
    slotLeftLabel: 'Left',
    slotKProfileLabel: 'K profile',
    slotReportedLabel: 'AMS reports',
    slotNone: 'none',
    sourceManual: 'manual',
    slotUnassigned: 'unassigned',
    slotUnknownBambu: 'new spool',
    slotUnverified: 'unverified',
    hintUnknownBambu: 'Bambu spool not in the inventory. Link it to a spool.',
    hintUnverified:
      "AMS has not read this spool yet. Values may be the previous spool's. Re-read tag to check.",
    gramsOf: (left, total) => `${left} of ${total}`,
    kDefault: 'printer default',
    kIndex: (index) => `profile ${index}`,
    kNotSelected: 'not selected',
    assignSpool: 'Assign spool',
    linkSpool: 'Link spool',
    removeAssignment: 'Remove assignment',
    checkFeed: 'Check feed',
    rereadTag: 'Re-read tag',
    slotReasons: {
      printer_offline: 'Printer unreachable.',
      printing: 'Not while printing.',
      extruder_loaded: 'Filament loaded. Unload it to re-read the tag.',
      in_use: 'Printer feeds from this slot. Unload it first.',
      empty: 'Slot empty.',
      reading: 'AMS is reading the slot.',
      unverified: 'Not read since the spool went in. Re-read the tag first.',
      not_reported: 'Printer does not report this slot.',
      app_off: 'App access off: no spools.',
      slots_off: 'Slot assignment unavailable.',
      awaiting_slots: 'The bridge is waiting for the AMS state from the printer.',
      slots_stale: 'Last known state: the printer is not reporting right now.',
    },
    pickerTitle: (slot) => `Assign spool · ${slot}`,
    pickerLinkTitle: (slot) => `Link spool · ${slot}`,
    pickerHint: 'Tap selects the spool.',
    pickerBambuHint: 'Only the spool with this Bambu spool ID.',
    pickerLinkHint: 'The spool gets the Bambu spool ID. Then the bridge assigns it.',
    pickerReports: (material) => `Slot reports ${material}`,
    pickerAll: 'All',
    pickerLoading: 'Loading spools',
    pickerEmpty: 'No matching spool.',
    pickerEmptyHint: 'Create spools in the app.',
    pickerCurrent: 'in this slot',
    pickerInSlot: (slot) => `in ${slot}`,
    pickerMissing: {
      material: 'no material',
      filament_id: 'no filament ID',
      color: 'no colour',
    },
    pickerConfirm: 'Assign',
    pickerLinkConfirm: 'Link',
    backTo: (label) => `← ${label}`,
    progressAssign: 'writing',
    progressAssignHint: 'Write slot · printer confirms · K profile. Takes a few seconds.',
    progressLink: 'linking',
    progressRelease: 'removing',
    progressCheck: 'checking',
    progressCheckHint: 'Feeder moves the filament a little. Takes a few seconds.',
    progressReread: 'reading',
    progressRereadHint: (elapsed) => `AMS reads the spool · ${elapsed} · usually 20 to 40 s.`,
    resultChecked: 'checked',
    resultCheckedHint: 'Feeder moved the filament and is ready again.',
    resultRead: 'read',
    rereadBambu: (material, left) =>
      left ? `Bambu spool · ${material} · ${left} left.` : `Bambu spool · ${material}.`,
    rereadThirdParty: 'Third-party spool: no tag. Its settings are kept.',
    rereadDone: 'AMS has read the slot.',
    resultAssigned: 'assigned',
    resultLinked: 'linked',
    resultLinkedHint: 'The bridge assigns it with the next printer report.',
    resultFailed: 'failed',
    kResult: (name) => `K profile: ${name}`,
    kResultUnchanged: (name) => `K profile: ${name} (was selected)`,
    kResultDefault: (reason) => `K profile: printer default (${reason})`,
    kResultFailed: 'K profile could not be selected. The filament values are written.',
    kResultBambu: 'Bambu spool: the printer reads its values from the tag.',
    kReasons: {
      none: 'no profile for this filament',
      ambiguous: 'several profiles fit',
    },
    done: 'Done',
    retry: 'Try again',
    releaseTitle: 'Remove assignment',
    releaseBody: (name, slot) => `The bridge forgets ${name} in ${slot}. Nothing changes at the printer.`,
    releaseConfirm: 'Remove',
    releaseReasons: {
      released: 'Assignment removed.',
      removed: 'Slot reported empty: assignment removed.',
      bambu_spool: 'Bambu spool in the slot: assignment removed.',
      tray_changed: 'Other Bambu spool in the slot: assignment removed.',
      moved: 'Spool moved to another slot.',
      replaced: 'Spool replaced: assignment removed.',
    },
    queueTitle: 'Print queue',
    noQueuedJobs: 'No queued jobs.',
    startsAfterClear: 'Starts after plate clearance',
    startsNow: 'Starts next',
    recheck: 'Re-check',
    rechecking: 'Checking',
    recheckLong: 'Run pre-flight again',
    checkPrinterNozzle: 'Printer and nozzle match',
    checkPlate: (label) => `Plate: ${label}`,
    checkFilament: (material, slot) => `${material} → ${slot}`,
    unmappedSlot: 'unmapped',
    moreItems: (n) => `+${n} more`,
    lastPrintTitle: 'Last print',
    jobDetailChecks: 'Pre-flight check',
    jobDetailFilaments: 'Filaments',
    jobDetailPending: 'Pre-flight has not run yet.',
    unknownValue: '–',
    noKey: 'No panel token. Open this page through the server kiosk proxy.',
    refused: (origin) => `Request refused (${origin}).`,
    unsupported: (version) => `Snapshot version ${version} is not supported.`,
    actionFailed: 'Action failed.',
    wakeShieldLabel: 'Screen off. Tap to wake.',
    // The printer's smart plug (AP-44)
    power: {
      off: 'off',
      starting: 'starting',
      offTitle: 'Printer is off',
      offHint: 'Jobs wait until the printer is on.',
      offStartsNext: (name) => `Starts once the printer is on and ready: ${name}`,
      switchOn: 'Switch the printer on',
      switchingOn: 'Switching on',
      startingTitle: 'Printer is starting',
      startingHint: 'Takes about a minute.',
      todayKwh: (kwh) => `today ${kwh} kWh`,
      waitOff: 'Waiting: printer off',
      waitStarting: 'Waiting: printer starting',
      slotOff: 'Printer is off.',
      slotStarting: 'Printer is starting.',
    },
    plug: {
      title: 'Printer plug',
      on: 'on',
      off: 'off',
      offline: 'plug offline',
      pendingOn: 'switching on',
      pendingOff: 'switching off',
      asOf: (clock) => `as of ${clock}`,
      powerLabel: 'Power',
      voltageLabel: 'Voltage',
      currentLabel: 'Current',
      frequencyLabel: 'Frequency',
      todayLabel: 'Today',
      autoOffLabel: 'Auto off',
      autoOffAt: (clock) => `at ${clock}`,
      autoOffAfter: (minutes) => `after ${minutes} min idle and cold`,
      switchOff: 'Switch the printer off',
      switchingOff: 'Switching off',
      failed: 'Switching failed.',
      emergencyHold: (seconds) => `hold for ${seconds} s – emergency stop`,
      // Hints under the switch-off, never a refusal (owner, 2026-12-19): what switching off would do now.
      offWarnings: {
        off_printing: 'The printer is printing – switching off ends the print.',
        off_job_active: 'A job of the queue is being sent, started or printed – switching off ends it.',
        off_hot: 'The nozzle or the bed is still hot.',
        off_power_high: 'The printer draws a lot of power – it may be heating or printing.',
        off_unverified:
          'The printer is out of sight and the plug reports no current power: what it does now is not known.',
      },
      // Why switching off is refused outright (`switch.off_blocked`): a firmware update must not lose its power.
      offBlocked: {
        off_updating:
          'The printer is installing a firmware update – switching off now could damage it. Wait until it is finished; only in an emergency, hold the emergency stop for 10 s.',
      },
      unavailable: {
        not_configured: "No plug is set up. Switching needs a plug in the bridge's settings.",
        broker_unreachable:
          "The bridge cannot reach the plug's MQTT broker. Switching works again once it is connected.",
        unavailable: 'The plug or its MQTT bridge is offline. Switching works again once both are online.',
      },
    },
  },
  de: {
    title: 'Panel',
    plateButtonLabel: 'Platte',
    plateUnset: 'Nicht gewählt',
    lightLabel: 'Kammerlicht',
    close: 'Schließen',
    cancelAction: 'Abbrechen',
    dismiss: 'Schließen',
    states: {
      idle: 'frei',
      preparing: 'bereitet vor',
      printing: 'druckt',
      paused: 'pausiert',
      finished: 'fertig',
      failed: 'fehlgeschlagen',
      unknown: 'unbekannt',
    },
    feed: {
      connecting: 'verbinde',
      live: 'live',
      polling: 'abfrage',
      offline: 'offline',
    },
    source: {
      printer: 'drucker',
      simulation: 'sim',
      replay: 'replay',
    },
    plates: {
      clear: 'platte frei',
      occupied: 'platte belegt',
      unknown: 'platte unbekannt',
    },
    // The plates keep their English original names (owner, 2026-12-19).
    plateTypes: PLATE_NAMES,
    plateTypesShort: PLATE_NAMES_SHORT,
    jobStatus: {
      QUEUED: 'wartet',
      UPLOADING: 'lädt hoch',
      STARTING: 'startet',
      PRINTING: 'druckt',
      PAUSED: 'pausiert',
      COMPLETED: 'fertig',
      FAILED: 'fehlgeschlagen',
      CANCELLED: 'abgebrochen',
    },
    preflightState: {
      passed: 'bestanden',
      blocked: 'blockiert',
      pending: 'ausstehend',
    },
    holdBadge: 'Zurückgehalten',
    releasedBadge: 'Freigegeben',
    holdReasons: {
      upload_failed: 'Wieder zurückgehalten: Die Datei ist nicht beim Drucker angekommen',
      preflight_blocked: 'Wieder zurückgehalten: Eine Vorabprüfung ist blockiert',
      mapping_changed: 'Wieder zurückgehalten: Die Filamente liegen jetzt in anderen Fächern',
      start_refused: 'Wieder zurückgehalten: Die Bridge hat den Start abgelehnt',
    },
    holdReasonUnknown: 'Wieder zurückgehalten: Der Start hat nicht geklappt',
    holdReasonsLong: {
      upload_failed:
        'Wieder zurückgehalten: Die Datei ist nicht beim Drucker angekommen. Es wurde nichts gestartet.',
      preflight_blocked: 'Wieder zurückgehalten: Eine Vorabprüfung hat ein Problem gefunden (siehe unten).',
      mapping_changed:
        'Wieder zurückgehalten: Die Filamente liegen jetzt in anderen Fächern als bei der Freigabe. Prüfe und gib erneut frei.',
      start_refused: 'Wieder zurückgehalten: Die Bridge hat den Start abgelehnt. Es wurde nichts gestartet.',
    },
    holdReasonUnknownLong: 'Wieder zurückgehalten: Der Start hat nicht geklappt. Es wurde nichts gestartet.',
    failureReasons: {
      upload_failed: 'Upload zum Drucker fehlgeschlagen',
      start_timeout: 'Drucker hat den Start nicht bestätigt',
      print_failed: 'Druck am Drucker fehlgeschlagen',
      printer_lost_print: 'Drucker meldet diesen Druck nicht mehr',
      bridge_restarted: 'Durch Neustart der Bridge unterbrochen',
    },
    failureReasonUnknown: 'Ohne fertigen Druck beendet',
    waitReasons: {
      job_active: 'Ein Auftrag ist aktiv.',
      printer_offline: 'Drucker offline.',
      printer_busy: 'Drucker beschäftigt.',
      plate_unknown: 'Plattenstatus unbekannt.',
      plate_occupied: 'Platte belegt.',
      queue_empty: 'Warteschlange leer.',
      nothing_released: 'Kein Auftrag freigegeben.',
    },
    startWaits: {
      job_active: 'Wartet: ein Auftrag ist aktiv',
      printer_offline: 'Wartet: Drucker offline',
      printer_busy: 'Wartet: Drucker beschäftigt',
      plate_unknown: 'Wartet: Platte unbekannt',
      plate_occupied: 'Wartet: Platte belegt',
      usb_stick_missing: 'Wartet: kein USB-Stick im Drucker',
      other_job_next: 'Wartet: ein anderer Auftrag startet zuerst',
    },
    queueTab: 'Warteschlange',
    historyTab: 'Verlauf',
    startJob: 'Starten',
    releaseJob: 'Freigeben',
    powerOffAfter: 'Nach dem Druck ausschalten',
    powerOffAfterSkipped: 'Wird übersprungen, solange danach ein Auftrag freigegeben ist.',
    holdJob: 'Zurückhalten',
    reviewWarnings: 'Warnungen ansehen',
    moveUp: 'Nach oben',
    moveDown: 'Nach unten',
    requeueJob: 'Erneut einreihen',
    requeueHint: 'Reiht einen neuen Auftrag ein: zurückgehalten, mit neuer Vorabprüfung.',
    requeueNoFile: 'Die Datei ist nicht mehr auf der Bridge. Lade sie neu hoch, um sie zu drucken.',
    deleteJob: 'Löschen',
    deleteTitle: 'Auftrag löschen',
    deleteBody: (name) => `Die Bridge löscht „${name}“ samt gespeicherter Datei.`,
    deleteConfirm: 'Auftrag löschen',
    runoutTitle: 'Eine Spule geht wahrscheinlich aus',
    runoutBody: 'Der Auftrag kann trotzdem starten: Die Spule lässt sich während des Drucks wechseln.',
    runoutLine: (slot, material, left, needed, queue) =>
      queue
        ? `${slot} · ${material}: noch etwa ${left}, die Warteschlange braucht etwa ${needed}`
        : `${slot} · ${material}: noch etwa ${left}, der Auftrag braucht etwa ${needed}`,
    runoutEstimated: 'Schätzung des AMS',
    runoutConfirm: { release: 'Trotzdem freigeben', start: 'Trotzdem starten' },
    jobBusy: {
      start: 'Startet',
      release: 'Gibt frei',
      hold: 'Hält zurück',
      up: 'Verschiebt',
      down: 'Verschiebt',
      requeue: 'Reiht ein',
      delete: 'Löscht',
    },
    jobTimedOut: (seconds) =>
      `Die Bridge hat nicht innerhalb von ${seconds} s geantwortet. Vielleicht führt sie die Aktion noch aus.`,
    noJobReleased: 'Noch kein Auftrag freigegeben.',
    historyEmpty: 'Noch keine beendeten Aufträge.',
    historyLatest: (n) => `letzte ${n}`,
    jobEndedLabel: 'Beendet',
    jobOutcomeLabel: 'Ergebnis',
    jobReasonLabel: 'Grund',
    loadingTitle: 'Verbinde mit Bridge',
    loadingHint: 'Warte auf Druckerstatus.',
    offlineTitle: 'Drucker nicht erreichbar',
    offlineSince: (clock) => `Nicht erreichbar seit ${clock}`,
    offlineNoSince: 'Keine Verbindung zum Drucker',
    offlineHint: 'Steuerung und Plattenfreigabe sind gesperrt.',
    idleStartsSoon: (name) => `Startet gleich: ${name}`,
    doorOpen: 'tür offen',
    usbMissing: 'kein usb-stick',
    firmwareOther: { older: 'ältere firmware', newer: 'neuere firmware' },
    slotsAwaiting: 'wartet auf das ams',
    slotsAsOf: (clock) => `stand ${clock}`,
    slotsNoState: 'noch kein stand',
    amsRefreshLabel: 'Spulen aktualisieren',
    amsLoading: 'lädt',
    left: (duration) => `noch ${duration}`,
    approxClock: (clock) => `ca. ${clock}`,
    unnamedPrint: 'Aktiver Druck',
    plateNumber: (n) => `Platte ${n}`,
    nozzleShort: (mm) => `${String(mm).replace('.', ',')} mm`,
    pause: 'Pausieren',
    resume: 'Fortsetzen',
    stop: 'Abbrechen',
    holdHint: 'halten',
    stopping: 'Bricht ab',
    pausing: 'Pausiert',
    resuming: 'Setzt fort',
    ignoreWarningBtn: 'Ignorieren',
    ignoringWarningBtn: 'Ignoriere',
    warnPlateMismatch: (code, plate) =>
      plate
        ? `Platte passt nicht (${code}): erkannt ${plate}. Platte wechseln und fortsetzen, oder ignorieren.`
        : `Platte passt nicht (${code}). Platte wechseln und fortsetzen, oder ignorieren.`,
    warnPlateMarkerMissing: (code) =>
      `Plattenmarker nicht erkannt (${code}). Platte prüfen und fortsetzen, oder ignorieren.`,
    warnPrinterPaused: (code) => `Pausiert mit Warnung ${code}.`,
    plateClearTitle: 'Platte freigeben',
    plateFinishedAt: (clock) => `fertig ${clock}`,
    plateFailedAt: (clock) => `fehlgeschlagen ${clock}`,
    plateCancelledAt: (clock) => `abgebrochen ${clock}`,
    plateGuideFinished: (name) => `${name} abnehmen. Platte leer und sauber?`,
    plateGuideFailed: (name) => `${name}: Reste entfernen. Platte leer und sauber?`,
    plateGuideOccupied: 'Druck abnehmen. Platte leer und sauber?',
    plateGuideUnknown: 'Platte nach Bridge-Neustart unbekannt. Bett prüfen.',
    plateClearBtn: 'Platte ist frei',
    plateFailedBtn: 'Druck misslungen',
    plateBedWarm: (temp) => `Bett noch ${temp} °C.`,
    holdFor: (seconds) => `${seconds} s halten`,
    plateConfirmOutcomeGood: 'Gelungen',
    plateConfirmOutcomeBad: 'Misslungen',
    plateConfirmStartsNext: (name) => `Startet sofort danach: ${name}`,
    plateConfirmBusy: 'Bestätige',
    platePickerTitle: 'Platte auf dem Bett',
    platePickerHint: 'Ändert nur den Plattentyp. Bestätigt die Platte nicht als frei.',
    platePickerClear: 'Auswahl löschen',
    plateDetectBtn: 'Platte erkennen',
    plateDetectBusy: 'Erkenne',
    plateDetectNeedClear: 'Zum Scannen erst Platte freigeben.',
    plateDetectedInfo: (name, id) => `Zuletzt erkannt: ${name} (${id})`,
    plateDetectedUnread: (id) => `Letzter Scan nicht lesbar (${id}).`,
    ams: 'AMS',
    amsUnit: (n) => `AMS ${n}`,
    amsHt: (n) => `HT ${n}`,
    humidity: (value) => `${value} rF`,
    active: 'aktiv',
    empty: 'Leer',
    noAms: 'Kein AMS gemeldet.',
    externalShort: 'Ext',
    externalLabel: 'Externe Spule',
    bambuRfid: 'Bambu RFID',
    thirdParty: 'Drittanbieter',
    slotDetailTitle: (slot) => `Fach ${slot}`,
    slotMaterialLabel: 'Material',
    slotPresetLabel: 'Profil',
    slotTagLabel: 'Spule',
    slotFilamentIdLabel: 'Filament-ID',
    slotRemainLabel: 'Restmenge',
    slotStatusLabel: 'Status',
    slotStatusInUse: 'Aktiv im Druck',
    slotStatusLoaded: 'Geladen',
    slotStatusEmpty: 'Leer',
    slotAssignedLabel: 'Zugeordnet',
    slotLeftLabel: 'Rest',
    slotKProfileLabel: 'K-Profil',
    slotReportedLabel: 'AMS meldet',
    slotNone: 'keine',
    sourceManual: 'manuell',
    slotUnassigned: 'ohne zuordnung',
    slotUnknownBambu: 'neue spule',
    slotUnverified: 'ungeprüft',
    hintUnknownBambu: 'Bambu-Spule fehlt im Bestand. Verknüpfe sie mit einer Spule.',
    hintUnverified:
      'Das AMS hat diese Spule noch nicht gelesen. Die Werte können von der vorigen sein. Lies den Tag neu, um sie zu prüfen.',
    gramsOf: (left, total) => `${left} von ${total}`,
    kDefault: 'Drucker-Standard',
    kIndex: (index) => `Profil ${index}`,
    kNotSelected: 'nicht gewählt',
    assignSpool: 'Spule zuordnen',
    linkSpool: 'Spule verknüpfen',
    removeAssignment: 'Zuordnung entfernen',
    checkFeed: 'Vorschub prüfen',
    rereadTag: 'Tag neu lesen',
    slotReasons: {
      printer_offline: 'Drucker nicht erreichbar.',
      printing: 'Nicht während eines Drucks.',
      extruder_loaded: 'Filament geladen. Entlade es, um den Tag neu zu lesen.',
      in_use: 'Der Drucker zieht aus diesem Fach. Erst entladen.',
      empty: 'Fach leer.',
      reading: 'Das AMS liest das Fach.',
      unverified: 'Seit dem Einschieben nicht gelesen. Lies zuerst den Tag neu.',
      not_reported: 'Der Drucker meldet dieses Fach nicht.',
      app_off: 'App-Zugang aus: keine Spulen.',
      slots_off: 'Fachzuordnung nicht verfügbar.',
      awaiting_slots: 'Die Bridge wartet auf den Stand des AMS vom Drucker.',
      slots_stale: 'Letzter bekannter Stand: Der Drucker meldet gerade nichts.',
    },
    pickerTitle: (slot) => `Spule zuordnen · ${slot}`,
    pickerLinkTitle: (slot) => `Spule verknüpfen · ${slot}`,
    pickerHint: 'Antippen wählt die Spule.',
    pickerBambuHint: 'Nur die Spule mit dieser Bambu-Spulen-ID.',
    pickerLinkHint: 'Die Spule bekommt die Bambu-Spulen-ID. Danach ordnet die Bridge sie zu.',
    pickerReports: (material) => `Fach meldet ${material}`,
    pickerAll: 'Alle',
    pickerLoading: 'Lade Spulen',
    pickerEmpty: 'Keine passende Spule.',
    pickerEmptyHint: 'Spulen legst du in der App an.',
    pickerCurrent: 'in diesem Fach',
    pickerInSlot: (slot) => `in ${slot}`,
    pickerMissing: {
      material: 'kein Material',
      filament_id: 'keine Filament-ID',
      color: 'keine Farbe',
    },
    pickerConfirm: 'Zuordnen',
    pickerLinkConfirm: 'Verknüpfen',
    backTo: (label) => `← ${label}`,
    progressAssign: 'schreibt',
    progressAssignHint: 'Fach schreiben · Drucker bestätigt · K-Profil. Dauert ein paar Sekunden.',
    progressLink: 'verknüpft',
    progressRelease: 'entfernt',
    progressCheck: 'prüft',
    progressCheckHint: 'Der Vorschub bewegt das Filament ein Stück. Dauert ein paar Sekunden.',
    progressReread: 'liest',
    progressRereadHint: (elapsed) => `Das AMS liest die Spule · ${elapsed} · meist 20 bis 40 s.`,
    resultChecked: 'geprüft',
    resultCheckedHint: 'Der Vorschub hat das Filament bewegt und ist wieder bereit.',
    resultRead: 'gelesen',
    rereadBambu: (material, left) =>
      left ? `Bambu-Spule · ${material} · ${left} übrig.` : `Bambu-Spule · ${material}.`,
    rereadThirdParty: 'Fremdspule: kein Tag. Ihre Einstellungen bleiben.',
    rereadDone: 'Das AMS hat das Fach gelesen.',
    resultAssigned: 'zugeordnet',
    resultLinked: 'verknüpft',
    resultLinkedHint: 'Die Bridge ordnet sie mit der nächsten Druckermeldung zu.',
    resultFailed: 'fehlgeschlagen',
    kResult: (name) => `K-Profil: ${name}`,
    kResultUnchanged: (name) => `K-Profil: ${name} (war gewählt)`,
    kResultDefault: (reason) => `K-Profil: Drucker-Standard (${reason})`,
    kResultFailed: 'K-Profil nicht gewählt. Die Filamentwerte sind geschrieben.',
    kResultBambu: 'Bambu-Spule: Der Drucker liest die Werte vom Tag.',
    kReasons: {
      none: 'kein Profil für dieses Filament',
      ambiguous: 'mehrere Profile passen',
    },
    done: 'Fertig',
    retry: 'Erneut',
    releaseTitle: 'Zuordnung entfernen',
    releaseBody: (name, slot) => `Die Bridge vergisst ${name} in ${slot}. Am Drucker ändert sich nichts.`,
    releaseConfirm: 'Entfernen',
    releaseReasons: {
      released: 'Zuordnung entfernt.',
      removed: 'Fach leer gemeldet: Zuordnung entfernt.',
      bambu_spool: 'Bambu-Spule im Fach: Zuordnung entfernt.',
      tray_changed: 'Andere Bambu-Spule im Fach: Zuordnung entfernt.',
      moved: 'Spule in ein anderes Fach verschoben.',
      replaced: 'Spule getauscht: Zuordnung entfernt.',
    },
    queueTitle: 'Druckwarteschlange',
    noQueuedJobs: 'Keine wartenden Aufträge.',
    startsAfterClear: 'Startet nach Plattenfreigabe',
    startsNow: 'Startet als Nächstes',
    recheck: 'Prüfen',
    rechecking: 'Prüfe',
    recheckLong: 'Vorabprüfung wiederholen',
    checkPrinterNozzle: 'Drucker und Düse passen',
    checkPlate: (label) => `Platte: ${label}`,
    checkFilament: (material, slot) => `${material} → ${slot}`,
    unmappedSlot: 'offen',
    moreItems: (n) => `+${n} weitere`,
    lastPrintTitle: 'Letzter Druck',
    jobDetailChecks: 'Vorabprüfung',
    jobDetailFilaments: 'Filamente',
    jobDetailPending: 'Vorabprüfung steht noch aus.',
    unknownValue: '–',
    noKey: 'Kein Panel-Token. Diese Seite läuft über den Kiosk-Proxy auf dem Server.',
    refused: (origin) => `Anfrage abgelehnt (${origin}).`,
    unsupported: (version) => `Snapshot-Version ${version} wird nicht unterstützt.`,
    actionFailed: 'Aktion fehlgeschlagen.',
    wakeShieldLabel: 'Bildschirm aus. Tippen zum Wecken.',
    // Die Steckdose des Druckers (AP-44)
    power: {
      off: 'aus',
      starting: 'startet',
      offTitle: 'Drucker ist aus',
      offHint: 'Aufträge warten, bis der Drucker an ist.',
      offStartsNext: (name) => `Startet, sobald der Drucker an und bereit ist: ${name}`,
      switchOn: 'Drucker einschalten',
      switchingOn: 'Schaltet ein',
      startingTitle: 'Drucker startet',
      startingHint: 'Dauert etwa eine Minute.',
      todayKwh: (kwh) => `heute ${kwh} kWh`,
      waitOff: 'Wartet: Drucker aus',
      waitStarting: 'Wartet: Drucker startet',
      slotOff: 'Drucker ist aus.',
      slotStarting: 'Drucker startet.',
    },
    plug: {
      title: 'Steckdose des Druckers',
      on: 'an',
      off: 'aus',
      offline: 'Steckdose offline',
      pendingOn: 'schaltet ein',
      pendingOff: 'schaltet aus',
      asOf: (clock) => `Stand ${clock}`,
      powerLabel: 'Leistung',
      voltageLabel: 'Spannung',
      currentLabel: 'Strom',
      frequencyLabel: 'Frequenz',
      todayLabel: 'Heute',
      autoOffLabel: 'Automatisch aus',
      autoOffAt: (clock) => `um ${clock}`,
      autoOffAfter: (minutes) => `nach ${minutes} min kalt im Leerlauf`,
      switchOff: 'Drucker ausschalten',
      switchingOff: 'Schaltet aus',
      failed: 'Schalten fehlgeschlagen.',
      emergencyHold: (seconds) => `${seconds} s halten – Not-Aus`,
      // Hinweise unter dem Ausschalten, nie eine Sperre (Owner, 2026-12-19): was Ausschalten jetzt bewirkt.
      offWarnings: {
        off_printing: 'Der Drucker druckt – Ausschalten bricht den Druck ab.',
        off_job_active:
          'Ein Auftrag wird gerade gesendet, gestartet oder gedruckt – Ausschalten bricht ihn ab.',
        off_hot: 'Düse oder Bett ist noch heiß.',
        off_power_high: 'Der Drucker zieht viel Strom – er heizt oder druckt vielleicht.',
        off_unverified:
          'Der Drucker ist nicht in Sicht und die Steckdose meldet keine aktuelle Leistung: Was er gerade tut, ist unbekannt.',
      },
      offBlocked: {
        off_updating:
          'Der Drucker installiert gerade ein Firmware-Update – Ausschalten könnte ihn beschädigen. Warte, bis es fertig ist; nur im Notfall den Not-Aus 10 s halten.',
      },
      unavailable: {
        not_configured:
          'Keine Steckdose eingerichtet. Schalten braucht eine Steckdose in den Einstellungen der Bridge.',
        broker_unreachable:
          'Die Bridge erreicht den MQTT-Broker der Steckdose nicht. Schalten geht wieder, sobald sie verbunden ist.',
        unavailable:
          'Die Steckdose oder ihre MQTT-Bridge ist offline. Schalten geht wieder, sobald beide online sind.',
      },
    },
  },
};

/**
 * The language of the page: `?lang=en|de` if given, otherwise the first of the browser's languages that is English
 * or German, otherwise English.
 */
export function pickLanguage(search, languages) {
  const asked = new URLSearchParams(search).get('lang');
  if (asked === 'en' || asked === 'de') return asked;
  for (const language of languages ?? []) {
    const base = String(language).toLowerCase().split('-')[0];
    if (base === 'en' || base === 'de') return base;
  }
  return 'en';
}

/**
 * Idle timeout parameters for the panel's client-side wake shield (seconds): `?dim=30&off=60`.
 * `0` disables the respective stage; invalid or negative values fall back to the defaults (30 s dim, +60 s off).
 */
export function pickIdleTimeouts(search) {
  const params = new URLSearchParams(search);
  const parse = (key, fallback) => {
    const raw = params.get(key);
    if (raw === null || raw.trim() === '') return fallback;
    if (!/^\d+$/.test(raw.trim())) return fallback;
    const value = Number(raw.trim());
    return Number.isSafeInteger(value) ? value : fallback;
  };
  return {
    dimSeconds: parse('dim', DEFAULT_IDLE_DIM_S),
    offSeconds: parse('off', DEFAULT_IDLE_OFF_S),
  };
}

/**
 * One message of the live WebSocket: `snapshot`, `heartbeat`, `slots` (the spools in the slots, with the event that
 * changed them or `null`), `plug` (the printer's smart plug, as `GET /api/plug` answers), `ignored` for an unknown
 * type, `invalid` otherwise.
 */
export function parseLiveMessage(text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return { type: 'invalid' };
  }
  if (message === null || typeof message !== 'object' || typeof message.type !== 'string') {
    return { type: 'invalid' };
  }
  if (message.type === 'snapshot') {
    const snapshot = message.snapshot;
    return snapshot !== null && typeof snapshot === 'object'
      ? { type: 'snapshot', snapshot }
      : { type: 'invalid' };
  }
  if (message.type === 'heartbeat') return { type: 'heartbeat' };
  if (message.type === 'slots') {
    if (!Array.isArray(message.slots)) return { type: 'invalid' };
    const event = message.event !== null && typeof message.event === 'object' ? message.event : null;
    return { type: 'slots', slots: message.slots, event, freshness: slotFreshness(message) };
  }
  if (message.type === 'plug') {
    const plug = message.plug;
    return plug !== null && typeof plug === 'object' && !Array.isArray(plug)
      ? { type: 'plug', plug }
      : { type: 'invalid' };
  }
  return { type: 'ignored' };
}

/** `ok` for a snapshot this page can read, `newer` for a later major version, `invalid` otherwise. */
export function checkVersion(snapshot) {
  const version = snapshot?.schema_version;
  if (!Number.isInteger(version)) return 'invalid';
  if (version === SNAPSHOT_VERSION) return 'ok';
  return version > SNAPSHOT_VERSION ? 'newer' : 'invalid';
}

/** Wait before reconnect attempt `attempt` (0 for the first): 1 s, 2 s, 4 s … at most 30 s. */
export function reconnectDelay(attempt) {
  const steps = Math.max(0, Math.min(Math.floor(attempt), 10));
  return Math.min(1000 * 2 ** steps, 30_000);
}

/** Minutes as `1 h 20 min`, `45 min`, `2 h`. */
export function formatDuration(minutes) {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** Seconds formatted as `1 h 20 min`, `12 min`, `< 1 min`. */
export function formatSeconds(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds > 0 && seconds < 60) return '< 1 min';
  return formatDuration(seconds / 60);
}

/** Grams formatted as `38 g` (whole grams above 10, 1 decimal below 10). */
export function formatGrams(grams, lang) {
  if (typeof grams !== 'number' || !Number.isFinite(grams) || grams < 0) return null;
  const digits = grams > 0 && grams < 10 ? 1 : 0;
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(grams)} g`;
}

/** A temperature as `219 / 220 °C`, or `25 °C` while heating is off; `null` for an unknown value. */
export function formatTemperature(temperature) {
  if (!temperature || typeof temperature.current !== 'number') return null;
  const current = Math.round(temperature.current);
  const target = typeof temperature.target === 'number' ? Math.round(temperature.target) : 0;
  return target > 0 ? `${current} / ${target} °C` : `${current} °C`;
}

/** A percentage as `64 %`. */
export function formatPercent(value, lang) {
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: 0 }).format(value)} %`;
}

/**
 * A point in time as a clock, `14:35`, with the date in front when it is not on the day of `now`: `20.12. 14:35`
 * (de), `12/20 14:35` (en). `null` for a missing or unreadable time.
 */
export function formatClock(value, now, lang, timeZone) {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  const options = { timeZone };
  const clock = new Intl.DateTimeFormat(lang, {
    ...options,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const day = new Intl.DateTimeFormat(lang, { ...options, day: '2-digit', month: '2-digit' });
  const sameDay =
    day.format(date) === day.format(now) && Math.abs(date.getTime() - now.getTime()) < 86_400_000;
  if (sameDay) return clock.format(date);
  const datePart = lang === 'de' ? `${day.format(date).replace(/\.$/, '')}.` : day.format(date);
  return `${datePart} ${clock.format(date)}`;
}

/** When the print is expected to end: the snapshot's time plus the printer's estimate. */
export function expectedEnd(generatedAt, remainingMinutes) {
  const at = Date.parse(generatedAt);
  if (Number.isNaN(at) || typeof remainingMinutes !== 'number') return null;
  return new Date(at + remainingMinutes * 60_000);
}

/**
 * The printer's name for a slot: A1 … A4 for the first AMS, B1 … for the second, HT1 … for AMS HT (`unitId >= 128`).
 */
export function slotLabel(unitId, slot) {
  if (unitId >= 128) return `HT${unitId - 127}`;
  const letter = unitId >= 0 && unitId < 26 ? String.fromCharCode(65 + unitId) : `${unitId + 1}-`;
  return `${letter}${slot + 1}`;
}

/** Label of an AMS unit header (`AMS 1`, `HT 1`, or just `AMS` when there is a single standard unit). */
export function unitLabel(unitId, totalUnits, t) {
  if (unitId >= 128) return t.amsHt(unitId - 127);
  if (totalUnits <= 1 && unitId === 0) return t.ams;
  return t.amsUnit(unitId + 1);
}

/** Maps an `ams_mapping2` entry `{ ams_id, slot_id }` to a slot label (`A1`, `HT1`, `Ext`) or `null` when unused. */
export function formatMappingTarget(entry, t) {
  if (!entry || typeof entry.ams_id !== 'number' || typeof entry.slot_id !== 'number') return null;
  if (entry.ams_id === 255 && entry.slot_id === 255) return null;
  if (entry.ams_id === 255) return t.externalShort;
  return slotLabel(entry.ams_id, entry.slot_id);
}

/** A colour of the snapshot (`#RRGGBB` or `#RRGGBBAA`) as CSS, or `null`; nothing else reaches a style. */
export function cssColor(hex) {
  return typeof hex === 'string' && /^#[0-9A-F]{6}([0-9A-F]{2})?$/i.test(hex) ? hex : null;
}

/** True when a valid `#RRGGBB[AA]` hex colour is very dark and needs a subtle light rim on dark surfaces. */
export function isDarkColor(hex) {
  const valid = cssColor(hex);
  if (!valid) return false;
  const r = parseInt(valid.slice(1, 3), 16);
  const g = parseInt(valid.slice(3, 5), 16);
  const b = parseInt(valid.slice(5, 7), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 58;
}

/** Short printer display name from `firmware.modules` `ota.product` (e.g. `Bambu Lab P2S` -> `P2S`), fallback `bruno`. */
export function printerDisplayName(snapshot) {
  const modules = snapshot?.firmware?.modules;
  if (Array.isArray(modules)) {
    const ota = modules.find(
      (m) => m && m.name === 'ota' && typeof m.product === 'string' && m.product.trim(),
    );
    if (ota) {
      const stripped = ota.product.trim().replace(/^Bambu\s+Lab\s+/i, '');
      return stripped || ota.product.trim();
    }
  }
  return 'bruno';
}

/** Human-readable job title without the `.gcode.3mf` / `.3mf` suffix; adds plate number if `plate > 1`. */
export function jobDisplayName(job, t) {
  if (!job || typeof job.filename !== 'string') return t.unknownValue;
  const base =
    job.filename
      .replace(/\.gcode\.3mf$/i, '')
      .replace(/\.3mf$/i, '')
      .trim() || job.filename;
  if (typeof job.plate === 'number' && job.plate > 1) return `${base} · ${t.plateNumber(job.plate)}`;
  return base;
}

/** Active queue job (`UPLOADING`, `STARTING`, `PRINTING`, `PAUSED`), if any. */
export function selectActiveJob(queue) {
  const jobs = queue?.jobs;
  if (!Array.isArray(jobs)) return null;
  return jobs.find((job) => job && ACTIVE_JOB_STATUSES.has(job.status)) ?? null;
}

/** All `QUEUED` jobs sorted by `queue_position` ascending. */
export function selectQueuedJobs(queue) {
  const jobs = queue?.jobs;
  if (!Array.isArray(jobs)) return [];
  return jobs
    .filter((job) => job && job.status === 'QUEUED')
    .sort(
      (a, b) => (a.queue_position ?? Number.MAX_SAFE_INTEGER) - (b.queue_position ?? Number.MAX_SAFE_INTEGER),
    );
}

/**
 * The next job to surface first: the first released job whose pre-flight passed (matching `decide()`), otherwise
 * the first queued job in queue order, otherwise `null`.
 */
export function selectNextJob(queue) {
  const queued = selectQueuedJobs(queue);
  if (queued.length === 0) return null;
  return queued.find((job) => !job.on_hold && job.preflight === 'passed') ?? queued[0];
}

/** The queued job that will start immediately once the plate is confirmed clear, or `null`. */
export function willStartAfterConfirm(queue) {
  const queued = selectQueuedJobs(queue);
  return queued.find((job) => !job.on_hold && job.preflight === 'passed') ?? null;
}

/** The ended job referenced by `queue.plate.last_job_id`, or `null`. */
export function selectLastJob(queue) {
  const lastId = queue?.plate?.last_job_id;
  if (typeof lastId !== 'number' || !Array.isArray(queue?.jobs)) return null;
  return queue.jobs.find((job) => job && job.id === lastId) ?? null;
}

// --- running the queue from the panel ---------------------------------------------------------------------------
//
// The panel releases, holds, moves, queues again and deletes jobs through the same routes as the app. These helpers
// only decide what the panel offers and how it words it; the bridge still decides (`queue.release` runs the release
// pre-flight again, and a released job starts only once the plate is clear – docs/QUEUE.md).

/** How many ended jobs the history lists. */
export const HISTORY_LIMIT = 20;

/** The wait reasons of `GET /api/queue` that keep any job from starting right now. */
const START_BLOCKERS = new Set([
  'job_active',
  'printer_offline',
  'printer_busy',
  'plate_unknown',
  'plate_occupied',
]);

/** The ended jobs, latest first (`finished_at`, else `updated_at`, then the id), at most `limit`. */
export function selectHistoryJobs(queue, limit = HISTORY_LIMIT) {
  const jobs = queue?.jobs;
  if (!Array.isArray(jobs)) return [];
  const endedAt = (job) => {
    const at = Date.parse(job.finished_at ?? job.updated_at ?? '');
    return Number.isNaN(at) ? 0 : at;
  };
  return jobs
    .filter((job) => job && ENDED_JOB_STATUSES.has(job.status))
    .sort((a, b) => endedAt(b) - endedAt(a) || (b.id ?? 0) - (a.id ?? 0))
    .slice(0, Math.max(0, limit));
}

/**
 * Whether a queued job would start right now if it were released (or, for a released job, whether it is the one
 * that starts next), from the queue's decision and plate and the live snapshot: `{ startsNow, reason }`. `reason` is
 * a key of `t.startWaits` while it would wait: `job_active`, `printer_offline`, `printer_busy` (also a state the
 * panel does not know), `usb_stick_missing` (the printer reports no stick: the start would be refused, and the gate
 * does not say so), `plate_unknown`, `plate_occupied`, or `other_job_next` (a released job ahead of it, or the
 * queue already starting another one). Releasing never starts anything by itself: the bridge's queue runner does,
 * and only while the plate is clear.
 */
export function startOutlook(job, queue, snapshot) {
  const wait = (reason) => ({ startsNow: false, reason });
  if (!job || job.status !== 'QUEUED') return { startsNow: false, reason: null };
  if (selectActiveJob(queue)) return wait('job_active');
  const decision = queue?.decision;
  if (decision?.action === 'wait' && START_BLOCKERS.has(decision.reason)) return wait(decision.reason);
  // The live snapshot can be fresher than the last queue overview.
  if (!snapshot?.connection?.reachable) return wait('printer_offline');
  if (!READY_STATES.has(snapshot.state)) return wait('printer_busy');
  // Only a reported "no stick": an unknown one (`null`) is left to the start's own pre-flight.
  if (snapshot.usb_stick === false) return wait('usb_stick_missing');
  const plate = queue?.plate?.state ?? snapshot.plate?.state ?? 'unknown';
  if (plate === 'unknown') return wait('plate_unknown');
  if (plate !== 'clear') return wait('plate_occupied');
  const queued = selectQueuedJobs(queue);
  const index = queued.findIndex((other) => other.id === job.id);
  const ahead = queued.slice(0, index === -1 ? queued.length : index);
  if (ahead.some((other) => !other.on_hold && other.preflight === 'passed')) return wait('other_job_next');
  if (decision?.action === 'start' && decision.job_id !== job.id) return wait('other_job_next');
  return { startsNow: true, reason: null };
}

/** The warnings of the job's last pre-flight. */
export function preflightWarnings(job) {
  const warnings = job?.preflight_result?.warnings;
  return Array.isArray(warnings) ? warnings.filter((w) => w && typeof w === 'object') : [];
}

/**
 * What releasing the job does, for a queued job on hold whose pre-flight passed: `start` when it would start right
 * away (`startOutlook`), otherwise `release`; `null` for any other job (released, blocked, pending, not queued).
 */
export function releaseAction(job, outlook) {
  if (!job || job.status !== 'QUEUED' || !job.on_hold || job.preflight !== 'passed') return null;
  return outlook?.startsNow ? 'start' : 'release';
}

/**
 * The one button of a queued job's card: `start` or `release` (`releaseAction`), or `review` when the pre-flight
 * passed with warnings – the card then opens the details, so the warnings are seen before the release; `null`
 * without a button.
 */
export function cardAction(job, outlook) {
  const action = releaseAction(job, outlook);
  if (action === null) return null;
  return preflightWarnings(job).length > 0 ? 'review' : action;
}

/** Whether a queued job can move one place up or down (not at the ends of the queue). */
export function moveOptions(job, queue) {
  if (!job || job.status !== 'QUEUED') return { up: false, down: false };
  const queued = selectQueuedJobs(queue);
  const index = queued.findIndex((other) => other.id === job.id);
  if (index === -1) return { up: false, down: false };
  return { up: index > 0, down: index < queued.length - 1 };
}

/**
 * Why the bridge put a job back on hold, for the card (short) or the details (`long`); a reason this page does not
 * know yet reads generically. `null` without one.
 */
export function holdReasonText(reason, t, long = false) {
  if (typeof reason !== 'string' || reason === '') return null;
  const known = long ? t.holdReasonsLong : t.holdReasons;
  if (Object.hasOwn(known, reason)) return known[reason];
  return long ? t.holdReasonUnknownLong : t.holdReasonUnknown;
}

/** Why a job ended without a finished print; an unknown reason reads generically. `null` without one. */
export function failureReasonText(reason, t) {
  if (typeof reason !== 'string' || reason === '') return null;
  return Object.hasOwn(t.failureReasons, reason) ? t.failureReasons[reason] : t.failureReasonUnknown;
}

/** Prefix of the `details` paths that carry the blockers of a refused release. */
const PREFLIGHT_DETAIL_PREFIX = 'preflight.';

/**
 * What a refused release means, from the refusal (`{ status, message, details }`) and the job as the queue shows it
 * after the refusal (fetched again): `{ kind, message, blockers }` with `kind`
 * - `blocked`: the fresh pre-flight is blocked; `blockers` from the refusal's `details`, else from the job;
 * - `mapping_changed`: it passed with another filament mapping and stays on hold; a second release releases it;
 * - `gone`: the job is no longer waiting in the queue (it started, ended or was deleted);
 * - `error`: anything else (the bridge's message with "Try again").
 * `message` is the bridge's localised text, or `null` without one.
 */
export function releaseRefusal(error, job) {
  const message = typeof error?.message === 'string' && error.message ? error.message : null;
  const status = error?.status;
  // Since release-seen-mapping a refusal of what the person saw carries the job as it is now: it decides.
  const conflictJob = status === 409 ? refusedReleaseJob(error) : null;
  if (conflictJob) job = conflictJob;
  const queued = Boolean(job) && job.status === 'QUEUED';
  if (status === 409 && queued) {
    const details = Array.isArray(error.details) ? error.details : [];
    const fromDetails = details
      .filter((d) => typeof d?.path === 'string' && d.path.startsWith(PREFLIGHT_DETAIL_PREFIX))
      .map((d) =>
        typeof d.message === 'string' && d.message ? d.message : d.path.slice(PREFLIGHT_DETAIL_PREFIX.length),
      );
    if (fromDetails.length > 0) return { kind: 'blocked', message, blockers: fromDetails };
    if (conflictJob) return { kind: 'mapping_changed', message, blockers: [] };
    if (job.preflight === 'blocked') {
      const blockers = Array.isArray(job.preflight_result?.blockers) ? job.preflight_result.blockers : [];
      return {
        kind: 'blocked',
        message,
        blockers: blockers.map((b) => b?.message || b?.code).filter(Boolean),
      };
    }
    if (job.on_hold && job.preflight === 'passed') return { kind: 'mapping_changed', message, blockers: [] };
  }
  if ((status === 404 || status === 409) && !queued) return { kind: 'gone', message, blockers: [] };
  return { kind: 'error', message, blockers: [] };
}

/** The job a 409 of a release carries (`ReleaseConflict.job`), or `null` (a bridge before release-seen-mapping). */
export function refusedReleaseJob(error) {
  const job = error?.job;
  return job !== null && typeof job === 'object' && Number.isInteger(job.id) ? job : null;
}

/**
 * The body of a release (`POST /api/jobs/{id}/release`): the job's `preflight_fingerprint` as the person was shown
 * it – the same job object the card or the details drew – so the bridge releases only what was seen,
 * `power_off_after` as the details' switch showed it (`powerOffAfter` a boolean; left out from a card, which keeps
 * the job's value) and `acknowledge_runout` (`acknowledgeRunout` a boolean: `false` asks the bridge for the
 * run-out prompt, `true` after the person confirmed it); `undefined` (no body, as before) with none of them.
 */
export function releaseBody(job, powerOffAfter = undefined, acknowledgeRunout = undefined) {
  const value = job?.preflight_fingerprint;
  const body = {};
  if (typeof value === 'string' && value.length > 0 && value.length <= 400)
    body.preflight_fingerprint = value;
  if (typeof powerOffAfter === 'boolean') body.power_off_after = powerOffAfter;
  if (typeof acknowledgeRunout === 'boolean') body.acknowledge_runout = acknowledgeRunout;
  return Object.keys(body).length > 0 ? body : undefined;
}

/** Whether a value is one of the bridge's run-out forecasts (`RunoutForecast`). */
function isRunoutForecast(entry) {
  const target = entry?.target;
  const grams = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  return (
    entry !== null &&
    typeof entry === 'object' &&
    (target?.kind === 'external' ||
      (target?.kind === 'ams' && Number.isInteger(target.unit) && Number.isInteger(target.slot))) &&
    grams(entry.remaining_grams) &&
    grams(entry.needed_grams) &&
    grams(entry.ahead_grams)
  );
}

/**
 * The forecast of a release refused for the run-out prompt (409, `ReleaseConflict.runout`, to-do
 * `release-runout-prompt`): the spools the job is expected to empty, or `null` for any other answer.
 */
export function runoutRefusal(error) {
  if (error?.status !== 409 || !Array.isArray(error.runout)) return null;
  const runout = error.runout.filter(isRunoutForecast);
  return runout.length > 0 ? runout : null;
}

/**
 * The lines of the run-out prompt, one per spool: the slot (`A1`, `Ext`), the filament there (the name the slot
 * reports in `snapshot`, else the material the pre-flight read there, else the file's), what is left on it and what
 * the queue up to this job needs from it (`queue` wording when jobs before it take from it too, else the job's own);
 * a Bambu estimate is marked.
 */
export function runoutLines(runout, job, t, lang, snapshot = null) {
  const entries = Array.isArray(job?.preflight_result?.filaments) ? job.preflight_result.filaments : [];
  const sameTarget = (a, b) =>
    a?.kind === b?.kind && (a?.kind === 'external' || (a?.unit === b?.unit && a?.slot === b?.slot));
  return (Array.isArray(runout) ? runout : []).filter(isRunoutForecast).map((forecast) => {
    const { target } = forecast;
    const slot = target.kind === 'external' ? t.externalShort : slotLabel(target.unit, target.slot);
    const entry = entries.find((e) => e && sameTarget(e.target, target));
    const tray =
      target.kind === 'external'
        ? snapshot?.external_spool
        : (Array.isArray(snapshot?.ams) ? snapshot.ams : [])
            .find((unit) => unit?.id === target.unit)
            ?.trays?.find((candidate) => candidate?.slot === target.slot);
    const material =
      (typeof tray?.name === 'string' && tray.name) ||
      (typeof entry?.target_material === 'string' && entry.target_material) ||
      (typeof entry?.type === 'string' && entry.type) ||
      t.unknownValue;
    const left = formatGrams(forecast.remaining_grams, lang);
    const needed = formatGrams(forecast.needed_grams + forecast.ahead_grams, lang);
    const line = t.runoutLine(slot, material, left, needed, forecast.ahead_grams > 0);
    return forecast.estimated === true ? `${line} (${t.runoutEstimated})` : line;
  });
}

/**
 * The switch "Power off after the print" of a job (owner, 2026-12-19): `null` when it is not shown – no plug set up
 * (`plug.configured`), no job, or the job ended –, else `{ on, busy, skipped }`: on as the job says
 * (`power_off_after`), or as the change under way for it sets it (`pending`: `{ jobId, value }`, `busy` then);
 * `skipped` while it is on and another job of `queue` is released to follow it (`QUEUED`, not on hold, and for a
 * queued job behind it in the queue: `queue_position` greater – one ahead prints first and is gone by its end): the
 * bridge leaves the plug on then, so the queue goes on. The bridge switches the plug off after the job completed, once the
 * nozzle has cooled down; it changes until the job ends, also while it prints.
 */
export function powerOffAfterView(job, plug, pending = null, queue = null) {
  if (plug?.configured !== true || !job || !Number.isInteger(job.id)) return null;
  if (job.status !== 'QUEUED' && !ACTIVE_JOB_STATUSES.has(job.status)) return null;
  const mine = pending !== null && pending?.jobId === job.id;
  const on = mine ? pending.value === true : job.power_off_after === true;
  const jobs = Array.isArray(queue?.jobs) ? queue.jobs : [];
  // The running job: every released job follows it; a queued one: only those behind it.
  const follows = (other) =>
    job.status !== 'QUEUED' ||
    (Number.isInteger(job.queue_position) &&
      Number.isInteger(other.queue_position) &&
      other.queue_position > job.queue_position);
  const skipped =
    on &&
    jobs.some(
      (other) =>
        other &&
        other.id !== job.id &&
        other.status === 'QUEUED' &&
        other.on_hold === false &&
        follows(other),
    );
  return { on, busy: mine, skipped };
}

/**
 * How long Start and Release stay inert after the bridge refused a release and sent the job as it is now: the new
 * mapping or warning is in view before any tap can release it (a second tap of a double tap lands 300–600 ms later,
 * past the general TAP_ABSORB_MS).
 */
export const RELEASE_REFUSED_INERT_MS = 1_500;

/** Whether Start and Release are held back at `nowMs` (`untilMs`: the refusal's time plus RELEASE_REFUSED_INERT_MS). */
export function releaseInert(untilMs, nowMs) {
  return Number.isFinite(untilMs) && Number.isFinite(nowMs) && nowMs < untilMs;
}

/**
 * What the button of a job's work view sends: for the error view the failed run's action with the job as the person
 * saw it when they started that run (`work.shownJob`) – never the job drawn since, whose fingerprint a re-check may
 * have changed meanwhile, so that a changed mapping or a new warning comes back as a refusal with the job instead of
 * a release nobody saw; for the delete confirm `delete`; for the run-out prompt (`confirm-runout`) its release with
 * `acknowledgeRunout: true`. `{ action, shownJob, acknowledgeRunout? }`, or `null` without such a view.
 */
export function jobRetry(work) {
  if (!work || typeof work !== 'object') return null;
  if (work.kind === 'confirm-delete') return { action: 'delete', shownJob: null };
  // The run-out prompt confirmed: the same release, with the job as it was shown, acknowledged.
  if (work.kind === 'confirm-runout' && (work.action === 'release' || work.action === 'start')) {
    return { action: work.action, shownJob: work.shownJob ?? null, acknowledgeRunout: true };
  }
  if (work.kind === 'error' && typeof work.action === 'string' && work.action) {
    // A confirmed release that failed is tried again as confirmed: the prompt was seen.
    return work.acknowledgeRunout === true
      ? { action: work.action, shownJob: work.shownJob ?? null, acknowledgeRunout: true }
      : { action: work.action, shownJob: work.shownJob ?? null };
  }
  return null;
}

/** The queue answer with `job` in place of the job of the same id (unchanged without one). */
export function withJob(queue, job) {
  if (!queue || !Array.isArray(queue.jobs) || !Number.isInteger(job?.id)) return queue;
  if (!queue.jobs.some((other) => other?.id === job.id)) return queue;
  return { ...queue, jobs: queue.jobs.map((other) => (other?.id === job.id ? job : other)) };
}

/** Whether an ended job can be queued again: its file is still stored (`has_file`; a bridge without it: yes). */
export function canRequeue(job) {
  return job?.has_file !== false;
}

/**
 * The state word of the active print: the printer's stage (`stage.label`, in the page's language) while it prepares
 * or prints – levelling the bed, heating the nozzle, cleaning the chamber air after the last layer – instead of the
 * coarse state; `null` (the state word as before) while paused, without a stage, and for `none` and `printing`.
 */
export function stageWord(snapshot, lang) {
  if (snapshot?.state !== 'printing' && snapshot?.state !== 'preparing') return null;
  const stage = snapshot.stage;
  if (!stage || stage.name === 'none' || stage.name === 'printing') return null;
  const label = typeof stage.label === 'string' ? stage.label.trim() : '';
  return label ? label.toLocaleLowerCase(lang) : null;
}

/** A quiet word when the printer runs another firmware than the bridge was tested with, else `null`. */
export function firmwareWord(snapshot, t) {
  const status = snapshot?.firmware?.check?.status;
  return status === 'older' || status === 'newer' ? t.firmwareOther[status] : null;
}

/**
 * What a job's last pre-flight says, as a key: its state, the codes of its blockers and warnings and the filament
 * mapping. A refused release's note in the details stays only while this key is the one it was shown with.
 */
export function preflightKey(job) {
  const result = job?.preflight_result ?? null;
  const codes = (list) => (Array.isArray(list) ? list.map((item) => item?.code ?? null) : []);
  return JSON.stringify([
    job?.preflight ?? null,
    result?.status ?? null,
    codes(result?.blockers),
    codes(result?.warnings),
    result?.print_mapping ?? null,
  ]);
}

/**
 * What the bridge's automatic re-check looks at in the snapshot, as a key: the plate type, the nozzle, and the
 * filaments in the AMS slots and on the external holder (present, material, colour, filament id). When it changes
 * the panel reads the queue at once and again after the re-check, so that a card shows the result and the mapping
 * the re-check gave.
 */
export function recheckKey(snapshot) {
  const filament = (f) => [
    f?.present ?? null,
    f?.material ?? null,
    f?.color_hex ?? null,
    f?.filament_id ?? null,
  ];
  const units = Array.isArray(snapshot?.ams)
    ? snapshot.ams.filter((unit) => unit && typeof unit === 'object')
    : [];
  return JSON.stringify([
    snapshot?.plate?.type ?? null,
    snapshot?.nozzle_diameter ?? null,
    [...units]
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
      .map((unit) => [
        unit.id ?? null,
        (Array.isArray(unit.trays) ? unit.trays.filter((tray) => tray && typeof tray === 'object') : [])
          .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0))
          .map((tray) => [tray.slot ?? null, ...filament(tray)]),
      ]),
    snapshot?.external_spool ? filament(snapshot.external_spool) : null,
  ]);
}

// --- taps that land after the layout changed, and job actions that never answer ---------------------------------

/**
 * How long the page swallows taps after the layout under the finger changed: a sheet opened or closed, its view
 * changed (the delete confirm), the queue switched to the history, the top of the queue column changed (the plate
 * gate went away). The second tap of a double tap then never reaches what moved into its place.
 */
export const TAP_ABSORB_MS = 400;

/**
 * Until when taps are swallowed when the layout changes at `nowMs`: `ms` from now, never shorter than a window that
 * is still running (`untilMs`).
 */
export function absorbUntil(untilMs, nowMs, ms = TAP_ABSORB_MS) {
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  const running = Number.isFinite(untilMs) ? untilMs : 0;
  return Math.max(running, now + Math.max(0, Number.isFinite(ms) ? ms : 0));
}

/**
 * How long after its pointer lifted the click of a swallowed pointer is still waited for (Chromium sends it right
 * after the `pointerup`; a pointer that never clicks, e.g. one that moved, is forgotten then).
 */
export const CLICK_AFTER_UP_MS = 500;

/**
 * Which pointers' clicks the page swallows, by pointer id (Chromium gives a click the `pointerId` of the touch or
 * mouse that made it). A pointer is swallowed when it went down on the shield that takes taps, or when it was down
 * while the layout changed under it (a finger on Start while the sheet closed). Its click is swallowed whenever it
 * comes – also after the window of swallowed taps has ended, because Chromium hit-tests the click at the lift, where
 * the shield may be gone and a card's Start may lie. `pointerup` itself is not swallowed: only the ends of holds
 * listen to it, and they must run.
 */
export function createTapGuard() {
  const down = new Set();
  /** Swallowed pointers: id → when it lifted (`null` while still down). */
  const swallowed = new Map();
  return {
    /**
     * A pointer went down; `absorbed` when the shield took it. With `nowMs` it forgets the lifted pointers whose click
     * can no longer come (lifted over CLICK_AFTER_UP_MS ago, e.g. one that moved and never clicked).
     */
    pointerDown(id, absorbed = false, nowMs = undefined) {
      if (Number.isFinite(nowMs)) {
        for (const [other, upAt] of swallowed) {
          if (upAt !== null && nowMs - upAt > CLICK_AFTER_UP_MS) swallowed.delete(other);
        }
      }
      down.add(id);
      if (absorbed) swallowed.set(id, null);
      // A mouse reuses its id: a new press that the shield did not take is a fresh tap.
      else swallowed.delete(id);
    },
    /** The layout changed: every pointer that is down now is swallowed. */
    layoutChanged() {
      for (const id of down) swallowed.set(id, null);
    },
    pointerUp(id, nowMs) {
      down.delete(id);
      if (swallowed.has(id)) swallowed.set(id, nowMs);
    },
    /** A cancelled pointer (it became a scroll) makes no click. */
    pointerCancel(id) {
      down.delete(id);
      swallowed.delete(id);
    },
    /** Whether the click of pointer `id` at `nowMs` is swallowed; a pointer clicks once. */
    click(id, nowMs) {
      if (!swallowed.has(id)) return false;
      const upAt = swallowed.get(id);
      swallowed.delete(id);
      return upAt === null || nowMs - upAt <= CLICK_AFTER_UP_MS;
    },
    /** For tests: the pointers whose click would be swallowed. */
    swallowedIds() {
      return [...swallowed.keys()].sort((a, b) => a - b);
    },
    /** How many pointers are down now (a finger on the display). */
    downCount() {
      return down.size;
    },
  };
}

/**
 * What decides the layout under the finger, as a key: the visible top of the queue column, the open sheets, the
 * job whose details are open and their view (`details`, `confirm-delete`, `error`), the slot details' view, and the
 * queue's view (`queue` or `history`), the top bar's parts that come and go and can be tapped (`bar`: the plug's
 * reading), and the plug sheet's view (`plugView`: whether its note and its switch-off button are shown). Content
 * that changes in place (texts, chips, a busy word) is not part of it.
 */
export function layoutKey({
  top = null,
  sheets = [],
  jobId = null,
  jobView = null,
  slotView = null,
  view = 'queue',
  bar = null,
  plugView = null,
} = {}) {
  return JSON.stringify([top, [...sheets].sort(), jobId, jobView, slotView, view, bar, plugView]);
}

/** Whether the layout changed between two renders; the first render (`previous` `null`) is no change. */
export function layoutChanged(previous, next) {
  return previous !== null && previous !== undefined && previous !== next;
}

/** How long the panel waits for the answer to a job action before it shows the failure with "Try again". */
export const JOB_ACTION_TIMEOUT_MS = 15_000;

/**
 * Where the answer of a job action goes. `run` is the action as it was started (`{ id, action }`), `current` the
 * one under way now (`null` when none), `inspectedJobId` the job whose details are open (`null` when none):
 * - `ignore`: the run is no longer the one under way – the person closed its details, which gives it up, or it
 *   timed out and another started; only the queue, read again, shows what the bridge did;
 * - `details`: the details show its job, or none are open (a card's action opens them for a failure);
 * - `banner`: another job's details are open – an answer never changes the details of another job.
 */
export function jobAnswerTarget(run, current, inspectedJobId) {
  if (!run || run !== current) return 'ignore';
  if (inspectedJobId === null || inspectedJobId === undefined || inspectedJobId === run.id) return 'details';
  return 'banner';
}

/**
 * A failed job action as the panel shows it: `{ status, message, details }` from the bridge's refusal, or – when the
 * panel gave up after `JOB_ACTION_TIMEOUT_MS` – status 0 and the time-out text (the bridge may still carry it out;
 * the queue, read again, shows the outcome).
 */
export function jobActionFailure(error, timedOut, t) {
  if (timedOut) {
    return {
      status: 0,
      message: t.jobTimedOut(Math.round(JOB_ACTION_TIMEOUT_MS / 1000)),
      details: null,
      job: null,
    };
  }
  return {
    status: typeof error?.status === 'number' ? error.status : 0,
    message: typeof error?.apiMessage === 'string' && error.apiMessage ? error.apiMessage : null,
    details: Array.isArray(error?.details) ? error.details : null,
    job: refusedReleaseJob(error),
  };
}

/**
 * Derives which top mode the queue column shows, with `power` of `printerPower` (the plug; `none` without one). A
 * printer that reports is on, whatever the plug says (it may hang on another socket, or the plug's report be wrong):
 * the plug only explains a printer that is out of sight.
 * - `loading`: no snapshot received yet, or the printer is out of sight while the plug is not known yet
 * - `power_off`: the printer is out of sight and the plug freshly says off: the printer is off, which is no alarm
 * - `power_starting`: the plug went on a moment ago and the printer has not reported yet
 * - `offline`: printer unreachable or state `unknown` otherwise
 * - `printing`: printer is preparing/printing/paused, or a queue job is active (`UPLOADING`/`STARTING`/`PRINTING`/`PAUSED`)
 * - `plate_clearance`: printer is reachable and ready, no active job, and plate is `occupied` or `unknown`
 * - `idle`: printer is reachable and ready, no active job, and plate is `clear`
 */
export function derivePanelMode(snapshot, queue, power = 'none') {
  if (!snapshot) return 'loading';
  if (!snapshot.connection?.reachable || snapshot.state === 'unknown') {
    if (power === 'off') return 'power_off';
    if (power === 'starting') return 'power_starting';
    if (power === 'pending') return 'loading';
    return 'offline';
  }
  const activeJob = selectActiveJob(queue);
  if (
    activeJob ||
    snapshot.state === 'preparing' ||
    snapshot.state === 'printing' ||
    snapshot.state === 'paused'
  ) {
    return 'printing';
  }
  const plateState = queue?.plate?.state ?? snapshot.plate?.state ?? 'unknown';
  return plateState === 'clear' ? 'idle' : 'plate_clearance';
}

// --- confirming the plate on a hold ------------------------------------------------------------------------------

/** The hint under a hold button for a hold of `holdMs`: "hold for 1 s", "2 s halten". */
export function holdHintText(holdMs, t, lang) {
  const seconds = new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(holdMs / 1000);
  return t.holdFor(seconds);
}

/** The share of a hold done at `nowMs`, from 0 to 1, for a hold of `holdMs`; 0 for one that has not started. */
export function holdProgress(startMs, nowMs, holdMs = PLATE_HOLD_MS) {
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || !(holdMs > 0)) return 0;
  return Math.max(0, Math.min(1, (nowMs - startMs) / holdMs));
}

/**
 * Display states in which the page is covered (the standby image) or the screen is black: a touch there only wakes
 * the display. A dimmed page stays readable, so a press on a visible button of the gate holds as usual.
 */
const WAKING_POWER_STATES = new Set(['standby', 'off']);

/**
 * What the page does when the kiosk helper's state stream breaks, from the last state it reported: `shield` when the
 * display was `off` or in `standby` – it may still be dark (only the helper switches it on), so the page stays behind
 * the standby shield, and the first touch only reveals it; `awake` when it was `active` or `dimmed` (or never
 * reported): someone can read the page, it works on and runs its own idle timer.
 */
export function streamLossView(lastState) {
  return WAKING_POWER_STATES.has(lastState) ? 'shield' : 'awake';
}

/**
 * How long taps are swallowed when the kiosk helper woke the display out of `standby` or `off` by itself (instead of
 * the 0.32 s after a touch on the page's own shield): the picture may come a moment after the page (HDMI sync), and a
 * finger on its way to wake a dark display or the standby image must only wake it, not act on the page.
 */
export const SELF_WAKE_ABSORB_MS = 1_500;

/**
 * Whether the page comes out of `standby` or `off` without a touch on its own shield – a wake event, or a touch on
 * the black screen that the page never saw: `previous` is the power state the page held before the helper's
 * `active` or `dimmed` (a touch on the shield sets it to `active` itself).
 */
export function wokeByItself(previous) {
  return WAKING_POWER_STATES.has(previous);
}

/**
 * Why a hold on a button of the plate gate may not start (`phase` `start`) or must stop (`keep`), or `null` when it
 * may: `stopped` (no panel token), `busy` (a confirmation is under way), `waking` (the display is in standby or
 * off, so the touch only wakes it: only at the start; a press on the dimmed display holds and wakes it as well),
 * `gate_closed` (the gate is not shown: the printer is out of sight, a job is active or printing, or the plate is
 * clear already – the cases in which the bridge refuses the confirmation).
 * `ctx`: `{ mode, stopped, busy, powerState }` (`mode` of `derivePanelMode`, `powerState` of the kiosk display).
 */
export function plateHoldBlock(ctx, phase = 'start') {
  if (ctx?.stopped) return 'stopped';
  if (ctx?.busy) return 'busy';
  if (phase === 'start' && WAKING_POWER_STATES.has(ctx?.powerState)) return 'waking';
  if (ctx?.mode !== 'plate_clearance') return 'gate_closed';
  return null;
}

/**
 * The outcome a confirmation from the gate records for the print on the plate: **Print failed** (`failed`) records
 * `bad`; **Plate is clear** (`clear`) records `good` for a print that completed and nothing for one that failed or
 * was cancelled (its status says so already). `null` without a print of the queue on the plate.
 */
export function plateConfirmOutcome(lastJob, button) {
  if (!lastJob || typeof lastJob !== 'object') return null;
  if (button === 'failed') return 'bad';
  return lastJob.status === 'COMPLETED' ? 'good' : null;
}

// --- the printer's smart plug (AP-44) ------------------------------------------------------------------------------
//
// The plug belongs to an MQTT bridge on the server; the bruno bridge reads it and switches it (`GET /api/plug`,
// `POST /api/plug/switch`, the live `plug` message). Both switches are a hold of 2 s at the panel (PLUG_HOLD_MS; it
// stands at the printer, owner, 2026-12-18). Switching off is never refused for a hot printer or a high power (owner,
// 2026-12-19): what it would do now stands under the button as hints (`switch.off_warnings`). Only while the printer
// prints or a job is active does it take a hold of 10 s (`switch.off_hold` `emergency`): an emergency stop that a
// stray touch never sets off.

/** How long after the plug went on the panel shows "starting" while the printer has not reported (boot: ~1 min). */
export const PRINTER_BOOT_MS = 180_000;

/** How long "Switch the printer off" is held while the printer prints: the emergency stop (owner, 2026-12-19). */
export const EMERGENCY_OFF_HOLD_MS = 10_000;

/**
 * How switching off is held now: `emergency` (EMERGENCY_OFF_HOLD_MS, sent with `emergency: true`) while the printer
 * prints or a job is active – as the bridge says (`switch.off_hold`), or as the panel sees it (`mode` `printing`) –,
 * otherwise `normal` (PLUG_HOLD_MS).
 */
export function plugOffHold(plug, mode) {
  return plug?.switch?.off_hold === 'emergency' || mode === 'printing' ? 'emergency' : 'normal';
}

/** The length of a switch-off hold of the kind `hold` (`plugOffHold`). */
export function plugOffHoldMs(hold) {
  return hold === 'emergency' ? EMERGENCY_OFF_HOLD_MS : PLUG_HOLD_MS;
}

/**
 * The hints under the switch-off, most important first: the bridge's `switch.off_warnings` as texts of
 * `t.plug.offWarnings`; an unknown code is left out.
 */
export function plugOffWarnings(plug, t) {
  const codes = plug?.switch?.off_warnings;
  if (!Array.isArray(codes)) return [];
  return codes
    .filter((code) => Object.hasOwn(t.plug.offWarnings, code))
    .map((code) => t.plug.offWarnings[code]);
}

/**
 * The text of a refused switch for the plug sheet: for a 409 `plug.off_needs_emergency` (a print began during a 2 s
 * hold) its first detail – the bridge's "hold for 10 s" –, since the hints under the button already name the rest;
 * otherwise the bridge's message, or `null`.
 */
export function plugSwitchFailure(message, details) {
  const first = Array.isArray(details) ? details[0] : null;
  if (first?.path === 'plug.off_needs_emergency' && typeof first.message === 'string' && first.message) {
    return first.message;
  }
  return typeof message === 'string' && message ? message : null;
}

const plugOn = (plug) => plug?.state === 'on' || plug?.switch?.pending === 'on';

/**
 * Why the plug cannot be switched at all now, or `null` when it can: the bridge's own reason (`switch.unavailable`),
 * or – from an answer without it – `not_configured` without a plug, `broker_unreachable`, `unavailable` (the MQTT
 * bridge or the plug offline).
 */
export function plugUnavailable(plug) {
  if (!plug || typeof plug !== 'object' || plug.configured !== true) return 'not_configured';
  if (plug.switch && typeof plug.switch === 'object' && 'unavailable' in plug.switch) {
    return typeof plug.switch.unavailable === 'string' ? plug.switch.unavailable : null;
  }
  if (plug.broker_connected === false) return 'broker_unreachable';
  if (plug.bridge_online === false || plug.available === false) return 'unavailable';
  return null;
}

/**
 * What the plug says of the printer's power, for the panel's mode (`derivePanelMode`). A printer that reports (reachable,
 * its state known) is `on`, whatever the plug says: it may hang on another socket, or the plug's report be wrong, and
 * hiding pause and stop of a print that runs would be worse than missing an "off". Otherwise:
 * - `pending`: the plug's status has not been read yet (`loaded` false);
 * - `none`: no plug, its state never reported, or an `off` that is stale: the panel behaves as without one;
 * - `off`: the plug freshly reports off;
 * - `starting`: a switch on is under way, or the plug is on and the panel saw it go on less than PRINTER_BOOT_MS ago
 *   (`onSinceMs`, on the clock of `nowMs`);
 * - `on`: otherwise – a printer out of sight on a plug that is on is a real "unreachable".
 */
export function printerPower(plug, snapshot, { loaded = true, onSinceMs = null, nowMs = 0 } = {}) {
  if (!loaded) return 'pending';
  if (!plug || typeof plug !== 'object' || plug.configured !== true) return 'none';
  const reachable = snapshot?.connection?.reachable === true && snapshot.state !== 'unknown';
  if (reachable) return 'on';
  if (plug.switch?.pending === 'on') return 'starting';
  if (plug.state === 'off') return plug.state_stale === true ? 'none' : 'off';
  if (plug.state !== 'on') return 'none';
  const since = typeof onSinceMs === 'number' ? nowMs - onSinceMs : Number.NaN;
  return since >= 0 && since < PRINTER_BOOT_MS ? 'starting' : 'on';
}

/**
 * Whether `next` shows the plug going on after `previous`, so that the panel notes the time for `printerPower`: a
 * switch on just published (also on a page that never saw the plug off), or `on` after a reported `off`.
 */
export function plugWentOn(previous, next) {
  if (!plugOn(next)) return false;
  if (next.switch?.pending === 'on' && previous?.switch?.pending !== 'on') return true;
  return previous?.state === 'off' && !plugOn(previous);
}

/**
 * The text of a wait for an unreachable printer as the plug explains it, or `null` to keep the panel's own:
 * `printer_offline` while the plug is off or the printer starts is no alarm – "printer off", "printer starting".
 * `kind` `wait` for a job's start, `slot` for a slot's action.
 */
export function powerReasonText(reason, power, t, kind = 'wait') {
  if (reason !== 'printer_offline') return null;
  if (power === 'off') return kind === 'slot' ? t.power.slotOff : t.power.waitOff;
  if (power === 'starting') return kind === 'slot' ? t.power.slotStarting : t.power.waitStarting;
  return null;
}

function formatNumber(value, lang, digits, fixed = false) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return new Intl.NumberFormat(lang, {
    maximumFractionDigits: digits,
    minimumFractionDigits: fixed ? digits : 0,
  }).format(value);
}

/** Watts as the panel shows them: `13 W`, below 10 W with one decimal (`4,2 W`); `null` without a value. */
export function formatWatts(watts, lang) {
  if (typeof watts !== 'number' || !Number.isFinite(watts) || watts < 0) return null;
  return `${formatNumber(watts, lang, watts < 10 ? 1 : 0)} W`;
}

/** Kilowatt hours with two decimals, without the unit (`0,48`); `null` without a value. */
export function formatKwh(kwh, lang) {
  return formatNumber(kwh, lang, 2, true);
}

/**
 * The plug in the top bar beside the printer's state, or `null` when nothing is shown (no plug; the plug off or a
 * switch on under way – the main area says so; a state never reported): `{ text, tone, tappable }` – the power it
 * draws while on (`quiet`, `muted` when the value is stale; a tap opens the plug sheet), a switch off under way,
 * or `plug offline` (`muted`, no tap) when the plug or its MQTT bridge cannot be reached.
 */
export function plugReading(plug, t, lang) {
  if (!plug || typeof plug !== 'object' || plug.configured !== true) return null;
  if (plugUnavailable(plug) !== null) return { text: t.plug.offline, tone: 'muted', tappable: false };
  if (plug.switch?.pending === 'off') return { text: t.plug.pendingOff, tone: 'quiet', tappable: true };
  if (plug.state !== 'on' || plug.switch?.pending === 'on') return null;
  return {
    text: formatWatts(plug.power_w, lang) ?? t.plug.on,
    tone: plug.state_stale === true ? 'muted' : 'quiet',
    tappable: true,
  };
}

/**
 * Why a hold on "Switch the printer off" may not start (`phase` `start`) or must stop (`keep`), or `null` when it
 * may: `stopped` (no panel token), `busy` (a switch is under way), `waking` (the display is in standby or off: only
 * at the start, as the plate's hold), `off` (no plug, or it is not on), `refused` (the plug cannot be switched:
 * `switch.can_off` false, its reason in `switch.unavailable`), `hold_changed` (only while held: a hold begun as a
 * normal one, `startedAs`, while the printer began to print – the off needs the emergency hold now).
 * `ctx`: `{ plug, mode, stopped, busy, powerState, startedAs }`.
 */
export function plugOffBlock(ctx, phase = 'start') {
  if (ctx?.stopped) return 'stopped';
  if (ctx?.busy) return 'busy';
  if (phase === 'start' && WAKING_POWER_STATES.has(ctx?.powerState)) return 'waking';
  const plug = ctx?.plug;
  if (!plug || plug.configured !== true || plug.state !== 'on' || plug.switch?.pending === 'off')
    return 'off';
  if (plug.switch?.can_off !== true) return 'refused';
  if (phase === 'keep' && ctx.startedAs === 'normal' && plugOffHold(plug, ctx.mode) === 'emergency') {
    return 'hold_changed';
  }
  return null;
}

/**
 * Why a hold on the off view's "Switch the printer on" may not start (`phase` `start`) or must stop (`keep`), or
 * `null` when it may: `stopped`, `busy` (a switch is under way), `waking` (only at the start), `not_off` (the
 * off view is not shown: the printer reports, starts or is unreachable on a plug that is on), `refused` (the plug
 * cannot be switched now, or a switch on is under way). `ctx`: `{ plug, mode, stopped, busy, powerState }`.
 */
export function plugOnBlock(ctx, phase = 'start') {
  if (ctx?.stopped) return 'stopped';
  if (ctx?.busy) return 'busy';
  if (phase === 'start' && WAKING_POWER_STATES.has(ctx?.powerState)) return 'waking';
  if (ctx?.mode !== 'power_off') return 'not_off';
  const sw = ctx.plug?.switch;
  if (sw?.can_on !== true || sw?.pending === 'on') return 'refused';
  return null;
}

/**
 * The plug sheet (opened from the top bar's reading): `{ state, stale, facts, notes, offShown, offEnabled, offHold }` –
 * `state` the head's word (`{ text, tone, live }`: on, off, or a switch under way), `stale` "as of …" when the values
 * are older than the bridge trusts, `facts` the readings (`{ label, value, mono }`: mono for figures), `notes` the
 * lines under the readings (`{ text, tone }`: the bridge's text of a switch that failed first, then why the plug
 * cannot be switched, why an off is refused (`switch.off_blocked`), then the hints of `plugOffWarnings`), whether the switch-off is shown (while the plug is on,
 * also while the printer prints) and enabled, and its hold (`plugOffHold`: 2 s, or 10 s as the emergency stop).
 * `ctx`: `{ mode, stopped, busy, failure, now }` (`failure` a text or `null`, `now` a Date for the clocks).
 */
export function plugSheet(plug, ctx, t, lang) {
  const tp = t.plug;
  const sw = plug?.switch ?? {};
  const pending = sw.pending ?? null;
  const state =
    pending === 'off'
      ? { text: tp.pendingOff, tone: 's-wait', live: true }
      : pending === 'on'
        ? { text: tp.pendingOn, tone: 's-wait', live: true }
        : plug?.state === 'on'
          ? { text: tp.on, tone: 's-ready', live: false }
          : plug?.state === 'off'
            ? { text: tp.off, tone: 's-done', live: false }
            : { text: '', tone: '', live: false };
  const now = ctx?.now instanceof Date ? ctx.now : new Date();
  const at = plug?.state_stale === true ? formatClock(plug?.state_at, now, lang) : null;
  const unit = (value, suffix, digits) => {
    const text = formatNumber(value, lang, digits);
    return text === null ? t.unknownValue : `${text} ${suffix}`;
  };
  const kwh = formatKwh(plug?.today_kwh, lang);
  const facts = [
    { label: tp.powerLabel, value: formatWatts(plug?.power_w, lang) ?? t.unknownValue, mono: true },
    { label: tp.voltageLabel, value: unit(plug?.voltage_v, 'V', 0), mono: true },
    { label: tp.currentLabel, value: unit(plug?.current_a, 'A', 2), mono: true },
    { label: tp.frequencyLabel, value: unit(plug?.freq_hz, 'Hz', 1), mono: true },
    { label: tp.todayLabel, value: kwh === null ? t.unknownValue : `${kwh} kWh`, mono: true },
  ];
  const autoOff = plug?.auto_off;
  if (autoOff?.enabled === true) {
    const due = formatClock(autoOff.due_at, now, lang);
    const value = due
      ? tp.autoOffAt(due)
      : Number.isInteger(autoOff.minutes)
        ? tp.autoOffAfter(autoOff.minutes)
        : null;
    if (value) facts.push({ label: tp.autoOffLabel, value, mono: false });
  }

  const block = plugOffBlock({ plug, mode: ctx?.mode, stopped: ctx?.stopped, busy: false, powerState: null });
  const offShown = block !== 'off';
  const offEnabled = block === null && !ctx?.busy;
  const unavailable = plugUnavailable(plug);
  const notes = [];
  if (typeof ctx?.failure === 'string' && ctx.failure) notes.push({ text: ctx.failure, tone: 'bad' });
  if (unavailable !== null && Object.hasOwn(tp.unavailable, unavailable)) {
    notes.push({ text: tp.unavailable[unavailable], tone: 'warn' });
  }
  const blocked = sw.off_blocked;
  if (offShown && typeof blocked === 'string' && Object.hasOwn(tp.offBlocked, blocked)) {
    notes.push({ text: tp.offBlocked[blocked], tone: 'bad' });
  }
  if (offShown) for (const text of plugOffWarnings(plug, t)) notes.push({ text, tone: 'warn' });
  return {
    state,
    stale: at ? tp.asOf(at) : null,
    facts,
    notes,
    offShown,
    offEnabled,
    offHold: plugOffHold(plug, ctx?.mode),
  };
}

/**
 * The main area while the printer is off at its plug: `{ facts, hint, canOn, reason }` – today's energy as a fact
 * (`null` without it), the hint (`{ text, next }`: the released job that starts once the printer is on and ready on
 * a clear plate, `next` true; otherwise that jobs wait), whether "Switch the printer on" can be held, and why not.
 */
export function powerOffView(plug, queue, t, lang) {
  const kwh = formatKwh(plug?.today_kwh, lang);
  const next = willStartAfterConfirm(queue);
  const plateClear = queue?.plate?.state === 'clear';
  const hint =
    next && plateClear
      ? { text: t.power.offStartsNext(jobDisplayName(next, t)), next: true }
      : { text: t.power.offHint, next: false };
  const unavailable = plugUnavailable(plug);
  const canOn = plug?.switch?.can_on === true && plug?.switch?.pending !== 'on';
  const reason =
    canOn || unavailable === null || !Object.hasOwn(t.plug.unavailable, unavailable)
      ? null
      : t.plug.unavailable[unavailable];
  return { facts: kwh === null ? null : t.power.todayKwh(kwh), hint, canOn, reason };
}

/** Finds the currently active filament (AMS tray or external spool with `in_use === true`), or `null`. */
export function activeFilamentInfo(snapshot, t) {
  for (const unit of snapshot?.ams ?? []) {
    for (const tray of unit.trays ?? []) {
      if (tray.in_use) {
        return {
          slot: slotLabel(unit.id, tray.slot),
          material: tray.material ?? tray.name ?? null,
          colorHex: cssColor(tray.color_hex),
        };
      }
    }
  }
  if (snapshot?.external_spool?.in_use) {
    return {
      slot: t.externalShort,
      material: snapshot.external_spool.material ?? snapshot.external_spool.name ?? null,
      colorHex: cssColor(snapshot.external_spool.color_hex),
    };
  }
  return null;
}

/** Actual duration of an ended job in seconds (`finished_at - started_at`), falling back to `estimated_time_s`. */
export function actualPrintDurationSeconds(job) {
  if (!job) return null;
  if (typeof job.started_at === 'string' && typeof job.finished_at === 'string') {
    const start = Date.parse(job.started_at);
    const end = Date.parse(job.finished_at);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) {
      return Math.round((end - start) / 1000);
    }
  }
  return typeof job.estimated_time_s === 'number' ? job.estimated_time_s : null;
}

/**
 * Display data for a full-width AMS slot card: title (preset/material), secondary metadata (material when distinct,
 * RFID/third-party, filament id), and remaining percentage.
 */
export function slotDisplayLines(tray, t, lang) {
  const title = tray?.name || tray?.material || t.unknownValue;
  const metaParts = [];
  if (tray?.material && tray?.name && !tray.name.toLowerCase().includes(tray.material.toLowerCase())) {
    metaParts.push(tray.material);
  }
  if (tray?.bambu_spool === true) metaParts.push(t.bambuRfid);
  else if (tray?.bambu_spool === false) metaParts.push(t.thirdParty);
  if (typeof tray?.filament_id === 'string' && tray.filament_id.trim()) {
    metaParts.push(tray.filament_id.trim());
  }
  const remain =
    typeof tray?.remain_percent === 'number'
      ? Math.max(0, Math.min(100, Math.round(tray.remain_percent)))
      : null;
  return {
    title,
    meta: metaParts.length > 0 ? metaParts.join(' · ') : null,
    remainPercent: remain,
    remainText: remain !== null ? formatPercent(remain, lang) : null,
    low: remain !== null && remain <= 20,
  };
}

/** Readable name for a canonical plate type (or raw string if unknown, or null). */
export function plateTypeName(type, t, short = false) {
  if (!type) return null;
  const map = short ? t.plateTypesShort : t.plateTypes;
  return Object.hasOwn(map, type) ? map[type] : type;
}

/** Formats a positive numeric Bambu `print_error` code as `XXXX-XXXX` (e.g. `83918929` → `"0500-8051"`), or `null`. */
export function formatPrintErrorCode(code) {
  if (typeof code !== 'number' || !Number.isInteger(code) || code <= 0) return null;
  const hex = (code >>> 0).toString(16).toUpperCase().padStart(8, '0');
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

/**
 * Describes an active paused warning from `snapshot.print_error` for the active-print strip, or `null` when the
 * printer is not paused with a warning code. Plate-detection warnings (`0500-8051`, `0500-8062`) are marked
 * `ignorable: true` so the panel offers `POST /api/printer/ignore`.
 */
export function describePrintWarning(snapshot, t) {
  if (!snapshot || snapshot.state !== 'paused') return null;
  const code = snapshot.print_error;
  const codeText = formatPrintErrorCode(code);
  if (!codeText) return null;
  if (code === PRINT_ERROR_PLATE_MISMATCH) {
    const detectedName = plateTypeName(snapshot.detected_plate_type, t, true);
    return { codeText, text: t.warnPlateMismatch(codeText, detectedName), ignorable: true };
  }
  if (code === PRINT_ERROR_PLATE_MARKER_MISSING) {
    return { codeText, text: t.warnPlateMarkerMissing(codeText), ignorable: true };
  }
  return { codeText, text: t.warnPrinterPaused(codeText), ignorable: false };
}

/**
 * PWA-style filament mapping chips for a job card: shows each used filament's colour, material, grams and mapped
 * slot (`A1`..`A4`, `HT1`, `Ext`, or unmapped).
 */
export function jobFilamentChips(job, t, lang) {
  const filaments = Array.isArray(job?.filaments) ? job.filaments : [];
  if (filaments.length === 0) return [];
  const mapping = job?.preflight_result?.print_mapping?.ams_mapping2;
  // What the pre-flight read in each mapped slot (bridges since release-seen-mapping), by the file's filament id.
  const seen = new Map();
  for (const entry of Array.isArray(job?.preflight_result?.filaments) ? job.preflight_result.filaments : []) {
    if (Number.isInteger(entry?.filament_id) && entry.target) seen.set(entry.filament_id, entry);
  }
  const chips = [];
  for (let i = 0; i < filaments.length; i += 1) {
    const f = filaments[i];
    if (!f) continue;
    // Skip filaments that are explicitly 0 g and 0 m (unused slicer slots).
    if (
      f.used_grams === 0 &&
      (f.used_meters === 0 || f.used_meters === null || f.used_meters === undefined)
    ) {
      continue;
    }
    const slot = Array.isArray(mapping) ? formatMappingTarget(mapping[i], t) : null;
    const target = slot ? (seen.get(f.id) ?? null) : null;
    chips.push({
      material: f.type || t.unknownValue,
      colorHex: cssColor(f.color_hex),
      grams: formatGrams(f.used_grams, lang),
      slot,
      // "file colour → slot colour": the colour (and material) the mapped slot held when the pre-flight read it.
      slotColorHex: target ? cssColor(target.target_color_hex) : null,
      slotMaterial: target && typeof target.target_material === 'string' ? target.target_material : null,
    });
  }
  return chips;
}

/**
 * Pre-flight checklist items for a job detail view or compact blocker summary:
 * each item is `{ tone: 'pass' | 'warn' | 'fail', text: string, colorHex: string | null }`.
 */
export function summarizePreflightChecks(job, plateType, t) {
  if (!job) return [];
  const result = job.preflight_result;
  if (!result) return [];

  if (result.status === 'blocked') {
    const blockers = Array.isArray(result.blockers) ? result.blockers : [];
    const items = blockers.slice(0, 4).map((b) => ({
      tone: 'fail',
      text: b.message || b.code,
      colorHex: null,
    }));
    if (blockers.length > 4) {
      items.push({ tone: 'fail', text: t.moreItems(blockers.length - 4), colorHex: null });
    }
    return items;
  }

  const items = [{ tone: 'pass', text: t.checkPrinterNozzle, colorHex: null }];
  const resolvedPlate = plateTypeName(job.plate_type ?? plateType, t, true);
  if (resolvedPlate) {
    items.push({ tone: 'pass', text: t.checkPlate(resolvedPlate), colorHex: null });
  }

  const mapping = result.print_mapping?.ams_mapping2;
  const filaments = Array.isArray(job.filaments) ? job.filaments : [];
  if (Array.isArray(mapping) && filaments.length > 0) {
    for (let i = 0; i < filaments.length; i += 1) {
      const f = filaments[i];
      const slot = formatMappingTarget(mapping[i], t);
      if (!f || !slot) continue;
      items.push({
        tone: 'pass',
        text: t.checkFilament(f.type || t.unknownValue, slot),
        colorHex: cssColor(f.color_hex),
      });
    }
  }

  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  for (const w of warnings.slice(0, 2)) {
    items.push({ tone: 'warn', text: w.message || w.code, colorHex: null });
  }
  return items;
}

// --- spools in the slots (AP-33) --------------------------------------------------------------------------------
//
// `GET /api/slots` and the live `slots` message list every slot with what the printer reports, the assigned spool of
// the bridge's copy and whether it holds an unknown Bambu spool. These helpers mirror the bridge's rules
// (src/services/slots/service.ts, requireWritableSlot in src/services/printer/control.ts) so the panel only offers
// what the bridge may do; the bridge still decides and its message is shown when it refuses. Fields that a newer
// bridge adds (`unverified`) are read when present and treated as absent otherwise.

/** The address of the external spool holder. */
export const EXTERNAL_AMS_ID = 255;
export const EXTERNAL_TRAY_ID = 254;
/** The tray state of an AMS slot that the AMS has read. */
export const TRAY_READY = 11;
/** At or below this fill level a spool counts as low. */
export const LOW_FILL_PERCENT = 20;
/** How many spools the picker asks for (the bridge's maximum page). */
export const SPOOL_PAGE_LIMIT = 200;

/** The entry of `slots` for an address, or `null`. */
export function findSlot(slots, amsId, trayId) {
  if (!Array.isArray(slots)) return null;
  return slots.find((slot) => slot && slot.ams_id === amsId && slot.tray_id === trayId) ?? null;
}

/** The short name of a position: `A1` … or `Ext` for the external holder. */
export function slotCode(amsId, trayId, t) {
  return amsId === EXTERNAL_AMS_ID ? t.externalShort : slotLabel(amsId, trayId);
}

/** A material trimmed and in upper case, `''` without one (as the bridge writes `tray_type`). */
export function normalMaterial(material) {
  return typeof material === 'string' ? material.trim().toUpperCase() : '';
}

/** The material family: the letters a material starts with, so `PLA-CF` is `PLA` (the bridge's rule). */
export function materialFamily(material) {
  return /^[A-Z]+/.exec(normalMaterial(material))?.[0] ?? '';
}

/**
 * What is left on a spool of the copy: `{ grams, total, percent, low }` from `quantity_g` and `nominal_weight_g`
 * (`percent` and `total` `null` without a nominal weight), or `null` without a quantity.
 */
export function spoolFill(spool, lang) {
  if (typeof spool?.quantity_g !== 'number' || !Number.isFinite(spool.quantity_g)) return null;
  const grams = Math.max(0, spool.quantity_g);
  const nominal =
    typeof spool.nominal_weight_g === 'number' && spool.nominal_weight_g > 0 ? spool.nominal_weight_g : null;
  const percent = nominal === null ? null : Math.max(0, Math.min(100, Math.round((grams / nominal) * 100)));
  return {
    grams: formatGrams(grams, lang),
    total: nominal === null ? null : formatGrams(nominal, lang),
    percent,
    low: percent !== null && percent <= LOW_FILL_PERCENT,
  };
}

/** What a spool lacks for writing a slot (`material`, `filament_id`, `color`), as the bridge refuses it. */
export function spoolMissing(spool) {
  const missing = [];
  if (normalMaterial(spool?.material) === '') missing.push('material');
  if (typeof spool?.filament_id !== 'string' || spool.filament_id.trim() === '') missing.push('filament_id');
  if (typeof spool?.color_hex !== 'string' || !/^#?[0-9A-F]{6}$/i.test(spool.color_hex))
    missing.push('color');
  return missing;
}

/**
 * Which actions the slot details offer: `primary` is `assign`, `link` (an unknown Bambu spool) or `null` (a Bambu
 * spool the bridge assigned by itself); `enabled` with a `reason` key of `t.slotReasons` when it is not; `release`
 * when the slot has an assignment (forgetting it sends nothing to the printer, so it is always allowed).
 * `ctx`: `{ slotsAvailable, reachable, appConfigured }` (`appConfigured` `null` while unknown).
 */
export function slotActions(slot, ctx) {
  if (!ctx?.slotsAvailable) return { primary: 'assign', enabled: false, reason: 'slots_off', release: false };
  if (!slot) return { primary: null, enabled: false, reason: null, release: false };
  const release = Boolean(slot.assignment);
  const bambu = slot.reported?.bambu === true;
  let primary = 'assign';
  if (bambu && slot.unknown_bambu_spool === true) primary = 'link';
  else if (bambu && slot.assignment) primary = null;
  if (primary === null) return { primary, enabled: false, reason: null, release };
  const reason = actionBlock(slot, primary, ctx);
  return { primary, enabled: reason === null, reason, release };
}

function actionBlock(slot, action, ctx) {
  if (ctx.appConfigured === false) return 'app_off';
  // Linking changes the spool in the app; the bridge assigns it by itself afterwards.
  if (action === 'link') return null;
  if (!ctx.reachable) return 'printer_offline';
  const stale = staleBlock(ctx);
  if (stale) return stale;
  if (!slot.reported) return 'not_reported';
  // An original Bambu spool is never written: the bridge only compares its spool ID – once the AMS read the slot.
  if (slot.reported.bambu === true) return slot.unverified === true ? 'unverified' : null;
  if (slot.in_use) return 'in_use';
  if (!slot.external) {
    if (slot.present !== true) return 'empty';
    if (slot.state !== TRAY_READY || slot.reported.bambu === null) return 'reading';
  }
  return null;
}

/**
 * A slot list that is not the printer's now (`ctx.slotsFresh` `false`): the bridge refuses putting a spool in, a
 * feed check and a re-read (503) until it is again. While the printer is connected but has not yet said what is in
 * the AMS (`awaiting_slots`) that is a wait for the AMS, never "printer unreachable".
 */
function staleBlock(ctx) {
  if (ctx.slotsFresh !== false) return null;
  return ctx.slotsStaleReason === 'awaiting_slots' ? 'awaiting_slots' : 'slots_stale';
}

/**
 * Whether the slot list is the printer's now, from `GET /api/slots` or a live `slots` message: `{ fresh, since,
 * reason }`. A bridge without the fields (before AP-33's freshness) counts as fresh.
 */
export function slotFreshness(source) {
  const fresh = source?.fresh !== false;
  if (fresh) return { fresh: true, since: null, reason: null };
  return {
    fresh: false,
    since: typeof source.stale_since === 'string' && source.stale_since ? source.stale_since : null,
    reason: typeof source.stale_reason === 'string' && source.stale_reason ? source.stale_reason : null,
  };
}

/**
 * The state word over the AMS for a list that is not fresh, or `null` for a fresh one: waiting for the AMS (connected,
 * its state not yet reported), else the time it is as of, else that there is none yet. `clock` formats a time.
 */
export function slotsStaleWord(freshness, t, clock) {
  if (!freshness || freshness.fresh !== false) return null;
  if (freshness.reason === 'awaiting_slots') return t.slotsAwaiting;
  const at = freshness.since ? clock(freshness.since) : null;
  return at ? t.slotsAsOf(at) : t.slotsNoState;
}

/**
 * The state word in the AMS card's head (`{ text, tone, live }`), or `null` for none: `[loading]` with the cursor
 * while the panel refreshes the spool copy (it wins), else the word of a list that is not fresh (`slotsStaleWord`).
 */
export function amsHeadWord(freshness, refreshing, t, clock) {
  if (refreshing) return { text: t.amsLoading, tone: 's-print', live: true };
  const stale = slotsStaleWord(freshness, t, clock);
  return stale ? { text: stale, tone: 's-warn', live: false } : null;
}

/**
 * Whether the AMS refresh button takes a tap: not without the panel token (`stopped`), not while a refresh runs, and
 * not when the bridge has no access to the app (`appAccess.configured` false; unknown counts as on, the bridge then
 * says why it refuses). `ctx`: `{ stopped, refreshing, appAccess }`.
 */
export function amsRefreshEnabled(ctx) {
  return !ctx?.stopped && !ctx?.refreshing && ctx?.appAccess?.configured !== false;
}

/** Whether a refusal is the bridge's "waiting for the AMS's state" (503, `details[0].path` `slots.awaiting_slots`). */
export function isAwaitingSlots(error) {
  return (
    error?.status === 503 &&
    Array.isArray(error.details) &&
    error.details.some((detail) => detail?.path === 'slots.awaiting_slots')
  );
}

/** Printer states of an active print, during which the AMS neither checks nor reads a slot. */
const PRINT_ACTIVE_STATES = new Set(['preparing', 'printing', 'paused']);

/** Whether the snapshot shows an active print. */
export function printActive(snapshot) {
  return PRINT_ACTIVE_STATES.has(snapshot?.state);
}

/** Whether the snapshot shows filament loaded in the extruder: an AMS tray or the external spool in use. */
export function extruderLoaded(snapshot) {
  const units = Array.isArray(snapshot?.ams) ? snapshot.ams : [];
  const tray = units.some((unit) => Array.isArray(unit?.trays) && unit.trays.some((t) => t?.in_use === true));
  return tray || snapshot?.external_spool?.in_use === true;
}

/**
 * The AMS actions of the slot details (the bridge's `requireFeederSlot`): **Check feed** (`check`) and **Re-read tag**
 * (`reread`), each `{ enabled, reason }` with a key of `t.slotReasons`; `offered` is false for the external holder,
 * which has no feeder and no reader, and without a slot. `ctx` as for `slotActions` plus `printing` and
 * `extruderLoaded` (`printActive`, `extruderLoaded` of the snapshot).
 */
export function slotFeederActions(slot, ctx) {
  const none = { enabled: false, reason: null };
  if (!slot || slot.external === true || slot.ams_id === EXTERNAL_AMS_ID) {
    return { offered: false, check: none, reread: none };
  }
  const check = feederBlock(slot, ctx, false);
  const reread = feederBlock(slot, ctx, true);
  return {
    offered: true,
    check: { enabled: check === null, reason: check },
    reread: { enabled: reread === null, reason: reread },
  };
}

function feederBlock(slot, ctx, reread) {
  if (!ctx?.slotsAvailable) return 'slots_off';
  if (!ctx.reachable) return 'printer_offline';
  const stale = staleBlock(ctx);
  if (stale) return stale;
  if (!slot.reported) return 'not_reported';
  if (ctx.printing) return 'printing';
  if (slot.present !== true) return 'empty';
  if (slot.in_use) return 'in_use';
  if (reread && ctx.extruderLoaded) return 'extruder_loaded';
  if (slot.state !== TRAY_READY) return 'reading';
  return null;
}

/**
 * The one reason line of the slot details: the main action's reason when it is offered and disabled, otherwise the
 * re-read's, then the feed check's; `null` when nothing is held back. With `power` of `printerPower`, an
 * unreachable printer that is off or starting says so (`powerReasonText`) instead of "unreachable".
 */
export function slotReasonText(actions, feeder, t, power = 'none') {
  const keys = [];
  if (actions?.primary && !actions.enabled && actions.reason) keys.push(actions.reason);
  if (feeder?.offered) {
    if (!feeder.reread.enabled && feeder.reread.reason) keys.push(feeder.reread.reason);
    if (!feeder.check.enabled && feeder.check.reason) keys.push(feeder.check.reason);
  }
  const key = keys.find((k) => Object.hasOwn(t.slotReasons, k));
  if (!key) return null;
  return powerReasonText(key, power, t, 'slot') ?? t.slotReasons[key];
}

/** Seconds since `startMs` as `14 s` (or `1:05 min` from a minute on). */
export function formatElapsed(startMs, nowMs) {
  const seconds = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} min`;
}

/** The outcome line of a re-read from the slot the bridge answered: a Bambu spool with its material and fill level. */
export function rereadOutcome(slot, t, lang) {
  const reported = slot?.reported ?? null;
  if (reported?.bambu === true) {
    const material = normalMaterial(reported.tray_type) || t.unknownValue;
    const left =
      typeof reported.remain_percent === 'number' ? formatPercent(reported.remain_percent, lang) : null;
    return t.rereadBambu(material, left);
  }
  if (reported?.bambu === false) return t.rereadThirdParty;
  return t.rereadDone;
}

/**
 * The spools the picker offers for a slot, each `{ spool, material, match, missing, current, heldBy }`:
 * - `assign` to a slot with an original Bambu spool: only the spool with the slot's `tray_uuid`;
 * - `link` (an unknown Bambu spool): only spools without a Bambu spool ID (the bridge refuses the others);
 * - otherwise every spool; one that lacks material, filament ID or colour is listed last with `missing`.
 * Sorted: the material the slot reports first (`match` 0), then its family (1), then the rest (2); by name within.
 * `heldBy` names another slot the spool is assigned to (it moves), `current` marks this slot's own spool.
 */
export function spoolCandidates(spools, slot, slots, mode, t) {
  if (!Array.isArray(spools) || !slot) return [];
  const reported = normalMaterial(slot.reported?.tray_type);
  const family = materialFamily(reported);
  const bambu = slot.reported?.bambu === true;
  const uuid = slot.reported?.tray_uuid ?? null;
  const holders = new Map();
  for (const other of Array.isArray(slots) ? slots : []) {
    if (other?.assignment) holders.set(other.assignment.spool_id, other);
  }
  const candidates = [];
  for (const spool of spools) {
    if (!spool || !Number.isInteger(spool.id)) continue;
    if (mode === 'link') {
      if (spool.bambu_tray_uuid) continue;
    } else if (bambu && (uuid === null || spool.bambu_tray_uuid !== uuid)) {
      continue;
    } else if (!bambu && spool.bambu_tray_uuid && !slot.external) {
      // The bridge refuses an original Bambu spool in an AMS slot by hand: the AMS recognises it itself.
      continue;
    }
    const material = normalMaterial(spool.material);
    const match =
      reported !== '' && material === reported
        ? 0
        : family !== '' && materialFamily(material) === family
          ? 1
          : 2;
    const holder = holders.get(spool.id) ?? null;
    const current = holder !== null && holder.ams_id === slot.ams_id && holder.tray_id === slot.tray_id;
    candidates.push({
      spool,
      material,
      match,
      missing: mode === 'assign' && !bambu ? spoolMissing(spool) : [],
      current,
      heldBy: holder && !current ? slotCode(holder.ams_id, holder.tray_id, t) : null,
    });
  }
  return candidates.sort(
    (a, b) =>
      Number(a.missing.length > 0) - Number(b.missing.length > 0) ||
      a.match - b.match ||
      String(a.spool.name).localeCompare(String(b.spool.name), undefined, {
        sensitivity: 'base',
        numeric: true,
      }) ||
      a.spool.id - b.spool.id,
  );
}

/**
 * The filter chips of the picker: one per material of the candidates, `{ material, count }` (`''` for spools
 * without one), the slot's material and its family first, then by count and name.
 */
export function materialChips(candidates, reportedMaterial) {
  const counts = new Map();
  for (const candidate of candidates ?? []) {
    counts.set(candidate.material, (counts.get(candidate.material) ?? 0) + 1);
  }
  const reported = normalMaterial(reportedMaterial);
  const family = materialFamily(reported);
  const rank = (material) =>
    material === ''
      ? 3
      : reported !== '' && material === reported
        ? 0
        : family !== '' && materialFamily(material) === family
          ? 1
          : 2;
  return [...counts]
    .map(([material, count]) => ({ material, count }))
    .sort(
      (a, b) =>
        rank(a.material) - rank(b.material) || b.count - a.count || a.material.localeCompare(b.material),
    );
}

/** The candidates of one material chip; `null` for all. */
export function filterCandidates(candidates, material) {
  if (!Array.isArray(candidates)) return [];
  return material === null ? candidates : candidates.filter((candidate) => candidate.material === material);
}

/**
 * How a slot row and the slot details show the spool: `{ present, assigned, title, meta, colorHex, fill, hints }`.
 * With an assigned spool of the copy: its name, maker · material · how the bridge knows it, its colour and what is
 * left; otherwise what the printer reports (`slotDisplayLines`). `hints` are `[state]` words: an unverified slot, an
 * unknown Bambu spool, a loaded slot without an assignment.
 */
export function slotSpoolView(slot, tray, t, lang) {
  const trayColor = cssColor(tray?.color_hex);
  const trayPresent =
    Boolean(tray) && tray.present !== false && Boolean(tray.material || tray.name || trayColor);
  const assignment = slot?.assignment ?? null;
  const spool = assignment ? (slot.spool ?? null) : null;
  const hints = [];
  if (slot?.unverified === true) hints.push({ tone: 's-warn', text: t.slotUnverified });
  if (slot?.unknown_bambu_spool === true) hints.push({ tone: 's-warn', text: t.slotUnknownBambu });
  else if (slot && !assignment && trayPresent) hints.push({ tone: 's-done', text: t.slotUnassigned });

  if (spool) {
    const meta = [spool.maker, spool.material, assignment.source === 'bambu' ? t.bambuRfid : t.sourceManual]
      .filter((part) => typeof part === 'string' && part.trim())
      .map((part) => part.trim());
    return {
      present: true,
      assigned: true,
      title: spool.name || t.unknownValue,
      meta: meta.join(' · '),
      colorHex: cssColor(spool.color_hex) ?? trayColor,
      fill: spoolFill(spool, lang),
      hints,
    };
  }
  const display = trayPresent ? slotDisplayLines(tray, t, lang) : null;
  return {
    present: trayPresent || Boolean(assignment),
    assigned: Boolean(assignment),
    title: display ? display.title : t.empty,
    meta: display?.meta ?? null,
    colorHex: trayColor,
    fill: null,
    hints,
  };
}

/**
 * The K profile of an assignment for the slot details, or `null` where none applies (no assignment, a Bambu spool):
 * the name the panel saw when it assigned the spool (`known`: `{ cali_idx, name }`) if it is still the same profile,
 * `printer default` for -1, `not selected` for `null` (the K step failed), otherwise the profile's index.
 */
export function kProfileLabel(assignment, known, t) {
  if (!assignment || assignment.source === 'bambu') return null;
  const index = assignment.cali_idx;
  if (index === null || index === undefined) return t.kNotSelected;
  if (index === -1) return t.kDefault;
  if (known && known.cali_idx === index && typeof known.name === 'string' && known.name) return known.name;
  return t.kIndex(index);
}

/**
 * The K-profile line of an assignment's outcome: `{ tone: 'ok' | 'warn' | 'muted', text }`. `null` (an original
 * Bambu spool, never written) says the printer reads the tag; `failed` warns that only the filament values were
 * written.
 */
export function kProfileOutcome(kProfile, t) {
  if (kProfile === null || kProfile === undefined) return { tone: 'muted', text: t.kResultBambu };
  const name =
    typeof kProfile.name === 'string' && kProfile.name
      ? kProfile.name
      : Number.isInteger(kProfile.cali_idx)
        ? t.kIndex(kProfile.cali_idx)
        : t.unknownValue;
  if (kProfile.status === 'set') return { tone: 'ok', text: t.kResult(name) };
  if (kProfile.status === 'unchanged') return { tone: 'ok', text: t.kResultUnchanged(name) };
  if (kProfile.status === 'default') {
    const reason = Object.hasOwn(t.kReasons, kProfile.reason ?? '') ? t.kReasons[kProfile.reason] : null;
    return { tone: 'muted', text: reason ? t.kResultDefault(reason) : t.kResult(t.kDefault) };
  }
  return { tone: 'warn', text: t.kResultFailed };
}

/** The line for a release the panel did not start (a live `released` event); unknown reasons read as `released`. */
export function releaseReasonText(reason, t) {
  return typeof reason === 'string' && Object.hasOwn(t.releaseReasons, reason)
    ? t.releaseReasons[reason]
    : t.releaseReasons.released;
}

// --- reloading after a deploy ----------------------------------------------------------------------------------
//
// The bridge names the build of the panel it serves (`panel_build` of `GET /api/health`, the same value in the page's
// `<meta name="panel-build">`). When a deploy changes it, the open page reloads itself once, at a safe moment.

/** A touch-free time after which the page may reload itself: the display dims after 30 s without a touch. */
export const RELOAD_IDLE_MS = 30_000;

/** How often a page that waits for its moment to reload looks again. */
export const RELOAD_RECHECK_MS = 5_000;

/** How often the page asks for the build while it polls; every (re)connect of the live feed asks at once. */
export const BUILD_CHECK_MS = 30_000;

/** A build as the bridge names it (hex digits), or `null` for anything else. */
export function validBuild(value) {
  return typeof value === 'string' && /^[0-9a-f]{8,64}$/.test(value) ? value : null;
}

/** The build a panel page was served with: the `content` of its `<meta name="panel-build">`, or `null`. */
export function pageBuildFromHtml(html) {
  if (typeof html !== 'string') return null;
  const match = /<meta\s+name="panel-build"\s+content="([^"]*)"/.exec(html);
  return match ? validBuild(match[1]) : null;
}

/**
 * Whether the page reloads itself for the build the bridge names now (`current`), loaded with `loaded`:
 * - `none`: the same build, or one of them unknown (a page without the meta, a bridge without the field);
 * - `given_up`: the page reloaded for this build once already (`attempted`) and is still the old one – a cache or a
 *   proxy serves the old page: no second try, so it never loops;
 * - `wait`: not now; the page keeps working meanwhile and looks again;
 * - `reload`.
 * Never while the bridge is not back (`bridgeHealthy`: the health answer and the snapshot), an action or a hold is
 * under way (`busy`), a finger is on the display or text is being entered. At the kiosk (`kiosk`: its helper has
 * reported the display's state) only while nobody can be about to touch it (`asleep`): the display is in `standby`
 * or `off`, or the standby shield covers the page after the helper's stream was lost – the first touch there only
 * wakes or reveals, so it never lands on a fresh page whose view and scroll have reset. In a browser without the
 * helper: no sheet open and RELOAD_IDLE_MS since the last touch.
 */
export function reloadDecision(ctx) {
  const loaded = validBuild(ctx?.loaded);
  const current = validBuild(ctx?.current);
  if (loaded === null || current === null || loaded === current) return 'none';
  if (ctx.attempted === current) return 'given_up';
  if (!ctx.bridgeHealthy || ctx.busy || ctx.pointerDown || ctx.inputFocused) return 'wait';
  if (ctx.kiosk) return ctx.asleep ? 'reload' : 'wait';
  if (ctx.sheetOpen) return 'wait';
  if (!(Number.isFinite(ctx.idleMs) && ctx.idleMs >= RELOAD_IDLE_MS)) return 'wait';
  return 'reload';
}

/** A display state the page may reload in at the kiosk (`reloadDecision`), noted for the reloaded page, else `null`. */
export function reloadAsleepState(value) {
  return value === 'standby' || value === 'off' || value === 'shield' ? value : null;
}
