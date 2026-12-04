-- Customer and staff support inbox with durable, access-controlled attachments.
CREATE TABLE support_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  subject text NOT NULL CHECK (length(subject) BETWEEN 3 AND 140),
  category text NOT NULL DEFAULT 'general' CHECK (category IN ('general','account','transaction','security','technical','other')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','pending','resolved','closed')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  assigned_staff_id uuid REFERENCES staff_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_conversations_user_idx ON support_conversations(user_id,last_message_at DESC);
CREATE INDEX support_conversations_queue_idx ON support_conversations(status,priority,last_message_at DESC);
CREATE TABLE support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
  sender_type text NOT NULL CHECK (sender_type IN ('customer','staff')),
  sender_id uuid NOT NULL,
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 5000),
  message_type text NOT NULL DEFAULT 'text' CHECK (message_type IN ('text','image','file','voice')),
  attachment_name text,
  attachment_mime text,
  attachment_size integer,
  attachment_data bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  CHECK (length(body) > 0 OR attachment_data IS NOT NULL),
  CHECK ((attachment_data IS NULL AND attachment_name IS NULL AND attachment_mime IS NULL AND attachment_size IS NULL)
      OR (attachment_data IS NOT NULL AND attachment_name IS NOT NULL AND attachment_mime IS NOT NULL AND attachment_size > 0))
);
CREATE INDEX support_messages_conversation_idx ON support_messages(conversation_id,created_at,id);
CREATE INDEX support_messages_unread_idx ON support_messages(conversation_id,sender_type,read_at);
