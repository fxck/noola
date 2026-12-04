-- The message that a forum post was started from, and the attachments that the post carried.
-- The relay never posts that message again, only files of it that were stored after the post.
ALTER TABLE ticket_mirror ADD COLUMN IF NOT EXISTS seed_message_id uuid;
ALTER TABLE ticket_mirror ADD COLUMN IF NOT EXISTS seed_attachment_ids uuid[];
