ALTER TABLE refresh_tokens
    ADD COLUMN IF NOT EXISTS device_id TEXT REFERENCES devices(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_active_device
    ON refresh_tokens (user_id, device_id)
    WHERE revoked_at IS NULL;
