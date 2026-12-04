-- Deleted revisions (MediaWiki's archive table). Deleting a page moves its revisions here;
-- Special:Undelete moves them back with their original revision IDs.
CREATE TABLE archive (
  ar_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ar_namespace INTEGER NOT NULL,
  ar_title TEXT NOT NULL,
  ar_rev_id INTEGER NOT NULL UNIQUE,
  ar_page_id INTEGER NOT NULL,
  ar_actor INTEGER NOT NULL REFERENCES actor(actor_id),
  ar_timestamp TEXT NOT NULL,
  ar_comment TEXT NOT NULL DEFAULT '',
  ar_minor_edit INTEGER NOT NULL DEFAULT 0,
  ar_len INTEGER NOT NULL,
  ar_parent_id INTEGER NOT NULL DEFAULT 0,
  ar_sha1 TEXT NOT NULL,
  ar_content TEXT NOT NULL,
  ar_deleted_timestamp TEXT NOT NULL
);
CREATE INDEX ar_name_title_timestamp ON archive (ar_namespace, ar_title, ar_timestamp);
CREATE INDEX ar_actor_timestamp ON archive (ar_actor, ar_timestamp);

CREATE INDEX log_page_time ON logging (log_namespace, log_title, log_timestamp);
