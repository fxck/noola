-- Survey messages carry meta.survey = true, so the reply test below skips them. This marks the ones posted before the marker.
UPDATE messages SET meta = COALESCE(meta, '{}'::jsonb) || '{"survey": true}'::jsonb
 WHERE author_type = 'agent' AND (meta->>'survey') IS NULL
   AND body LIKE 'Thanks for reaching out — we''ve marked this resolved.%';

-- Spam and conversations without a reply from the team or the AI are never scored, so their scores are removed.
-- The reply test matches HAS_REPLY_SQL in apps/api/src/qa.ts.
DELETE FROM conversation_scores cs
 USING tickets t
 WHERE t.tenant_id = cs.tenant_id AND t.id = cs.ticket_id
   AND (t.spam_at IS NOT NULL
        OR NOT EXISTS (SELECT 1 FROM messages a
                        WHERE a.tenant_id = t.tenant_id AND a.ticket_id = t.id AND a.author_type = 'agent' AND a.deleted_at IS NULL
                          AND (a.meta->>'survey') IS DISTINCT FROM 'true'
                          AND a.created_at > (SELECT min(f.created_at) FROM messages f
                                               WHERE f.tenant_id = t.tenant_id AND f.ticket_id = t.id AND f.author_type = 'customer' AND f.deleted_at IS NULL)));
