-- API keys for agents (Admin → Users → a user → MCP API keys).
--
-- A key acts as the user it belongs to, with that user's current permissions,
-- and is accepted only by the MCP endpoint (/api/mcp), never by the dashboard
-- API. Only a SHA-256 hash of the key is stored; the key itself is shown once,
-- when it is created. Deleting the row revokes the key.

CREATE TABLE api_keys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  username     TEXT    NOT NULL,                      -- owner (users.username); the key acts as this user
  name         TEXT    NOT NULL,                      -- label, e.g. "Leave agent"
  token_hash   TEXT    NOT NULL UNIQUE,               -- hex SHA-256 of the full key
  prefix       TEXT    NOT NULL,                      -- first characters, to tell keys apart in the list
  created_by   TEXT,                                  -- admin username who created it
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  last_used_at TEXT
);

CREATE INDEX idx_api_keys_username ON api_keys (username);
