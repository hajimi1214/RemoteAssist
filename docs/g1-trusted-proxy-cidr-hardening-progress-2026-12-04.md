# G1 trusted proxy CIDR hardening — 2026-12-04

## Task record

`G1-SEC-TRUST-01` rejects public and overbroad `TRUSTED_PROXY_CIDRS` entries in both deployment verification and signaling startup.

## Finding

The deployment verifier accepted any syntactically valid CIDR with a nonzero prefix. That allowed public ranges such as `8.8.8.0/24` or broad ranges such as `0.0.0.0/1` to be configured as trusted proxies. The signaling server consults `X-Forwarded-For` when the socket peer is trusted, and it uses the derived client IP for login and API rate limits. An unsafe proxy range could therefore let an untrusted network peer influence the client IP used by those limiters.

The default Compose range is `172.16.0.0/12`, which is private. This change hardens configuration validation against operator misconfiguration.

## Change

The deployment verifier and Go `Config.Validate` now require every trusted proxy CIDR to be wholly contained in an RFC1918 IPv4 range or IPv6 unique-local range `fc00::/7`. A private entry mixed with a public entry rejects the entire configuration. The deployment and authentication documentation now state the same restriction.

## Verification

- `pwsh -NoLogo -NoProfile -File scripts/test-deploy-config.ps1` passed. It accepts RFC1918/ULA ranges and rejects broad IPv4/IPv6 prefixes (`0.0.0.0/1`, `::/1`), public IPv4, ranges spanning public space, global IPv6, IPv6 link-local, and mixed private/public entries.
- `go test ./...` passed across all server packages, including direct startup validation of public proxy ranges.
- `go vet ./...` passed.
- `go run ./cmd/signaling` with `TRUSTED_PROXY_CIDRS=8.8.8.0/24` exited 1 during configuration validation before initializing identity storage or starting a listener.
- `git diff --check` passed.
- No Docker resources, production secrets, `.100`, or `.101` were accessed.

GitHub Actions run `47334924707` for commit `153dd30` completed successfully with all 8 jobs, including server tests, Windows deployment validation, installer packaging and isolated Compose. The additional `::/1` broad-IPv6 regression test passed locally, and run `47339550834` for commit `f00a0b6` passed all 8 jobs. Public deployment remains unverified.

## Commit

Source and core fixtures are recorded in commit `518dd1ced2db816e60268ae5c4c887edbe242cbd`; an additional broad IPv6 regression case is in commit `36036a99c4f1ab3eb62ee87022848096cfc9dc91`.
