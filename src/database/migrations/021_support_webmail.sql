CREATE TABLE support_mail_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_email text NOT NULL,
  sender_name text,
  subject text NOT NULL DEFAULT '(No subject)',
  normalized_subject text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','archived')),
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(sender_email, normalized_subject)
);
CREATE INDEX support_mail_threads_recent_idx ON support_mail_threads(status,last_message_at DESC);
CREATE TABLE support_mail_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES support_mail_threads(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  provider_email_id text UNIQUE,
  provider_message_id text,
  from_email text NOT NULL,
  to_email text NOT NULL,
  subject text NOT NULL,
  text_body text NOT NULL DEFAULT '',
  html_body text,
  attachment_metadata jsonb NOT NULL DEFAULT '[]'::jsonb,
  sent_status text NOT NULL DEFAULT 'received' CHECK (sent_status IN ('received','sent','failed')),
  staff_id uuid REFERENCES staff_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_mail_messages_thread_idx ON support_mail_messages(thread_id,created_at,id);
