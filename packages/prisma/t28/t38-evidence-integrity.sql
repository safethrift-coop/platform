-- Installed in the identity transaction. The triggers read through the
-- caller's existing RLS and queue privileges and cannot grant additional access.
SET LOCAL ROLE :"t28_identity_owner";

CREATE FUNCTION t28_identity.check_t38_observation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $observation$
DECLARE
    parent record;
BEGIN
    SELECT event."resourceId", event."resourceType", event."eventType", event."occurredAt",
           event.evidence, event.status
    INTO parent
    FROM public.payment_webhook_events AS event
    WHERE (event.id, event.provider, event.environment, event."accountScope") =
          (NEW."eventId", NEW.provider, NEW.environment, NEW."accountScope")
    FOR NO KEY UPDATE;

    -- Constrain recording time even when INSERT names the column explicitly.
    IF NOT FOUND OR parent.status <> 'queued' OR nullif(parent."resourceId", '') IS NULL
       OR NEW."recordedAt" IS DISTINCT FROM CURRENT_TIMESTAMP::timestamptz(3)
       OR (NEW."resourceId", NEW.fact, NEW."occurredAt") IS DISTINCT FROM
          (parent."resourceId", parent."eventType", parent."occurredAt")
    THEN
        RAISE EXCEPTION 'T38 observation must match its queued parent event'
            USING ERRCODE = '23514', CONSTRAINT = 't28_t38_observation_evidence';
    END IF;

    IF TG_TABLE_NAME = 'mandate_observations' THEN
        IF parent."resourceType" <> 'mandates' OR NEW."replacementId" IS DISTINCT FROM (
            CASE WHEN jsonb_typeof(parent.evidence->'replacementId') = 'string'
                 THEN parent.evidence->>'replacementId' END
        ) THEN
            RAISE EXCEPTION 'T38 mandate evidence must match its parent event'
                USING ERRCODE = '23514', CONSTRAINT = 't28_t38_observation_evidence';
        END IF;
    ELSIF parent."resourceType" = 'mandates' OR
        (NEW."resourceType", NEW."amountMinor", NEW.currency) IS DISTINCT FROM (
            parent."resourceType",
            CASE WHEN jsonb_typeof(parent.evidence->'amountMinor') = 'string'
                 THEN (parent.evidence->>'amountMinor')::numeric END,
            CASE WHEN jsonb_typeof(parent.evidence->'currency') = 'string'
                 THEN parent.evidence->>'currency' END
        )
    THEN
        RAISE EXCEPTION 'T38 payment evidence must match its parent event'
            USING ERRCODE = '23514', CONSTRAINT = 't28_t38_observation_evidence';
    END IF;
    RETURN NULL;
END;
$observation$;

-- The immediate trigger proves derivation. At transaction end the parent must
-- also have completed processing. The event guard disallows reopening it.
CREATE FUNCTION t28_identity.check_t38_observation_commit() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $completion$
DECLARE
    parent_reason text;
    inconsistent boolean;
BEGIN
    SELECT event.reason INTO parent_reason
    FROM public.payment_webhook_events AS event
    WHERE (event.id, event.provider, event.environment, event."accountScope") =
          (NEW."eventId", NEW.provider, NEW.environment, NEW."accountScope")
      AND event.status = 'quarantined'
      AND event."processedAt" = NEW."recordedAt";
    IF NOT FOUND THEN
        RAISE EXCEPTION 'T38 observation and processing must commit together'
            USING ERRCODE = '23514', CONSTRAINT = 't28_t38_observation_commit';
    END IF;

    -- The immediate transition derived this reason from a serializable read
    -- of the resource's observations. Validate the final classifications
    -- here, so each caller can update the affected rows in its transaction.
    IF parent_reason = 'unmatched_resource_conflicting_observations' THEN
        IF TG_TABLE_NAME = 'mandate_observations' THEN
            SELECT EXISTS (
                SELECT 1 FROM public.mandate_observations AS observation
                JOIN public.payment_webhook_events AS event ON event.id = observation."eventId"
                WHERE (observation.provider, observation.environment, observation."accountScope", observation."resourceId") =
                      (NEW.provider, NEW.environment, NEW."accountScope", NEW."resourceId")
                  AND event.status = 'quarantined' AND event.reason IS DISTINCT FROM parent_reason
            ) INTO inconsistent;
        ELSE
            SELECT EXISTS (
                SELECT 1 FROM public.payment_observations AS observation
                JOIN public.payment_webhook_events AS event ON event.id = observation."eventId"
                WHERE (observation.provider, observation.environment, observation."accountScope",
                       observation."resourceId", observation."resourceType") =
                      (NEW.provider, NEW.environment, NEW."accountScope", NEW."resourceId", NEW."resourceType")
                  AND event.status = 'quarantined' AND event.reason IS DISTINCT FROM parent_reason
            ) INTO inconsistent;
        END IF;
        IF inconsistent THEN
            RAISE EXCEPTION 'T38 all quarantined events for conflicting observations must be classified together'
                USING ERRCODE = '23514', CONSTRAINT = 't28_t38_conflict_commit';
        END IF;
    END IF;
    RETURN NULL;
END;
$completion$;

CREATE FUNCTION t28_identity.check_t38_event_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $transition$
DECLARE
    queue_schema name;
    old_job_exists boolean := false;
    new_job_matches boolean;
    observation_time timestamptz;
    facts text[];
    expected_reason text;
BEGIN
    IF (NEW.id, NEW.provider, NEW.environment, NEW."accountScope", NEW."providerEventId",
        NEW."eventHash", NEW."eventType", NEW."resourceId", NEW."resourceType", NEW."occurredAt",
        NEW."acceptedAt", NEW.evidence) IS DISTINCT FROM
       (OLD.id, OLD.provider, OLD.environment, OLD."accountScope", OLD."providerEventId",
        OLD."eventHash", OLD."eventType", OLD."resourceId", OLD."resourceType", OLD."occurredAt",
        OLD."acceptedAt", OLD.evidence)
    THEN
        RAISE EXCEPTION 'T38 event identity and evidence are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 't28_t38_event_immutable';
    END IF;

    IF NEW IS NOT DISTINCT FROM OLD THEN
        RETURN NULL;
    END IF;

    IF OLD.status = 'queued' AND (
        NEW.status = 'queued' OR (NEW.status = 'review' AND NEW.reason = 'processing_exhausted')
    ) THEN
        queue_schema := CASE OLD.provider
            WHEN 'stripe' THEN 't38_jobs_stripe' WHEN 'gocardless' THEN 't38_jobs_gocardless'
        END;
        IF OLD."jobId" IS NOT NULL THEN
            EXECUTE format(
                'SELECT EXISTS (SELECT 1 FROM %I.job WHERE name = ''t38-evidence'' AND id = $1::uuid)',
                queue_schema
            ) INTO old_job_exists USING OLD."jobId";
        END IF;
        IF NEW.status = 'queued' AND NOT old_job_exists AND OLD.recoveries < 3
           AND NEW.recoveries = OLD.recoveries + 1
           AND NEW."jobId" IS NOT NULL AND NEW."jobId" IS DISTINCT FROM OLD."jobId"
           AND (NEW.reason, NEW."processedAt") IS NOT DISTINCT FROM (OLD.reason, OLD."processedAt")
        THEN
            EXECUTE format(
                'SELECT EXISTS (SELECT 1 FROM %I.job WHERE name = ''t38-evidence'' AND id = $1::uuid
                  AND state = ''created'' AND data->>''eventId'' = $2)',
                queue_schema
            ) INTO new_job_matches USING NEW."jobId", NEW.id;
            IF new_job_matches THEN
                RETURN NULL;
            END IF;
        ELSIF NEW.status = 'review'
           AND (NEW."jobId", NEW.recoveries, NEW."processedAt") IS NOT DISTINCT FROM
               (OLD."jobId", OLD.recoveries, OLD."processedAt")
           AND NOT old_job_exists AND OLD.recoveries = 3
        THEN
            RETURN NULL;
        END IF;
    END IF;

    IF (NEW."jobId", NEW.recoveries) IS NOT DISTINCT FROM (OLD."jobId", OLD.recoveries) THEN
        IF OLD.status = 'queued' AND NEW.status = 'review' AND NEW.reason = 'missing_resource'
           AND nullif(OLD."resourceId", '') IS NULL AND OLD."processedAt" IS NULL
           AND NEW."processedAt" = CURRENT_TIMESTAMP::timestamptz(3)
        THEN
            RETURN NULL;
        END IF;
        IF NEW.status = 'quarantined' AND OLD.status IN ('queued', 'quarantined')
           AND current_setting('transaction_isolation') = 'serializable'
        THEN
            IF OLD."resourceType" = 'mandates' THEN
                SELECT max("recordedAt") FILTER (WHERE "eventId" = OLD.id), array_agg(fact)
                INTO observation_time, facts
                FROM public.mandate_observations
                WHERE (provider, environment, "accountScope", "resourceId") =
                      (OLD.provider, OLD.environment, OLD."accountScope", OLD."resourceId");
            ELSE
                SELECT max("recordedAt") FILTER (WHERE "eventId" = OLD.id), array_agg(fact)
                INTO observation_time, facts
                FROM public.payment_observations
                WHERE (provider, environment, "accountScope", "resourceId", "resourceType") =
                      (OLD.provider, OLD.environment, OLD."accountScope", OLD."resourceId", OLD."resourceType");
            END IF;
            -- These are the evidence categories used by PaymentWebhooksService.
            expected_reason := CASE WHEN facts && ARRAY[
                'payment_intent.succeeded', 'charge.succeeded', 'payments.confirmed',
                'payments.paid_out', 'mandates.active', 'mandates.reinstated'
            ] AND facts && ARRAY[
                'payment_intent.payment_failed', 'payment_intent.canceled', 'charge.failed', 'charge.refunded',
                'payments.failed', 'payments.cancelled', 'payments.charged_back',
                'mandates.failed', 'mandates.cancelled', 'mandates.expired', 'mandates.blocked'
            ] THEN 'unmatched_resource_conflicting_observations'
              ELSE 'unmatched_resource_no_business_rule' END;
            IF NEW.reason = expected_reason AND (
                (OLD.status = 'queued' AND OLD."processedAt" IS NULL
                 AND observation_time = CURRENT_TIMESTAMP::timestamptz(3)
                 AND NEW."processedAt" = observation_time)
                OR (OLD.status = 'quarantined' AND observation_time IS NOT NULL
                    AND NEW.reason = 'unmatched_resource_conflicting_observations'
                    AND NEW."processedAt" IS NOT DISTINCT FROM OLD."processedAt")
            ) THEN
                RETURN NULL;
            END IF;
        END IF;
    END IF;

    RAISE EXCEPTION 'T38 event processing transition is invalid'
        USING ERRCODE = '23514', CONSTRAINT = 't28_t38_event_transition';
END;
$transition$;

REVOKE ALL ON FUNCTION t28_identity.check_t38_observation(), t28_identity.check_t38_event_transition(),
    t28_identity.check_t38_observation_commit()
    FROM PUBLIC, :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role", :"t28_t38_gocardless_role";
SET LOCAL ROLE :"t28_installer";

-- AFTER triggers preserve native RLS and foreign-key rejection for foreign rows.
CREATE TRIGGER t28_observation_evidence AFTER INSERT ON public.payment_observations
    FOR EACH ROW EXECUTE FUNCTION t28_identity.check_t38_observation();
CREATE TRIGGER t28_observation_evidence AFTER INSERT ON public.mandate_observations
    FOR EACH ROW EXECUTE FUNCTION t28_identity.check_t38_observation();
CREATE TRIGGER t28_event_transition AFTER UPDATE ON public.payment_webhook_events
    FOR EACH ROW EXECUTE FUNCTION t28_identity.check_t38_event_transition();
CREATE CONSTRAINT TRIGGER t28_observation_commit AFTER INSERT ON public.payment_observations
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION t28_identity.check_t38_observation_commit();
CREATE CONSTRAINT TRIGGER t28_observation_commit AFTER INSERT ON public.mandate_observations
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION t28_identity.check_t38_observation_commit();

ALTER TABLE public.payment_webhook_events ENABLE ALWAYS TRIGGER t28_event_transition;
ALTER TABLE public.payment_observations ENABLE ALWAYS TRIGGER t28_observation_evidence;
ALTER TABLE public.mandate_observations ENABLE ALWAYS TRIGGER t28_observation_evidence;
ALTER TABLE public.payment_observations ENABLE ALWAYS TRIGGER t28_observation_commit;
ALTER TABLE public.mandate_observations ENABLE ALWAYS TRIGGER t28_observation_commit;
