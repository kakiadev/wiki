-- Rate limiting ($wgRateLimits): one row per counted action, pruned as windows expire.
CREATE TABLE ratelimit (
  rl_key TEXT NOT NULL,                      -- "<action>:<anon|ip|newbie|user>:<ip or user id>"
  rl_timestamp TEXT NOT NULL
);
CREATE INDEX rl_key_timestamp ON ratelimit (rl_key, rl_timestamp);

-- Refused actions (rate limits, spam filters, failed CAPTCHAs), shown on Special:AbuseLog.
CREATE TABLE abuse_log (
  afl_id INTEGER PRIMARY KEY AUTOINCREMENT,
  afl_timestamp TEXT NOT NULL,
  afl_user INTEGER NOT NULL DEFAULT 0,
  afl_user_text TEXT NOT NULL,
  afl_ip TEXT NOT NULL,
  afl_action TEXT NOT NULL,                  -- edit | move | createaccount | rollback | purge
  afl_namespace INTEGER NOT NULL,
  afl_title TEXT NOT NULL,
  afl_filter TEXT NOT NULL,                  -- ratelimit | spamblacklist | spamregex | captcha
  afl_detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX afl_timestamp ON abuse_log (afl_timestamp);
CREATE INDEX afl_user_text ON abuse_log (afl_user_text, afl_timestamp);
