# Local lib/pq cancellation patch

This directory records the source used by the local replacement in `server/go.mod`. It is not a claim that unmodified upstream pq implements the local hook or that PostgreSQL acceptance has passed.

## Source and licenses

- Module: `github.com/lib/pq v1.10.9`.
- Upstream tag: `refs/tags/v1.10.9`; commit: `2a217b94f5ccd3de31aec4152a541b9ff64bed05`.
- Official module ZIP: `https://proxy.golang.org/github.com/lib/pq/@v/v1.10.9.zip`.
- ZIP SHA-256: `6791a7af67f846a86335350012c4efadd0850096ebf22350b7b20e01e216e6f2`.
- Go module checksum: `h1:YXG7RB+JIjhP29X+OtkiDnYaXQwpS4JEWq7dtCCRUEw=`.
- Upstream go.mod checksum: `h1:AlVN5x4E4T544tWzH6hKfbfQvm3HdbOxrmggDNAPY9o=`.

The import was fetched from the official Go proxy in an isolated module cache with `GOSUMDB=sum.golang.org`, and both Go checksums matched the previously committed `server/go.sum`. The origin identity comes from the proxy's version info. The import includes all 66 regular files from that module ZIP, including upstream tests, examples, certificates and license. Imported upstream test workflows are source records under `server/third_party/`; they are not repository-level GitHub Actions.

The committed private-key-shaped material consists only of three public upstream test-fixture sources, not RemoteAssist credentials. The strict source allowlist is:

- `server/third_party/libpq/certs/postgresql.key`: standalone test fixture; raw-file SHA-256 `cf32adbf8ef95128ecdfa5c2cc571f55f8fcd63f90ce881e74cd26bd0bc22e1b`.
- `server/third_party/libpq/certs/server.key`: standalone test fixture; raw-file SHA-256 `a7f95cfa7312775cba9c9603747ea2f20304c9104556abca6cfb9d3edc97cb8f`.
- `server/third_party/libpq/.github/workflows/test.yml`: embedded PEM test fixture; raw-file SHA-256 `849c48ec837761f59c44c326c0ccc64c61198d93ee80004690ef067e1a17acd6`; PEM-block SHA-256 `db5fd129a599376da8cce6b899bf4db7dd94f2b0fac95e365407344efbfb04f7`. The PEM-block hash covers the raw bytes from the BEGIN marker through the END marker, inclusive, preserving embedded indentation and line endings. This nested workflow is an upstream source record, not active repository-level CI.

Each exception requires the exact path and authenticated upstream raw-file hash recorded in `upstream.json`; the embedded fixture additionally requires the exact PEM-block hash above. All three sources remain byte-identical to the official module ZIP authenticated by Go module checksum `h1:YXG7RB+JIjhP29X+OtkiDnYaXQwpS4JEWq7dtCCRUEw=`. These narrowly scoped public-fixture exceptions do not permit project private keys, changed fixtures or keys at any other path. No fixture may be used by a running RemoteAssist service or trusted as a project CA. The snapshot verifier rejects extra files and altered fixtures through the complete upstream inventory.

`../libpq/LICENSE.md` is the unmodified upstream MIT notice. The two local Go additions retain the project's Apache-2.0 license, indicated by SPDX headers. The combined component inventory uses `MIT AND Apache-2.0`. Neither upstream source nor its copyright is relabeled as original RemoteAssist code.

`Apache-2.0.txt` preserves the full root project license with LF line endings. The server image includes both that license for local additions and the original pq MIT notice under `/usr/share/licenses/remoteassist/`.

`upstream.json` records the module identity and SHA-256 of every original file. The verifier authenticates that inventory against Go's module `h1` checksum, then compares every unchanged file with its original hash. `upstream-go.mod` is the exact original module declaration used to reconstruct the patch. `patch.json` records the reviewed local file hashes and SHA-256 of `bounded-cancel.patch`, a deterministic, full-file unified diff. No module-cache path or operator configuration belongs in these files.

## Declared patch and contract

Patch ID: `remoteassist-bounded-cancel-1`. The only changed upstream file is `go.mod`, raising its minimum version from Go 1.13 to Go 1.21. The additions are `cancellation_context.go` and `cancellation_context_test.go`. No upstream cancellation packet, TLS, parser, authentication or SQL implementation is rewritten.

The local `CancelContext(context.Context) error` hook requires a live finite context deadline and a context-aware dialer. It reuses pq's original cancellation routine through a fresh temporary connection holding only cloned cancellation options and backend identity. A fork-owned auxiliary socket enforces an absolute deadline cap through dial, TLS, write and EOF drain. Early cancellation binds to the original hook context and is stopped/joined before return. Legacy-only dialers are rejected for this hook; normal upstream dialing behavior is unchanged. Custom dialers and connections must honor their context, Close and deadline contracts.

The identity adapter owns one cancellation attempt, poison/no-reuse and terminal closure of the original primary socket. The hook by itself neither closes the primary nor proves a write/COMMIT was not applied. A CancelRequest can arrive before previously admitted SQL becomes active. Real users/devices lock-wait disappearance, the unchanged eight-second blackhole deadline and recovery remain separately mandatory PostgreSQL gates.

## Reproduce and verify

1. From the repository root, run `node scripts/verify-libpq-provenance.mjs`. Success reports the module, patch ID, file count and patch SHA-256. This check is offline, rejects extra/missing/symlinked module files, and does not read a module cache.
2. Run `node scripts/test-libpq-cancellation.mjs`. Success reports selected `TestCancelContext` top-level/leaf counts, all matching tests/subtests passing, no skips, and `-race`. The runner pins its child `GOTOOLCHAIN=go1.26.11`, matching the parent server/CI toolchain. Go race tests require a supported C compiler; configure its PATH/CC only for that command if needed. The nested module is not covered by the parent's `go test ./...`. The runner intentionally excludes upstream database-dependent tests.
3. Run `npm run licenses:check`. Success reports a current component inventory; unknown Go replacements fail closed. Then run the ordinary parent-module Go checks and the isolated real-PostgreSQL runner at the exact reviewed commit.
4. Build using `docker build -f server/Dockerfile server` in an explicitly authorized build environment. The Dockerfile copies the local module before `go mod download`; signaling and migration share this build context. Verify the image's normal deployment health check at `/healthz` through the existing isolated deployment procedure. No image or runtime deployment is verified merely by this source check.

Scoped `.gitattributes` keeps pristine imported bytes unchanged under Windows `core.autocrlf`; changed/new text files use LF. Check the verifier again in a fresh checkout before accepting a source update. `go mod verify` checks downloaded module-cache dependencies, not this local replacement; it remains useful but cannot replace the provenance check.

## Update and removal

1. Review the upstream release, module checksums, immutable commit, license and cancellation compatibility before selecting an update. Download into a separate private temporary module cache with the official proxy and checksum database. Verify both sums against deliberately reviewed values.
2. Compare the complete ZIP inventory. Do not overwrite active local edits. Reapply only the declared patch to the new source and update the immutable identity constants and `upstream.json` together with `upstream-go.mod`. Review any change to the allowlist or upstream file count explicitly. When applying the recorded unified diff to a pristine module directory, use `git -c core.autocrlf=false apply <path-to-bounded-cancel.patch>` so global Windows newline conversion cannot alter the reconstructed bytes; the source verifier remains authoritative.
3. Once production and test source are frozen and reviewed, run `node scripts/verify-libpq-provenance.mjs --update-patch`. This updates only `patch.json` and `bounded-cancel.patch`; it refuses undeclared upstream changes. Review that exact diff and its hashes, regenerate the component inventory, and run all checks above. The command does not approve a patch or fetch source.
4. To remove the patch, first replace the identity adapter's structural hook with a separately reviewed driver cancellation strategy. Remove the local replacement, snapshot, provenance, checker/runner and CI wiring together; restore a normal reviewed upstream module selection and regenerate notices/inventory. Keep the original lock-wait, blackhole and no-retry gates. Reverting an accepted commit is the rollback path; do not mix old adapter code with an incompatible dependency.

No GitHub Release or production deployment is performed by these commands. Keep G1 acceptance status tied to exact-source test evidence.
