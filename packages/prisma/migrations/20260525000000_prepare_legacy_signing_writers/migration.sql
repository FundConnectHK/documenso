-- Install before the first v2.22 migration that introduces a required column.
-- Only the SES-only rollback revision sets this connection tag. Untagged and
-- v2.22 clients must still supply the fields required by the upstream schema.
BEGIN;
SET LOCAL lock_timeout = '2s';

CREATE FUNCTION fc_legacy_envelope_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  -- jsonb_populate_record ignores columns that have not been migrated yet.
  IF (to_jsonb(NEW) ->> 'signatureLevel') IS NOT NULL
     AND (to_jsonb(NEW) ->> 'signatureLevel') <> 'SES' THEN
    RAISE EXCEPTION 'Legacy writer cannot create this signature level';
  END IF;
  NEW := jsonb_populate_record(NEW, '{"signatureLevel":"SES"}');
  RETURN NEW;
END;
$$;

CREATE TRIGGER fc_legacy_envelope_insert BEFORE INSERT ON "Envelope"
FOR EACH ROW WHEN (current_setting('application_name') = 'fc-signing-legacy-ses')
EXECUTE FUNCTION fc_legacy_envelope_insert();

CREATE FUNCTION fc_legacy_claim_write() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  plan jsonb;
  legacy_fields jsonb := '{
    "apiRateLimits": [], "documentRateLimits": [], "emailRateLimits": [],
    "apiQuota": null, "documentQuota": null, "emailQuota": null,
    "recipientCount": 0, "envelopeContentCount": 0, "envelopeContentImageCount": 0,
    "emailTransportId": null
  }';
BEGIN
  IF TG_TABLE_NAME = 'OrganisationClaim' THEN
    SELECT to_jsonb(s) INTO plan FROM public."SubscriptionClaim" AS s
      WHERE s.id = NEW."originalSubscriptionClaimId";

    IF plan IS NULL THEN
      RAISE EXCEPTION 'Missing source subscription claim for legacy writer';
    END IF;
    -- The legacy organisation API supplies the plan id. Inherit actual
    -- configured limits, including positive limits and nullable quotas.
    SELECT jsonb_object_agg(k, COALESCE(plan -> k, legacy_fields -> k)) INTO legacy_fields
      FROM jsonb_object_keys(legacy_fields) AS field(k);
  END IF;
  NEW := jsonb_populate_record(NEW, legacy_fields);
  RETURN NEW;
END;
$$;

CREATE TRIGGER fc_legacy_subscription_insert BEFORE INSERT ON "SubscriptionClaim"
FOR EACH ROW WHEN (current_setting('application_name') = 'fc-signing-legacy-ses')
EXECUTE FUNCTION fc_legacy_claim_write();

CREATE TRIGGER fc_legacy_org_insert BEFORE INSERT ON "OrganisationClaim"
FOR EACH ROW WHEN (current_setting('application_name') = 'fc-signing-legacy-ses')
EXECUTE FUNCTION fc_legacy_claim_write();

CREATE TRIGGER fc_legacy_org_plan_change BEFORE UPDATE OF "originalSubscriptionClaimId" ON "OrganisationClaim"
FOR EACH ROW WHEN (current_setting('application_name') = 'fc-signing-legacy-ses'
  AND OLD."originalSubscriptionClaimId" IS DISTINCT FROM NEW."originalSubscriptionClaimId")
EXECUTE FUNCTION fc_legacy_claim_write();

COMMIT;
