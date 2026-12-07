CREATE TABLE IF NOT EXISTS partnership_inquiries (
  id SERIAL PRIMARY KEY,
  institution_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  email TEXT NOT NULL,
  institution_type TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS partnership_inquiries_created_idx ON partnership_inquiries(id DESC);
