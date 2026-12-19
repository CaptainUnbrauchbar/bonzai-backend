-- Two partial indexes so that what the queue reads on every status report and every poll of GET /api/queue does not
-- grow with the ended jobs (to-do `queue-decision-reads-all-rows`): the jobs that have not ended (the queue's
-- decision, the runner) and the ended ones in the order they are listed, the latest first. An index only for the rows
-- of its set stays as small as the set. The WHERE clauses must stay word for word the ones of
-- `src/services/queue/store.ts` (`ENDED`), or the planner does not use them.

CREATE INDEX jobs_open ON jobs (queue_position)
WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED');

CREATE INDEX jobs_ended_latest ON jobs (finished_at DESC, id DESC)
WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED');
