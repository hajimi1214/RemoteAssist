# Go 1.26.12 Runtime Pin — Local Validation — 2026-12-16

Status: **LOCAL NON-RACE SERVER TESTS PASS.** This supports the shared Go 1.26.12 pin candidate; it does not verify a fresh Actions run or a container deployment.

## Shared candidate and security context

The current shared working tree changes `server/go.mod`, the CI workflow, the lib/pq cancellation test runner, and `server/Dockerfile` from Go 1.26.11 to 1.26.12. These changes were not staged or committed by this validation.

- The [official Go release history](https://go.dev/doc/devel/release#go1.26.12) lists Go 1.26.12 as released on 2026-12-08. It includes security fixes in `mime`, `mime/multipart`, and `net/http`. The release policy supports a major Go version until two newer major releases; Go 1.26 remains supported while Go 1.27 is current.
- The [Go vulnerability database entry GO-2026-7052](https://pkg.go.dev/vuln/GO-2026-7052) says versions before 1.26.12 are affected in the standard library. It describes excessive resource use when a malicious backend returns many HTTP trailers through `ReverseProxy`.
- The [Docker Official Image metadata for `golang:1.26.12-alpine`](https://hub.docker.com/v2/repositories/library/golang/tags/1.26.12-alpine) reports active tag metadata and multi-platform index digest `sha256:426fae1bef2c468880e78a07e6d4ebf66488d516850a135b8fa2e8abdf45f3dd`, matching the current shared `server/Dockerfile` pin.

The 1.26.11-to-1.26.12 patch update stays within the supported 1.26 line and addresses the documented standard-library advisory. This audit does not recommend a major-version move to 1.27 as part of the patch update.

## Local environment and command

- Default local toolchain: `go1.26.4 windows/amd64`, with `CGO_ENABLED=0` and `GOTOOLCHAIN=auto`.
- Docker CLI: 29.4.3; the Docker Desktop Linux engine endpoint `npipe:////./pipe/dockerDesktopLinuxEngine` is unavailable.
- Validation selected the pinned toolchain without changing the system installation and prevented module-file edits:

```powershell
$env:GOTOOLCHAIN='go1.26.12'
$env:GOFLAGS='-mod=readonly'
go version
go test ./...
```

`go version` reported `go1.26.12 windows/amd64`. `go test ./...` exited successfully for `server/internal/config`, `server/internal/database`, `server/internal/httpapi`, `server/internal/identity`, and `server/internal/session`; command packages reported no test files. The `-mod=readonly` flag instructs Go not to update module files.

## Remaining verification

- `go test -race ./...` — **NOT VERIFIED**; the local environment has `CGO_ENABLED=0`.
- Docker image pull/build and the existing-PostgreSQL-volume Compose upgrade — **NOT VERIFIED**; the Docker engine is unavailable.
- A fresh GitHub Actions result for the dirty Go 1.26.12 candidate — **NOT VERIFIED**.
- Real self-hosted deployment, TLS/WSS, second-Windows acceptance, packaged WebView behavior, and live remote sessions — **NOT VERIFIED**.

G1 remains **IN PROGRESS**. This runtime test does not establish production deployment readiness or complete any physical-device gate.
