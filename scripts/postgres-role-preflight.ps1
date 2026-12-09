function Get-PostgresRolePreflightScript {
  return @'
set -eu
export PGCONNECT_TIMEOUT=5
export PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000'

probe_role() {
  PGPASSWORD="$2" psql --host=127.0.0.1 --username="$1" --dbname="$POSTGRES_DB" \
    --no-psqlrc --no-password --quiet --set ON_ERROR_STOP=on --command='SELECT 1' \
    >/dev/null 2>&1
}

probe_bootstrap() {
  PGPASSWORD="$POSTGRES_PASSWORD" psql --host=127.0.0.1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" \
    --no-psqlrc --no-password --quiet --set ON_ERROR_STOP=on --command='SELECT 1' \
    >/dev/null 2>&1
}

result=$(PGPASSWORD="$POSTGRES_PASSWORD" psql --host=127.0.0.1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" \
  --no-psqlrc --no-password --tuples-only --no-align --quiet --set ON_ERROR_STOP=on \
  --set migration_user="$MIGRATION_DB_USER" --set signaling_user="$SIGNALING_DB_USER" <<'SQL'
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migration_user') AND
  EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'signaling_user')
THEN 'remoteassist_roles_ready'
ELSE 'remoteassist_roles_missing'
END;
SQL
)
case "$result" in
  remoteassist_roles_missing)
    printf '%s\n' "$result"
    exit 0
    ;;
  remoteassist_roles_ready) ;;
  *)
    printf '%s\n' 'remoteassist_preflight_unavailable'
    exit 0
    ;;
esac

if ! probe_role "$MIGRATION_DB_USER" "$MIGRATION_DB_PASSWORD"; then
  if probe_bootstrap; then
    printf '%s\n' 'remoteassist_migration_credentials_invalid'
  else
    printf '%s\n' 'remoteassist_preflight_unavailable'
  fi
  exit 0
fi

if ! probe_role "$SIGNALING_DB_USER" "$SIGNALING_DB_PASSWORD"; then
  if probe_bootstrap; then
    printf '%s\n' 'remoteassist_runtime_credentials_invalid'
  else
    printf '%s\n' 'remoteassist_preflight_unavailable'
  fi
  exit 0
fi

printf '%s\n' 'remoteassist_roles_ready'
'@
}
