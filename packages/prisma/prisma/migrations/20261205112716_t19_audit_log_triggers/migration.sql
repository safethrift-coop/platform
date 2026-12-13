-- T19: make audit_logs append-only and auto-audit five tables

-- Part A: block any UPDATE or DELETE on audit_logs
CREATE OR REPLACE FUNCTION prevent_audit_log_changes()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_no_update_delete ON audit_logs;

CREATE TRIGGER audit_logs_no_update_delete
BEFORE UPDATE OR DELETE ON audit_logs
FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_changes();

-- Part B: write an audit row automatically when the five tables change
CREATE OR REPLACE FUNCTION write_audit_log()
RETURNS trigger AS $$
DECLARE
  pk_column text := TG_ARGV[0];
  old_row   jsonb;
  new_row   jsonb;
  row_id    text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    new_row := to_jsonb(NEW) - 'document_number';
    row_id  := to_jsonb(NEW) ->> pk_column;
  ELSIF TG_OP = 'UPDATE' THEN
    old_row := to_jsonb(OLD) - 'document_number';
    new_row := to_jsonb(NEW) - 'document_number';
    row_id  := to_jsonb(NEW) ->> pk_column;
  ELSE
    old_row := to_jsonb(OLD) - 'document_number';
    row_id  := to_jsonb(OLD) ->> pk_column;
  END IF;

  INSERT INTO audit_logs
    (audit_id, table_name, record_id, action_type, old_value, new_value)
  VALUES
    (gen_random_uuid()::text, TG_TABLE_NAME, row_id,
     lower(TG_OP)::"AuditActionType", old_row::text, new_row::text);

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_savings_transactions ON savings_transactions;
CREATE TRIGGER audit_savings_transactions
AFTER INSERT OR UPDATE OR DELETE ON savings_transactions
FOR EACH ROW EXECUTE FUNCTION write_audit_log('savings_txn_id');

DROP TRIGGER IF EXISTS audit_loans ON loans;
CREATE TRIGGER audit_loans
AFTER INSERT OR UPDATE OR DELETE ON loans
FOR EACH ROW EXECUTE FUNCTION write_audit_log('loan_id');

DROP TRIGGER IF EXISTS audit_repayment_transactions ON repayment_transactions;
CREATE TRIGGER audit_repayment_transactions
AFTER INSERT OR UPDATE OR DELETE ON repayment_transactions
FOR EACH ROW EXECUTE FUNCTION write_audit_log('repayment_txn_id');

DROP TRIGGER IF EXISTS audit_member_accounts ON member_accounts;
CREATE TRIGGER audit_member_accounts
AFTER INSERT OR UPDATE OR DELETE ON member_accounts
FOR EACH ROW EXECUTE FUNCTION write_audit_log('account_id');

DROP TRIGGER IF EXISTS audit_kyc_verification ON kyc_verification;
CREATE TRIGGER audit_kyc_verification
AFTER INSERT OR UPDATE OR DELETE ON kyc_verification
FOR EACH ROW EXECUTE FUNCTION write_audit_log('kyc_id');
