CREATE TABLE targets (
    token TEXT PRIMARY KEY,
    destination TEXT
);

CREATE TRIGGER preserve_target_destination
BEFORE UPDATE OF destination ON targets
WHEN OLD.destination IS NOT NEW.destination
BEGIN
    SELECT RAISE(ABORT, 'tracking_target_conflict');
END;

CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('open', 'click')),
    token TEXT NOT NULL REFERENCES targets(token),
    occurred_at TEXT NOT NULL
);

CREATE UNIQUE INDEX events_one_open_per_token ON events(token) WHERE kind = 'open';
