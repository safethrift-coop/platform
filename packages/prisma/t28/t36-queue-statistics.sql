-- Run through t28-queue-maintenance.mjs in its verified owner transaction.
-- pg-boss 12.38.0 / schema 46. Runtime supervision maintains the cached counts.
SELECT pg_advisory_xact_lock(hashtextextended(current_database() || ':t28:t36:queue_stats', 0));

DO $maintenance$
DECLARE
    captured timestamptz := t36_jobs.job_now();
    utc_today date := (captured AT TIME ZONE 'UTC')::date;
    partition_day date;
    partition_name text;
BEGIN
    FOR day_offset IN 0..1 LOOP
        partition_day := utc_today + day_offset;
        partition_name := 'queue_stats_' || to_char(partition_day, 'YYYYMMDD');
        IF to_regclass(format('t36_jobs.%I', partition_name)) IS NULL THEN
            EXECUTE format(
                'CREATE TABLE t36_jobs.%I PARTITION OF t36_jobs.queue_stats FOR VALUES FROM (%L) TO (%L)',
                partition_name,
                partition_day::timestamp AT TIME ZONE 'UTC',
                (partition_day + 1)::timestamp AT TIME ZONE 'UTC'
            );
        END IF;
    END LOOP;

    INSERT INTO t36_jobs.queue_stats (
        name, deferred_count, queued_count, ready_count, active_count, failed_count,
        total_count, wait_bins, run_bins, ready_oldest_seconds, captured_on
    )
    SELECT name, deferred_count, queued_count, ready_count, active_count, failed_count,
           total_count, wait_bins, run_bins, ready_oldest_seconds, captured
    FROM t36_jobs.queue;

    FOR partition_name IN
        SELECT child.relname
        FROM pg_inherits AS link
        JOIN pg_class AS child ON child.oid = link.inhrelid
        JOIN pg_namespace AS ns ON ns.oid = child.relnamespace
        WHERE link.inhparent = 't36_jobs.queue_stats'::regclass
          AND ns.nspname = 't36_jobs'
          AND child.relname ~ '^queue_stats_[0-9]{8}$'
    LOOP
        IF to_date(substring(partition_name FROM 13), 'YYYYMMDD') < utc_today - 7 THEN
            EXECUTE format('DROP TABLE t36_jobs.%I', partition_name);
        END IF;
    END LOOP;
END;
$maintenance$;
