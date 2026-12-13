-- Migration 004: Drop legacy token column immediately on deploy
ALTER TABLE user_sessions DROP COLUMN legacy_token;
