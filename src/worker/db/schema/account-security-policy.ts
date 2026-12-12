/** Credential replacement revokes prior epochs in the credential UPDATE transaction.
 * INSERT is deliberately inert so raw restoration preserves historical bytes. */
export const ACCOUNT_CREDENTIAL_EPOCH_TRIGGER_SQL = `CREATE TRIGGER account_security_credential_epoch AFTER UPDATE OF password ON account
WHEN OLD.password IS NOT NEW.password AND (OLD.provider_id='credential' OR NEW.provider_id='credential')
BEGIN
  INSERT INTO account_security(user_id,epoch,changed_at,required,operator_blocked,attempts_at,attempts)
  VALUES(NEW.user_id,1,CAST(unixepoch('subsecond')*1000 AS INTEGER),1,1,0,0)
  ON CONFLICT(user_id) DO UPDATE SET epoch=account_security.epoch+1,changed_at=excluded.changed_at;
  DELETE FROM oauth_consent WHERE user_id=NEW.user_id;
  DELETE FROM oauth_access_token WHERE user_id=NEW.user_id;
  DELETE FROM oauth_refresh_token WHERE user_id=NEW.user_id;
END`;
