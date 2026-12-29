-- Browsers in which a user turned notifications on. Replaces the Telegram chat, whose columns are no longer used.
CREATE TABLE push_devices (
  endpoint TEXT PRIMARY KEY,   -- the browser's address at its push service
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_hash TEXT,           -- the sign-in it was turned on from; NULL where nobody signs in
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  added_ts INTEGER NOT NULL,
  tested_ts INTEGER            -- when the user said they saw a test message there
);
CREATE INDEX idx_push_devices_user ON push_devices (user_id);
UPDATE users SET telegram_chat_id = NULL, telegram_tested_chat = NULL;
DELETE FROM one_time_codes WHERE kind = 'telegram';

-- Suggestions made in practice are not offered with real money, nor the other way round.
ALTER TABLE hedge_proposals ADD COLUMN live INTEGER NOT NULL DEFAULT 0;
