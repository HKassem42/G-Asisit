CREATE TABLE saved_looks (
  slot INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  avatar_id TEXT NOT NULL DEFAULT 'crown',
  ring_color TEXT NOT NULL DEFAULT 'lime',
  card_frame TEXT NOT NULL DEFAULT 'default',
  nameplate_style TEXT NOT NULL DEFAULT 'default',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
