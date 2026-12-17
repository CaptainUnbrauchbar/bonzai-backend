# The machine queue and the plate

As of 2026-12-14. How jobs move through the queue, when the plate counts as clear, and when the next job may
start. The rules come from the [project scope][scope], section 4 item 7; this page says how the bridge keeps them.

The rules are `src/services/queue/machine.ts`: pure functions without I/O, clock or database. Its tests
(`test/queue/machine.test.ts`) try every pair of status and event and every rule on this page. **A change here
is a change there, and the other way round.** `src/services/queue/service.ts` applies the rules to the jobs and
the plate in the database (section "How it is stored").

What exists today is the state machine and its storage. The API, the pre-flight check and the actual start at
the printer follow (section "Not built yet").

## Three things that always hold

1. **The plate becomes `clear` only when a person says so.** No report of the printer and no event in the bridge
   sets it.
2. **Nothing starts unless the plate is `clear`.** One function decides about a start, and it is the only way to
   one.
3. **A job that has ended never starts again.** Printing it again is a new job that a person queued.

## Jobs

A job is one plate of a `.gcode.3mf` on the machine.

| Status | Meaning |
| --- | --- |
| `QUEUED` | Waits in the queue. On hold or released |
| `UPLOADING` | The bridge is starting it: the file is on its way to the printer |
| `STARTING` | The start command was sent; no report has shown the print yet |
| `PRINTING` | The printer prints or prepares it |
| `PAUSED` | The printer has paused it |
| `COMPLETED` | The printer finished it |
| `FAILED` | It ended without a finished print; a reason is kept |
| `CANCELLED` | A person cancelled it |

`UPLOADING`, `STARTING`, `PRINTING` and `PAUSED` are the *active* statuses: there is never more than one active
job. `COMPLETED`, `FAILED` and `CANCELLED` are *ended*: nothing leads out of them.

A queued job also has:

- **on hold or released.** A job on hold stays in the queue and is passed over. **Every new job is on hold** –
  also one that the slicer uploads asking for "print now". Releasing it is a person's decision.
- **the result of its pre-flight check:** `pending`, `passed` or `blocked`. Only a job that passed can be
  released. A job whose pre-flight turns `blocked` or `pending` goes back on hold. This result is the phase
  `release` of the check: whether the job fits the printer, not whether the printer is free right now (AP-23).

### Transitions

Every transition there is. An event that is not in the row of a status is refused.

| From | Event | To |
| --- | --- | --- |
| `QUEUED` | the bridge begins the start (only after the decision below chose this job) | `UPLOADING` |
| `UPLOADING` | the upload failed | `FAILED` (`upload_failed`) |
| `UPLOADING` | the file is on the printer and the start command was sent | `STARTING`; the plate becomes `occupied` |
| `UPLOADING` | a person cancels | `CANCELLED` |
| `UPLOADING` | the bridge was restarted | `FAILED` (`bridge_restarted`) |
| `STARTING` | the printer prints | `PRINTING` |
| `STARTING` | the printer is paused | `PAUSED` |
| `STARTING` | the printer finished this very print | `COMPLETED` |
| `STARTING` | the printer ended this very print as failed | `FAILED` (`print_failed`), or `CANCELLED` after a cancel |
| `STARTING` | no report showed the print within the time limit | `FAILED` (`start_timeout`) |
| `PRINTING` | the printer is paused | `PAUSED` |
| `PAUSED` | the printer prints | `PRINTING` |
| `PRINTING`, `PAUSED` | the printer finished | `COMPLETED` |
| `PRINTING`, `PAUSED` | the printer ended the print as failed | `FAILED` (`print_failed`), or `CANCELLED` after a cancel |
| `PRINTING`, `PAUSED` | the printer is idle or shows another print | `FAILED` (`printer_lost_print`), or `CANCELLED` after a cancel |
| `STARTING`, `PRINTING`, `PAUSED` | a person cancels | Unchanged; the cancel is noted, and the job ends when the printer has stopped |
| `STARTING`, `PRINTING`, `PAUSED` | the bridge was restarted | Unchanged; the first report afterwards tells what became of it |

Nothing is tried again: an upload that failed, a start that timed out and a print that failed all end the job.

### What a person may do

| Action | Allowed when |
| --- | --- |
| Release | The job is `QUEUED` and its pre-flight passed |
| Put on hold | The job is `QUEUED` |
| Move in the queue | The job is `QUEUED` |
| Cancel | The job is active |
| Delete | The job is `QUEUED` or has ended – not while it is active |
| Queue again | The job has ended. The result is a **new** job: on hold, with a fresh pre-flight. The ended job stays as it is |

## The plate

One state per printer: `clear`, `occupied` or `unknown`.

| When | The plate becomes |
| --- | --- |
| The bridge starts | `unknown` |
| The start command of a job is sent | `occupied` |
| The printer reports that it prints, prepares or is paused – whoever started the print | `occupied` |
| The plate is `clear` and the printer reports a state the code does not know | `unknown` |
| The plate is `clear` and the printer shows another print than the last one seen | `unknown` |
| The plate is `clear`, the printer was out of sight for more than 30 seconds, and it does not show the same print as before | `unknown` |
| A person confirms that the plate is empty | `clear` |

A print that ends leaves the plate `occupied`. Nothing else in this table leads to `clear`.

**The confirmation is refused** while the printer prints or is paused, while a job is active, and while the bridge
cannot see the printer or does not understand its state. In each case the statement could be overtaken by what
happens next. A confirmation of a plate that is already `clear` changes nothing.

**Which plate lies on the bed** – textured PEI, smooth PEI and so on – is a second fact about the plate and not
part of this state. The owner sets it on the touch panel when the plate changes, because the bridge cannot read
it from the printer; the pre-flight check compares the plate type of a file with it. Setting it leaves the state
above as it is: it never leads to `clear`, and a plate that was `clear` stays `clear` – a plate that was just
laid on the bed is empty (decided by the owner on 2026-12-14). It is not built yet (see below).

**Out of sight.** While the bridge has no connection to the printer, somebody can start a print at its screen.
When the connection comes back and the printer is printing, the plate is `occupied`. When it is not printing,
the bridge needs proof that nothing was printed meanwhile: either the gap was too short for a print to begin and
end (30 seconds, `MAX_UNSEEN_MS`), or the printer still names the same print as before.

## What a report means for the active job

The printer names its current or last print (`printRef`), as far as it tells. A job remembers the name of the
print it started.

| Job | The printer reports | Means |
| --- | --- | --- |
| `UPLOADING` | anything | Nothing: it still shows what was before |
| `STARTING` | printing or paused | The print has begun – unless the printer names another print |
| `STARTING` | finished or failed | Nothing, unless it names this very print: before a print begins the printer still reports how the previous one ended |
| `STARTING` | idle | Nothing; the time limit of the start decides |
| `PRINTING`, `PAUSED` | printing, paused, finished, failed | The job follows |
| `PRINTING`, `PAUSED` | idle, or another print | The print is lost: the bridge did not see how it ended |
| any | a state the code does not know | Nothing |

When the printer does not name its prints, a report counts as being about the active job.

## May the next job start?

A job starts only if all of this holds; otherwise the queue waits and says why.

| Condition | Reason to wait otherwise |
| --- | --- |
| No job is active | `job_active` |
| The printer is connected | `printer_offline` |
| The printer is idle or its last print has ended | `printer_busy` |
| The plate is `clear` | `plate_unknown`, `plate_occupied` |
| A job is queued | `queue_empty` |
| A queued job is released and its pre-flight passed | `nothing_released` |

The first released job in the order of the queue is taken. The pre-flight check is run again right before the
start, in the phase `start` (AP-23): a blocker of scope `job` puts the job back on hold and the queue goes on to
the next one; a blocker of scope `moment` only (say, no USB stick) leaves it released and the queue waits.

So after a print: the plate stays `occupied`; a person takes the part off and confirms; the next released job
starts. A job that nobody released never starts, whatever the state of plate and printer.

## How it is stored

Two tables (`migrations/0001_queue.sql`): `jobs`, and `plate` with its one row. The service changes them in
transactions: a step that fails half-way leaves nothing behind.

- **A start of the bridge is the opening of the queue.** There is no way to the queue without it: the plate
  becomes `unknown`, and a job whose upload was cut off has failed. A job that was printing keeps its status
  and follows the first report again.
- **What the printer was last seen doing is not stored.** After a restart nothing is known of it – which is why
  the plate cannot be confirmed before the first report has arrived.
- **The schema repeats the rules that must hold whatever the code does:** at most one active job, a place in the
  queue for queued jobs only and each place once, a reason for every failed job, and one plate.
- **The outcome of a print** ("came out well" / "failed") can be given with the confirmation of the plate. It is
  kept with the job whose print was on the plate; a print that was started at the printer has no job.
- **Places in the queue** count from 1 without gaps. A job that starts or is deleted lets the others move up.

## Decisions taken here

Read from the scope, and worth knowing because they shape how the queue feels. Each can be changed.

- **New jobs are on hold.** The scope says a slicer upload "never starts by itself". With a clear plate and an
  idle printer, a queue that takes every new job would start it at once; so a job needs a person's release, and
  that release needs a passed pre-flight.
- **Released jobs follow each other.** After the confirmation of the plate the next released job starts without
  another tap. The scope's "the second starts only after the plate is confirmed clear" reads that way.
- **`STARTING` is a status of its own,** next to the ones the scope lists: between the sent command and the first
  report that shows the print, the bridge knows neither that it prints nor that it does not.
- **The plate is `occupied` from the sent start command on,** not from the first report: a start that timed out
  may still have begun.
- **A confirmation needs a visible printer.** Somebody standing at the machine knows the plate; the bridge cannot
  know whether a print is running that it does not see.
- **A confirmation can come from afar** (the owner, 2026-12-15). The admin may confirm in the app wherever they
  are; the app's dialog shows the live camera image. Nothing in this file changes: the bridge refuses the
  confirmation while it cannot see the printer.

## Open until the hardware has been seen

- **Which field of the report names a print** (`printRef`), and whether the printer keeps it after the print has
  ended. Candidates from other people's captures: `task_id`, `subtask_name`. AP-01.
- **Which states the printer reports** besides `IDLE`, `PREPARE`, `RUNNING`, `PAUSE`, `FINISH`, `FAILED` –
  `SLICING` is treated as printing; anything else as unknown. AP-01.
- **That a cancelled print ends as `FAILED`** in the report. AP-01.
- **The 30 seconds** a printer may be out of sight: an assumption about how short a print can be.
- **The time limit of a start.** It belongs to the code that sends the command (AP-24).

## Not built yet

- The API for the app and the touch panel. Until it exists, nothing outside the bridge can add a job or confirm
  the plate.
- Stopping the printer after a cancel: the service only notes the cancel; sending the stop command is the
  printer adapter's (AP-24).
- The plate on the bed: a column of the `plate` row in a new migration, empty until somebody sets it, kept over
  a start of the bridge, written by the admin's and the panel's token. Writing it does not touch the plate
  state.
- The pre-flight check (AP-23), the upload (AP-21) and the start command (AP-24).
- Reading the printer's reports (AP-11): this page only says what a look at the printer means once there is one.

[scope]: https://github.com/CaptainUnbrauchbar/bye-bye-bambu/blob/main/docs/PROJECT_SCOPE.md
