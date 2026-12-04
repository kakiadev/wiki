-- Uploaded files (MediaWiki's image, oldimage, filearchive and imagelinks tables).
-- The content of each version is stored once in the R2 bucket bound as FILES, under
-- files/<hash>, where the hash is the hex SHA-256 of the content (MediaWiki uses SHA-1).

-- The current version of each file. img_name is the File page's DB key, without "File:".
CREATE TABLE image (
  img_name TEXT PRIMARY KEY,
  img_size INTEGER NOT NULL,
  img_width INTEGER NOT NULL DEFAULT 0,
  img_height INTEGER NOT NULL DEFAULT 0,
  img_mime TEXT NOT NULL,                    -- MediaWiki splits it into major and minor MIME
  img_description TEXT NOT NULL DEFAULT '',  -- the upload summary
  img_actor INTEGER NOT NULL REFERENCES actor(actor_id),
  img_timestamp TEXT NOT NULL,
  img_hash TEXT NOT NULL
);
CREATE INDEX img_hash ON image (img_hash);
CREATE INDEX img_timestamp ON image (img_timestamp);

-- Earlier versions of files that still exist.
CREATE TABLE oldimage (
  oi_id INTEGER PRIMARY KEY AUTOINCREMENT,
  oi_name TEXT NOT NULL,
  oi_size INTEGER NOT NULL,
  oi_width INTEGER NOT NULL DEFAULT 0,
  oi_height INTEGER NOT NULL DEFAULT 0,
  oi_mime TEXT NOT NULL,
  oi_description TEXT NOT NULL DEFAULT '',
  oi_actor INTEGER NOT NULL REFERENCES actor(actor_id),
  oi_timestamp TEXT NOT NULL,
  oi_hash TEXT NOT NULL
);
CREATE INDEX oi_name_timestamp ON oldimage (oi_name, oi_timestamp);
CREATE INDEX oi_hash ON oldimage (oi_hash);

-- Every version of deleted files, restored with their page by Special:Undelete.
CREATE TABLE filearchive (
  fa_id INTEGER PRIMARY KEY AUTOINCREMENT,
  fa_name TEXT NOT NULL,
  fa_size INTEGER NOT NULL,
  fa_width INTEGER NOT NULL DEFAULT 0,
  fa_height INTEGER NOT NULL DEFAULT 0,
  fa_mime TEXT NOT NULL,
  fa_description TEXT NOT NULL DEFAULT '',
  fa_actor INTEGER NOT NULL,
  fa_timestamp TEXT NOT NULL,
  fa_hash TEXT NOT NULL,
  fa_current INTEGER NOT NULL DEFAULT 0,     -- 1 for the version that was current
  fa_deleted_timestamp TEXT NOT NULL
);
CREATE INDEX fa_name ON filearchive (fa_name, fa_timestamp);

-- Files used by page il_from ([[File:…]] and [[Media:…]]), filled in by the links update.
CREATE TABLE imagelinks (
  il_from INTEGER NOT NULL,
  il_to TEXT NOT NULL,
  PRIMARY KEY (il_from, il_to)
);
CREATE INDEX il_to ON imagelinks (il_to, il_from);
