-- RenameForeignKey
ALTER TABLE "kyc_synthetic_attempts" RENAME CONSTRAINT "kyc_synthetic_attempts_verification_member_fkey" TO "kyc_synthetic_attempts_verification_id_member_id_fkey";
-- T18: index only the ACTIVE members.
-- Queries like "give me all active members" (for example the scoring job)
-- can then skip pending, suspended and closed members completely.
CREATE INDEX IF NOT EXISTS "members_active_status_idx"
ON "members" ("membership_status")
WHERE "membership_status" = 'active';