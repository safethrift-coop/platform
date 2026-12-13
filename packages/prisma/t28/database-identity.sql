-- Install after the application and queue schemas on a dedicated database.
-- Supply the database, environment, UUID, four runtime logins, two sandbox
-- account IDs, and seven owner roles. This includes workload-access.sql in the
-- same transaction so identity, RLS and grants become visible together.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$ BEGIN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        RAISE EXCEPTION 'T28 installation requires a PostgreSQL superuser' USING ERRCODE = '42501';
    END IF;
END $$;

CREATE TEMP TABLE t28_install_roles (
    purpose text PRIMARY KEY,
    role_name text UNIQUE NOT NULL,
    login_required boolean,
    queue_schema name
) ON COMMIT DROP;

INSERT INTO pg_temp.t28_install_roles VALUES
    ('api', :'t28_api_role', true, NULL),
    ('t36', :'t28_t36_role', true, NULL),
    ('t38_stripe', :'t28_t38_stripe_role', true, NULL),
    ('t38_gocardless', :'t28_t38_gocardless_role', true, NULL),
    ('identity_owner', :'t28_identity_owner', false, NULL),
    ('lock_owner', :'t28_lock_owner', false, NULL),
    ('recovery_owner', :'t28_recovery_owner', false, NULL),
    ('app_owner', :'t28_app_owner', NULL, NULL),
    ('t36_queue_owner', :'t28_t36_queue_owner', NULL, 't36_jobs'),
    ('t38_stripe_queue_owner', :'t28_t38_stripe_queue_owner', NULL, 't38_jobs_stripe'),
    ('t38_gocardless_queue_owner', :'t28_t38_gocardless_queue_owner', NULL, 't38_jobs_gocardless');

CREATE TEMP TABLE t28_install_schemas (schema_name name PRIMARY KEY) ON COMMIT DROP;
INSERT INTO pg_temp.t28_install_schemas
    SELECT queue_schema FROM pg_temp.t28_install_roles WHERE queue_schema IS NOT NULL
    UNION ALL SELECT unnest(ARRAY['public', 't28_identity']::name[]);

DO $preflight$
DECLARE
    app_owner name := (SELECT role_name FROM pg_temp.t28_install_roles WHERE purpose = 'app_owner');
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_install_roles AS wanted
        LEFT JOIN pg_roles AS role ON role.rolname::text = wanted.role_name
        WHERE role.oid IS NULL OR role.rolname ~ '^pg_'
           OR role.rolsuper OR role.rolbypassrls OR role.rolcreaterole
           OR role.rolcreatedb OR role.rolreplication
           OR (wanted.login_required IS NOT NULL AND role.rolcanlogin <> wanted.login_required)
    ) THEN
        RAISE EXCEPTION 'T28 requires distinct, non-privileged runtime and owner roles';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_install_roles AS wanted
        JOIN pg_roles AS role ON role.rolname::text = wanted.role_name
        JOIN pg_auth_members AS membership ON membership.member = role.oid
            OR (wanted.login_required IS NOT NULL AND membership.roleid = role.oid)
    ) THEN
        RAISE EXCEPTION 'T28 role memberships are unsafe';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_install_roles AS wanted
        JOIN pg_roles AS role ON role.rolname::text = wanted.role_name
        JOIN pg_shdepend AS dependency ON dependency.refobjid = role.oid
        WHERE wanted.login_required
          AND dependency.refclassid = 'pg_authid'::regclass
          AND dependency.deptype = 'o'
          AND dependency.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
    ) THEN
        RAISE EXCEPTION 'T28 runtime and identity roles must start without object ownership';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_install_roles AS wanted
        JOIN pg_roles AS role ON role.rolname::text = wanted.role_name
        LEFT JOIN pg_namespace AS ns ON ns.nspname = wanted.queue_schema
        WHERE wanted.queue_schema IS NOT NULL AND (
            ns.oid IS NULL OR ns.nspowner <> role.oid
            OR EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = ns.oid AND relowner <> role.oid)
            OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = ns.oid AND proowner <> role.oid)
        )
    ) THEN
        RAISE EXCEPTION 'T28 queue schema and objects must have their configured queue owner';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_class AS relation
        JOIN pg_namespace AS ns ON ns.oid = relation.relnamespace
        JOIN pg_roles AS owner ON owner.oid = relation.relowner
        WHERE ns.nspname = 'public' AND owner.rolname <> app_owner
    ) OR EXISTS (
        SELECT 1 FROM pg_proc AS routine
        JOIN pg_namespace AS ns ON ns.oid = routine.pronamespace
        JOIN pg_roles AS owner ON owner.oid = routine.proowner
        WHERE ns.nspname = 'public' AND owner.rolname <> app_owner
    ) OR EXISTS (
        SELECT 1 FROM pg_namespace AS ns JOIN pg_roles AS owner ON owner.oid = ns.nspowner
        WHERE ns.nspname = 'public' AND owner.rolname NOT IN (app_owner, 'pg_database_owner')
    ) THEN
        RAISE EXCEPTION 'T28 public schema and objects must have their configured application owner';
    END IF;

    -- A role-level REVOKE cannot override PUBLIC CONNECT on another database.
    IF EXISTS (
        SELECT 1 FROM pg_database AS db
        CROSS JOIN pg_temp.t28_install_roles AS wanted
        WHERE db.datallowconn AND db.datname <> current_database()
          AND wanted.login_required AND has_database_privilege(wanted.role_name, db.oid, 'CONNECT')
    ) THEN
        RAISE EXCEPTION 'T28 runtime roles have CONNECT on another database';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_namespace AS ns
        CROSS JOIN pg_temp.t28_install_roles AS wanted
        WHERE ns.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND ns.nspname !~ '^pg_(toast_)?temp_[0-9]+$'
          AND NOT EXISTS (SELECT 1 FROM pg_temp.t28_install_schemas WHERE schema_name = ns.nspname)
          AND wanted.login_required
          AND has_schema_privilege(wanted.role_name, ns.oid, 'USAGE, CREATE')
    ) THEN
        RAISE EXCEPTION 'T28 runtime roles have access to an unexpected schema';
    END IF;

    -- The application and pinned queue installers require base tables and invoker routines.
    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_install_schemas AS watched
        JOIN pg_namespace AS ns ON ns.nspname = watched.schema_name
        JOIN pg_class AS relation ON relation.relnamespace = ns.oid
        WHERE watched.schema_name <> 't28_identity'
          AND (relation.relkind IN ('v', 'm', 'f')
               OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class = relation.oid))
    ) OR EXISTS (
        SELECT 1 FROM pg_temp.t28_install_schemas AS watched
        JOIN pg_namespace AS ns ON ns.nspname = watched.schema_name
        JOIN pg_proc AS routine ON routine.pronamespace = ns.oid
        WHERE watched.schema_name <> 't28_identity' AND routine.prosecdef
    ) THEN
        RAISE EXCEPTION 'T28 found an unexpected privileged object in a workload schema';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_trigger AS trigger
        JOIN pg_class AS relation ON relation.oid = trigger.tgrelid
        JOIN pg_namespace AS ns ON ns.oid = relation.relnamespace
        JOIN pg_temp.t28_install_schemas AS watched ON watched.schema_name = ns.nspname
        JOIN pg_proc AS routine ON routine.oid = trigger.tgfoid
        JOIN pg_namespace AS fn_ns ON fn_ns.oid = routine.pronamespace
        WHERE NOT trigger.tgisinternal AND NOT (
            (ns.nspname, relation.relname, fn_ns.nspname, trigger.tgname, routine.proname) IN (
                ('public', 'membership_expiry_records', 'public', 'membership_expiry_validate_predecessor', 't36_membership_expiry_validate_predecessor'),
                ('public', 'membership_expiry_records', 'public', 'membership_expiry_append_only', 't36_membership_expiry_append_only'),
                ('public', 'payment_webhook_events', 't28_identity', 't28_event_transition', 'check_t38_event_transition'),
                ('public', 'payment_webhook_events', 't28_recovery', 't28_allocate_recovery', 'allocate_attempt'),
                ('public', 'payment_observations', 't28_identity', 't28_observation_evidence', 'check_t38_observation'),
                ('public', 'mandate_observations', 't28_identity', 't28_observation_evidence', 'check_t38_observation'),
                ('public', 'payment_observations', 't28_identity', 't28_observation_commit', 'check_t38_observation_commit'),
                ('public', 'mandate_observations', 't28_identity', 't28_observation_commit', 'check_t38_observation_commit')
            )
            OR (ns.nspname IN ('t38_jobs_stripe', 't38_jobs_gocardless')
                AND relation.relname IN ('job', 'job_common') AND fn_ns.nspname = 't28_recovery'
                AND trigger.tgname IN ('t28_recovery_job_insert', 't28_recovery_job_identity')
                AND routine.proname = 'check_queue_identity')
        )
    ) THEN
        RAISE EXCEPTION 'T28 found an unexpected trigger in a workload schema';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_default_acl AS defaults
        CROSS JOIN LATERAL aclexplode(defaults.defaclacl) AS acl
        WHERE acl.grantee <> defaults.defaclrole
          AND (defaults.defaclnamespace = 0 OR defaults.defaclnamespace IN (
              SELECT ns.oid FROM pg_namespace AS ns
              JOIN pg_temp.t28_install_schemas AS watched ON watched.schema_name = ns.nspname
          ) OR acl.grantee = 0 OR acl.grantee IN (
              SELECT role.oid FROM pg_roles AS role
              JOIN pg_temp.t28_install_roles AS wanted ON wanted.role_name = role.rolname
              WHERE wanted.login_required
          ))
    ) THEN
        RAISE EXCEPTION 'T28 found an unexpected default privilege';
    END IF;
END;
$preflight$;

SELECT current_user AS t28_installer \gset
SELECT to_regnamespace('t28_identity') IS NOT NULL AS t28_reinstall \gset
SELECT to_regnamespace('t28_recovery') IS NOT NULL AS t28_has_recovery, false AS t28_postinstall \gset
SELECT to_regclass('t28_recovery.queue_identities') IS NOT NULL AS t28_has_queue_identity \gset
\ir t38-integrity-preflight.sql
\if :t28_reinstall
-- Verify the original binding before rebuilding managed objects. RESTRICT
-- makes an extra object or an external dependent abort the whole transaction.
SELECT (
    (SELECT nspowner FROM pg_namespace WHERE nspname = 't28_identity')
      = (SELECT oid FROM pg_roles WHERE rolname = :'t28_identity_owner')
    AND (SELECT count(*) FROM pg_class WHERE relnamespace = 't28_identity'::regnamespace
         AND relname IN ('database_binding', 'workload_binding') AND relkind = 'r') = 2
) IS TRUE AS t28_identity_exists \gset
\if :t28_identity_exists
\else
DO $$ BEGIN RAISE EXCEPTION 'T28 found an unexpected identity schema'; END $$;
\endif
SET LOCAL ROLE :"t28_identity_owner";
SELECT (
    (SELECT count(*) = 1 AND bool_and(
        (database_name, environment, database_id) =
        (:'t28_database'::name, :'t28_environment'::text, :'t28_database_id'::uuid)
    ) FROM t28_identity.database_binding)
    AND (SELECT jsonb_object_agg(login, jsonb_build_array(workload, payment_provider, payment_environment, payment_account_scope))
         FROM t28_identity.workload_binding) = jsonb_build_object(
        :'t28_api_role', jsonb_build_array('api', NULL, NULL, NULL),
        :'t28_t36_role', jsonb_build_array('t36', NULL, NULL, NULL),
        :'t28_t38_stripe_role', jsonb_build_array('t38', 'stripe', 'test', :'t28_stripe_account'),
        :'t28_t38_gocardless_role', jsonb_build_array('t38', 'gocardless', 'test', :'t28_gocardless_account')
    )
) IS TRUE AS t28_binding_matches \gset
SET LOCAL ROLE :"t28_installer";
\if :t28_binding_matches
\else
DO $$ BEGIN RAISE EXCEPTION 'T28 reinstallation requires the existing database and workload bindings'; END $$;
\endif

DO $existing_identity$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_class
        WHERE relnamespace = 't28_identity'::regnamespace
          AND relowner <> (SELECT role.oid FROM pg_roles AS role
              JOIN pg_temp.t28_install_roles AS wanted ON wanted.role_name = role.rolname
              WHERE wanted.purpose = 'identity_owner')
    ) OR EXISTS (
        SELECT 1 FROM pg_proc
        WHERE pronamespace = 't28_identity'::regnamespace
          AND proowner <> (SELECT role.oid FROM pg_roles AS role
              JOIN pg_temp.t28_install_roles AS wanted ON wanted.role_name = role.rolname
              WHERE wanted.purpose = CASE proname WHEN 'lock_reminder_member' THEN 'lock_owner'
                    WHEN 'lock_t38_job' THEN 'recovery_owner' ELSE 'identity_owner' END)
    ) THEN
        RAISE EXCEPTION 'T28 found unexpected ownership in the identity schema';
    END IF;
END;
$existing_identity$;

SELECT format('DROP POLICY %I ON public.%I', policy.polname, relation.relname)
FROM pg_policy AS policy
JOIN pg_class AS relation ON relation.oid = policy.polrelid
WHERE relation.relnamespace = 'public'::regnamespace
  AND (relation.relname, policy.polname) IN (
      ('payment_webhook_deliveries', 't28_payment_scope'),
      ('payment_webhook_events', 't28_payment_scope'),
      ('payment_webhook_events', 't28_payment_read'),
      ('payment_webhook_events', 't28_payment_update'),
      ('payment_observations', 't28_payment_scope'),
      ('payment_observations', 't28_payment_read'),
      ('payment_observations', 't28_payment_insert'),
      ('mandate_observations', 't28_payment_scope'),
      ('mandate_observations', 't28_payment_read'),
      ('mandate_observations', 't28_payment_insert')
  )
\gexec
DROP TRIGGER IF EXISTS t28_event_transition ON public.payment_webhook_events;
DROP TRIGGER IF EXISTS t28_observation_evidence ON public.payment_observations;
DROP TRIGGER IF EXISTS t28_observation_evidence ON public.mandate_observations;
DROP TRIGGER IF EXISTS t28_observation_commit ON public.payment_observations;
DROP TRIGGER IF EXISTS t28_observation_commit ON public.mandate_observations;
DROP TRIGGER IF EXISTS t28_allocate_recovery ON public.payment_webhook_events;
\if :t28_has_recovery
DROP POLICY t28_recovery_insert ON t28_recovery.attempts;
DROP FUNCTION t28_recovery.allocate_attempt();
\endif
\if :t28_has_queue_identity
DROP TRIGGER t28_recovery_job_identity ON t38_jobs_stripe.job;
DROP TRIGGER t28_recovery_job_identity ON t38_jobs_gocardless.job;
DROP TRIGGER t28_recovery_job_insert ON t38_jobs_stripe.job;
DROP TRIGGER t28_recovery_job_insert ON t38_jobs_gocardless.job;
DROP FUNCTION t28_recovery.check_queue_identity();
DROP FUNCTION t28_identity.lock_t38_job(text, uuid);
\endif
DROP FUNCTION IF EXISTS t28_identity.check_t38_event_transition();
DROP FUNCTION IF EXISTS t28_identity.check_t38_observation();
DROP FUNCTION IF EXISTS t28_identity.check_t38_observation_commit();
DROP FUNCTION t28_identity.lock_reminder_member(text);
DROP VIEW t28_identity.current_binding, t28_identity.maintenance_binding;
DROP TABLE t28_identity.database_binding, t28_identity.workload_binding;
DROP SCHEMA t28_identity RESTRICT;
\endif

DO $owner_preflight$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_install_roles AS wanted
        JOIN pg_roles AS role ON role.rolname = wanted.role_name
        JOIN pg_shdepend AS dependency ON dependency.refobjid = role.oid
        WHERE wanted.login_required IS FALSE
          AND wanted.purpose <> 'recovery_owner'
          AND dependency.refclassid = 'pg_authid'::regclass AND dependency.deptype = 'o'
          AND dependency.classid <> 'pg_default_acl'::regclass
          AND dependency.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
    ) THEN
        RAISE EXCEPTION 'T28 identity roles must start without other object ownership';
    END IF;
END;
$owner_preflight$;

CREATE SCHEMA t28_identity AUTHORIZATION :"t28_identity_owner";
SET LOCAL ROLE :"t28_identity_owner";

CREATE TABLE t28_identity.database_binding (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    database_name name NOT NULL CHECK (database_name = current_database()),
    environment text NOT NULL CHECK (environment IN ('development', 'staging')),
    database_id uuid NOT NULL
);

CREATE TABLE t28_identity.workload_binding (
    login name PRIMARY KEY,
    workload text NOT NULL,
    payment_provider text,
    payment_environment text,
    payment_account_scope text,
    UNIQUE NULLS NOT DISTINCT (workload, payment_provider),
    CHECK ((CASE
        WHEN workload IN ('api', 't36') THEN payment_provider IS NULL
            AND payment_environment IS NULL AND payment_account_scope IS NULL
        WHEN workload = 't38' AND payment_environment = 'test' THEN
            CASE payment_provider
                WHEN 'stripe' THEN payment_account_scope ~ '^acct_[A-Za-z0-9]+$'
                WHEN 'gocardless' THEN payment_account_scope ~ '^OR[A-Za-z0-9]+$'
                ELSE false
            END
        ELSE false
    END) IS TRUE)
);

INSERT INTO t28_identity.database_binding (database_name, environment, database_id)
VALUES (:'t28_database', :'t28_environment', :'t28_database_id');

INSERT INTO t28_identity.workload_binding VALUES
    (:'t28_api_role', 'api', NULL, NULL, NULL),
    (:'t28_t36_role', 't36', NULL, NULL, NULL),
    (:'t28_t38_stripe_role', 't38', 'stripe', 'test', :'t28_stripe_account'),
    (:'t28_t38_gocardless_role', 't38', 'gocardless', 'test', :'t28_gocardless_account');

CREATE VIEW t28_identity.current_binding WITH (security_barrier = true) AS
SELECT database.environment, database.database_id, binding.workload,
       binding.payment_provider, binding.payment_environment, binding.payment_account_scope
FROM t28_identity.database_binding AS database
CROSS JOIN t28_identity.workload_binding AS binding
WHERE database.database_name = current_database() AND binding.login = session_user;

CREATE VIEW t28_identity.maintenance_binding AS
SELECT environment, database_id
FROM t28_identity.database_binding
WHERE database_name = current_database();

SET LOCAL ROLE :"t28_installer";

CREATE FUNCTION t28_identity.lock_reminder_member(target_member_id text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $lock$
    SELECT EXISTS (
        SELECT 1 FROM public.members
        WHERE member_id = target_member_id
        FOR UPDATE
    );
$lock$;

REVOKE ALL ON FUNCTION t28_identity.lock_reminder_member(text) FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA t28_identity TO :"t28_lock_owner";
ALTER FUNCTION t28_identity.lock_reminder_member(text) OWNER TO :"t28_lock_owner";

\ir workload-access.sql
\ir t38-recovery.sql
\ir t38-queue-identity.sql
\ir t38-evidence-integrity.sql
\ir t38-history.sql
SELECT format(
    'COMMENT ON TRIGGER %I ON %s IS %L', trigger.tgname, trigger.tgrelid::regclass,
    md5(pg_get_triggerdef(trigger.oid) || pg_get_functiondef(trigger.tgfoid))
)
FROM pg_trigger AS trigger
JOIN pg_temp.t28_t38_guards AS wanted
  ON (trigger.tgrelid, trigger.tgname) = (wanted.relation, wanted.trigger_name)
\gexec
-- Check the newly installed catalog with the same checks used for reinstall.
SELECT true AS t28_reinstall, true AS t28_has_recovery, true AS t28_postinstall \gset
\ir t38-integrity-preflight.sql
COMMIT;
