FROM golang:1.26.12-alpine@sha256:426fae1bef2c468880e78a07e6d4ebf66488d516850a135b8fa2e8abdf45f3dd AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY third_party/libpq/ ./third_party/libpq/
RUN go mod download
COPY . .
ARG REMOTEASSIST_VERSION=local
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w -X remoteassist/server/internal/httpapi.buildVersion=${REMOTEASSIST_VERSION}" -o /out/signaling ./cmd/signaling \
    && CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/signaling-migrate ./cmd/migrate \
    && CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/provision-admin ./cmd/provision-admin

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache ca-certificates wget
COPY --from=build /out/signaling /signaling
COPY --from=build /out/signaling-migrate /signaling-migrate
COPY --from=build /out/provision-admin /provision-admin
COPY --from=build /src/third_party/libpq/LICENSE.md /usr/share/licenses/remoteassist/libpq-LICENSE.md
COPY --from=build /src/third_party/libpq-provenance/Apache-2.0.txt /usr/share/licenses/remoteassist/local-pq-patch-Apache-2.0.txt
EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/signaling"]
