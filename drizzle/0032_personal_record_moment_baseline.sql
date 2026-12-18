CREATE TABLE personal_record_moments (
  id integer PRIMARY KEY,
  snapshot text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at integer NOT NULL
);
