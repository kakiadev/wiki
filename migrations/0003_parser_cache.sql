-- Rendered page output, like MediaWiki's ParserCache: one entry per page for its latest
-- revision. An entry is valid while page_latest and page_touched still match; saving a
-- template or creating a linked page "touches" the pages that use it (src/wiki/parsercache.ts).
CREATE TABLE parser_cache (
  pc_page INTEGER PRIMARY KEY,
  pc_rev INTEGER NOT NULL,
  pc_touched TEXT NOT NULL,                  -- page_touched when the entry was rendered
  pc_time TEXT NOT NULL,                     -- when it was rendered
  pc_expiry TEXT,                            -- NULL: no time limit
  pc_data TEXT NOT NULL                      -- JSON: html, headings, categories
);
