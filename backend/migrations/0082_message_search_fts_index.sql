-- Index HTML-only body text for search (routes/search.js englishBodyCondition).
--
-- Search built a tsvector for every cached body on every query, so a search across all accounts
-- of a large mailbox ran past the 30s statement timeout. Plain-text bodies already have
-- idx_messages_body (0001); this gives message_search (0080) the same.
--
-- Capped at 100k characters (HTML_BODY_FTS_CHAR_CAP): the tsvector is built on every body write,
-- and crafted text can reach ~6 bytes of tsvector per character, so the 1MB tsvector limit can't
-- fail the write that caches a body. 0080's 600k cap alone does not guarantee that.
CREATE INDEX IF NOT EXISTS idx_message_search_body_fts
  ON message_search USING gin (to_tsvector('english', LEFT(body_text, 100000)));
