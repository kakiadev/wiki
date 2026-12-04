-- Watchlists. Watching a page adds rows for both the subject page and its talk page, as in
-- MediaWiki. wl_notificationtimestamp is the time of the first edit by someone else since the
-- user last visited the page (NULL = nothing unseen).
CREATE TABLE watchlist (
  wl_id INTEGER PRIMARY KEY AUTOINCREMENT,
  wl_user INTEGER NOT NULL REFERENCES user(user_id),
  wl_namespace INTEGER NOT NULL,
  wl_title TEXT NOT NULL,
  wl_notificationtimestamp TEXT,
  UNIQUE (wl_user, wl_namespace, wl_title)
);
CREATE INDEX wl_namespace_title ON watchlist (wl_namespace, wl_title);
