#!/usr/bin/env bash

set -Eeuo pipefail
umask 077

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
runner_temp="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
runner_temp="$(mkdir -p "$runner_temp" && cd "$runner_temp" && pwd -P)"
project="${COMPOSE_TEST_PROJECT:-remoteassist-ci-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}}"
if [[ ! "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
	printf 'FAIL generated Compose project name is invalid\n' >&2
	exit 1
fi

temporary_root="$runner_temp/$project"
environment_file="$temporary_root/compose.env"
ownership_marker="$temporary_root/.remoteassist-ci-owned"
compose_file="$repo_root/deploy/docker-compose.yml"
override_file="$repo_root/deploy/docker-compose.ci.yml"

compose() {
	docker compose --project-name "$project" --env-file "$environment_file" \
		-f "$compose_file" -f "$override_file" "$@"
}

require_project_ownership() {
	local stored_owner
	if [[ -z "${COMPOSE_TEST_OWNER:-}" || ! -f "$ownership_marker" || ! -f "$environment_file" ]]; then
		printf 'FAIL isolated Compose project ownership was not established\n' >&2
		exit 1
	fi
	stored_owner="$(cat "$ownership_marker")"
	if [[ "$stored_owner" != "$COMPOSE_TEST_OWNER" ]]; then
		printf 'FAIL isolated Compose project ownership token does not match\n' >&2
		exit 1
	fi
}

resource_count() {
	local kind="$1"
	case "$kind" in
	containers) docker ps -aq --filter "label=com.docker.compose.project=$project" | wc -l ;;
	networks) docker network ls -q --filter "label=com.docker.compose.project=$project" | wc -l ;;
	volumes) docker volume ls -q --filter "label=com.docker.compose.project=$project" | wc -l ;;
	esac
}

fail_if_resources_remain() {
	local failed=false
	for kind in containers networks volumes; do
		local count
		if ! count="$(resource_count "$kind")"; then
			printf 'FAIL unable to verify isolated Compose %s cleanup\n' "$kind" >&2
			failed=true
			continue
		fi
		if [[ "$count" -ne 0 ]]; then
			printf 'FAIL isolated Compose cleanup left %s project resources\n' "$kind" >&2
			failed=true
		fi
	done
	[[ "$failed" == false ]]
}

setup() {
	if [[ -e "$temporary_root" ]]; then
		printf 'FAIL generated Compose temporary directory already exists\n' >&2
		exit 1
	fi
	if [[ "$(resource_count containers)" -ne 0 || "$(resource_count networks)" -ne 0 || "$(resource_count volumes)" -ne 0 ]]; then
		printf 'FAIL generated Compose project name already has Docker resources\n' >&2
		exit 1
	fi

	local owner_token postgres_password migration_password signaling_password jwt_secret refresh_secret turn_secret acceptance_id acceptance_password acceptance_fingerprint
	owner_token="$(openssl rand -hex 32)"
	mkdir -m 700 -- "$temporary_root"
	printf '%s\n' "$owner_token" >"$ownership_marker"
	if [[ -n "${GITHUB_ENV:-}" ]]; then
		printf 'COMPOSE_TEST_PROJECT=%s\nCOMPOSE_TEST_OWNER=%s\n' "$project" "$owner_token" >>"$GITHUB_ENV"
	else
		printf 'COMPOSE_TEST_OWNER=%s\n' "$owner_token"
	fi

	postgres_password="$(openssl rand -hex 32)"
	migration_password="$(openssl rand -hex 32)"
	signaling_password="$(openssl rand -hex 32)"
	jwt_secret="$(openssl rand -hex 32)"
	refresh_secret="$(openssl rand -hex 32)"
	turn_secret="$(openssl rand -hex 32)"
	acceptance_id="$(openssl rand -hex 8)"
	acceptance_password="$(openssl rand -hex 32)"
	acceptance_fingerprint="$(openssl rand -hex 16)"

	cat >"$environment_file" <<EOF
REMOTEASSIST_VERSION=$project
PUBLIC_DOMAIN=remoteassist.test
PUBLIC_BASE_URL=https://remoteassist.test
SESSION_CODE_TTL=5m
SESSION_ACTIVE_TTL=8h
WS_MAX_MESSAGE_BYTES=65536
RATE_LIMIT_PER_MINUTE=120
LOGIN_FAIL_LIMIT_PER_MINUTE=10
TRUSTED_PROXY_CIDRS=172.16.0.0/12
APP_ORIGINS=http://tauri.localhost,https://tauri.localhost,tauri://localhost
STUN_URLS=
LOG_LEVEL=info
POSTGRES_DB=ra_acceptance
POSTGRES_USER=ra_bootstrap
POSTGRES_PASSWORD=$postgres_password
MIGRATION_DB_USER=ra_migrator
MIGRATION_DB_PASSWORD=$migration_password
MIGRATION_DATABASE_URL=postgres://ra_migrator:$migration_password@postgres:5432/ra_acceptance?sslmode=disable
SIGNALING_DB_USER=ra_app
SIGNALING_DB_PASSWORD=$signaling_password
DATABASE_URL=postgres://ra_app:$signaling_password@postgres:5432/ra_acceptance?sslmode=disable
JWT_SECRET=$jwt_secret
REFRESH_TOKEN_SECRET=$refresh_secret
TURN_REALM=remoteassist.test
TURN_EXTERNAL_IP=203.0.113.10
TURN_RELAY_SUBNET=172.30.218.0/28
TURN_RELAY_IP=172.30.218.2
TURN_MIN_PORT=49152
TURN_MAX_PORT=49153
TURN_URLS=turn:127.0.0.1:3478?transport=udp
TURN_SECRET=$turn_secret
TURN_CREDENTIAL_TTL=10m
ACCEPTANCE_USERNAME=ci$acceptance_id
ACCEPTANCE_EMAIL=ci-$acceptance_id@remoteassist.test
ACCEPTANCE_PASSWORD=$acceptance_password
ACCEPTANCE_DEVICE_FINGERPRINT=$acceptance_fingerprint
EOF

	printf 'PASS isolated Compose project prepared\n'
}

start_services() {
	require_project_ownership

	if ! compose --profile maintenance config --format json | jq -e '
    .networks.default.internal == true and
    .networks.database.internal == true and
    .networks.turn.internal == true and
    .services.postgres.healthcheck.start_period == "15s" and
    ((.services.postgres.networks | keys) == ["database"]) and
    ((.services."signaling-migrate".networks | keys) == ["database"]) and
    ((.services.signaling.networks | keys | sort) == ["database", "default"]) and
    ((.services.caddy.networks | keys) == ["default"]) and
    ((.services.coturn.networks | keys) == ["turn"]) and
    ([.services.postgres.ports // [], .services."signaling-migrate".ports // [], .services.signaling.ports // [], .services.coturn.ports // []] | all(length == 0))
  ' >/dev/null; then
		printf 'FAIL runtime Compose config must use internal networks and publish no host ports\n' >&2
		exit 1
	fi

	compose up --detach --build --wait --wait-timeout 240 postgres coturn
	compose build signaling-migrate >/dev/null
	compose run --rm --no-deps signaling-migrate >/dev/null
	compose up --detach --build --wait --wait-timeout 240 signaling

	for network_name in "${project}_default" "${project}_database" "${project}_turn"; do
		network_internal="$(docker network inspect --format '{{.Internal}}' "$network_name")"
		if [[ "$network_internal" != true ]]; then
			printf 'FAIL Compose network %s is not internal\n' "$network_name" >&2
			exit 1
		fi
	done

	local service container_id network_json expected_networks_json
	for service in postgres signaling coturn; do
		container_id="$(compose ps --quiet "$service")"
		if [[ -z "$container_id" ]]; then
			printf 'FAIL Compose service %s has no container for network verification\n' "$service" >&2
			exit 1
		fi
		network_json="$(docker inspect --format '{{json .NetworkSettings.Networks}}' "$container_id")"
		case "$service" in
		postgres)
			expected_networks_json="$(jq -cn --arg network "${project}_database" '[ $network ]')"
			;;
		signaling)
			expected_networks_json="$(jq -cn --arg database "${project}_database" --arg default "${project}_default" '[ $database, $default ] | sort')"
			;;
		coturn)
			expected_networks_json="$(jq -cn --arg network "${project}_turn" '[ $network ]')"
			;;
		esac
		if ! jq -e --argjson expected "$expected_networks_json" '(keys | sort) == $expected' <<<"$network_json" >/dev/null; then
			printf 'FAIL Compose service %s is connected to unexpected networks\n' "$service" >&2
			exit 1
		fi
	done

	printf 'PASS PostgreSQL, signaling and Coturn started on their expected internal networks\n'
}

verify_service_health() {
	require_project_ownership
	for service in postgres signaling coturn; do
		container_id="$(compose ps --quiet "$service")"
		if [[ -z "$container_id" ]]; then
			printf 'FAIL Compose service %s has no container\n' "$service" >&2
			exit 1
		fi
		status="$(docker inspect --format '{{.State.Health.Status}}' "$container_id")"
		if [[ "$status" != healthy ]]; then
			printf 'FAIL Compose service %s health status is %s\n' "$service" "$status" >&2
			exit 1
		fi
		bindings="$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$container_id")"
		if ! jq -e 'if . == null then true else ([to_entries[].value[]?] | length == 0) end' <<<"$bindings" >/dev/null; then
			printf 'FAIL Compose service %s published a host port\n' "$service" >&2
			exit 1
		fi
	done

	printf 'PASS service health checks and no published ports\n'
}

verify_signaling_health() {
	require_project_ownership
	if ! compose exec -T signaling wget -qO- --tries=1 --timeout=4 http://127.0.0.1:8080/healthz >/dev/null; then
		printf 'FAIL signaling /healthz did not return success\n' >&2
		exit 1
	fi

	printf 'PASS signaling /healthz\n'
}

verify_migrations() {
	local migrations expected_migrations
	require_project_ownership
	migrations="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c 'SELECT version FROM schema_migrations ORDER BY version')"
	expected_migrations=$'migrations/001_init.sql\nmigrations/002_user_roles.sql\nmigrations/003_case_insensitive_user_identity.sql\nmigrations/004_device_bound_refresh_tokens.sql\nmigrations/005_access_token_version.sql'
	if [[ "$migrations" != "$expected_migrations" ]]; then
		printf 'FAIL signaling migration records did not match the expected set\n' >&2
		exit 1
	fi

	printf 'PASS signaling migration records 001–005\n'
}

verify_runtime_database_permissions() {
	local role_flags membership_count schema_create database_create role_insert role_update table_delete migration_schema_owner
	require_project_ownership
	role_flags="$(compose exec -T postgres psql -U ra_bootstrap -d postgres -At -F ':' -c "SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = 'ra_app'")"
	if [[ "$role_flags" != 'f:f:f:f:f:f' ]]; then
		printf 'FAIL signaling PostgreSQL role has cluster-level or inherited privileges\n' >&2
		exit 1
	fi
	membership_count="$(compose exec -T postgres psql -U ra_bootstrap -d postgres -At -c "SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member OR r.oid = m.roleid WHERE r.rolname = 'ra_app'")"
	if [[ "$membership_count" != '0' ]]; then
		printf 'FAIL signaling PostgreSQL role inherits another role\n' >&2
		exit 1
	fi
	schema_create="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c "SELECT has_schema_privilege('ra_app', 'public', 'CREATE')")"
	database_create="$(compose exec -T postgres psql -U ra_bootstrap -d postgres -At -c "SELECT has_database_privilege('ra_app', 'ra_acceptance', 'CREATE')")"
	role_insert="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c "SELECT has_column_privilege('ra_app', 'public.users', 'role', 'INSERT')")"
	role_update="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c "SELECT has_column_privilege('ra_app', 'public.users', 'role', 'UPDATE')")"
	table_delete="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c "SELECT has_table_privilege('ra_app', 'public.users', 'DELETE')")"
	migration_schema_owner="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public'")"
	# psql prints boolean scalars as PostgreSQL's t/f representation in -At mode.
	if [[ "$schema_create" != f || "$database_create" != f || "$role_insert" != f || "$role_update" != f || "$table_delete" != f || "$migration_schema_owner" != 'ra_migrator' ]]; then
		printf 'FAIL PostgreSQL runtime privileges or migration schema ownership exceed the least-privilege contract\n' >&2
		exit 1
	fi
	if compose exec -T postgres psql -U ra_app -d ra_acceptance -v ON_ERROR_STOP=1 -c 'CREATE TABLE public.runtime_must_not_create(id integer)' >/dev/null 2>&1; then
		printf 'FAIL signaling PostgreSQL role created a table\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'CREATE TYPE public.unapproved_composite AS (value integer)' >/dev/null
	if compose exec -T -e REMOTEASSIST_TARGET_DATABASE=ra_acceptance postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null 2>&1; then
		printf 'FAIL role provisioner accepted an unapproved public composite type\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'DROP TYPE public.unapproved_composite' >/dev/null
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'CREATE INDEX unapproved_public_index ON public.users (lower(password_hash))' >/dev/null
	if compose exec -T -e REMOTEASSIST_TARGET_DATABASE=ra_acceptance postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null 2>&1; then
		printf 'FAIL role provisioner accepted an unapproved public index\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'DROP INDEX public.unapproved_public_index' >/dev/null
	large_object_oid="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -c 'SELECT lo_create(0)')"
	if [[ -z "$large_object_oid" ]] || compose exec -T -e REMOTEASSIST_TARGET_DATABASE=ra_acceptance postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null 2>&1; then
		printf 'FAIL role provisioner accepted a PostgreSQL large object\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c "SELECT lo_unlink($large_object_oid)" >/dev/null
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'CREATE COLLATION public.unapproved_collation FROM pg_catalog."C"' >/dev/null
	if compose exec -T -e REMOTEASSIST_TARGET_DATABASE=ra_acceptance postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null 2>&1; then
		printf 'FAIL role provisioner accepted an unapproved public collation\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'DROP COLLATION public.unapproved_collation' >/dev/null
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'CREATE TYPE public.runtime_type_probe AS (value integer); GRANT USAGE ON TYPE public.runtime_type_probe TO PUBLIC' >/dev/null
	if compose run --rm --no-deps signaling >/dev/null 2>&1; then
		printf 'FAIL signaling started while a custom public type had an unexpected PUBLIC grant\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'DROP TYPE public.runtime_type_probe' >/dev/null
	compose run --rm --no-deps signaling-migrate >/dev/null
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'GRANT USAGE ON TYPE public.users TO PUBLIC' >/dev/null
	if compose run --rm --no-deps signaling >/dev/null 2>&1; then
		printf 'FAIL signaling started while a public type had an unexpected PUBLIC grant\n' >&2
		exit 1
	fi
	compose run --rm --no-deps signaling-migrate >/dev/null
	type_public_usage="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c "SELECT has_type_privilege('public', 'public.users', 'USAGE')")"
	if [[ "$type_public_usage" != f ]]; then
		printf 'FAIL role provisioner did not remove the unexpected PUBLIC type grant\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'CREATE ROLE remoteassist_test_delegate NOLOGIN; GRANT ra_app TO remoteassist_test_delegate' >/dev/null
	if compose run --rm --no-deps signaling >/dev/null 2>&1; then
		printf 'FAIL signaling started while its runtime role was granted to another role\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'REVOKE ra_app FROM remoteassist_test_delegate; DROP ROLE remoteassist_test_delegate' >/dev/null
	compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 -c 'GRANT UPDATE (password_hash) ON public.users TO ra_app' >/dev/null
	if compose run --rm --no-deps signaling >/dev/null 2>&1; then
		printf 'FAIL signaling started while the runtime role had an unauthorized password_hash grant\n' >&2
		exit 1
	fi
	compose run --rm --no-deps signaling-migrate >/dev/null
	compose up --detach --force-recreate --no-deps --wait --wait-timeout 120 signaling >/dev/null
	printf 'PASS signaling role is DML-only, rejects type ACL and role-membership drift, and starts after permissions are reconciled\n'
}

verify_existing_volume_role_upgrade() {
	local legacy_state legacy_migrations upgraded_owners migration_count records_before records_after acceptance_username acceptance_password login_payload login_response access_token
	require_project_ownership
	compose stop signaling >/dev/null
	acceptance_username="$(sed -n 's/^ACCEPTANCE_USERNAME=//p' "$environment_file")"
	acceptance_password="$(sed -n 's/^ACCEPTANCE_PASSWORD=//p' "$environment_file")"
	if [[ -z "$acceptance_username" || -z "$acceptance_password" ]]; then
		printf 'FAIL legacy upgrade fixture lost its existing API account\n' >&2
		exit 1
	fi
	records_before="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -c "SELECT (SELECT count(*) FROM users) || ':' || (SELECT count(*) FROM devices)")"

	# Convert the initialized disposable database to the ownership state used by
	# pre-role-split volumes while preserving the migration records and API data.
	compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
ALTER SCHEMA public OWNER TO ra_bootstrap;
DO $legacy$
DECLARE
	app_table RECORD;
BEGIN
	FOR app_table IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'public' LOOP
		EXECUTE format('ALTER TABLE %I.%I OWNER TO ra_bootstrap', app_table.schemaname, app_table.tablename);
	END LOOP;
END
$legacy$;
DROP INDEX IF EXISTS public.idx_refresh_tokens_active_device;
ALTER TABLE public.refresh_tokens DROP COLUMN IF EXISTS device_id;
ALTER TABLE public.users DROP COLUMN IF EXISTS access_token_version;
DELETE FROM public.schema_migrations WHERE version IN (
	'migrations/004_device_bound_refresh_tokens.sql',
	'migrations/005_access_token_version.sql'
);
DROP OWNED BY ra_app;
DROP OWNED BY ra_migrator;
REVOKE CONNECT ON DATABASE ra_acceptance FROM ra_app, ra_migrator;
DROP ROLE ra_app;
DROP ROLE ra_migrator;
SQL
	legacy_state="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -F ':' -c "SELECT pg_get_userbyid(nspowner) || ':' || (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND pg_get_userbyid(c.relowner) = 'ra_bootstrap') || ':' || (SELECT count(*) FROM pg_roles WHERE rolname IN ('ra_app','ra_migrator')) FROM pg_namespace WHERE nspname = 'public'")"
	legacy_migrations="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -c 'SELECT version FROM schema_migrations ORDER BY version')"
	if [[ "$legacy_state" != 'ra_bootstrap:6:0' || "$legacy_migrations" != $'migrations/001_init.sql\nmigrations/002_user_roles.sql\nmigrations/003_case_insensitive_user_identity.sql' ]]; then
		printf 'FAIL isolated legacy database fixture did not reach the bootstrap-owned migration-003 pre-split state\n' >&2
		exit 1
	fi

	compose up --detach --force-recreate --wait --wait-timeout 120 postgres >/dev/null
	compose exec -T postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null
	compose build signaling-migrate >/dev/null
	compose run --rm --no-deps signaling-migrate >/dev/null
	compose up --detach --force-recreate --no-deps --wait --wait-timeout 120 signaling >/dev/null

	upgraded_owners="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -F ':' -c "SELECT pg_get_userbyid(nspowner) || ':' || (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND pg_get_userbyid(c.relowner) = 'ra_migrator') || ':' || pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname = current_database())) FROM pg_namespace WHERE nspname = 'public'")"
	migration_count="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -c 'SELECT count(*) FROM schema_migrations')"
	records_after="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -c "SELECT (SELECT count(*) FROM users) || ':' || (SELECT count(*) FROM devices)")"
	if [[ "$upgraded_owners" != 'ra_migrator:6:ra_bootstrap' || "$migration_count" != '5' || "$records_after" != "$records_before" ]]; then
		printf 'FAIL existing-volume upgrade did not preserve ownership, schema versions, or API data\n' >&2
		exit 1
	fi
	if ! compose exec -T signaling wget -qO- --tries=1 --timeout=4 http://127.0.0.1:8080/healthz >/dev/null; then
		printf 'FAIL signaling did not start with the least-privilege role after the existing-volume upgrade\n' >&2
		exit 1
	fi
	login_payload="$(jq -cn --arg username "$acceptance_username" --arg password "$acceptance_password" '{login:$username,password:$password}')"
	if ! login_response="$(compose exec -T signaling wget -qO- --timeout=10 --post-data="$login_payload" --header='Content-Type: application/json' http://127.0.0.1:8080/api/v1/auth/login)"; then
		printf 'FAIL existing API account could not log in after existing-volume role upgrade\n' >&2
		exit 1
	fi
	if ! access_token="$(jq -er '.accessToken | select(type == "string" and length > 0)' <<<"$login_response")"; then
		printf 'FAIL existing API account returned no access token after existing-volume role upgrade\n' >&2
		exit 1
	fi
	printf 'PASS initialized pre-split volume upgrades without losing migrations, API data or account access\n'
}

verify_persistent_api_data() {
	local username email password fingerprint registration_payload registration_response access_token
	local device_payload device_response device_id login_payload login_response login_access_token devices_response created_role
	require_project_ownership

	username="$(sed -n 's/^ACCEPTANCE_USERNAME=//p' "$environment_file")"
	email="$(sed -n 's/^ACCEPTANCE_EMAIL=//p' "$environment_file")"
	password="$(sed -n 's/^ACCEPTANCE_PASSWORD=//p' "$environment_file")"
	fingerprint="$(sed -n 's/^ACCEPTANCE_DEVICE_FINGERPRINT=//p' "$environment_file")"
	if [[ -z "$username" || -z "$email" || -z "$password" || -z "$fingerprint" ]]; then
		printf 'FAIL isolated API acceptance credentials were not prepared\n' >&2
		exit 1
	fi

	registration_payload="$(jq -cn --arg username "$username" --arg email "$email" --arg password "$password" '{username:$username,email:$email,password:$password}')"
	if ! registration_response="$(compose exec -T signaling wget -qO- --timeout=10 --post-data="$registration_payload" --header='Content-Type: application/json' http://127.0.0.1:8080/api/v1/auth/register)"; then
		printf 'FAIL signaling API account registration request failed\n' >&2
		exit 1
	fi
	if ! access_token="$(jq -er '.accessToken | select(type == "string" and length > 0)' <<<"$registration_response")"; then
		printf 'FAIL signaling API account registration returned no access token\n' >&2
		exit 1
	fi

	device_payload="$(jq -cn --arg fingerprint "$fingerprint" '{deviceName:"Compose acceptance device",deviceFingerprint:$fingerprint,osName:"Linux",appVersion:"acceptance"}')"
	if ! device_response="$(compose exec -T signaling wget -qO- --timeout=10 --post-data="$device_payload" --header='Content-Type: application/json' --header="Authorization: Bearer $access_token" http://127.0.0.1:8080/api/v1/devices/register)"; then
		printf 'FAIL signaling API device registration request failed\n' >&2
		exit 1
	fi
	if ! device_id="$(jq -er '.device.id | select(type == "string" and length > 0)' <<<"$device_response")"; then
		printf 'FAIL signaling API device registration returned no device id\n' >&2
		exit 1
	fi
	created_role="$(compose exec -T postgres psql -U ra_bootstrap -d ra_acceptance -At -c "SELECT role FROM users WHERE username = '$username'")"
	if [[ "$created_role" != 'user' ]]; then
		printf 'FAIL runtime account creation assigned a non-user database role\n' >&2
		exit 1
	fi

	compose up --detach --force-recreate --no-deps --wait --wait-timeout 120 signaling >/dev/null

	login_payload="$(jq -cn --arg username "$username" --arg password "$password" '{login:$username,password:$password}')"
	if ! login_response="$(compose exec -T signaling wget -qO- --timeout=10 --post-data="$login_payload" --header='Content-Type: application/json' http://127.0.0.1:8080/api/v1/auth/login)"; then
		printf 'FAIL signaling API login failed after container recreation\n' >&2
		exit 1
	fi
	if ! login_access_token="$(jq -er '.accessToken | select(type == "string" and length > 0)' <<<"$login_response")"; then
		printf 'FAIL signaling API login returned no access token after container recreation\n' >&2
		exit 1
	fi
	if ! devices_response="$(compose exec -T signaling wget -qO- --timeout=10 --header="Authorization: Bearer $login_access_token" "http://127.0.0.1:8080/api/v1/devices?currentDeviceId=$device_id")"; then
		printf 'FAIL signaling API device-list request failed after container recreation\n' >&2
		exit 1
	fi
	if ! jq -e --arg device_id "$device_id" --arg fingerprint "$fingerprint" '
		.devices | any(.[]; .id == $device_id and .deviceFingerprint == $fingerprint)
	' <<<"$devices_response" >/dev/null; then
		printf 'FAIL registered device was not present after signaling container recreation\n' >&2
		exit 1
	fi
	printf 'ACCEPTANCE_DEVICE_ID=%s\n' "$device_id" >>"$environment_file"

	printf 'PASS PostgreSQL-backed account and device survive signaling container recreation\n'
}

verify_backup_restore() {
	local username password fingerprint device_id recovery_database backup_path replacement_path migration_password signaling_password wrapper_root postgres_password jwt_secret refresh_secret turn_secret
	local database_exists source_migrations source_migration_count restored_migrations restored_records dump_header login_payload login_response access_token devices_response
	require_project_ownership
	source_migrations="$(compose exec -T postgres psql -X -U ra_bootstrap -d ra_acceptance -At -c 'SELECT version FROM schema_migrations ORDER BY version')"
	source_migration_count="$(awk 'END { print NR }' <<<"$source_migrations")"

	username="$(sed -n 's/^ACCEPTANCE_USERNAME=//p' "$environment_file")"
	password="$(sed -n 's/^ACCEPTANCE_PASSWORD=//p' "$environment_file")"
	fingerprint="$(sed -n 's/^ACCEPTANCE_DEVICE_FINGERPRINT=//p' "$environment_file")"
	device_id="$(sed -n 's/^ACCEPTANCE_DEVICE_ID=//p' "$environment_file")"
	migration_password="$(sed -n 's/^MIGRATION_DB_PASSWORD=//p' "$environment_file")"
	signaling_password="$(sed -n 's/^SIGNALING_DB_PASSWORD=//p' "$environment_file")"
	postgres_password="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$environment_file")"
	jwt_secret="$(sed -n 's/^JWT_SECRET=//p' "$environment_file")"
	refresh_secret="$(sed -n 's/^REFRESH_TOKEN_SECRET=//p' "$environment_file")"
	turn_secret="$(sed -n 's/^TURN_SECRET=//p' "$environment_file")"
	if [[ -z "$username" || -z "$password" || -z "$fingerprint" || -z "$device_id" || -z "$migration_password" || -z "$signaling_password" ]]; then
		printf 'FAIL isolated backup/restore credentials were not prepared\n' >&2
		exit 1
	fi
	if ! command -v pwsh >/dev/null 2>&1; then
		printf 'FAIL PowerShell 7 is required to run the production PostgreSQL wrappers\n' >&2
		exit 1
	fi

	recovery_database=ra_acceptance_restore
	backup_path="$temporary_root/acceptance-backup.dump"
	replacement_path="$environment_file.restore"
	wrapper_root="$temporary_root/production-wrapper"
	if [[ -e "$backup_path" || -e "$replacement_path" ]]; then
		printf 'FAIL isolated backup/restore output path already exists\n' >&2
		exit 1
	fi
	mkdir -m 700 -p -- "$wrapper_root/scripts" "$wrapper_root/deploy"
	cp -- "$repo_root/scripts/backup-postgres.ps1" "$repo_root/scripts/restore-postgres.ps1" \
		"$repo_root/scripts/postgres-maintenance.ps1" "$wrapper_root/scripts/"
	cp -a -- "$repo_root/deploy/." "$wrapper_root/deploy/"
	cp -a -- "$repo_root/server" "$wrapper_root/server"
	cp -- "$environment_file" "$wrapper_root/deploy/.env"
	chmod 600 "$wrapper_root/deploy/.env"

	database_exists="$(compose exec -T postgres psql -X -U ra_bootstrap -d postgres -At -c "SELECT 1 FROM pg_database WHERE datname = '$recovery_database'")"
	if [[ -n "$database_exists" ]]; then
		printf 'FAIL isolated recovery database already exists\n' >&2
		exit 1
	fi

	if ! COMPOSE_PROJECT_NAME="$project" pwsh -NoLogo -NoProfile \
		-File "$wrapper_root/scripts/backup-postgres.ps1" -Output "$backup_path"; then
		printf 'FAIL production backup-postgres.ps1 failed in the isolated Compose project\n' >&2
		exit 1
	fi
	if [[ ! -s "$backup_path" ]] || [[ "$(dd if="$backup_path" bs=1 count=5 2>/dev/null)" != 'PGDMP' ]]; then
		printf 'FAIL PostgreSQL custom backup was empty or had an invalid archive signature\n' >&2
		exit 1
	fi

	if ! compose exec -T postgres createdb -U ra_bootstrap --maintenance-db=postgres "$recovery_database" >/dev/null; then
		printf 'FAIL isolated recovery database creation failed\n' >&2
		exit 1
	fi
	preflight_object_count="$(compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -At -c "SELECT (SELECT count(*) FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass AND refobjid = 'public'::regnamespace AND deptype = 'n') + (SELECT count(*) FROM pg_largeobject_metadata) + (SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_(catalog|toast(_temp_[0-9]+)?|temp_[0-9]+)$')")"
	if [[ "$preflight_object_count" != 0 ]]; then
		printf 'FAIL isolated empty database was not recognized as empty by restore preflight\n' >&2
		exit 1
	fi

	# Keep the original startup settings: this phase later switches the runner env
	# to the restored database without recreating PostgreSQL.
	local drift_baseline_file="$wrapper_root/deploy/.env.baseline" drift_baseline_settings drift_wrapper_settings
	local drift_postgres_id drift_signaling_id drift_docker drift_wrapper_docker
	wrapper_compose() {
		docker compose --project-name "$project" --env-file "$wrapper_root/deploy/.env" \
			-f "$wrapper_root/deploy/docker-compose.yml" "$@"
	}
	drift_database_settings() {
		jq -ceS '{
			postgres: (.services.postgres.environment | {POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD,
				MIGRATION_DB_USER, MIGRATION_DB_PASSWORD, SIGNALING_DB_USER, SIGNALING_DB_PASSWORD}),
			signaling: (.services.signaling.environment | {DATABASE_URL}),
			"signaling-migrate": (.services."signaling-migrate".environment | {MIGRATION_DATABASE_URL, SIGNALING_DB_USER})
		} | select([.[][]] | all(type == "string" and length > 0))' 2>/dev/null
	}
	assert_drift_runtime_baseline() {
		local service runner_id wrapper_id pinned_id names expected actual
		if ! cmp -s -- "$environment_file" "$drift_baseline_file"; then
			printf 'FAIL real-container drift runner baseline changed\n' >&2
			exit 1
		fi
		for service in postgres signaling; do
			pinned_id="$drift_postgres_id"
			[[ "$service" != signaling ]] || pinned_id="$drift_signaling_id"
			if ! runner_id="$(compose ps --all --quiet "$service" 2>/dev/null)" ||
				! wrapper_id="$(wrapper_compose ps --all --quiet "$service" 2>/dev/null)" ||
				[[ ! "$runner_id" =~ ^[0-9a-f]{64}$ || "$runner_id" != "$wrapper_id" || "$runner_id" != "$pinned_id" ]]; then
				printf 'FAIL real-container drift service selection changed\n' >&2
				exit 1
			fi
			names="$(jq -c --arg service "$service" '.[$service] | keys' <<<"$drift_baseline_settings")"
			expected="$(jq -cS --arg service "$service" '.[$service]' <<<"$drift_baseline_settings")"
			if ! actual="$(docker inspect --type container "$runner_id" 2>/dev/null | jq -ceS \
				--arg project "$project" --arg service "$service" --argjson names "$names" '
				select(length == 1) | .[0] |
				select(.State.Status == "running" and .Config.Labels["com.docker.compose.project"] == $project
					and .Config.Labels["com.docker.compose.service"] == $service) |
				.Config.Env | select(type == "array") | map(capture("^(?<key>[^=]+)=(?<value>.*)$")) |
				select(length == (map(.key) | unique | length)) | from_entries |
				with_entries(select(.key as $name | $names | index($name)))' 2>/dev/null)" || [[ "$actual" != "$expected" ]]; then
				printf 'FAIL real-container drift startup environment or running state changed\n' >&2
				exit 1
			fi
		done
	}
	snapshot_drift_state() {
		local target source container_files checksum
		target="$(docker exec "$drift_postgres_id" psql -X -v ON_ERROR_STOP=1 -U ra_bootstrap -d "$recovery_database" -At -c "
			SELECT json_build_array(
				(SELECT json_build_array(oid, datname, datdba, datacl, shobj_description(oid, 'pg_database')) FROM pg_database WHERE datname = current_database()),
				(SELECT json_build_array(oid, nspowner, nspacl, obj_description(oid, 'pg_namespace')) FROM pg_namespace WHERE nspname = 'public'),
				(SELECT count(*) FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass AND refobjid = 'public'::regnamespace AND deptype = 'n'),
				(SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_(catalog|toast(_temp_[0-9]+)?|temp_[0-9]+)$'),
				(SELECT count(*) FROM pg_largeobject_metadata))" 2>/dev/null)" || return 1
		source="$(docker exec "$drift_postgres_id" psql -X -v ON_ERROR_STOP=1 -U ra_bootstrap -d ra_acceptance -At -c "
			SELECT (SELECT count(*) FROM schema_migrations) || ':' || (SELECT count(*) FROM users WHERE username = '$username') || ':' ||
				(SELECT count(*) FROM devices d JOIN users u ON u.id = d.user_id WHERE u.username = '$username' AND d.id = '$device_id' AND d.device_fingerprint = '$fingerprint') || ':' ||
				(SELECT md5(COALESCE(jsonb_agg(to_jsonb(u) ORDER BY u.id)::text, '[]')) FROM users u WHERE username = '$username') || ':' ||
				(SELECT md5(COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.id)::text, '[]')) FROM devices d JOIN users u ON u.id = d.user_id WHERE u.username = '$username' AND d.id = '$device_id' AND d.device_fingerprint = '$fingerprint')" 2>/dev/null)" || return 1
		container_files="$(docker exec "$drift_postgres_id" find /tmp -maxdepth 1 -type f \
			\( -name 'remoteassist-backup-*.dump' -o -name 'remoteassist-restore-*.dump' \) -print 2>/dev/null | LC_ALL=C sort)" || return 1
		checksum="$(sha256sum -- "$backup_path")" || return 1
		[[ -n "$target" && "$source" == "${source_migration_count}:1:1:"* ]] || return 1
		printf '%s\n' "$target" "$source" "$container_files" "$checksum"
	}
	assert_drift_backup_paths_absent() {
		local path
		for path in "$drift_output_directory" "$drift_output_path" "$drift_output_directory/.backup.dump.lock"; do
			if [[ -e "$path" || -L "$path" ]]; then
				printf 'FAIL rejected real-container drift backup changed an output path\n' >&2
				exit 1
			fi
		done
		if compgen -G "$drift_output_directory/.backup.dump.*.partial" >/dev/null; then
			printf 'FAIL rejected real-container drift backup left a partial file\n' >&2
			exit 1
		fi
	}
	run_container_drift_case() (
		local service="$1" operation="$2" key value line expected_settings rendered_settings before after wrapper_output wrapper_status secret
		local drift_output_directory="$temporary_root/drift-$1-$2" drift_output_path="$temporary_root/drift-$1-$2/backup.dump"
		# A failing assertion must still restore the staged env byte for byte.
		trap 'wrapper_status=$?; if ! cp -- "$drift_baseline_file" "$wrapper_root/deploy/.env" || ! cmp -s -- "$drift_baseline_file" "$wrapper_root/deploy/.env"; then printf "FAIL real-container drift env restoration failed\n" >&2; exit 1; fi; exit "$wrapper_status"' EXIT
		cp -- "$drift_baseline_file" "$wrapper_root/deploy/.env"
		assert_drift_runtime_baseline
		if ! before="$(snapshot_drift_state)"; then
			printf 'FAIL real-container drift baseline state could not be checked\n' >&2
			exit 1
		fi
		case "$service" in
		postgres) key=POSTGRES_PASSWORD; value="$(openssl rand -hex 32)" ;;
		signaling) key=DATABASE_URL; value="$(sed -n 's/^DATABASE_URL=//p' "$drift_baseline_file")&application_name=g1_container_drift" ;;
		*) exit 1 ;;
		esac
		while IFS= read -r line || [[ -n "$line" ]]; do
			if [[ "$line" == "$key="* ]]; then printf '%s=%s\n' "$key" "$value"; else printf '%s\n' "$line"; fi
		done <"$drift_baseline_file" >"$wrapper_root/deploy/.env"
		expected_settings="$(jq -cS --arg service "$service" --arg key "$key" --arg value "$value" '.[$service][$key] = $value' <<<"$drift_baseline_settings")"
		if [[ "$value" == "$(sed -n "s/^$key=//p" "$drift_baseline_file")" || "$(grep -c "^$key=" "$drift_baseline_file")" != 1 ]] ||
			! cmp -s <(sed "/^$key=/d" "$drift_baseline_file") <(sed "/^$key=/d" "$wrapper_root/deploy/.env") ||
			! rendered_settings="$(wrapper_compose --profile maintenance config --format json 2>/dev/null | drift_database_settings)" ||
			[[ "$rendered_settings" != "$expected_settings" ]]; then
			printf 'FAIL real-container drift fixture did not change only its valid staged setting\n' >&2
			exit 1
		fi
		assert_drift_runtime_baseline
		case "$operation" in
		backup) assert_drift_backup_paths_absent ;;
		restore) drift_output_path="$backup_path" ;;
		*) exit 1 ;;
		esac
		# Emit only the exception message into memory; default PowerShell formatting
		# can wrap the diagnostic and include source lines or other context.
		if wrapper_output="$(COMPOSE_PROJECT_NAME="$project" G1_DRIFT_ROOT="$wrapper_root" G1_DRIFT_OPERATION="$operation" \
			G1_DRIFT_PATH="$drift_output_path" G1_DRIFT_DATABASE="$recovery_database" pwsh -NoLogo -NoProfile -NonInteractive -Command '
			$ErrorActionPreference = "Stop"
			$parameters = if ($env:G1_DRIFT_OPERATION -ceq "backup") { @{ Output = $env:G1_DRIFT_PATH } }
				else { @{ InputFile = $env:G1_DRIFT_PATH; DatabaseName = $env:G1_DRIFT_DATABASE } }
			try { & (Join-Path $env:G1_DRIFT_ROOT "scripts/$($env:G1_DRIFT_OPERATION)-postgres.ps1") @parameters; exit 0 }
			catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }' 2>&1)"; then wrapper_status=0; else wrapper_status=$?; fi
		for secret in "$postgres_password" "$migration_password" "$signaling_password" "$jwt_secret" "$refresh_secret" "$turn_secret" "$password" "$value"; do
			if [[ -n "$secret" && "$wrapper_output" == *"$secret"* ]]; then
				printf 'FAIL real-container drift wrapper output contained a sensitive setting\n' >&2
				exit 1
			fi
		done
		if [[ "$wrapper_status" == 0 || "$wrapper_output" != "Running Compose $service container database settings differ from the current Compose configuration." ]]; then
			printf 'FAIL real-container %s drift did not reject %s with the required diagnostic\n' "$service" "$operation" >&2
			exit 1
		fi
		assert_drift_runtime_baseline
		if ! after="$(snapshot_drift_state)" || [[ "$after" != "$before" ]]; then
			printf 'FAIL rejected real-container drift wrapper changed an observed database, archive or container temporary-file snapshot\n' >&2
			exit 1
		fi
		[[ "$operation" != backup ]] || assert_drift_backup_paths_absent
		cp -- "$drift_baseline_file" "$wrapper_root/deploy/.env"
		cmp -s -- "$drift_baseline_file" "$wrapper_root/deploy/.env"
		if [[ "$operation" == backup ]]; then
			printf 'PASS real-container %s drift rejected backup; output path unchanged\n' "$service"
		else
			printf 'PASS real-container %s drift rejected restore; database snapshots unchanged\n' "$service"
		fi
	)

	if ! cmp -s -- "$environment_file" "$wrapper_root/deploy/.env"; then
		printf 'FAIL real-container drift staged baseline differs from the runner env\n' >&2
		exit 1
	fi
	cp -- "$environment_file" "$drift_baseline_file"
	drift_docker="$(type -P docker)"
	if ! drift_wrapper_docker="$(pwsh -NoLogo -NoProfile -NonInteractive -Command '
		$d = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
		if (!$d) { $d = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
		if (!$d) { exit 1 }; [Console]::Write($d.Source)' 2>/dev/null)" ||
		[[ "$(type -t docker)" != file || "$(readlink -f "$drift_docker")" != "$(readlink -f "$drift_wrapper_docker")" ||
			"$(dd if="$drift_docker" bs=1 count=4 2>/dev/null)" != $'\x7fELF' ]]; then
		printf 'FAIL real-container drift requires the same native Docker CLI in Bash and PowerShell\n' >&2
		exit 1
	fi
	if ! drift_baseline_settings="$(compose --profile maintenance config --format json 2>/dev/null | drift_database_settings)" ||
		! drift_wrapper_settings="$(wrapper_compose --profile maintenance config --format json 2>/dev/null | drift_database_settings)" ||
		[[ "$drift_baseline_settings" != "$drift_wrapper_settings" ]] ||
		! drift_postgres_id="$(compose ps --all --quiet postgres 2>/dev/null)" ||
		! drift_signaling_id="$(compose ps --all --quiet signaling 2>/dev/null)"; then
		printf 'FAIL real-container drift baseline render or service selection failed\n' >&2
		exit 1
	fi
	assert_drift_runtime_baseline
	compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -v ON_ERROR_STOP=1 \
		-c "COMMENT ON DATABASE \"$recovery_database\" IS 'g1_container_drift'" >/dev/null
	run_container_drift_case postgres backup
	run_container_drift_case postgres restore
	run_container_drift_case signaling backup
	run_container_drift_case signaling restore
	cmp -s -- "$environment_file" "$wrapper_root/deploy/.env"
	compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -v ON_ERROR_STOP=1 \
		-c "COMMENT ON DATABASE \"$recovery_database\" IS NULL" >/dev/null
	# These equal snapshots describe persistent state, not zero exec/cp calls or
	# proof that no database connection was attempted. Continue the matching control.
	compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -v ON_ERROR_STOP=1 -c 'CREATE COLLATION public.restore_guard FROM pg_catalog."C"' >/dev/null
	preflight_object_count="$(compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -At -c "SELECT count(*) FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass AND refobjid = 'public'::regnamespace AND deptype = 'n'")"
	if [[ "$preflight_object_count" == 0 ]] || compose exec -T -e "REMOTEASSIST_TARGET_DATABASE=$recovery_database" -e REMOTEASSIST_REQUIRE_EMPTY=1 postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null 2>&1; then
		printf 'FAIL restore preflight or role provisioner accepted a public collation in the target\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -v ON_ERROR_STOP=1 -c 'DROP COLLATION public.restore_guard' >/dev/null
	large_object_oid="$(compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -At -c 'SELECT lo_create(0)')"
	preflight_object_count="$(compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -At -c 'SELECT count(*) FROM pg_largeobject_metadata')"
	if [[ "$preflight_object_count" == 0 ]] || compose exec -T -e "REMOTEASSIST_TARGET_DATABASE=$recovery_database" -e REMOTEASSIST_REQUIRE_EMPTY=1 postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null 2>&1; then
		printf 'FAIL restore preflight or role provisioner accepted a large object in the target\n' >&2
		exit 1
	fi
	compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -v ON_ERROR_STOP=1 -c "SELECT lo_unlink($large_object_oid)" >/dev/null
	if ! compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -v ON_ERROR_STOP=1 -c 'CREATE TYPE public.restore_guard AS (value integer)' >/dev/null; then
		printf 'FAIL isolated composite-type guard setup failed\n' >&2
		exit 1
	fi
	if compose exec -T -e "REMOTEASSIST_TARGET_DATABASE=$recovery_database" -e REMOTEASSIST_REQUIRE_EMPTY=1 postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null 2>&1; then
		printf 'FAIL recovery role provisioner accepted a database with a standalone composite type\n' >&2
		exit 1
	fi
	if ! compose exec -T postgres dropdb -U ra_bootstrap --maintenance-db=postgres "$recovery_database" >/dev/null ||
		! compose exec -T postgres createdb -U ra_bootstrap --maintenance-db=postgres "$recovery_database" >/dev/null; then
		printf 'FAIL isolated recovery database reset after composite-type guard failed\n' >&2
		exit 1
	fi
	if ! compose exec -T -e "REMOTEASSIST_TARGET_DATABASE=$recovery_database" -e REMOTEASSIST_REQUIRE_EMPTY=1 postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh >/dev/null; then
		printf 'FAIL recovery database role/schema preparation failed\n' >&2
		exit 1
	fi
	if ! COMPOSE_PROJECT_NAME="$project" pwsh -NoLogo -NoProfile \
		-File "$wrapper_root/scripts/restore-postgres.ps1" -InputFile "$backup_path" -DatabaseName "$recovery_database" \
		>"$temporary_root/production-restore.log" 2>&1; then
		printf 'FAIL production restore-postgres.ps1 failed in the isolated Compose project\n' >&2
		local secret
		for secret in "$postgres_password" "$migration_password" "$signaling_password" "$jwt_secret" "$refresh_secret" "$turn_secret" "$password"; do
			if [[ -n "$secret" ]]; then
				sed "s/$secret/[REDACTED]/g" "$temporary_root/production-restore.log" >"$temporary_root/production-restore.redacted.log"
				mv -- "$temporary_root/production-restore.redacted.log" "$temporary_root/production-restore.log"
			fi
		done
		tail -n 80 "$temporary_root/production-restore.log" >&2
		if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
			{
				printf '\n### Production restore wrapper failure (secrets redacted)\n\n'
				printf '%s\n\n' 'The following sanitized wrapper output is attached for diagnosis:'
				tail -n 80 "$temporary_root/production-restore.log"
				printf '\n'
			} >>"$GITHUB_STEP_SUMMARY"
		fi
		exit 1
	fi
	if compose exec -T postgres sh -c 'find /tmp -maxdepth 1 -type f -name "remoteassist-restore-*.dump" -print -quit | grep -q .' ; then
		printf 'FAIL production restore wrapper left a temporary archive in the PostgreSQL container\n' >&2
		exit 1
	fi
	restored_migrations="$(compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -At -c 'SELECT version FROM schema_migrations ORDER BY version')"
	restored_records="$(compose exec -T postgres psql -X -U ra_bootstrap -d "$recovery_database" -At -c "SELECT (SELECT count(*) FROM users WHERE username = '$username') || ':' || (SELECT count(*) FROM devices d JOIN users u ON u.id = d.user_id WHERE u.username = '$username' AND d.id = '$device_id' AND d.device_fingerprint = '$fingerprint')")"
	if [[ "$restored_migrations" != "$source_migrations" || "$restored_records" != '1:1' ]]; then
		printf 'FAIL restored database did not contain the expected migrations, account and device\n' >&2
		exit 1
	fi

	if ! while IFS= read -r line || [[ -n "$line" ]]; do
		if [[ "$line" == POSTGRES_DB=* ]]; then
			printf 'POSTGRES_DB=%s\n' "$recovery_database"
		elif [[ "$line" == MIGRATION_DATABASE_URL=* ]]; then
			printf 'MIGRATION_DATABASE_URL=postgres://ra_migrator:%s@postgres:5432/%s?sslmode=disable\n' "$migration_password" "$recovery_database"
		elif [[ "$line" == DATABASE_URL=* ]]; then
			printf 'DATABASE_URL=postgres://ra_app:%s@postgres:5432/%s?sslmode=disable\n' "$signaling_password" "$recovery_database"
		else
			printf '%s\n' "$line"
		fi
		done <"$environment_file" >"$replacement_path"; then
		printf 'FAIL could not prepare signaling for the restored database\n' >&2
		exit 1
	fi
	chmod 600 "$replacement_path"
	mv -- "$replacement_path" "$environment_file"
	compose run --rm --no-deps signaling-migrate >/dev/null
	compose up --detach --force-recreate --no-deps --wait --wait-timeout 120 signaling >/dev/null

	login_payload="$(jq -cn --arg username "$username" --arg password "$password" '{login:$username,password:$password}')"
	if ! login_response="$(compose exec -T signaling wget -qO- --timeout=10 --post-data="$login_payload" --header='Content-Type: application/json' http://127.0.0.1:8080/api/v1/auth/login)"; then
		printf 'FAIL signaling API login against the restored database failed\n' >&2
		exit 1
	fi
	if ! access_token="$(jq -er '.accessToken | select(type == "string" and length > 0)' <<<"$login_response")"; then
		printf 'FAIL signaling API login against the restored database returned no access token\n' >&2
		exit 1
	fi
	if ! devices_response="$(compose exec -T signaling wget -qO- --timeout=10 --header="Authorization: Bearer $access_token" 'http://127.0.0.1:8080/api/v1/devices')"; then
		printf 'FAIL signaling API device list against the restored database failed\n' >&2
		exit 1
	fi
	if ! jq -e --arg device_id "$device_id" --arg fingerprint "$fingerprint" '
		.devices | any(.[]; .id == $device_id and .deviceFingerprint == $fingerprint)
	' <<<"$devices_response" >/dev/null; then
		printf 'FAIL restored account could not retrieve its original device through the API\n' >&2
		exit 1
	fi

	printf 'PASS production PostgreSQL backup/restore wrappers preserve migrations and API data through the restricted migration role\n'
}

verify_database_recovery() {
	require_project_ownership
	compose stop postgres >/dev/null
	if compose exec -T signaling wget -qO- --tries=1 --timeout=4 http://127.0.0.1:8080/healthz >/dev/null 2>&1; then
		printf 'FAIL signaling readiness remained successful after PostgreSQL stopped\n' >&2
		exit 1
	fi

	local attempt signaling_id signaling_health
	for attempt in $(seq 1 20); do
		signaling_id="$(compose ps --quiet signaling)"
		signaling_health="$(docker inspect --format '{{.State.Health.Status}}' "$signaling_id")"
		if [[ "$signaling_health" == unhealthy ]]; then
			break
		fi
		if [[ "$attempt" -eq 20 ]]; then
			printf 'FAIL signaling container did not become unhealthy after database loss\n' >&2
			exit 1
		fi
		sleep 2
	done

	compose start postgres >/dev/null
	compose up --detach --wait --wait-timeout 120 postgres

	for attempt in $(seq 1 30); do
		if compose exec -T signaling wget -qO- --tries=1 --timeout=4 http://127.0.0.1:8080/healthz >/dev/null 2>&1; then
			break
		fi
		if [[ "$attempt" -eq 30 ]]; then
			printf 'FAIL signaling readiness did not recover after PostgreSQL restart\n' >&2
			exit 1
		fi
		sleep 2
	done

	for attempt in $(seq 1 10); do
		signaling_id="$(compose ps --quiet signaling)"
		signaling_health="$(docker inspect --format '{{.State.Health.Status}}' "$signaling_id")"
		if [[ "$signaling_health" == healthy ]]; then
			break
		fi
		if [[ "$attempt" -eq 10 ]]; then
			printf 'FAIL signaling container health did not recover after PostgreSQL restart\n' >&2
			exit 1
		fi
		sleep 2
	done

	printf 'PASS signaling health failure and recovery after PostgreSQL stop/restart\n'
}

cleanup() {
	local exit_code=0 resources_clear=true
	if [[ -z "${COMPOSE_TEST_OWNER:-}" || ! -f "$ownership_marker" || "$(cat "$ownership_marker")" != "$COMPOSE_TEST_OWNER" ]]; then
		printf 'SKIP isolated Compose cleanup because this run does not own the project\n'
		return 0
	fi

	if [[ -f "$environment_file" ]]; then
		compose down --volumes --remove-orphans --timeout 15 >/dev/null || exit_code=1
	fi

	if ! fail_if_resources_remain; then
		exit_code=1
		resources_clear=false
	fi

	local test_image="remoteassist-signaling:$project"
	if docker image inspect "$test_image" >/dev/null 2>&1; then
		if ! docker image rm "$test_image" >/dev/null; then
			printf 'FAIL could not remove isolated Compose test image %s\n' "$test_image" >&2
			exit_code=1
			resources_clear=false
		fi
	fi

	if [[ -e "$temporary_root" ]]; then
		local resolved_root
		resolved_root="$(cd "$temporary_root" && pwd -P)"
		if [[ "$resolved_root" != "$runner_temp/$project" ]]; then
			printf 'FAIL temporary cleanup path did not match the generated runner-temp directory\n' >&2
			exit_code=1
		elif [[ "$resources_clear" != true ]]; then
			printf 'FAIL preserving the isolated Compose environment because project resources remain or could not be checked\n' >&2
			exit_code=1
		else
			rm -rf -- "$resolved_root" || exit_code=1
		fi
	fi

	return "$exit_code"
}

case "${1:-}" in
setup) setup ;;
start) start_services ;;
verify-health) verify_service_health ;;
verify-signaling-health) verify_signaling_health ;;
verify-migrations) verify_migrations ;;
verify-runtime-database-permissions) verify_runtime_database_permissions ;;
verify-existing-volume-role-upgrade) verify_existing_volume_role_upgrade ;;
verify-api-persistence) verify_persistent_api_data ;;
verify-backup-restore) verify_backup_restore ;;
recovery) verify_database_recovery ;;
cleanup) cleanup ;;
*)
	printf 'Usage: %s {setup|start|verify-health|verify-signaling-health|verify-migrations|verify-runtime-database-permissions|verify-existing-volume-role-upgrade|verify-api-persistence|verify-backup-restore|recovery|cleanup}\n' "$0" >&2
	exit 2
	;;
esac
