-- M7b (IN-121): run_events partitioned by month on occurred_at (doc 08: "high volume; partition by month in M7").
-- The primary key gains occurred_at (a partitioned table's unique keys must hold the partition key); the runtime fixes
-- an event's `at` once, so a redelivered event still conflicts. Rows outside every monthly partition land in the
-- default partition, and move into their month when it is created. Partitions are maintained by the two SECURITY
-- DEFINER functions below, so the app role never runs DDL itself.

-- One month's partition. Rows already in the default for that month are moved in first (Postgres refuses to attach a
-- partition while the default holds rows of its range). Internal: not granted to the app role.
CREATE FUNCTION aether_run_events_create_partition(month_start timestamp) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  lo timestamptz := month_start AT TIME ZONE 'UTC';
  hi timestamptz := (month_start + interval '1 month') AT TIME ZONE 'UTC';
  part text := format('run_events_y%sm%s', to_char(month_start, 'YYYY'), to_char(month_start, 'MM'));
BEGIN
  IF to_regclass(part) IS NOT NULL THEN
    RETURN false;
  END IF;
  EXECUTE format('CREATE TABLE %I (LIKE run_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
  IF to_regclass('run_events_default') IS NOT NULL THEN
    EXECUTE format(
      'WITH moved AS (DELETE FROM run_events_default WHERE occurred_at >= $1 AND occurred_at < $2 RETURNING *) INSERT INTO %I SELECT * FROM moved',
      part) USING lo, hi;
  END IF;
  EXECUTE format('ALTER TABLE run_events ATTACH PARTITION %I FOR VALUES FROM (%L) TO (%L)', part, lo, hi);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION aether_run_events_create_partition(timestamp) FROM PUBLIC;

-- Partitions from this month through months_ahead months ahead (UTC months). Returns how many were created.
CREATE FUNCTION aether_run_events_ensure_partitions(months_ahead int) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m timestamp := date_trunc('month', now() AT TIME ZONE 'UTC');
  created int := 0;
BEGIN
  -- Never queue behind a long reader (a running pg_dump) while holding up every writer: fail, retry next pass.
  PERFORM set_config('lock_timeout', '5s', true);
  IF months_ahead < 0 OR months_ahead > 120 THEN
    RAISE EXCEPTION 'months_ahead must be between 0 and 120';
  END IF;
  FOR i IN 0..months_ahead LOOP
    IF aether_run_events_create_partition(m + make_interval(months => i)) THEN
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END $$;

-- Drops every monthly partition that ends at or before the cutoff (whole months only; rows of the month holding the
-- cutoff are the retention job's DELETE). The default partition is never dropped. Returns how many were dropped.
CREATE FUNCTION aether_run_events_drop_before(cutoff timestamptz) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  part record;
  dropped int := 0;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  FOR part IN
    SELECT c.relname,
           (make_date(substr(c.relname, 13, 4)::int, substr(c.relname, 18, 2)::int, 1) + interval '1 month') AT TIME ZONE 'UTC' AS upper
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'run_events'::regclass AND c.relname ~ '^run_events_y\d{4}m\d{2}$'
  LOOP
    IF part.upper <= cutoff THEN
      EXECUTE format('DROP TABLE %I', part.relname);
      dropped := dropped + 1;
    END IF;
  END LOOP;
  RETURN dropped;
END $$;

REVOKE ALL ON FUNCTION aether_run_events_ensure_partitions(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION aether_run_events_drop_before(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aether_run_events_ensure_partitions(int) TO aether_app;
GRANT EXECUTE ON FUNCTION aether_run_events_drop_before(timestamptz) TO aether_app;

-- The swap: the old table's rows move into the partitioned one; its seq sequence carries over.
ALTER TABLE run_events RENAME TO run_events_unpartitioned;
ALTER SEQUENCE run_events_seq_seq OWNED BY NONE;
ALTER TABLE run_events_unpartitioned ALTER COLUMN seq DROP DEFAULT;
ALTER INDEX run_events_run_time_idx RENAME TO run_events_unpartitioned_run_time_idx;
ALTER INDEX run_events_run_seq RENAME TO run_events_unpartitioned_run_seq;

CREATE TABLE run_events (
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  id uuid NOT NULL,
  step int NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL DEFAULT nextval('run_events_seq_seq'),
  PRIMARY KEY (run_id, id, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE INDEX run_events_run_time_idx ON run_events (run_id, occurred_at);
-- No longer unique (a unique index must hold occurred_at); seq stays unique by its sequence.
CREATE INDEX run_events_run_seq ON run_events (run_id, seq);
CREATE TABLE run_events_default PARTITION OF run_events DEFAULT;
ALTER SEQUENCE run_events_seq_seq OWNED BY run_events.seq;

-- Monthly partitions for every month that holds rows, then this month and three ahead.
DO $$
DECLARE
  m timestamp;
BEGIN
  FOR m IN SELECT DISTINCT date_trunc('month', occurred_at AT TIME ZONE 'UTC') FROM run_events_unpartitioned LOOP
    PERFORM aether_run_events_create_partition(m);
  END LOOP;
  PERFORM aether_run_events_ensure_partitions(3);
END $$;

INSERT INTO run_events (run_id, id, step, type, payload, occurred_at, received_at, seq)
  SELECT run_id, id, step, type, payload, occurred_at, received_at, seq FROM run_events_unpartitioned;
DROP TABLE run_events_unpartitioned;

GRANT SELECT, INSERT, UPDATE, DELETE ON run_events TO aether_app;
GRANT USAGE, SELECT ON SEQUENCE run_events_seq_seq TO aether_app;
