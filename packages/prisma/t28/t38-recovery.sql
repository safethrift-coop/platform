-- Keep history outside the identity schema that is rebuilt on reinstall.
\if :t28_has_recovery
\else
CREATE SCHEMA t28_recovery AUTHORIZATION :"t28_recovery_owner";
CREATE TABLE t28_recovery.attempts (
    attempt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id text NOT NULL,
    provider text NOT NULL,
    environment text NOT NULL CHECK (environment = 'test'),
    account_scope text NOT NULL,
    generation integer NOT NULL CHECK (generation BETWEEN 0 AND 3),
    job_id uuid NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (event_id, generation),
    FOREIGN KEY (event_id, provider, environment, account_scope)
        REFERENCES public.payment_webhook_events (id, provider, environment, "accountScope")
        ON UPDATE RESTRICT ON DELETE RESTRICT
);
ALTER TABLE t28_recovery.attempts OWNER TO :"t28_recovery_owner";
\endif

GRANT USAGE ON SCHEMA t28_identity, t38_jobs_stripe, t38_jobs_gocardless TO :"t28_recovery_owner";
GRANT SELECT ON t28_identity.current_binding TO :"t28_recovery_owner";
GRANT INSERT (id, name, data, retry_limit, retry_delay, retry_backoff, retry_delay_max,
              expire_seconds, deletion_seconds, keep_until, dead_letter, policy, heartbeat_seconds)
    ON t38_jobs_stripe.job, t38_jobs_gocardless.job TO :"t28_recovery_owner";

SET LOCAL ROLE :"t28_recovery_owner";
ALTER TABLE t28_recovery.attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE t28_recovery.attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY t28_recovery_insert ON t28_recovery.attempts FOR INSERT TO :"t28_recovery_owner"
    WITH CHECK (generation BETWEEN 1 AND 3 AND EXISTS (
        SELECT 1 FROM t28_identity.current_binding AS binding
        WHERE binding.workload = 't38'
          AND (binding.payment_provider, binding.payment_environment, binding.payment_account_scope) =
              (attempts.provider, attempts.environment, attempts.account_scope)
    ));

CREATE FUNCTION t28_recovery.allocate_attempt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $allocate$
DECLARE
    new_job uuid;
    queue_schema name;
BEGIN
    IF NEW.recoveries = OLD.recoveries THEN
        RETURN NEW;
    END IF;
    IF OLD.status <> 'queued' OR NEW.status <> 'queued'
       OR OLD.recoveries >= 3 OR NEW.recoveries <> OLD.recoveries + 1
       OR NEW."jobId" IS DISTINCT FROM OLD."jobId"
       OR NOT EXISTS (
           SELECT 1 FROM t28_identity.current_binding AS binding
           WHERE binding.workload = 't38'
             AND (binding.payment_provider, binding.payment_environment, binding.payment_account_scope) =
                 (OLD.provider, OLD.environment, OLD."accountScope")
       )
    THEN
        RAISE EXCEPTION 'T38 recovery must request one database-issued job for the bound event'
            USING ERRCODE = '23514', CONSTRAINT = 't28_t38_event_transition';
    END IF;

    new_job := gen_random_uuid();
    queue_schema := CASE OLD.provider
        WHEN 'stripe' THEN 't38_jobs_stripe' WHEN 'gocardless' THEN 't38_jobs_gocardless'
    END;
    INSERT INTO t28_recovery.attempts (event_id, provider, environment, account_scope, generation, job_id)
    VALUES (OLD.id, OLD.provider, OLD.environment, OLD."accountScope", NEW.recoveries, new_job);
    INSERT INTO t28_recovery.queue_identities (job_id, event_id, provider, account_scope, state)
    VALUES (new_job, OLD.id, OLD.provider, OLD."accountScope", 'pending');

    -- pg-boss 12.38.0, schema 46. Insert through the parent so the pinned
    -- partition routing applies. Match the configured T38 evidence queue.
    EXECUTE format(
        'INSERT INTO %I.job
            (id, name, data, retry_limit, retry_delay, retry_backoff, retry_delay_max,
             expire_seconds, deletion_seconds, keep_until, dead_letter, policy, heartbeat_seconds)
         VALUES ($1, ''t38-evidence'', jsonb_build_object(''eventId'', $2), 0, 30, true, 1800,
                 120, 604800, CURRENT_TIMESTAMP + interval ''1 day'', ''t38-dead'', ''standard'', 30)',
        queue_schema
    ) USING new_job, OLD.id;
    IF NOT EXISTS (SELECT 1 FROM t28_recovery.queue_identities WHERE job_id = new_job AND state = 'issued') THEN
        RAISE EXCEPTION 'T38 allocator did not insert its authorized job' USING ERRCODE = '23514';
    END IF;
    NEW."jobId" := new_job::text;
    RETURN NEW;
END;
$allocate$;
REVOKE ALL ON FUNCTION t28_recovery.allocate_attempt() FROM PUBLIC;
SET LOCAL ROLE :"t28_installer";

CREATE TRIGGER t28_allocate_recovery BEFORE UPDATE ON public.payment_webhook_events
    FOR EACH ROW EXECUTE FUNCTION t28_recovery.allocate_attempt();
ALTER TABLE public.payment_webhook_events ENABLE ALWAYS TRIGGER t28_allocate_recovery;
SELECT format('COMMENT ON TABLE t28_recovery.attempts IS %L', pg_temp.t28_ledger_signature()) \gexec
