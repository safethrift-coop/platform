-- Used before any destructive DDL and again before committing a new installation.
\if :t28_postinstall
\else
CREATE TEMP TABLE t28_t38_guards (
    relation regclass, trigger_name name, routine text, trigger_type smallint,
    deferred boolean, owner_purpose text
) ON COMMIT DROP;
INSERT INTO pg_temp.t28_t38_guards VALUES
    ('public.payment_webhook_events', 't28_event_transition', 't28_identity.check_t38_event_transition()', 17, false, 'identity_owner'),
    ('public.payment_observations', 't28_observation_evidence', 't28_identity.check_t38_observation()', 5, false, 'identity_owner'),
    ('public.mandate_observations', 't28_observation_evidence', 't28_identity.check_t38_observation()', 5, false, 'identity_owner'),
    ('public.payment_webhook_events', 't28_allocate_recovery', 't28_recovery.allocate_attempt()', 19, false, 'recovery_owner'),
    ('public.payment_observations', 't28_observation_commit', 't28_identity.check_t38_observation_commit()', 5, true, 'identity_owner'),
    ('public.mandate_observations', 't28_observation_commit', 't28_identity.check_t38_observation_commit()', 5, true, 'identity_owner');

INSERT INTO pg_temp.t28_t38_guards
SELECT format('%I.%I', role.queue_schema, relation.part)::regclass, wanted.name,
       't28_recovery.check_queue_identity()', wanted.type, false, 'recovery_owner'
FROM pg_temp.t28_install_roles AS role
CROSS JOIN (VALUES ('job'), ('job_common')) AS relation(part)
CROSS JOIN (VALUES ('t28_recovery_job_insert', 7), ('t28_recovery_job_identity', 29)) AS wanted(name, type)
WHERE role.purpose IN ('t38_stripe_queue_owner', 't38_gocardless_queue_owner');

CREATE FUNCTION pg_temp.t28_ledger_signature() RETURNS text
LANGUAGE sql SET search_path = pg_catalog AS $$
    SELECT md5(jsonb_build_array(
        (SELECT jsonb_agg(jsonb_build_array(attname, atttypid::regtype::text, atttypmod, attnotnull,
                                           pg_get_expr(adbin, adrelid)) ORDER BY attnum)
         FROM pg_attribute LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum
         WHERE attrelid = to_regclass('t28_recovery.attempts') AND attnum > 0 AND NOT attisdropped),
        (SELECT jsonb_agg(pg_get_constraintdef(oid) ORDER BY conname)
         FROM pg_constraint WHERE conrelid = to_regclass('t28_recovery.attempts')),
        (SELECT jsonb_agg(jsonb_build_array(polname, polcmd, polpermissive, polroles,
                                           pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid))
                          ORDER BY polname)
         FROM pg_policy WHERE polrelid = to_regclass('t28_recovery.attempts'))
    )::text)
$$;

CREATE FUNCTION pg_temp.t28_queue_identity_signature() RETURNS text
LANGUAGE sql SET search_path = pg_catalog AS $$
    SELECT md5(jsonb_build_array(
        (SELECT jsonb_agg(jsonb_build_array(attname, atttypid::regtype::text, atttypmod, attnotnull,
                                           pg_get_expr(adbin, adrelid)) ORDER BY attnum)
         FROM pg_attribute LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum
         WHERE attrelid = to_regclass('t28_recovery.queue_identities') AND attnum > 0 AND NOT attisdropped),
        (SELECT jsonb_agg(pg_get_constraintdef(oid) ORDER BY conname)
         FROM pg_constraint WHERE conrelid = to_regclass('t28_recovery.queue_identities'))
    )::text)
$$;
\endif

DO $preflight$
DECLARE
    events regclass := 'public.payment_webhook_events'::regclass;
    ledger regclass := to_regclass('t28_recovery.attempts');
    queue_identities regclass := to_regclass('t28_recovery.queue_identities');
    queue_parent regclass;
    queue_child regclass;
    child regclass;
    fk oid;
    enabled_triggers integer;
    recovery_owner oid := (SELECT role.oid FROM pg_roles AS role
        JOIN pg_temp.t28_install_roles AS wanted ON wanted.role_name = role.rolname
        WHERE wanted.purpose = 'recovery_owner');
BEGIN
    -- Reject overrides in the installer session. Otherwise its effective value
    -- can hide a non-origin server default even when reset_val reads origin.
    IF NOT EXISTS (
        SELECT 1 FROM pg_settings WHERE name = 'session_replication_role'
          AND setting = 'origin' AND reset_val = 'origin'
          AND source IN ('default', 'configuration file', 'command line')
    ) OR EXISTS (
        SELECT 1 FROM pg_file_settings
        WHERE name = 'session_replication_role' AND setting IS DISTINCT FROM 'origin'
    ) OR EXISTS (
        SELECT 1 FROM pg_temp.t28_install_roles AS wanted
        JOIN pg_roles AS role ON role.rolname = wanted.role_name
        WHERE (wanted.login_required OR wanted.purpose = 'recovery_owner')
          AND (has_parameter_privilege(role.oid, 'session_replication_role', 'SET, ALTER SYSTEM')
              OR EXISTS (
                SELECT 1 FROM pg_db_role_setting AS setting
                CROSS JOIN LATERAL unnest(setting.setconfig) AS config(value)
                WHERE setting.setrole IN (0, role.oid)
                  AND setting.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
                  AND split_part(config.value, '=', 1) = 'session_replication_role'
                  AND split_part(config.value, '=', 2) <> 'origin'
              ))
    ) THEN
        RAISE EXCEPTION 'T28 found unsafe replication-role privileges or settings' USING ERRCODE = '42501';
    END IF;

    LOCK TABLE public.payment_webhook_events, public.payment_webhook_deliveries,
        public.payment_observations, public.mandate_observations,
        t38_jobs_stripe.job, t38_jobs_gocardless.job IN ACCESS EXCLUSIVE MODE;
    IF ledger IS NOT NULL THEN
        LOCK TABLE t28_recovery.attempts IN ACCESS EXCLUSIVE MODE;
    END IF;
    IF queue_identities IS NOT NULL THEN
        LOCK TABLE t28_recovery.queue_identities IN ACCESS EXCLUSIVE MODE;
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_class AS relation
        WHERE relation.oid IN (events, 'public.payment_webhook_deliveries'::regclass,
            'public.payment_observations'::regclass, 'public.mandate_observations'::regclass, ledger, queue_identities)
          AND (relation.relkind <> 'r' OR relation.relispartition OR EXISTS (
              SELECT 1 FROM pg_inherits WHERE relation.oid IN (inhrelid, inhparent)
          ))
    ) THEN
        RAISE EXCEPTION 'T28 integrity tables must be standalone ordinary tables' USING ERRCODE = '0A000';
    END IF;

    FOR queue_parent, queue_child IN SELECT format('%I.job', queue_schema)::regclass,
        format('%I.job_common', queue_schema)::regclass FROM pg_temp.t28_install_roles
        WHERE purpose IN ('t38_stripe_queue_owner', 't38_gocardless_queue_owner')
    LOOP
        IF (SELECT count(*) FROM pg_inherits WHERE inhparent = queue_parent) <> 1
           OR (SELECT count(*) FROM pg_inherits WHERE inhrelid = queue_child AND inhparent = queue_parent
                 AND NOT inhdetachpending) <> 1
           OR EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = queue_parent OR inhparent = queue_child)
           OR NOT EXISTS (
                SELECT 1 FROM pg_partitioned_table AS partitioned
                JOIN pg_class AS part ON part.oid = partitioned.partdefid
                JOIN pg_attribute AS col ON col.attrelid = partitioned.partrelid
                    AND col.attnum = partitioned.partattrs[0]
                WHERE partitioned.partrelid = queue_parent AND part.oid = queue_child
                  AND part.relkind = 'r' AND part.relispartition AND NOT part.relrowsecurity
                  AND NOT (SELECT relrowsecurity FROM pg_class WHERE oid = queue_parent)
                  AND partitioned.partstrat = 'l' AND partitioned.partnatts = 1 AND col.attname = 'name'
           )
        THEN
            RAISE EXCEPTION 'T28 unexpected managed queue partition topology for %', queue_parent
                USING ERRCODE = '0A000';
        END IF;
    END LOOP;

    -- Require exactly the reviewed incoming and outgoing foreign keys. An
    -- extra internal cascade can write evidence without the caller's ACLs.
    IF (SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND
         (conrelid IN (events, 'public.payment_webhook_deliveries'::regclass,
                       'public.payment_observations'::regclass, 'public.mandate_observations'::regclass, ledger, queue_identities)
          OR confrelid IN (events, 'public.payment_webhook_deliveries'::regclass,
                          'public.payment_observations'::regclass, 'public.mandate_observations'::regclass, ledger, queue_identities)))
       <> (CASE WHEN ledger IS NULL THEN 2 ELSE 3 END)
    THEN
        RAISE EXCEPTION 'T28 missing or unexpected scoped foreign key topology' USING ERRCODE = '23503';
    END IF;

    FOR child IN SELECT unnest(ARRAY[
        'public.payment_observations'::regclass, 'public.mandate_observations'::regclass, ledger
    ])
    LOOP
        CONTINUE WHEN child IS NULL;
        SELECT constraint_row.oid INTO fk
        FROM pg_constraint AS constraint_row
        WHERE contype = 'f' AND conrelid = child AND confrelid = events
          AND convalidated AND NOT condeferrable AND NOT condeferred
          AND conparentid = 0 AND confmatchtype = 's' AND confdelsetcols IS NULL
          AND confdeltype = 'r' AND confupdtype = (CASE WHEN child = ledger THEN 'r' ELSE 'c' END)::"char"
          AND (SELECT array_agg(attname::text ORDER BY key.pos)
               FROM unnest(conkey) WITH ORDINALITY AS key(number, pos)
               JOIN pg_attribute ON attrelid = child AND attnum = key.number) =
              CASE WHEN child = ledger THEN ARRAY['event_id', 'provider', 'environment', 'account_scope']
                   ELSE ARRAY['eventId', 'provider', 'environment', 'accountScope'] END
          AND (SELECT array_agg(attname::text ORDER BY key.pos)
               FROM unnest(confkey) WITH ORDINALITY AS key(number, pos)
               JOIN pg_attribute ON attrelid = events AND attnum = key.number) =
              ARRAY['id', 'provider', 'environment', 'accountScope'];
        SELECT count(DISTINCT (trigger.tgrelid, trigger.tgtype)) INTO enabled_triggers
        FROM pg_trigger AS trigger JOIN pg_constraint AS fk_row ON fk_row.oid = fk
        WHERE trigger.tgconstraint = fk AND tgisinternal AND tgenabled IN ('O', 'A')
          AND tgconstrindid = fk_row.conindid AND NOT tgdeferrable AND NOT tginitdeferred
          AND tgparentid = 0 AND tgnargs = 0 AND tgqual IS NULL AND tgattr = ''::int2vector
          AND ((tgrelid = child AND tgconstrrelid = events AND
                ((tgtype = 5 AND tgfoid = 'pg_catalog."RI_FKey_check_ins"()'::regprocedure) OR
                 (tgtype = 17 AND tgfoid = 'pg_catalog."RI_FKey_check_upd"()'::regprocedure)))
            OR (tgrelid = events AND tgconstrrelid = child AND
                ((tgtype = 9 AND tgfoid = 'pg_catalog."RI_FKey_restrict_del"()'::regprocedure) OR
                 (tgtype = 17 AND tgfoid = CASE WHEN child = ledger
                    THEN 'pg_catalog."RI_FKey_restrict_upd"()'::regprocedure
                    ELSE 'pg_catalog."RI_FKey_cascade_upd"()'::regprocedure END))));
        IF enabled_triggers <> 4 OR (SELECT count(*) FROM pg_trigger WHERE tgconstraint = fk) <> 4 THEN
            RAISE EXCEPTION 'T28 missing or disabled scoped foreign key for %', child USING ERRCODE = '23503';
        END IF;
    END LOOP;

    FOR child IN SELECT unnest(ARRAY[
        'public.payment_observations'::regclass, 'public.mandate_observations'::regclass
    ]) LOOP
        IF EXISTS (
            SELECT 1 FROM (VALUES (ARRAY['id']::text[]), (ARRAY['eventId']),
                (ARRAY['eventId', 'provider', 'environment', 'accountScope'])) AS wanted(columns)
            WHERE NOT EXISTS (
                SELECT 1 FROM pg_index AS idx JOIN pg_class AS rel ON rel.oid = idx.indexrelid
                JOIN pg_am AS am ON am.oid = rel.relam
                WHERE idx.indrelid = child AND idx.indisunique AND idx.indimmediate
                  AND idx.indisvalid AND idx.indisready AND idx.indislive
                  AND am.amname = 'btree' AND idx.indnkeyatts = cardinality(wanted.columns)
                  AND idx.indnatts = idx.indnkeyatts AND idx.indpred IS NULL AND idx.indexprs IS NULL
                  AND (SELECT array_agg(col.attname::text ORDER BY key.pos)
                       FROM unnest(idx.indkey, idx.indclass, idx.indcollation, idx.indoption)
                            WITH ORDINALITY AS key(number, opclass, collation_oid, flags, pos)
                       JOIN pg_attribute AS col ON col.attrelid = child AND col.attnum = key.number
                       JOIN pg_opclass AS op ON op.oid = key.opclass
                       WHERE col.attnotnull AND col.attcollation = key.collation_oid AND key.flags = 0
                         AND op.opcname = 'text_ops' AND op.opcnamespace = 'pg_catalog'::regnamespace)
                      = wanted.columns
            )
        ) THEN
            RAISE EXCEPTION 'T28 missing or invalid observation uniqueness for %', child USING ERRCODE = '23505';
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_install_roles AS wanted
        CROSS JOIN pg_temp.t28_t38_guards AS guarded
        WHERE wanted.login_required AND has_table_privilege(wanted.role_name, guarded.relation, 'TRIGGER')
    ) THEN
        RAISE EXCEPTION 'T28 runtime roles have unexpected trigger privileges' USING ERRCODE = '42501';
    END IF;

    IF ledger IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_class AS relation JOIN pg_namespace AS ns ON ns.oid = relation.relnamespace
            WHERE relation.oid = ledger AND relation.relowner = recovery_owner AND ns.nspowner = recovery_owner
              AND relation.relrowsecurity AND relation.relforcerowsecurity
              AND obj_description(relation.oid, 'pg_class') = pg_temp.t28_ledger_signature()
              AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = ledger AND NOT tgisinternal)
              AND NOT EXISTS (SELECT 1 FROM aclexplode(ns.nspacl) WHERE grantee <> recovery_owner)
              AND NOT EXISTS (SELECT 1 FROM aclexplode(relation.relacl) WHERE grantee <> recovery_owner)
              AND NOT EXISTS (
                  SELECT 1 FROM pg_attribute AS col CROSS JOIN LATERAL aclexplode(col.attacl)
                  WHERE col.attrelid = ledger AND grantee <> recovery_owner
              )
        ) THEN
            RAISE EXCEPTION 'T28 recovery ledger definition, ownership or privileges are unsafe' USING ERRCODE = '42501';
        END IF;
    ELSIF to_regnamespace('t28_recovery') IS NOT NULL THEN
        RAISE EXCEPTION 'T28 recovery ledger is missing' USING ERRCODE = '42P01';
    END IF;

    IF queue_identities IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_class AS relation
        WHERE relation.oid = queue_identities AND relation.relowner = recovery_owner
          AND NOT relation.relrowsecurity
          AND obj_description(relation.oid, 'pg_class') = pg_temp.t28_queue_identity_signature()
          AND NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = relation.oid)
          AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = relation.oid)
          AND NOT EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class = relation.oid)
          AND NOT EXISTS (SELECT 1 FROM aclexplode(relation.relacl) WHERE grantee <> recovery_owner)
          AND NOT EXISTS (
              SELECT 1 FROM pg_attribute AS col CROSS JOIN LATERAL aclexplode(col.attacl)
              WHERE col.attrelid = relation.oid AND grantee <> recovery_owner
          )
    ) THEN
        RAISE EXCEPTION 'T28 queue identity definition, ownership or privileges are unsafe' USING ERRCODE = '42501';
    END IF;

    -- The dedicated owner may own only its ledger objects. Existing global
    -- owner-only default ACLs are covered by the earlier default-ACL preflight.
    IF EXISTS (
        SELECT 1 FROM pg_shdepend AS dep
        WHERE dep.refclassid = 'pg_authid'::regclass AND dep.refobjid = recovery_owner
          AND dep.deptype = 'o'
          AND dep.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
          AND dep.classid <> 'pg_default_acl'::regclass
          AND NOT (ledger IS NOT NULL AND (
              (dep.classid = 'pg_namespace'::regclass AND dep.objid = to_regnamespace('t28_recovery'))
              OR (dep.classid = 'pg_class'::regclass AND (dep.objid IN (ledger, queue_identities) OR EXISTS (
                  SELECT 1 FROM pg_index WHERE indexrelid = dep.objid AND indrelid IN (ledger, queue_identities)
              )))
              OR (dep.classid = 'pg_type'::regclass AND EXISTS (
                  SELECT 1 FROM pg_type AS type LEFT JOIN pg_type AS element ON element.oid = type.typelem
                  WHERE type.oid = dep.objid AND (ledger IN (type.typrelid, element.typrelid)
                      OR queue_identities IN (type.typrelid, element.typrelid))
              ))
              OR (dep.classid = 'pg_proc'::regclass AND dep.objid = to_regprocedure('t28_recovery.allocate_attempt()'))
              OR (queue_identities IS NOT NULL AND dep.classid = 'pg_proc'::regclass AND dep.objid IN
                  (to_regprocedure('t28_recovery.check_queue_identity()'), to_regprocedure('t28_identity.lock_t38_job(text, uuid)')))
          ))
    ) THEN
        RAISE EXCEPTION 'T28 recovery owner has unexpected object ownership' USING ERRCODE = '42501';
    END IF;
END;
$preflight$;

\if :t28_reinstall
DO $guards$
DECLARE
    upgraded boolean := to_regclass('t28_recovery.attempts') IS NOT NULL;
    queue_upgrade boolean := to_regclass('t28_recovery.queue_identities') IS NOT NULL;
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_temp.t28_t38_guards AS wanted
        JOIN pg_temp.t28_install_roles AS ownership ON ownership.purpose = wanted.owner_purpose
        JOIN pg_roles AS owner ON owner.rolname = ownership.role_name
        LEFT JOIN pg_trigger AS trigger
          ON (trigger.tgrelid, trigger.tgname) = (wanted.relation, wanted.trigger_name)
        LEFT JOIN pg_proc AS routine ON routine.oid = trigger.tgfoid
        JOIN pg_class AS relation ON relation.oid = wanted.relation
        WHERE CASE WHEN wanted.trigger_name IN ('t28_recovery_job_insert', 't28_recovery_job_identity')
               THEN queue_upgrade ELSE upgraded OR wanted.trigger_name IN ('t28_observation_evidence', 't28_event_transition') END
          AND (trigger.oid IS NULL OR trigger.tgisinternal OR trigger.tgtype <> wanted.trigger_type
               OR trigger.tgfoid IS DISTINCT FROM to_regprocedure(wanted.routine)::oid
               OR trigger.tgnargs <> 0 OR trigger.tgqual IS NOT NULL OR trigger.tgattr <> ''::int2vector
               OR trigger.tgdeferrable <> wanted.deferred OR trigger.tginitdeferred <> wanted.deferred
               OR (NOT wanted.deferred AND trigger.tgconstraint <> 0)
               OR (wanted.deferred AND NOT EXISTS (
                    SELECT 1 FROM pg_constraint WHERE oid = trigger.tgconstraint
                       AND conrelid = wanted.relation AND contype = 't' AND condeferrable AND condeferred
               ))
               OR (relation.relispartition AND NOT EXISTS (
                    SELECT 1 FROM pg_trigger AS parent JOIN pg_inherits ON inhparent = parent.tgrelid
                    WHERE parent.oid = trigger.tgparentid AND inhrelid = wanted.relation
                      AND parent.tgname = wanted.trigger_name AND parent.tgfoid = trigger.tgfoid
               ))
               OR (NOT relation.relispartition AND trigger.tgparentid <> 0)
               OR routine.proowner <> owner.oid
               OR routine.prosecdef <> (wanted.owner_purpose = 'recovery_owner')
               OR routine.proconfig IS DISTINCT FROM ARRAY[
                   CASE WHEN wanted.owner_purpose = 'recovery_owner' THEN 'search_path=pg_catalog, pg_temp'
                        ELSE 'search_path=pg_catalog' END
               ]
               OR EXISTS (
                   SELECT 1 FROM aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner)))
                   WHERE grantee <> routine.proowner
               )
               OR trigger.tgenabled <> CASE WHEN upgraded THEN 'A' ELSE 'O' END::"char"
               OR (upgraded AND obj_description(trigger.oid, 'pg_trigger') IS DISTINCT FROM
                   md5(pg_get_triggerdef(trigger.oid) || pg_get_functiondef(trigger.tgfoid))))
    ) OR (NOT upgraded AND EXISTS (
        SELECT 1 FROM pg_trigger JOIN pg_temp.t28_t38_guards AS wanted
        ON (tgrelid, tgname) = (wanted.relation, wanted.trigger_name)
        WHERE wanted.trigger_name IN ('t28_allocate_recovery', 't28_observation_commit')
    )) OR (NOT queue_upgrade AND EXISTS (
        SELECT 1 FROM pg_trigger JOIN pg_temp.t28_t38_guards AS wanted
        ON (tgrelid, tgname) = (wanted.relation, wanted.trigger_name)
        WHERE wanted.trigger_name IN ('t28_recovery_job_insert', 't28_recovery_job_identity')
    )) THEN
        RAISE EXCEPTION 'T28 missing, disabled or unexpected integrity trigger definition' USING ERRCODE = '55000';
    END IF;
    IF queue_upgrade AND NOT EXISTS (
        SELECT 1 FROM pg_proc AS routine
        JOIN pg_roles AS owner ON owner.oid = routine.proowner
        JOIN pg_temp.t28_install_roles AS wanted ON wanted.role_name = owner.rolname
        WHERE routine.oid = to_regprocedure('t28_identity.lock_t38_job(text, uuid)')
          AND wanted.purpose = 'recovery_owner' AND routine.prosecdef
          AND routine.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
          AND obj_description(routine.oid, 'pg_proc') = md5(pg_get_functiondef(routine.oid))
          AND NOT EXISTS (
              SELECT 1 FROM aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) AS acl
              WHERE acl.grantee <> routine.proowner AND (acl.is_grantable OR acl.grantee NOT IN (
                  SELECT role.oid FROM pg_temp.t28_install_roles AS runtime
                  JOIN pg_roles AS role ON role.rolname = runtime.role_name
                  WHERE runtime.purpose IN ('t38_stripe', 't38_gocardless')
              ))
          )
          AND NOT EXISTS (
              SELECT 1 FROM pg_temp.t28_install_roles AS runtime
              WHERE runtime.purpose IN ('t38_stripe', 't38_gocardless')
                AND NOT has_function_privilege(runtime.role_name, routine.oid, 'EXECUTE')
          )
    ) THEN
        RAISE EXCEPTION 'T28 missing or unexpected managed job verifier' USING ERRCODE = '55000';
    END IF;
END;
$guards$;
\else
DO $$ BEGIN
    IF to_regnamespace('t28_recovery') IS NOT NULL OR EXISTS (
        SELECT 1 FROM pg_trigger JOIN pg_temp.t28_t38_guards AS wanted
        ON (tgrelid, tgname) = (wanted.relation, wanted.trigger_name)
    ) THEN
        RAISE EXCEPTION 'T28 found a partial integrity installation' USING ERRCODE = '55000';
    END IF;
END $$;
\endif
