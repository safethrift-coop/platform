-- Reject incompatible history before committing the installer. Report event IDs
-- for controlled reconciliation without emitting evidence or account contents.
SET LOCAL row_security = off;
\if :t28_has_recovery
\else
DO $legacy$
DECLARE
    affected text[];
BEGIN
    SELECT ARRAY(SELECT id || ' (' || CASE
             WHEN recoveries <> 0 THEN 'recovery counter has no durable history'
             WHEN environment <> 'test' THEN 'initial ID is outside the test environment'
             WHEN "jobId" !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN 'initial ID is not a canonical UUID'
             ELSE 'initial ID is shared by multiple events' END || ')'
      FROM public.payment_webhook_events
      WHERE recoveries <> 0
         OR ("jobId" IS NOT NULL AND (environment <> 'test' OR
             "jobId" !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))
         OR "jobId" IN (SELECT "jobId" FROM public.payment_webhook_events
                        WHERE "jobId" IS NOT NULL GROUP BY "jobId" HAVING count(*) > 1)
      ORDER BY id) INTO affected;
    IF cardinality(affected) > 0 THEN
        RAISE EXCEPTION 'T28 legacy recovery job history cannot be verified'
            USING ERRCODE = '23514', DETAIL = array_to_string(affected, ', '),
                  HINT = 'Reconcile from trusted attempt history before installing. Do not reset recovery counters.';
    END IF;
END;
$legacy$;

-- Generation zero reserves known initial job IDs. created_at records when the
-- ID was registered in this ledger, never an inferred job execution time.
INSERT INTO t28_recovery.attempts (event_id, provider, environment, account_scope, generation, job_id)
SELECT id, provider, environment, "accountScope", 0, "jobId"::uuid
FROM public.payment_webhook_events WHERE "jobId" IS NOT NULL;
\endif

\if :t28_has_queue_identity
\else
-- An old ledger reserves its IDs without proving a surviving row's origin.
INSERT INTO t28_recovery.queue_identities (job_id, event_id, provider, account_scope, state)
SELECT job_id, event_id, provider, account_scope, 'historical' FROM t28_recovery.attempts;
INSERT INTO t28_recovery.queue_identities (job_id, state, live_rows)
SELECT existing.id, 'ordinary', count(*) FROM (
    SELECT id FROM t38_jobs_stripe.job
    UNION ALL SELECT id FROM t38_jobs_gocardless.job
) AS existing
WHERE NOT EXISTS (SELECT 1 FROM t28_recovery.queue_identities WHERE job_id = existing.id)
GROUP BY existing.id;
\endif

DO $history$
DECLARE
    affected text[];
BEGIN
    WITH observations AS (
        SELECT "eventId", provider, environment, "accountScope", "resourceId", "resourceType", fact,
               "occurredAt", "recordedAt", "amountMinor", currency, NULL::text AS replacement, false AS mandate
        FROM public.payment_observations
        UNION ALL
        SELECT "eventId", provider, environment, "accountScope", "resourceId", 'mandates', fact,
               "occurredAt", "recordedAt", NULL, NULL, "replacementId", true
        FROM public.mandate_observations
    ), conflicting_resources AS (
        SELECT provider, environment, "accountScope", "resourceId", "resourceType"
        FROM observations
        GROUP BY provider, environment, "accountScope", "resourceId", "resourceType"
        HAVING bool_or(fact IN ('payment_intent.succeeded', 'charge.succeeded', 'payments.confirmed',
            'payments.paid_out', 'mandates.active', 'mandates.reinstated'))
           AND bool_or(fact IN ('payment_intent.payment_failed', 'payment_intent.canceled',
            'charge.failed', 'charge.refunded', 'payments.failed', 'payments.cancelled',
            'payments.charged_back', 'mandates.failed', 'mandates.cancelled', 'mandates.expired',
            'mandates.blocked'))
    ), invalid AS (
        SELECT obs."eventId" AS id, CASE
            WHEN event.id IS NULL THEN 'observation has no scoped parent'
            WHEN event."processedAt" IS NULL OR NOT isfinite(event."processedAt")
                THEN 'observation parent has no finite processing timestamp'
            WHEN event.status <> 'quarantined' AND
                 (event.status, event.reason) IS DISTINCT FROM ('review', 'event_identity_collision')
                THEN 'observation parent is neither quarantined nor in identity-collision review'
            WHEN NOT isfinite(obs."occurredAt") OR NOT isfinite(obs."recordedAt")
                THEN 'observation timestamp is not finite'
            WHEN (obs."resourceId", obs."resourceType", obs.fact, obs."occurredAt") IS DISTINCT FROM
                 (event."resourceId", event."resourceType", event."eventType", event."occurredAt")
                THEN 'observation scope, fact or occurrence does not match its parent'
            WHEN nullif(event."resourceId", '') IS NULL OR obs.mandate <> (event."resourceType" = 'mandates')
                THEN 'observation requires a resource ID in the appropriate evidence table'
            WHEN CASE WHEN obs.mandate THEN
                (jsonb_typeof(event.evidence->'replacementId') NOT IN ('string', 'null'))
                OR obs.replacement IS DISTINCT FROM event.evidence->>'replacementId'
             ELSE
                (jsonb_typeof(event.evidence->'amountMinor') NOT IN ('string', 'null'))
                OR (event.evidence->>'amountMinor' IS NOT NULL
                    AND event.evidence->>'amountMinor' !~ '^[0-9]{1,20}$')
                OR (jsonb_typeof(event.evidence->'currency') NOT IN ('string', 'null'))
                OR (obs."amountMinor", obs.currency) IS DISTINCT FROM (
                    CASE WHEN event.evidence->>'amountMinor' ~ '^[0-9]{1,20}$'
                         THEN (event.evidence->>'amountMinor')::numeric END,
                    event.evidence->>'currency'
                )
             END THEN 'observation payload does not match its parent evidence'
        END AS reason
        FROM observations AS obs
        LEFT JOIN public.payment_webhook_events AS event
          ON (event.id, event.provider, event.environment, event."accountScope") =
             (obs."eventId", obs.provider, obs.environment, obs."accountScope")
        UNION
        SELECT event.id, CASE
            WHEN event.status = 'queued' AND event."processedAt" IS NOT NULL
                THEN 'queued event already has a processing timestamp'
            WHEN event.status = 'quarantined' AND
                 (event.reason IS NULL OR event.reason NOT IN ('unmatched_resource_no_business_rule',
                    'unmatched_resource_conflicting_observations')) THEN 'quarantined event has an invalid reason'
            WHEN event.status = 'quarantined' AND NOT EXISTS (
                 SELECT 1 FROM observations WHERE "eventId" = event.id)
                THEN 'quarantined event has no observation'
            WHEN event.status = 'review' AND event.reason = 'missing_resource' AND
                 (nullif(event."resourceId", '') IS NOT NULL OR event."processedAt" IS NULL
                  OR NOT isfinite(event."processedAt"))
                THEN 'missing-resource review requires an empty resource and a finite processing timestamp'
            WHEN event.reason = 'unmatched_resource_conflicting_observations' AND conflict.provider IS NULL
                THEN 'conflicting classification has no supporting facts'
            WHEN event.status = 'quarantined' AND event.reason = 'unmatched_resource_no_business_rule'
                 AND conflict.provider IS NOT NULL THEN 'quarantined event has an obsolete classification for conflicting facts'
        END
        FROM public.payment_webhook_events AS event
        LEFT JOIN conflicting_resources AS conflict
          ON (conflict.provider, conflict.environment, conflict."accountScope",
              conflict."resourceId", conflict."resourceType") =
             (event.provider, event.environment, event."accountScope", event."resourceId", event."resourceType")
    )
    SELECT ARRAY(SELECT id || ' (' || reason || ')' FROM invalid
                 WHERE reason IS NOT NULL ORDER BY id, reason) INTO affected;
    IF cardinality(affected) > 0 THEN
        RAISE EXCEPTION 'T28 historical evidence or event state violates integrity invariants'
            USING ERRCODE = '23514', DETAIL = array_to_string(affected, ', '),
                  HINT = 'Review historical evidence before upgrade. The installer changed no historical events or observations.';
    END IF;

    SELECT ARRAY(
        SELECT event.id FROM public.payment_webhook_events AS event
        WHERE event.recoveries <> (
            SELECT count(*) FROM t28_recovery.attempts
            WHERE event_id = event.id AND generation > 0 AND generation <= event.recoveries
        ) OR event."jobId" IS DISTINCT FROM (
            SELECT job_id::text FROM t28_recovery.attempts
            WHERE event_id = event.id AND generation = event.recoveries
        ) OR EXISTS (
            SELECT 1 FROM t28_recovery.attempts WHERE event_id = event.id AND generation > event.recoveries
        )
        ORDER BY event.id
    ) INTO affected;
    IF cardinality(affected) > 0 THEN
        RAISE EXCEPTION 'T28 event recovery references do not match durable history'
            USING ERRCODE = '23514', DETAIL = 'Event IDs: ' || array_to_string(affected, ', ');
    END IF;

    SELECT ARRAY(
        SELECT coalesce(attempt.event_id, identity.event_id) AS id
        FROM t28_recovery.attempts AS attempt
        FULL JOIN t28_recovery.queue_identities AS identity ON identity.job_id = attempt.job_id
        WHERE identity.state IS NULL OR identity.state = 'pending'
           OR (identity.state <> 'ordinary' AND attempt.job_id IS NULL)
           OR (attempt.job_id IS NOT NULL AND
               (identity.event_id, identity.provider, identity.account_scope) IS DISTINCT FROM
               (attempt.event_id, attempt.provider, attempt.account_scope))
        ORDER BY id
    ) INTO affected;
    IF cardinality(affected) > 0 THEN
        RAISE EXCEPTION 'T28 queue identity reservations do not match durable history'
            USING ERRCODE = '23514', DETAIL = 'Event IDs: ' || array_to_string(affected, ', ');
    END IF;

    SELECT ARRAY(
        SELECT identity.event_id
        FROM t28_recovery.queue_identities AS identity
        JOIN (
            SELECT 'stripe' AS provider, id, name, data FROM t38_jobs_stripe.job
            UNION ALL SELECT 'gocardless', id, name, data FROM t38_jobs_gocardless.job
        ) AS live ON live.id = identity.job_id
        WHERE identity.state = 'issued' AND (live.provider, live.name, live.data) IS DISTINCT FROM
            (identity.provider, 't38-evidence'::text, jsonb_build_object('eventId', identity.event_id))
        ORDER BY identity.event_id
    ) INTO affected;
    IF cardinality(affected) > 0 THEN
        RAISE EXCEPTION 'T28 live recovery rows do not match their issued identities'
            USING ERRCODE = '23514', DETAIL = 'Event IDs: ' || array_to_string(affected, ', ');
    END IF;

    IF EXISTS (
        WITH live AS (
            SELECT id, count(*) AS copies FROM (
                SELECT id FROM t38_jobs_stripe.job UNION ALL SELECT id FROM t38_jobs_gocardless.job
            ) AS rows GROUP BY id
        )
        SELECT 1 FROM live FULL JOIN t28_recovery.queue_identities AS identity ON identity.job_id = live.id
        WHERE identity.state IS NULL
           OR (identity.state = 'ordinary' AND identity.live_rows IS DISTINCT FROM live.copies)
           OR (identity.state = 'issued' AND live.copies > 1)
    ) THEN
        RAISE EXCEPTION 'T28 physical queue job counts do not match protected identities'
            USING ERRCODE = '23514';
    END IF;
END;
$history$;
SET LOCAL row_security = on;
