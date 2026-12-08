-- Public interaction data lives in the private venttext schema. Browser roles
-- have no direct table access; verified identities and owners are checked by API.
CREATE TABLE IF NOT EXISTS venttext.public_vent_likes (
  vent_id UUID NOT NULL REFERENCES venttext.conversations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (vent_id, user_id)
);
CREATE INDEX IF NOT EXISTS public_vent_likes_user_date ON venttext.public_vent_likes(user_id,created_at DESC);

CREATE TABLE IF NOT EXISTS venttext.public_vent_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vent_id UUID NOT NULL REFERENCES venttext.conversations(id) ON DELETE CASCADE,
  parent_id UUID REFERENCES venttext.public_vent_comments(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  merchant_id UUID REFERENCES venttext.merchants(id),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 3 AND 1000),
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('visible','held','removed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS public_vent_comments_vent ON venttext.public_vent_comments(vent_id,created_at) WHERE status='visible';
CREATE INDEX IF NOT EXISTS public_vent_comments_user_date ON venttext.public_vent_comments(user_id,created_at DESC);

CREATE TABLE IF NOT EXISTS venttext.public_vent_reports (
  comment_id UUID NOT NULL REFERENCES venttext.public_vent_comments(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('harassment','personal_info','spam','other')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (comment_id,user_id)
);
CREATE INDEX IF NOT EXISTS public_vent_reports_user_date ON venttext.public_vent_reports(user_id,created_at DESC);

ALTER TABLE venttext.public_vent_likes ENABLE ROW LEVEL SECURITY;
ALTER TABLE venttext.public_vent_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE venttext.public_vent_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON venttext.public_vent_likes,venttext.public_vent_comments,venttext.public_vent_reports FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,DELETE ON venttext.public_vent_likes TO venttext_app;
GRANT SELECT,INSERT,UPDATE ON venttext.public_vent_comments TO venttext_app;
GRANT SELECT,INSERT ON venttext.public_vent_reports TO venttext_app;
CREATE POLICY public_vent_likes_backend ON venttext.public_vent_likes FOR ALL TO venttext_app USING (true) WITH CHECK (true);
CREATE POLICY public_vent_comments_backend ON venttext.public_vent_comments FOR ALL TO venttext_app USING (true) WITH CHECK (true);
CREATE POLICY public_vent_reports_backend ON venttext.public_vent_reports FOR ALL TO venttext_app USING (true) WITH CHECK (true);
