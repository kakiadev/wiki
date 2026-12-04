-- Kakia Wiki initial schema.
-- Table and column names follow MediaWiki's (https://www.mediawiki.org/wiki/Manual:Database_layout)
-- where it makes sense, simplified for SQLite / Cloudflare D1.
-- Timestamps are ISO-8601 UTC strings ("2026-12-03T08:21:00.000Z").

CREATE TABLE user (
  user_id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_name TEXT NOT NULL UNIQUE,            -- canonical form: spaces, first letter uppercase
  user_password TEXT NOT NULL,               -- "pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>"
  user_email TEXT,
  user_registration TEXT NOT NULL,
  user_editcount INTEGER NOT NULL DEFAULT 0,
  user_touched TEXT NOT NULL
);

-- Explicit group memberships (sysop, bureaucrat, ...). Implicit groups (*, user, autoconfirmed)
-- are computed at runtime.
CREATE TABLE user_groups (
  ug_user INTEGER NOT NULL REFERENCES user(user_id),
  ug_group TEXT NOT NULL,
  ug_expiry TEXT,
  PRIMARY KEY (ug_user, ug_group)
);

-- An actor is whoever performed an action: a registered user or an anonymous IP.
CREATE TABLE actor (
  actor_id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user INTEGER UNIQUE REFERENCES user(user_id),
  actor_name TEXT NOT NULL UNIQUE
);

CREATE TABLE session (
  session_id TEXT PRIMARY KEY,               -- SHA-256 (hex) of the cookie token
  session_user INTEGER NOT NULL REFERENCES user(user_id),
  session_created TEXT NOT NULL,
  session_expiry TEXT NOT NULL
);
CREATE INDEX session_user ON session (session_user);

CREATE TABLE page (
  page_id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_namespace INTEGER NOT NULL,
  page_title TEXT NOT NULL,                  -- DB key form: underscores, no namespace prefix
  page_is_redirect INTEGER NOT NULL DEFAULT 0,
  page_is_new INTEGER NOT NULL DEFAULT 1,
  page_latest INTEGER NOT NULL DEFAULT 0,
  page_touched TEXT NOT NULL,
  page_len INTEGER NOT NULL DEFAULT 0,
  UNIQUE (page_namespace, page_title)
);

CREATE TABLE revision (
  rev_id INTEGER PRIMARY KEY AUTOINCREMENT,
  rev_page INTEGER NOT NULL REFERENCES page(page_id),
  rev_actor INTEGER NOT NULL REFERENCES actor(actor_id),
  rev_timestamp TEXT NOT NULL,
  rev_comment TEXT NOT NULL DEFAULT '',
  rev_minor_edit INTEGER NOT NULL DEFAULT 0,
  rev_len INTEGER NOT NULL,
  rev_parent_id INTEGER NOT NULL DEFAULT 0,
  rev_sha1 TEXT NOT NULL,
  rev_content TEXT NOT NULL                  -- wikitext (MediaWiki keeps this in separate blob tables)
);
CREATE INDEX rev_page_timestamp ON revision (rev_page, rev_timestamp);
CREATE INDEX rev_actor_timestamp ON revision (rev_actor, rev_timestamp);
CREATE INDEX rev_timestamp ON revision (rev_timestamp);

CREATE TABLE page_restrictions (
  pr_page INTEGER NOT NULL REFERENCES page(page_id),
  pr_type TEXT NOT NULL,                     -- 'edit'
  pr_level TEXT NOT NULL,                    -- 'autoconfirmed' | 'sysop'
  pr_expiry TEXT,                            -- NULL = infinite
  PRIMARY KEY (pr_page, pr_type)
);

-- Protection of titles that do not exist yet ("create" protection).
CREATE TABLE protected_titles (
  pt_namespace INTEGER NOT NULL,
  pt_title TEXT NOT NULL,
  pt_level TEXT NOT NULL,
  pt_expiry TEXT,
  PRIMARY KEY (pt_namespace, pt_title)
);

CREATE TABLE block (
  bl_id INTEGER PRIMARY KEY AUTOINCREMENT,
  bl_user INTEGER REFERENCES user(user_id),  -- set when blocking an account
  bl_address TEXT,                           -- set when blocking an IP
  bl_by_actor INTEGER NOT NULL REFERENCES actor(actor_id),
  bl_reason TEXT NOT NULL DEFAULT '',
  bl_timestamp TEXT NOT NULL,
  bl_expiry TEXT,                            -- NULL = infinite
  bl_create_account INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX block_user ON block (bl_user);
CREATE INDEX block_address ON block (bl_address);

CREATE TABLE logging (
  log_id INTEGER PRIMARY KEY AUTOINCREMENT,
  log_type TEXT NOT NULL,                    -- protect | block | rights | newusers
  log_action TEXT NOT NULL,
  log_timestamp TEXT NOT NULL,
  log_actor INTEGER NOT NULL REFERENCES actor(actor_id),
  log_namespace INTEGER NOT NULL,
  log_title TEXT NOT NULL,
  log_comment TEXT NOT NULL DEFAULT '',
  log_params TEXT NOT NULL DEFAULT '{}'      -- JSON
);
CREATE INDEX log_type_time ON logging (log_type, log_timestamp);
CREATE INDEX log_time ON logging (log_timestamp);

CREATE TABLE login_attempt (
  la_key TEXT NOT NULL,                      -- lowercased user name
  la_timestamp TEXT NOT NULL
);
CREATE INDEX login_attempt_key ON login_attempt (la_key, la_timestamp);

-- Like the MediaWiki installer: a "MediaWiki default" actor owns the initial Main Page.
INSERT INTO actor (actor_id, actor_user, actor_name) VALUES (1, NULL, 'MediaWiki default');
INSERT INTO page (page_id, page_namespace, page_title, page_is_redirect, page_is_new, page_latest, page_touched, page_len)
  VALUES (1, 0, 'Main_Page', 0, 1, 1, '2026-01-01T00:00:00.000Z', 0);
INSERT INTO revision (rev_id, rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content)
  VALUES (1, 1, 1, '2026-01-01T00:00:00.000Z', '', 0, 0, 0, '', '<strong>Kakia Wiki has been installed.</strong>

This is a MediaWiki-style wiki running on [https://astro.build Astro] and Cloudflare Workers, with its data in D1.

== Getting started ==
* The first account you [[Special:CreateAccount|create]] becomes an administrator (sysop and bureaucrat).
* Edit this page with the "Edit" tab. Pages use [https://www.mediawiki.org/wiki/Help:Formatting wikitext].
* See [[Special:RecentChanges|recent changes]] and [[Special:SpecialPages|special pages]].
* Wiki settings (name, permissions) live in <code>src/wiki/config.ts</code>.');
UPDATE page SET page_len = (SELECT length(rev_content) FROM revision WHERE rev_id = 1) WHERE page_id = 1;
UPDATE revision SET rev_len = length(rev_content) WHERE rev_id = 1;
