-- A signing card may identify only this document's sender or a recipient.
-- This also protects inserts from older running revisions during a rolling release.
CREATE FUNCTION check_share_card_participant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM "Envelope" e JOIN "User" u ON u.id = e."userId"
    WHERE e.id = NEW."envelopeId" AND e.type = 'DOCUMENT' AND u.email = NEW.email
    FOR SHARE OF e, u;
  IF FOUND THEN
    RETURN NEW;
  END IF;

  PERFORM 1 FROM "Recipient" r JOIN "Envelope" e ON e.id = r."envelopeId"
    WHERE e.id = NEW."envelopeId" AND e.type = 'DOCUMENT' AND r.email = NEW.email
    FOR SHARE OF e, r;
  IF FOUND THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Sharing is unavailable for this document'
    USING ERRCODE = '23514', CONSTRAINT = 'share_card_participant';
END;
$$;

CREATE TRIGGER share_card_participant
  BEFORE INSERT OR UPDATE OF "envelopeId", email ON "DocumentShareLink"
  FOR EACH ROW EXECUTE FUNCTION check_share_card_participant();
