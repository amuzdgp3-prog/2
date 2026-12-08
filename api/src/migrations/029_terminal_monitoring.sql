-- Separate telemetry storage: no payment rows or financial recalculation.
CREATE TABLE terminal_monitor_sync (
    id              BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    last_attempt_at TIMESTAMPTZ,
    running_since   TIMESTAMPTZ,
    last_success_at TIMESTAMPTZ,
    history_from    TIMESTAMPTZ,
    update_failed   BOOLEAN NOT NULL DEFAULT FALSE
);
INSERT INTO terminal_monitor_sync (id) VALUES (TRUE);

CREATE TABLE terminal_monitor_states (
    terminal_id          BIGINT PRIMARY KEY REFERENCES terminals (id),
    binding_id           BIGINT NOT NULL REFERENCES terminal_bindings (id),
    last_seen_at         TIMESTAMPTZ,
    last_cashless_sale_at TIMESTAMPTZ,
    observed_at          TIMESTAMPTZ NOT NULL,
    provider_missing     BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE terminal_monitor_events (
    terminal_id BIGINT NOT NULL REFERENCES terminals (id),
    occurred_at TIMESTAMPTZ NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('LOST', 'RESTORED')),
    PRIMARY KEY (terminal_id, occurred_at, kind)
);
CREATE INDEX terminal_monitor_events_time_idx ON terminal_monitor_events (occurred_at);
