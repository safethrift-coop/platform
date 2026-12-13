-- T19 follow-up: no automatic audit trigger on kyc_verification yet.
-- Reason: the accepted T24 tests require audit values to hold only mode and
-- status, and the trigger copied the whole KYC row. Revisit when live KYC is
-- authorised, with a trigger that logs only the id and status.
DROP TRIGGER IF EXISTS audit_kyc_verification ON kyc_verification;
