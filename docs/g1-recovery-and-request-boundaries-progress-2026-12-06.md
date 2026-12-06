# G1 recovery and request-boundary hardening — 2026-12-06

## Scope and baseline

Continued G1 on `codex/g1-lan-self-hosting-continuation` from `b5d0e29e29e6a8843f99186fef8aeb9a1ccb7fc4`. A fresh fetch found the local and remote branch at that same commit; `main` remained at `25b13dfcc88081a384bc42bd61f5fa50d3a025fa`. The tracked worktree was clean before this work. G0 acceptance is unchanged. G1 still requires two physical Windows endpoints; G2 has not started.

Three parallel agents reviewed client authentication, server boundaries, and self-host operations. Changes received a separate cross-review, followed by integration checks. No stage acceptance, public deployment or Release publication is claimed.

## Task records

| Task | Finding and change | Files | Commit |
|---|---|---|---|
| `G1-AUTH-07` | Stored auth with `user.id` but a missing/non-string username passed validation, then crashed at `username.slice()`. Validate the actual `User`/`AuthResult` runtime fields before restoration. Preserve native authority, no legacy fallback, opaque tokens, and expired-but-refreshable credentials. | `src/authPersistence.ts`, `src/authPersistence.test.ts` | `783418cce7bc315cc6c8cda3a04cdc79b81b611e` |
| `G1-API-01` | One JSON decode accepted trailing documents, garbage and oversized suffixes before a state-changing handler ran. Require a second decode to return EOF on the same 64 KiB-limited reader. Preserve `400 invalid_json` and unknown-field rejection. | `server/internal/httpapi/server.go`, `server/internal/httpapi/json_body_test.go` | `1816fb5ca6a02e69da543ccb19c704401d65000a` |
| `G1-OPS-URL-01` | Go/libpq query options could override the URL authority, credentials or database while PowerShell maintenance used the visible URL components. System.Uri also normalized paths differently. Share strict query/path validation between deployment and maintenance before target selection or Docker operations. | `scripts/postgres-maintenance.ps1`, `scripts/verify-deploy-config.ps1`, `scripts/test-postgres-maintenance.ps1`, `scripts/test-deploy-config.ps1` | `6494aba6e6c79f2ca15ed2ab7320c429dd483e7d` |
| `G1-SEC-DB-01` | Database initialization errors could include a complete credential-bearing URL or option value in migration/signaling startup logs. Wrap configuration/connection errors at `identity.OpenPostgres` with fixed diagnostic messages and retain `Unwrap` for programmatic cause checks. | `server/internal/identity/postgres_store.go`, `server/internal/identity/postgres_open_test.go` | `2bd2cf2f979b1d2838c91346cf9e532a58697b49` |
| `G1-OPS-MIGRATE-01` | A failing Go migration command still produced successful PowerShell invocation/process status. Capture the native exit code immediately and throw on failure, preserving directory cleanup. Resolve Go from PATH first, with the existing Windows installation as fallback. Add offline failure tests and deterministic CI dependency preparation. | `scripts/migrate-db.ps1`, `scripts/test-migrate-db.ps1`, `.github/workflows/ci.yml` | `1aa01ff9407cf8bcb653417e22413ea71e16e616` |

## Regression evidence

- **PASS — saved-auth regression.** Before the fix, an incomplete saved user was classified valid and its username rendering threw. The focused suite now passes 17/17 and the complete frontend suite passes 203/203. Required fields, missing/null/non-string usernames, both storage sources, malformed expiry, valid opaque tokens, expired dates and explicit `remember: false` are covered.
- **PASS — complete JSON body.** Before the fix, five invalid suffix cases returned HTTP 200 from the real disconnect route. The eight-case regression now accepts one object and ordinary trailing whitespace, rejects extra documents/garbage/oversized suffixes/unknown fields, and verifies rejected requests preserve the session state and capability.
- **PASS — PostgreSQL target agreement.** Both maintenance and deployment fixtures failed before the fix because an overriding `dbname` query was accepted. Both complete fixtures pass after the fix. They cover runtime and migration URLs, decoded routing/credential keys, duplicate decoded options, malformed fields, normalized dot segments and multiple leading slashes. Mocked backup/restore assertions confirm rejection before Docker, including the signaling quiescence probe.
- **PASS — database error privacy.** Before the fix, malformed URLs, invalid driver configuration and invalid timeout settings exposed a synthetic sentinel in returned/formatted/logged errors. Regressions now verify safe `Error()`, `%v`, `%+v`, standard logger and JSON slog output, plus preserved `errors.As(*url.Error)` and canceled/deadline `errors.Is` behavior. A real migration-wrapper invocation with an entirely synthetic malformed credential URL also failed without echoing its password or URL. These cases fail before opening a database socket.
- **PASS — migration failure status.** The fixture failed before the fix because normal script invocation did not throw. It now verifies `&` invocation, dot sourcing, nonzero `pwsh -File` exit, restored caller directory, and restoration of modified environment/exit status. Go proxy, checksum service and toolchain downloads are disabled during the fixture. No database is used.

## Production-preview UI check

**PASS — five Playwright Chrome scenarios against the production Vite build.** Mocked Tauri detection/IPC returned a missing username, null username, numeric username or invalid expiry from native storage, or a missing username from legacy storage when native storage returned null. Each scenario showed the appropriate recovery message and guest UI, kept explicit login enabled, removed the legacy copy, produced no page error, and made no service request. Native-invalid cases included an otherwise valid synthetic legacy payload and did not restore it.

The check used a temporary loopback preview on port 4178; that process was stopped afterward. The script is in ignored `.local/saved-auth-shape-ui-smoke.mjs`. It accessed no real Credential Manager entry, native IPC, installed Tauri client, peer PC, screen capture or remote input.

## Validation commands and environment

Local environment: Windows, Node 24.14.1, PowerShell 7.7.0. The installed Go binary reports 1.26.4 outside module toolchain selection; ordinary server-module commands report Go 1.26.11 with automatic toolchain selection. The offline migration fixture uses the PATH-selected compatible local toolchain. Hosted CI selects Go 1.26.11 explicitly.

| Command/check | Result | Scope |
|---|---|---|
| `node --test src/authPersistence.test.ts` | PASS, 17 tests | Saved-auth and persistence helpers |
| `npm test` | PASS, 203 tests | Complete frontend suite |
| `npm run build` | PASS | TypeScript and production Vite bundle |
| `node .local/saved-auth-shape-ui-smoke.mjs` | PASS, 5 scenarios | Production frontend with mocked Tauri only |
| `go test ./...` in `server` | PASS | All Go server packages after both server changes |
| `go vet ./...` in `server` | PASS | Go server static checks |
| `pwsh -NoProfile -File scripts/test-postgres-maintenance.ps1` | PASS | Mock Docker, no database/containers |
| `pwsh -NoProfile -File scripts/test-deploy-config.ps1` | PASS | Synthetic configuration and Compose rendering |
| `pwsh -NoLogo -NoProfile -NonInteractive -File scripts/test-migrate-db.ps1` | PASS | Offline, no database; rerun after Go resolver integration |
| PowerShell parser on all six changed scripts | PASS | Syntax only |
| `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.7 .github/workflows/ci.yml` | PASS | Workflow validation |
| `git diff --check` | PASS | Whitespace/error-marker check |

Local Go tests did not run the race detector (`CGO_ENABLED=0`). The hosted server job is responsible for race verification. Rust/native code and dependencies were not changed in this batch.

GitHub Actions run `47618442501` completed successfully for containing commit `b72533ce2f9364f3a75b12483917eb613b81c2c5` in 6m54s. All eight jobs succeeded: frontend, server, component-inventory, rust-audit, desktop-windows, windows-installer, compose and deployment-validation. The server workflow includes `go test -race ./...`; the isolated Compose job and unsigned installer generation also passed. Anonymous job pages expose conclusions but not individual step logs, so no per-step log text is quoted. The workflow downloads server modules before running the deliberately offline migration regression, supporting a cold setup-go dependency cache.

## Database URL policy and parser evidence

Compose runtime/migration URLs may use exactly these unique, case-sensitive query names: `sslmode`, `sslcert`, `sslkey`, `sslrootcert`, `sslinline`, `sslsni`, `connect_timeout`, `application_name`, and `fallback_application_name`. Encoded names are decoded before duplicate and allowlist checks. Routing, credentials and database selection belong only in the validated URL authority/path. Unknown options, duplicate names, malformed escapes, empty query fields, bare keys, raw semicolons, fragments, normalization-changing dot paths and multiple leading slashes are rejected.

This is a Compose verifier/maintenance policy; it does not change general Go driver DSN support. TLS option values still receive normal driver validation at startup, and positive fixture acceptance does not validate certificate files or establish a TLS connection. Operators using other session options, such as `statement_timeout`, must remove them from these URLs or request an explicitly reviewed extension.

The review used the pinned `github.com/lib/pq@v1.10.9` source: `url.go:52–66` adds authority/path values, `url.go:69–74` adds decoded query settings and sorts pairs, `connector.go:66–72` converts URLs before option parsing, and `conn.go:554` assigns each setting. Appropriately ordered duplicate routing settings can therefore replace authority/path-derived values. `hostaddr`, `service` and `servicefile` are unsupported options in this pinned Go driver, not additional demonstrated routing selectors.

## Remaining work and limits

- **NOT VERIFIED:** real Credential Manager failures, packaged Tauri/WebView presentation, second-Windows installation/CA trust/HTTPS/WSS, two-PC media/input and disconnect/recovery.
- **NOT VERIFIED in this batch:** containers, live migrations/backup/restore, production operator data, public P2P, TURN peer forwarding or public deployment. Earlier dated evidence remains separate.
- The startup error wrapper protects normal error formatting/logging. Original causes remain available for programmatic `errors.Is/As`; callers must not log or serialize unwrapped connection details.
- Separate unmodified reliability observation: WebSocket liveness revalidation currently uses database calls with `context.Background()`. A bounded context and failure-injection test should be evaluated before long-duration service-loss acceptance.
- Subsequent source commit `4868051` addresses that observation with a cooperative shared deadline and gated-store tests. See the separate [follow-up report](g1-session-revalidation-deadline-progress-2026-12-06.md); it does not establish a hard database-network or physical cleanup bound.
- G1 remains in progress. No G2 implementation or performance claim was added, and no GitHub Release was published.
