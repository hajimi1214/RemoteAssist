#!/usr/bin/env bash

set +x
set -Eeuo pipefail
umask 077

fail() {
	printf 'FAIL %s\n' "$1" >&2
	exit 1
}

for command in docker go openssl mktemp grep; do
	command -v "$command" >/dev/null 2>&1 || fail "PostgreSQL revalidation fixture requires $command"
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
temporary_parent="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
owner_token="$(openssl rand -hex 32)"
suffix="$(openssl rand -hex 12)"
temporary_root="$(mktemp -d "$temporary_parent/remoteassist-pg-revalidation.XXXXXXXX")"
container_name="ra-revalidation-$suffix"
owner_label='org.remoteassist.postgres-revalidation-owner'
container_may_exist=false
printf '%s\n' "$owner_token" >"$temporary_root/owner"

cleanup() {
	local status=$? cleanup_failed=false inspection observed_id observed_owner remaining
	trap - EXIT INT TERM
	if [[ "$container_may_exist" == true ]]; then
		if inspection="$(docker container inspect --format "{{.Id}}|{{index .Config.Labels \"$owner_label\"}}" "$container_name" 2>"$temporary_root/docker.output")"; then
			IFS='|' read -r observed_id observed_owner <<<"$inspection"
			if [[ ! "$observed_id" =~ ^[a-f0-9]{64}$ || "$observed_owner" != "$owner_token" ]]; then
				printf 'FAIL PostgreSQL fixture container ownership does not match; cleanup refused\n' >&2
				cleanup_failed=true
			elif ! docker container rm --force "$observed_id" >"$temporary_root/docker.output" 2>&1; then
				printf 'FAIL could not remove the owned PostgreSQL fixture container\n' >&2
				cleanup_failed=true
			elif ! remaining="$(docker container ls --all --quiet --no-trunc --filter "id=$observed_id" 2>"$temporary_root/docker.output")" || [[ -n "$remaining" ]]; then
				printf 'FAIL could not verify PostgreSQL fixture container cleanup\n' >&2
				cleanup_failed=true
			fi
		elif ! remaining="$(docker container ls --all --quiet --no-trunc --filter "name=^/$container_name\$" 2>"$temporary_root/docker.output")" || [[ -n "$remaining" ]]; then
			printf 'FAIL could not inspect the PostgreSQL fixture container for safe cleanup\n' >&2
			cleanup_failed=true
		fi
	fi

	# Delete only known files in this invocation's private mktemp directory.
	if [[ "$cleanup_failed" == false && ! -L "$temporary_root" && "$temporary_root" == "$temporary_parent"/remoteassist-pg-revalidation.* && "$(cat "$temporary_root/owner")" == "$owner_token" ]]; then
		if ! rm -f -- "$temporary_root/httpapi.test" "$temporary_root/environment" "$temporary_root/docker.output" "$temporary_root/test.output" "$temporary_root/owner" || ! rmdir -- "$temporary_root"; then
			printf 'FAIL could not remove PostgreSQL fixture temporary files\n' >&2
			cleanup_failed=true
		fi
	else
		cleanup_failed=true
	fi
	if [[ "$cleanup_failed" == true ]]; then
		printf 'FAIL PostgreSQL fixture cleanup incomplete; private recovery directory: %s\n' "$temporary_root" >&2
		[[ "$status" -ne 0 ]] || status=1
	fi
	exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[[ "$owner_token" =~ ^[a-f0-9]{64}$ && "$suffix" =~ ^[a-f0-9]{24}$ ]] || fail 'could not generate fixture ownership values'
docker info >"$temporary_root/docker.output" 2>&1 || fail 'Docker is unavailable; start it manually before running this fixture'

printf 'Building isolated PostgreSQL revalidation test binary\n'
(
	cd "$repo_root/server"
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go test -c -trimpath -o "$temporary_root/httpapi.test" ./internal/httpapi
)
chmod 755 "$temporary_root/httpapi.test"

postgres_password="$(openssl rand -hex 32)"
[[ "$postgres_password" =~ ^[a-f0-9]{64}$ ]] || fail 'could not generate fixture credentials'
cat >"$temporary_root/environment" <<EOF
POSTGRES_USER=ra_test_$suffix
POSTGRES_PASSWORD=$postgres_password
POSTGRES_DB=ra_revalidation_$suffix
PGDATA=/var/lib/postgresql/data
REMOTEASSIST_POSTGRES_REVALIDATION_TEST=1
EOF
unset postgres_password

# Keep this digest aligned with the production PostgreSQL image in deploy/docker-compose.yml.
postgres_image='postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d'
container_may_exist=true
docker container create \
	--name "$container_name" \
	--label "$owner_label=$owner_token" \
	--platform linux/amd64 \
	--network none \
	--tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=256m \
	--mount "type=bind,src=$temporary_root/httpapi.test,dst=/remoteassist-httpapi.test,readonly" \
	--env-file "$temporary_root/environment" \
	"$postgres_image" postgres -c listen_addresses=127.0.0.1 \
	>"$temporary_root/docker.output" 2>&1 || fail 'could not create the isolated PostgreSQL fixture container'
docker container start "$container_name" >"$temporary_root/docker.output" 2>&1 || fail 'could not start the isolated PostgreSQL fixture container'

ready=false
for ((attempt = 0; attempt < 120; attempt++)); do
	if docker container exec --user postgres "$container_name" sh -c 'exec pg_isready -q -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >"$temporary_root/docker.output" 2>&1; then
		ready=true
		break
	fi
	sleep 0.5
done
[[ "$ready" == true ]] || fail 'isolated PostgreSQL did not become ready; native logs are withheld to protect credentials'

test_name='TestPostgresDirectWebSocketRevalidationDeadline'
if ! selected_test="$(docker container exec --user postgres "$container_name" /remoteassist-httpapi.test -test.list "^$test_name\$" 2>"$temporary_root/docker.output")" || [[ "$selected_test" != "$test_name" ]]; then
	fail 'compiled PostgreSQL revalidation test is missing or could not be listed'
fi

# Panic text, SQL errors and arbitrary native output can contain credentials.
# Emit only fixed markers/counters and strictly shaped test headers, at most 32 lines.
print_test_diagnostics() {
	local line marker count=0
	while IFS= read -r line; do
		[[ "$count" -lt 32 ]] || break
		if [[ "$line" =~ ^[[:space:]]*(postgres_revalidation_integration_test|postgres_blackhole_integration_test|postgres_driver_compatibility_integration_test)[.]go:[0-9]+:\ (postgres-revalidation-phase=[a-z-]+)$ ]]; then
			marker="${BASH_REMATCH[2]}"
			case "$marker" in
			postgres-revalidation-phase=database-ready | postgres-revalidation-phase=driver-compatibility-ready | \
			postgres-revalidation-phase=users-role-ready | postgres-revalidation-phase=devices-role-ready | \
			postgres-revalidation-phase=users-peers-ready | postgres-revalidation-phase=devices-peers-ready | \
			postgres-revalidation-phase=users-lock-held | postgres-revalidation-phase=devices-lock-held | \
			postgres-revalidation-phase=users-queries-blocked | postgres-revalidation-phase=devices-queries-blocked | \
			postgres-revalidation-phase=users-writers-closed | postgres-revalidation-phase=devices-writers-closed | \
			postgres-revalidation-phase=users-queries-cancelled | postgres-revalidation-phase=devices-queries-cancelled | \
			postgres-revalidation-phase=users-recovered | postgres-revalidation-phase=devices-recovered | \
			postgres-revalidation-phase=blackhole-role-ready | postgres-revalidation-phase=blackhole-peers-ready | \
			postgres-revalidation-phase=blackhole-enabled | postgres-revalidation-phase=blackhole-two-existing-pairs-affected | \
			postgres-revalidation-phase=blackhole-writers-closed | postgres-revalidation-phase=blackhole-runtime-released | \
			postgres-revalidation-phase=blackhole-recovered)
				printf '%s\n' "$marker"
				count=$((count + 1))
				;;
			esac
		elif [[ "$line" =~ ^[[:space:]]*postgres_blackhole_integration_test[.]go:[0-9]+:\ (postgres-revalidation-blackhole-verdict=writersClosed:[0-2],affectedPairs:[0-2],runtimeInUse:[0-9]+,faultEnabled:(true|false),forwardedAfterFault:[0-9]+,proxyClosesBeforeVerdict:[0-9]+,newConnectionsBlocked:[0-9]+,cancelRequestsBlocked:[0-9]+,reason:[0-9])$ ]]; then
			marker="${BASH_REMATCH[1]}"
			printf '%s\n' "$marker"
			count=$((count + 1))
			if [[ "${GITHUB_ACTIONS:-}" == true && "$count" -lt 32 ]]; then
				if [[ "$marker" == *,reason:0 ]]; then
					printf '::notice title=PostgreSQL blackhole verdict::%s\n' "$marker"
				else
					printf '::error title=PostgreSQL blackhole verdict::%s\n' "$marker"
				fi
				count=$((count + 1))
			fi
		elif [[ "$line" =~ ^[[:space:]]*---\ (PASS|FAIL|SKIP):\ TestPostgresDirectWebSocketRevalidationDeadline(/(driver-compatibility|users|devices|blackhole))?\ \([0-9.]+s\)$ ]]; then
			printf '%s\n' "$line"
			count=$((count + 1))
		fi
	done <"$temporary_root/test.output"
}

test_status=0
docker container exec --user postgres "$container_name" /remoteassist-httpapi.test \
	-test.run "^$test_name\$" -test.count=1 -test.timeout=90s -test.v \
	>"$temporary_root/test.output" 2>&1 || test_status=$?
print_test_diagnostics
if [[ "$test_status" -ne 0 ]]; then
	printf 'FAIL isolated PostgreSQL revalidation test exited with status %s; native output is withheld to protect credentials\n' "$test_status" >&2
	exit "$test_status"
fi
if ! grep -Eq "^--- PASS: $test_name \\([0-9.]+s\\)\$" "$temporary_root/test.output" || grep -Fq -- '--- SKIP:' "$temporary_root/test.output" ||
	! grep -Fq 'postgres-revalidation-phase=users-recovered' "$temporary_root/test.output" ||
	! grep -Fq 'postgres-revalidation-phase=devices-recovered' "$temporary_root/test.output" ||
	! grep -Eq "^[[:space:]]*--- PASS: $test_name/driver-compatibility \\([0-9.]+s\\)\$" "$temporary_root/test.output" ||
	! grep -Eq "^[[:space:]]*--- PASS: $test_name/blackhole \\([0-9.]+s\\)\$" "$temporary_root/test.output"; then
	fail 'isolated PostgreSQL revalidation test did not complete without skips'
fi
if ! grep -Eq '^[[:space:]]*postgres_driver_compatibility_integration_test[.]go:[0-9]+: postgres-revalidation-phase=driver-compatibility-ready$' "$temporary_root/test.output"; then
	fail 'isolated PostgreSQL revalidation test is missing fixed phase driver-compatibility-ready'
fi
for phase in blackhole-role-ready blackhole-peers-ready blackhole-enabled \
	blackhole-two-existing-pairs-affected blackhole-writers-closed blackhole-runtime-released blackhole-recovered; do
	if ! grep -Eq "^[[:space:]]*postgres_blackhole_integration_test[.]go:[0-9]+: postgres-revalidation-phase=$phase\$" "$temporary_root/test.output"; then
		fail "isolated PostgreSQL revalidation test is missing fixed phase $phase"
	fi
done
printf 'PASS isolated PostgreSQL revalidation test executed without skips\n'
