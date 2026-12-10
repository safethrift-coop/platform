-- Permanent reservations and live counts share one unique index across providers.
-- The index arbitrates inserts even when a runtime transaction has an old snapshot.
\if :t28_has_queue_identity
\else
CREATE TABLE t28_recovery.queue_identities (
    job_id uuid PRIMARY KEY,
    event_id text,
    provider text,
    account_scope text,
    state text NOT NULL,
    live_rows integer NOT NULL DEFAULT 0,
    CHECK ((state = 'ordinary' AND event_id IS NULL AND provider IS NULL AND account_scope IS NULL AND live_rows >= 0)
        OR (state IN ('historical', 'pending', 'issued') AND event_id IS NOT NULL
            AND provider IS NOT NULL AND provider IN ('stripe', 'gocardless')
            AND account_scope IS NOT NULL AND live_rows = 0))
);
ALTER TABLE t28_recovery.queue_identities OWNER TO :"t28_recovery_owner";
\endif

GRANT SELECT (id, name, data, state), UPDATE (pending_dependencies)
    ON t38_jobs_stripe.job, t38_jobs_gocardless.job TO :"t28_recovery_owner";
SET LOCAL ROLE :"t28_recovery_owner";
CREATE FUNCTION t28_recovery.check_queue_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $guard$
DECLARE
    queue_provider text := CASE TG_TABLE_SCHEMA WHEN 't38_jobs_stripe' THEN 'stripe'
        WHEN 't38_jobs_gocardless' THEN 'gocardless' END;
BEGIN
    IF TG_WHEN = 'BEFORE' THEN
        -- pg-boss 12.38 deletes and reinserts on failure and expiry. Suppress
        -- reinsertion of reserved IDs so unrelated jobs in that batch can
        -- retry as usual. The deleted managed job can get a new generation.
        IF EXISTS (
            SELECT 1 FROM t28_recovery.queue_identities AS identity
            WHERE identity.job_id = NEW.id AND identity.state <> 'ordinary'
              AND (identity.state <> 'pending' OR (queue_provider, NEW.name, NEW.data) IS DISTINCT FROM
                   (identity.provider, 't38-evidence'::text, jsonb_build_object('eventId', identity.event_id)))
        ) THEN
            RETURN NULL;
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF (NEW.id, NEW.name, NEW.data) IS NOT DISTINCT FROM (OLD.id, OLD.name, OLD.data) THEN
            RETURN NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM t28_recovery.queue_identities
                       WHERE job_id = OLD.id AND state = 'ordinary') THEN
            RAISE EXCEPTION 'T38 reserved queue job identity is immutable'
                USING ERRCODE = '23514', CONSTRAINT = 't28_t38_queue_identity';
        END IF;
        IF NEW.id = OLD.id THEN
            RETURN NULL;
        END IF;
    END IF;

    IF TG_OP <> 'INSERT' THEN
        UPDATE t28_recovery.queue_identities SET live_rows = live_rows - 1
        WHERE job_id = OLD.id AND state = 'ordinary';
        DELETE FROM t28_recovery.queue_identities
        WHERE job_id = OLD.id AND state = 'ordinary' AND live_rows = 0;
        IF TG_OP = 'DELETE' THEN
            RETURN NULL;
        END IF;
    END IF;

    IF TG_OP = 'INSERT' THEN
        UPDATE t28_recovery.queue_identities
        SET state = 'issued'
        WHERE job_id = NEW.id AND state = 'pending' AND provider = queue_provider
          AND NEW.name = 't38-evidence' AND NEW.data = jsonb_build_object('eventId', event_id);
        IF FOUND THEN
            RETURN NULL;
        END IF;
    END IF;
    INSERT INTO t28_recovery.queue_identities AS identity (job_id, state, live_rows)
    VALUES (NEW.id, 'ordinary', 1)
    ON CONFLICT (job_id) DO UPDATE SET live_rows = identity.live_rows + 1
    WHERE identity.state = 'ordinary';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'T38 queue job ID is reserved'
            USING ERRCODE = '23514', CONSTRAINT = 't28_t38_queue_identity';
    END IF;
    RETURN NULL;
END;
$guard$;
REVOKE ALL ON FUNCTION t28_recovery.check_queue_identity() FROM PUBLIC;
SET LOCAL ROLE :"t28_installer";

-- The only runtime-callable verifier returns a boolean within the login's
-- binding and locks the original claimed row for the processing transaction.
CREATE FUNCTION t28_identity.lock_t38_job(target_event text, target_job uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $job$
DECLARE
    provider text;
    active_job boolean;
BEGIN
    SELECT identity.provider INTO provider
    FROM t28_recovery.queue_identities AS identity
    JOIN t28_identity.current_binding AS binding
      ON binding.workload = 't38' AND binding.payment_environment = 'test'
        AND (binding.payment_provider, binding.payment_account_scope) = (identity.provider, identity.account_scope)
    WHERE identity.job_id = target_job AND identity.event_id = target_event
      AND identity.state = 'issued';
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    EXECUTE format(
        'SELECT EXISTS (SELECT 1 FROM %I.job WHERE id = $1 AND name = ''t38-evidence''
          AND state = ''active'' AND data = jsonb_build_object(''eventId'', $2) FOR SHARE)',
        CASE provider WHEN 'stripe' THEN 't38_jobs_stripe' ELSE 't38_jobs_gocardless' END
    ) INTO active_job USING target_job, target_event;
    RETURN active_job;
END;
$job$;
ALTER FUNCTION t28_identity.lock_t38_job(text, uuid) OWNER TO :"t28_recovery_owner";
REVOKE ALL ON FUNCTION t28_identity.lock_t38_job(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION t28_identity.lock_t38_job(text, uuid) TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role";

SELECT format($ddl$
    CREATE TRIGGER t28_recovery_job_insert BEFORE INSERT ON %1$I.job
        FOR EACH ROW EXECUTE FUNCTION t28_recovery.check_queue_identity();
    CREATE TRIGGER t28_recovery_job_identity AFTER INSERT OR UPDATE OR DELETE ON %1$I.job
        FOR EACH ROW EXECUTE FUNCTION t28_recovery.check_queue_identity();
    ALTER TABLE %1$I.job ENABLE ALWAYS TRIGGER t28_recovery_job_insert;
    ALTER TABLE %1$I.job ENABLE ALWAYS TRIGGER t28_recovery_job_identity;
$ddl$, queue_schema)
FROM pg_temp.t28_install_roles WHERE purpose IN ('t38_stripe_queue_owner', 't38_gocardless_queue_owner')
\gexec

SELECT format('COMMENT ON TABLE t28_recovery.queue_identities IS %L',
              pg_temp.t28_queue_identity_signature()) \gexec
SELECT format('COMMENT ON FUNCTION t28_identity.lock_t38_job(text, uuid) IS %L',
              md5(pg_get_functiondef('t28_identity.lock_t38_job(text, uuid)'::regprocedure))) \gexec
