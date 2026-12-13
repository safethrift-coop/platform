-- Included by database-identity.sql after role and ownership preflight.
\set ON_ERROR_STOP on
SELECT 1 FROM pg_temp.t28_install_roles LIMIT 1;

REVOKE ALL PRIVILEGES ON DATABASE :"t28_database"
    FROM PUBLIC, :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role",
    :"t28_t38_gocardless_role", :"t28_lock_owner", :"t28_recovery_owner";
REVOKE ALL PRIVILEGES ON SCHEMA public, t36_jobs, t38_jobs_stripe, t38_jobs_gocardless, t28_identity
    FROM PUBLIC, :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role",
    :"t28_t38_gocardless_role", :"t28_lock_owner", :"t28_recovery_owner";
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public, t36_jobs, t38_jobs_stripe, t38_jobs_gocardless, t28_identity
    FROM PUBLIC, :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role",
    :"t28_t38_gocardless_role", :"t28_lock_owner", :"t28_recovery_owner";
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public, t36_jobs, t38_jobs_stripe, t38_jobs_gocardless, t28_identity
    FROM PUBLIC, :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role",
    :"t28_t38_gocardless_role", :"t28_lock_owner";
REVOKE ALL PRIVILEGES ON ALL ROUTINES IN SCHEMA public, t36_jobs, t38_jobs_stripe, t38_jobs_gocardless, t28_identity
    FROM PUBLIC, :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role",
    :"t28_t38_gocardless_role";

-- Table revokes leave prior column ACLs in place. Remove them before granting
-- the reviewed projections and write columns.
SELECT DISTINCT format('REVOKE ALL PRIVILEGES (%I) ON TABLE %I.%I FROM %s',
    a.attname, n.nspname, c.relname,
    CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END)
FROM pg_attribute AS a
JOIN pg_class AS c ON c.oid = a.attrelid
JOIN pg_namespace AS n ON n.oid = c.relnamespace
CROSS JOIN LATERAL aclexplode(a.attacl) AS acl
LEFT JOIN pg_roles AS r ON r.oid = acl.grantee
WHERE n.nspname IN ('public', 't36_jobs', 't38_jobs_stripe', 't38_jobs_gocardless', 't28_identity')
  AND (acl.grantee = 0 OR r.rolname::text IN (
      SELECT role_name FROM pg_temp.t28_install_roles WHERE login_required IS NOT NULL
  ))
\gexec

-- Check the result of the revokes before granting anything back. A PostgreSQL
-- warning about insufficient revoke authority must not leave old ACLs active.
DO $verify_revokes$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_database AS db
        CROSS JOIN pg_temp.t28_install_roles AS wanted
        WHERE db.datname = current_database() AND wanted.login_required
          AND has_database_privilege(wanted.role_name, db.oid, 'CONNECT, CREATE, TEMP')
    ) OR EXISTS (
        WITH schemas AS (
            SELECT ns.* FROM pg_namespace AS ns
            JOIN pg_temp.t28_install_schemas AS watched ON watched.schema_name = ns.nspname
        ), relations AS (
            SELECT relation.* FROM pg_class AS relation
            JOIN schemas AS ns ON ns.oid = relation.relnamespace
        ), managed_acl AS (
            SELECT nspowner AS owner, nspacl AS privileges FROM schemas
            UNION ALL SELECT relowner, relacl FROM relations
            UNION ALL SELECT relowner, col.attacl FROM relations AS relation
                JOIN pg_attribute AS col ON col.attrelid = relation.oid
            UNION ALL SELECT proowner, coalesce(proacl, acldefault('f', proowner))
                FROM pg_proc AS routine JOIN schemas AS ns ON ns.oid = routine.pronamespace
        )
        SELECT 1 FROM managed_acl AS object
        CROSS JOIN LATERAL aclexplode(object.privileges) AS acl
        WHERE acl.grantee <> object.owner
    ) THEN
        RAISE EXCEPTION 'T28 found an unexpected remaining database or object ACL';
    END IF;
END;
$verify_revokes$;

GRANT CONNECT ON DATABASE :"t28_database"
    TO :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role", :"t28_t38_gocardless_role",
    :"t28_t36_queue_owner", :"t28_t38_stripe_queue_owner", :"t28_t38_gocardless_queue_owner";

-- PostgreSQL gives new routines PUBLIC EXECUTE by default. The revoke without
-- IN SCHEMA addresses that global default for these creators in this database.
-- Reconcile any other creator or existing positive default ACL during preflight.
ALTER DEFAULT PRIVILEGES
    FOR ROLE :"t28_app_owner", :"t28_t36_queue_owner", :"t28_t38_stripe_queue_owner",
    :"t28_t38_gocardless_queue_owner", :"t28_identity_owner", :"t28_recovery_owner"
    REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, :"t28_api_role", :"t28_t36_role",
    :"t28_t38_stripe_role", :"t28_t38_gocardless_role";

GRANT USAGE ON SCHEMA public TO :"t28_api_role", :"t28_t36_role", :"t28_t38_stripe_role",
    :"t28_t38_gocardless_role", :"t28_lock_owner";
GRANT USAGE ON SCHEMA t28_identity TO :"t28_api_role", :"t28_t36_role",
    :"t28_t38_stripe_role", :"t28_t38_gocardless_role",
    :"t28_t36_queue_owner", :"t28_t38_stripe_queue_owner", :"t28_t38_gocardless_queue_owner";
GRANT SELECT ON t28_identity.current_binding TO :"t28_api_role", :"t28_t36_role",
    :"t28_t38_stripe_role", :"t28_t38_gocardless_role";
GRANT SELECT ON t28_identity.maintenance_binding TO :"t28_t36_queue_owner",
    :"t28_t38_stripe_queue_owner", :"t28_t38_gocardless_queue_owner";
-- The owner needs UPDATE on one column to run SELECT ... FOR UPDATE.
GRANT SELECT (member_id), UPDATE (updated_at) ON public.members TO :"t28_lock_owner";
GRANT EXECUTE ON FUNCTION t28_identity.lock_reminder_member(text) TO :"t28_t36_role";
GRANT USAGE ON SCHEMA t36_jobs TO :"t28_t36_role";
GRANT USAGE ON SCHEMA t38_jobs_stripe TO :"t28_t38_stripe_role";
GRANT USAGE ON SCHEMA t38_jobs_gocardless TO :"t28_t38_gocardless_role";

-- API
GRANT SELECT ON TABLE
    public.members,
    public.member_registration,
    public.member_accounts,
    public.savings_transactions,
    public.withdrawal_transactions,
    public.loan_applications,
    public.loans,
    public.repayment_schedule,
    public.repayment_transactions,
    public.behavioural_feature_snapshots,
    public.risk_scores,
    public.compliance_flags,
    public.member_shares,
    public.groups,
    public.group_memberships,
    public.audit_logs
    TO :"t28_api_role";

GRANT SELECT (id, registration_id) ON public.membership_application_submissions
    TO :"t28_api_role";
GRANT SELECT (income_record_id, member_id, record_period_start, income_volatility_score)
    ON public.income_records TO :"t28_api_role";
GRANT SELECT (reminder_id, member_id, reminder_type, reminder_channel, sent_date, delivery_status)
    ON public.reminder_logs TO :"t28_api_role";
GRANT SELECT (response_id, reminder_id, response_type)
    ON public.reminder_responses TO :"t28_api_role";

GRANT UPDATE (
    first_name, last_name, email, phone_number, national_id_number,
    address_line_1, address_line_2, city, postcode, occupation, preferred_language,
    membership_status, email_verified, email_verified_at, mfa_secret,
    password_hash, current_risk_band, updated_at
) ON public.members TO :"t28_api_role";
GRANT UPDATE (membership_fee_paid, registration_notes) ON public.member_registration
    TO :"t28_api_role";
GRANT UPDATE (status, reviewed_by, review_notes, resolved_at, updated_at)
    ON public.compliance_flags TO :"t28_api_role";
GRANT INSERT (
    account_id, member_id, account_type, account_number, account_status, opened_date,
    current_balance, goal_target, goal_deadline, goal_reached, created_at, updated_at
) ON public.member_accounts TO :"t28_api_role";
GRANT INSERT ON TABLE
    public.behavioural_feature_snapshots,
    public.risk_scores,
    public.groups,
    public.group_memberships
    TO :"t28_api_role";
GRANT INSERT (audit_id, table_name, record_id, action_type, changed_by, new_value, ip_address, user_agent, changed_at)
    ON public.audit_logs TO :"t28_api_role";

-- T36 application data
GRANT SELECT (member_id, first_name, email, email_verified, membership_status)
    ON public.members TO :"t28_t36_role";
GRANT SELECT (audit_id) ON public.audit_logs TO :"t28_t36_role";
GRANT SELECT ON TABLE public.repayment_schedule, public.reminder_logs,
    public.reminder_attempts, public.reminder_provider_events
    TO :"t28_t36_role";
GRANT SELECT (loan_id, member_id, loan_status, disbursement_date)
    ON public.loans TO :"t28_t36_role";
GRANT SELECT (id, member_id, expires_on, source_reference, authority_reference, recorded_at, replaces_record_id)
    ON public.membership_expiry_records TO :"t28_t36_role";
GRANT INSERT (
    reminder_id, member_id, related_loan_id, reminder_type, reminder_channel,
    sent_date, due_date, message_template, delivery_status, created_at, repayment_schedule_id, scan_date,
    queued_at, job_id, provider_key, membership_expiry_record_id, membership_expires_on,
    renewal_window_days
) ON public.reminder_logs TO :"t28_t36_role";
GRANT UPDATE (
    delivery_status, external_id, sent_date, last_error, payload, first_attempt_at,
    attempt_token, transport, provider_event_at, provider_event_type, delivered_at
) ON public.reminder_logs TO :"t28_t36_role";
GRANT INSERT (id, reminder_id, job_id, retry_count, started_at, outcome)
    ON public.reminder_attempts TO :"t28_t36_role";
GRANT UPDATE (outcome, finished_at, external_id, error_code)
    ON public.reminder_attempts TO :"t28_t36_role";
GRANT UPDATE (processed_at) ON public.reminder_provider_events TO :"t28_t36_role";
GRANT INSERT (audit_id, table_name, record_id, action_type, new_value, changed_at)
    ON public.audit_logs TO :"t28_t36_role";

-- T38: a restrictive guard applies to both existing and proposed row values.
-- PostgreSQL uses USING as WITH CHECK when FOR ALL has no explicit WITH CHECK.
-- The lookup uses session_user through the identity-owner view.
SELECT format($policy$
    ALTER TABLE public.%1$I ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.%1$I FORCE ROW LEVEL SECURITY;
    CREATE POLICY t28_payment_scope ON public.%1$I AS RESTRICTIVE FOR ALL TO %2$I, %3$I
        USING ((provider, environment, "accountScope") IN (
            SELECT payment_provider, payment_environment, payment_account_scope
            FROM t28_identity.current_binding WHERE workload = 't38'
        ));
$policy$, table_name, :'t28_t38_stripe_role', :'t28_t38_gocardless_role')
FROM (VALUES ('payment_webhook_deliveries'), ('payment_webhook_events'),
             ('payment_observations'), ('mandate_observations')) AS protected(table_name)
\gexec

-- Deliveries have no permissive runtime policy. Events can only be read and
-- have their processing metadata updated. Observations are append-only.
DO $policies$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_policy
        WHERE polrelid IN ('public.payment_webhook_deliveries'::regclass,
            'public.payment_webhook_events'::regclass, 'public.payment_observations'::regclass,
            'public.mandate_observations'::regclass)
          AND polname <> 't28_payment_scope'
    ) THEN
        RAISE EXCEPTION 'T28 found unexpected existing payment policies';
    END IF;
END;
$policies$;

SELECT format('CREATE POLICY t28_payment_read ON public.%I FOR SELECT TO %I, %I USING (true)',
    table_name, :'t28_t38_stripe_role', :'t28_t38_gocardless_role')
FROM (VALUES ('payment_webhook_events'), ('payment_observations'), ('mandate_observations')) AS readable(table_name)
\gexec
CREATE POLICY t28_payment_update ON public.payment_webhook_events FOR UPDATE
    TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role" USING (true) WITH CHECK (true);
CREATE POLICY t28_payment_insert ON public.payment_observations FOR INSERT
    TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role" WITH CHECK (true);
CREATE POLICY t28_payment_insert ON public.mandate_observations FOR INSERT
    TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role" WITH CHECK (true);

GRANT SELECT ON TABLE public.payment_webhook_events,
    public.payment_observations, public.mandate_observations
    TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role";
GRANT UPDATE (status, reason, "processedAt", "jobId", recoveries)
    ON public.payment_webhook_events TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role";
GRANT INSERT (
    id, "eventId", provider, environment, "accountScope", "resourceId", "resourceType",
    fact, "amountMinor", currency, "occurredAt", "recordedAt", "reviewRequired"
) ON public.payment_observations TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role";
GRANT INSERT (
    id, "eventId", provider, environment, "accountScope", "resourceId", fact,
    "replacementId", "occurredAt", "recordedAt", "reviewRequired"
) ON public.mandate_observations TO :"t28_t38_stripe_role", :"t28_t38_gocardless_role";

-- T36 pg-boss v12.38.0, schema version 46, unpartitioned queues on job_common.
GRANT EXECUTE ON FUNCTION t36_jobs.job_now(), t36_jobs.create_queue(text, jsonb)
    TO :"t28_t36_role";
GRANT SELECT ON TABLE t36_jobs.version TO :"t28_t36_role";
GRANT UPDATE (cron_on, flow_on, monitor_backoff_on)
    ON t36_jobs.version TO :"t28_t36_role";
GRANT SELECT, INSERT, UPDATE ON TABLE t36_jobs.queue, t36_jobs.schedule TO :"t28_t36_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE t36_jobs.job_common, t36_jobs.instance
    TO :"t28_t36_role";
GRANT SELECT, INSERT ON TABLE t36_jobs.job TO :"t28_t36_role";
GRANT UPDATE (pending_dependencies, blocked, start_after) ON t36_jobs.job TO :"t28_t36_role";
GRANT SELECT, DELETE ON TABLE t36_jobs.job_dependency TO :"t28_t36_role";
GRANT SELECT (created_on), INSERT, DELETE ON t36_jobs.warning TO :"t28_t36_role";

-- Each T38 provider uses its own pg-boss v12.38.0 schema version 46.
SELECT format($queue$
    GRANT EXECUTE ON FUNCTION %1$I.job_now(), %1$I.create_queue(text, jsonb) TO %2$I;
    GRANT SELECT ON TABLE %1$I.version TO %2$I;
    GRANT UPDATE (cron_on, flow_on, monitor_backoff_on) ON %1$I.version TO %2$I;
    GRANT SELECT, INSERT, UPDATE ON TABLE %1$I.queue, %1$I.schedule TO %2$I;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %1$I.job_common, %1$I.instance TO %2$I;
    GRANT SELECT, INSERT ON TABLE %1$I.job TO %2$I;
    GRANT UPDATE (pending_dependencies, blocked, start_after) ON %1$I.job TO %2$I;
    GRANT SELECT, DELETE ON TABLE %1$I.job_dependency TO %2$I;
$queue$, schema_name, login)
FROM (VALUES ('t38_jobs_stripe', :'t28_t38_stripe_role'),
             ('t38_jobs_gocardless', :'t28_t38_gocardless_role')) AS workers(schema_name, login)
\gexec

DO $verify$
DECLARE
    lock_owner name := (SELECT role_name FROM pg_temp.t28_install_roles WHERE purpose = 'lock_owner');
    t36_login name := (SELECT role_name FROM pg_temp.t28_install_roles WHERE purpose = 't36');
BEGIN
    IF NOT has_function_privilege(t36_login, 't28_identity.lock_reminder_member(text)', 'EXECUTE')
       OR EXISTS (
           SELECT 1 FROM pg_proc AS routine
           CROSS JOIN LATERAL aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) AS acl
           WHERE routine.oid = 't28_identity.lock_reminder_member(text)'::regprocedure
             AND acl.grantee <> routine.proowner
             AND (acl.grantee <> (SELECT oid FROM pg_roles WHERE rolname = t36_login) OR acl.is_grantable)
       )
    THEN
        RAISE EXCEPTION 'T28 lock function EXECUTE must be limited to the T36 login';
    END IF;

    IF NOT has_schema_privilege(lock_owner, 'public', 'USAGE')
       OR NOT has_column_privilege(lock_owner, 'public.members', 'member_id', 'SELECT')
       OR NOT has_column_privilege(lock_owner, 'public.members', 'updated_at', 'UPDATE')
       OR has_database_privilege(lock_owner, current_database(), 'CONNECT, CREATE, TEMP')
       OR EXISTS (
           SELECT 1 FROM pg_namespace
           WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
             AND (has_schema_privilege(lock_owner, oid, 'CREATE')
               OR (nspname <> 'public' AND has_schema_privilege(lock_owner, oid, 'USAGE')))
       )
       OR EXISTS (
           SELECT 1 FROM pg_class AS relation
           JOIN pg_namespace AS ns ON ns.oid = relation.relnamespace
           WHERE ns.nspname = 'public' AND CASE
               WHEN relation.relkind = 'S' THEN
                   has_sequence_privilege(lock_owner, relation.oid, 'SELECT, USAGE, UPDATE')
               WHEN relation.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
                   has_table_privilege(lock_owner, relation.oid,
                       'SELECT, UPDATE, INSERT, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                   OR EXISTS (
                       SELECT 1 FROM pg_attribute AS col
                       WHERE col.attrelid = relation.oid AND col.attnum > 0 AND NOT col.attisdropped
                         AND (
                             has_column_privilege(lock_owner, relation.oid, col.attnum, 'INSERT, REFERENCES')
                             OR (has_column_privilege(lock_owner, relation.oid, col.attnum, 'SELECT')
                                 AND (relation.relname, col.attname) <> ('members', 'member_id'))
                             OR (has_column_privilege(lock_owner, relation.oid, col.attnum, 'UPDATE')
                                 AND (relation.relname, col.attname) <> ('members', 'updated_at'))
                         )
                   )
               ELSE false
           END
       )
       OR EXISTS (
           SELECT 1 FROM pg_proc AS routine
           JOIN pg_namespace AS ns ON ns.oid = routine.pronamespace
           WHERE ns.nspname = 'public' AND has_function_privilege(lock_owner, routine.oid, 'EXECUTE')
       )
    THEN
        RAISE EXCEPTION 'T28 lock owner has an unexpected database privilege';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_class AS relation
        CROSS JOIN LATERAL aclexplode(relation.relacl) AS acl
        WHERE relation.oid IN ('t28_identity.database_binding'::regclass, 't28_identity.workload_binding'::regclass)
          AND acl.grantee <> relation.relowner
    ) THEN
        RAISE EXCEPTION 'T28 identity and scope tables must be restricted to their owner';
    END IF;
END;
$verify$;
