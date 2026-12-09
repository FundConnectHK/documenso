-- A rollback signer cannot render EnvelopeContent. Validate the empty table
-- before accepting traffic, and reject inserts from all writers atomically.
-- Custom rich-text signatures use Field/Signature and remain available.
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE "EnvelopeContent" ADD CONSTRAINT fc_rollback_content_disabled CHECK (false);
COMMIT;
