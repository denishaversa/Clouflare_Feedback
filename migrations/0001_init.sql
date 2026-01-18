DROP TABLE IF EXISTS feedback;

CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  content TEXT NOT NULL,
  metadata TEXT DEFAULT '{}',
  sentiment TEXT,
  urgency TEXT,
  theme TEXT,
  summary TEXT,
  status TEXT DEFAULT 'open',
  customer_tier TEXT DEFAULT 'standard',
  feedback_type TEXT DEFAULT 'feedback',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_channel ON feedback(channel);
CREATE INDEX idx_created_at ON feedback(created_at);
CREATE INDEX idx_sentiment ON feedback(sentiment);
CREATE INDEX idx_urgency ON feedback(urgency);
CREATE INDEX idx_theme ON feedback(theme);
CREATE INDEX idx_status ON feedback(status);