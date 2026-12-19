// What a job keeps of the printer's `print_error` (to-do `job-print-error-code`). The printer reports the code while
// a print is paused or has failed and clears it again a few seconds later (the recordings: 6 and 16 s after
// `FAILED`), so a job that ends FAILED would otherwise have only `failure_reason` once the printer has moved on.
//
// The rule, applied at every look at the printer that the machine turns into an event for the active job:
// - A look with a non-zero `print_error` while the print runs, is paused or has failed sets the job's code, and with
//   it the HMS codes active at that look (a look with the same code but without HMS entries keeps the earlier ones:
//   the entries often go before the code does). The last code wins – the one nearest to the failure.
// - A look without a code keeps what the job has: at the end of a failure the report may already have cleared it.
// - A paused print that runs again without a code was resumed after its cause was dealt with: the code goes, so that
//   a later failure for another reason does not name a stale one.
// - A look that the machine reads as no event (the printer shows another print or something unrecognised, or the
//   job is still uploading) never counts: the code could belong to another print.
// The service clears the code when the job ends COMPLETED or CANCELLED or goes back to the queue (`keepsPrintError`);
// only a FAILED job serves it. The machine's rules are not touched: the code is no input of any transition.

import type { JobEvent, JobStatus } from './machine.ts';

/** What a look at the printer adds to the machine's `PrinterObservation`; both are optional (a source may have none). */
export type PrintErrorLook = {
  /** `print_error` of the report; `null` or 0 when there is none. */
  printError?: number | null;
  /** The active HMS entries of the report, `XXXX-XXXX-XXXX-XXXX`. */
  hmsCodes?: readonly string[];
};

export type KeptPrintError = { printError: number | null; printErrorHms: string[] };

const OF_THE_PRINT = new Set<JobEvent['type']>(['printer_printing', 'printer_paused', 'printer_failed']);

/** The code and HMS codes a job holds after a look at the printer that the machine read as `event`. */
export function printErrorAfterLook(
  job: KeptPrintError & { status: JobStatus },
  event: JobEvent,
  look: PrintErrorLook,
): KeptPrintError {
  const kept: KeptPrintError = { printError: job.printError, printErrorHms: job.printErrorHms };
  if (!OF_THE_PRINT.has(event.type)) return kept;
  const code = look.printError ?? 0;
  if (code > 0) {
    const hms = look.hmsCodes ?? [];
    return {
      printError: code,
      printErrorHms: hms.length > 0 || code !== job.printError ? [...hms] : job.printErrorHms,
    };
  }
  if (event.type === 'printer_printing' && job.status === 'PAUSED')
    return { printError: null, printErrorHms: [] };
  return kept;
}

/** Whether a job that has moved to `status` still holds its code: no for a completed or cancelled one, or a queued one. */
export function keepsPrintError(status: JobStatus): boolean {
  return status !== 'COMPLETED' && status !== 'CANCELLED' && status !== 'QUEUED';
}
