module remoteassist/server

go 1.26.0

toolchain go1.26.11

// Preserve pq compatibility while applying the audited, bounded cancel hook.
replace github.com/lib/pq => ./third_party/libpq

require (
	github.com/gorilla/websocket v1.5.4-0.20240701034025-d67f41855da4
	github.com/lib/pq v1.10.9
	golang.org/x/crypto v0.59.0
)

require (
	golang.org/x/net v0.62.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
)
