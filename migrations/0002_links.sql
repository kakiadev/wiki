-- Link tables, filled in when a page is saved (see src/wiki/links.ts), like MediaWiki's
-- LinksUpdate. They power WhatLinksHere, category listings, maintenance reports and cache
-- invalidation. Run Special:RefreshLinks once after upgrading to fill them for existing pages.

-- [[Target]] links from page pl_from.
CREATE TABLE pagelinks (
  pl_from INTEGER NOT NULL,
  pl_namespace INTEGER NOT NULL,
  pl_title TEXT NOT NULL,
  PRIMARY KEY (pl_from, pl_namespace, pl_title)
);
CREATE INDEX pl_target ON pagelinks (pl_namespace, pl_title);

-- Pages transcluded by page tl_from ({{Template}}, including nested templates).
CREATE TABLE templatelinks (
  tl_from INTEGER NOT NULL,
  tl_namespace INTEGER NOT NULL,
  tl_title TEXT NOT NULL,
  PRIMARY KEY (tl_from, tl_namespace, tl_title)
);
CREATE INDEX tl_target ON templatelinks (tl_namespace, tl_title);

-- Category membership. cl_to is the category's DB key (no namespace prefix).
CREATE TABLE categorylinks (
  cl_from INTEGER NOT NULL,
  cl_to TEXT NOT NULL,
  cl_sortkey TEXT NOT NULL,                  -- the key pages are sorted by in the category
  cl_sortkey_prefix TEXT NOT NULL DEFAULT '',-- explicit key from [[Category:X|key]] or {{DEFAULTSORT:}}
  cl_timestamp TEXT NOT NULL,
  cl_type TEXT NOT NULL DEFAULT 'page',      -- page | subcat | file
  PRIMARY KEY (cl_from, cl_to)
);
CREATE INDEX cl_sortkey ON categorylinks (cl_to, cl_type, cl_sortkey, cl_from);

-- Where redirect pages point.
CREATE TABLE redirect (
  rd_from INTEGER PRIMARY KEY,
  rd_namespace INTEGER NOT NULL,
  rd_title TEXT NOT NULL,
  rd_fragment TEXT NOT NULL DEFAULT '',
  rd_interwiki TEXT NOT NULL DEFAULT ''
);
CREATE INDEX rd_target ON redirect (rd_namespace, rd_title);

-- Page properties set by the wikitext (defaultsort, hiddencat, …).
CREATE TABLE page_props (
  pp_page INTEGER NOT NULL,
  pp_propname TEXT NOT NULL,
  pp_value TEXT NOT NULL,
  PRIMARY KEY (pp_page, pp_propname)
);
CREATE INDEX pp_propname_page ON page_props (pp_propname, pp_page);
