-- Full-text search index (MediaWiki's searchindex), one row per page with rowid = page_id.
-- The porter tokenizer matches word forms ("running" finds "run"). Rows are written after every
-- save by src/wiki/actions.ts (updatePageLinks), like MediaWiki's SearchUpdate. The backfill
-- below indexes raw wikitext; Special:RefreshLinks re-indexes it as cleaned text.
CREATE VIRTUAL TABLE searchindex USING fts5(
  si_title,
  si_text,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

INSERT INTO searchindex (rowid, si_title, si_text)
SELECT page_id, replace(page_title, '_', ' '), rev_content FROM page JOIN revision ON rev_id = page_latest;
