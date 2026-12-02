CREATE TABLE office_plugin_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision > 0)
);
INSERT INTO office_plugin_state VALUES (1, lower(hex(randomblob(16))), 1, 1);
