-- M2e (IN-40): a per-insert sequence on run events, the cursor of the run live stream (SSE Last-Event-ID).
-- One writer per run (the leased runtime worker posts its batches in order), so within a run seq follows commit order.
ALTER TABLE run_events ADD COLUMN seq bigserial;
CREATE UNIQUE INDEX run_events_run_seq ON run_events (run_id, seq);
GRANT USAGE, SELECT ON SEQUENCE run_events_seq_seq TO aether_app;
