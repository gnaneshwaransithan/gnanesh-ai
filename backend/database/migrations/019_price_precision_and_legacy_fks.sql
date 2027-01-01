-- =============================================================================
-- Gnanesh AI — Opt-In Production Migration Plan 019
-- Status: DRAFT ONLY (NOT auto-executed by backend/database/db.js)
-- Requires:
--   1. Explicit user approval
--   2. Verified Neon backup/restore branch before running
--   3. Running orphan diagnostic queries (Section A) first
-- Covers:
--   - MED-09: Upgrade PostgreSQL REAL (float4) price columns to NUMERIC(14,4)
--   - LOW-13: Add NOT VALID foreign keys for legacy child tables, then VALIDATE
-- =============================================================================

-- -----------------------------------------------------------------------------
-- SECTION A: READ-ONLY ORPHAN PRE-CHECKS (must return 0 before VALIDATE)
-- -----------------------------------------------------------------------------
-- SELECT COUNT(*) AS orphan_conversations FROM conversations c
--   WHERE c.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = c.user_id);
-- SELECT COUNT(*) AS orphan_messages FROM messages m
--   WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id);
-- SELECT COUNT(*) AS orphan_projects FROM projects p
--   WHERE p.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p.user_id);
-- SELECT COUNT(*) AS orphan_tracked_products FROM tracked_products tp
--   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = tp.user_id);
-- SELECT COUNT(*) AS orphan_reminders FROM reminders r
--   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = r.user_id);
-- SELECT COUNT(*) AS orphan_note_items FROM note_items ni
--   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ni.user_id);
-- SELECT COUNT(*) AS orphan_note_folders FROM note_folders nf
--   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = nf.user_id);
-- SELECT COUNT(*) AS orphan_security_scans FROM security_scans ss
--   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ss.user_id);
-- SELECT COUNT(*) AS orphan_security_findings FROM security_findings sf
--   WHERE NOT EXISTS (SELECT 1 FROM security_scans ss WHERE ss.id = sf.scan_id);

-- -----------------------------------------------------------------------------
-- SECTION B: MED-09 — PRICE PRECISION (PostgreSQL REAL -> NUMERIC(14,4))
-- -----------------------------------------------------------------------------
BEGIN;

ALTER TABLE product_price_history
  ALTER COLUMN price TYPE NUMERIC(14,4) USING ROUND(price::numeric, 4),
  ALTER COLUMN original_price TYPE NUMERIC(14,4) USING CASE WHEN original_price IS NULL THEN NULL ELSE ROUND(original_price::numeric, 4) END;

ALTER TABLE tracked_products
  ALTER COLUMN target_price TYPE NUMERIC(14,4) USING CASE WHEN target_price IS NULL THEN NULL ELSE ROUND(target_price::numeric, 4) END,
  ALTER COLUMN last_lowest_price TYPE NUMERIC(14,4) USING CASE WHEN last_lowest_price IS NULL THEN NULL ELSE ROUND(last_lowest_price::numeric, 4) END;

-- -----------------------------------------------------------------------------
-- SECTION C: LOW-13 — LEGACY CHILD-TABLE FOREIGN KEYS (NOT VALID first)
-- Using NOT VALID avoids blocking writes while verifying legacy rows safely.
-- -----------------------------------------------------------------------------
ALTER TABLE conversations
  ADD CONSTRAINT fk_conversations_user
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;

ALTER TABLE projects
  ADD CONSTRAINT fk_projects_user
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;

ALTER TABLE tracked_products
  ADD CONSTRAINT fk_tracked_products_user
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;

ALTER TABLE reminders
  ADD CONSTRAINT fk_reminders_user
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;

ALTER TABLE note_folders
  ADD CONSTRAINT fk_note_folders_user
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;

ALTER TABLE note_items
  ADD CONSTRAINT fk_note_items_user
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;

ALTER TABLE security_scans
  ADD CONSTRAINT fk_security_scans_user
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;

INSERT INTO schema_migrations (version, applied_at)
VALUES ('019_price_precision_and_legacy_fks', NOW()::text)
ON CONFLICT (version) DO NOTHING;

COMMIT;

-- -----------------------------------------------------------------------------
-- SECTION D: POST-CHECK CONSTRAINT VALIDATION (run after Section A = 0)
-- -----------------------------------------------------------------------------
-- ALTER TABLE conversations VALIDATE CONSTRAINT fk_conversations_user;
-- ALTER TABLE projects VALIDATE CONSTRAINT fk_projects_user;
-- ALTER TABLE tracked_products VALIDATE CONSTRAINT fk_tracked_products_user;
-- ALTER TABLE reminders VALIDATE CONSTRAINT fk_reminders_user;
-- ALTER TABLE note_folders VALIDATE CONSTRAINT fk_note_folders_user;
-- ALTER TABLE note_items VALIDATE CONSTRAINT fk_note_items_user;
-- ALTER TABLE security_scans VALIDATE CONSTRAINT fk_security_scans_user;
