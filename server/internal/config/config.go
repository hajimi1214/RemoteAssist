package config

import (
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Addr               string
	PublicBaseURL      string
	TLSCertFile        string
	TLSKeyFile         string
	CodeTTL            time.Duration
	ActiveSessionTTL   time.Duration
	MaxMessageBytes    int64
	RateLimitPerMinute int
	LoginFailLimit     int
	LogLevel           slog.Level
	DatabaseURL        string
	JWTSecret          string
	RefreshTokenSecret string
	AccessTokenTTL     time.Duration
	RefreshTokenTTL    time.Duration
	DeviceOfflineAfter time.Duration
	ICEServers         []ICEServer
	TURNURLs           []string
	TURNSecret         string
	TURNCredentialTTL  time.Duration
	TrustedProxyCIDRs  []*net.IPNet
	AppOrigins         []string
}

type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

func FromEnv() Config {
	databaseURL := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	allowEphemeralSecrets := databaseURL == ""
	return Config{
		Addr:               env("SIGNALING_ADDR", ":8080"),
		PublicBaseURL:      env("PUBLIC_BASE_URL", "http://localhost:8080"),
		TLSCertFile:        strings.TrimSpace(os.Getenv("TLS_CERT_FILE")),
		TLSKeyFile:         strings.TrimSpace(os.Getenv("TLS_KEY_FILE")),
		CodeTTL:            durationEnv("SESSION_CODE_TTL", 5*time.Minute),
		ActiveSessionTTL:   boundedDurationEnv("SESSION_ACTIVE_TTL", 8*time.Hour, time.Minute, 8*time.Hour),
		MaxMessageBytes:    int64(boundedIntEnv("WS_MAX_MESSAGE_BYTES", 65536, 1024, 262144)),
		RateLimitPerMinute: boundedIntEnv("RATE_LIMIT_PER_MINUTE", 120, 1, 10000),
		LoginFailLimit:     boundedIntEnv("LOGIN_FAIL_LIMIT_PER_MINUTE", 10, 1, 100),
		LogLevel:           levelEnv("LOG_LEVEL", slog.LevelInfo),
		DatabaseURL:        databaseURL,
		JWTSecret:          secretEnv("JWT_SECRET", allowEphemeralSecrets),
		RefreshTokenSecret: secretEnv("REFRESH_TOKEN_SECRET", allowEphemeralSecrets),
		AccessTokenTTL:     durationEnv("ACCESS_TOKEN_TTL", 15*time.Minute),
		RefreshTokenTTL:    durationEnv("REFRESH_TOKEN_TTL", 30*24*time.Hour),
		DeviceOfflineAfter: durationEnv("DEVICE_OFFLINE_AFTER", 2*time.Minute),
		ICEServers:         stunServersEnv(),
		TURNURLs:           turnURLsEnv(),
		TURNSecret:         strings.TrimSpace(os.Getenv("TURN_SECRET")),
		TURNCredentialTTL:  boundedDurationEnv("TURN_CREDENTIAL_TTL", 10*time.Minute, time.Minute, 24*time.Hour),
		TrustedProxyCIDRs:  cidrsEnv("TRUSTED_PROXY_CIDRS"),
		AppOrigins:         appOriginsEnv(),
	}
}

func (c Config) Validate() error {
	for _, cidr := range c.TrustedProxyCIDRs {
		if !trustedProxyCIDRIsPrivate(cidr) {
			return errors.New("TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks")
		}
	}
	if c.JWTSecret != "" && c.RefreshTokenSecret != "" && c.JWTSecret == c.RefreshTokenSecret {
		return errors.New("JWT_SECRET and REFRESH_TOKEN_SECRET must be different")
	}
	if len(c.TURNURLs) == 0 {
		return nil
	}
	if len(c.TURNSecret) < 32 {
		return errors.New("TURN_SECRET must contain at least 32 characters when TURN_URLS is configured")
	}
	if c.TURNSecret == c.JWTSecret || c.TURNSecret == c.RefreshTokenSecret {
		return errors.New("TURN_SECRET must be different from token signing secrets")
	}
	for _, rawURL := range c.TURNURLs {
		if err := validateTURNURL(rawURL); err != nil {
			return err
		}
	}
	return nil
}

func trustedProxyCIDRIsPrivate(cidr *net.IPNet) bool {
	if cidr == nil {
		return false
	}
	prefixLength, addressBits := cidr.Mask.Size()
	if prefixLength < 0 {
		return false
	}

	if addressBits == 32 {
		address := cidr.IP.To4()
		if address == nil {
			return false
		}
		privateNetworks := []struct {
			address net.IP
			prefix  int
		}{
			{address: net.IPv4(10, 0, 0, 0).To4(), prefix: 8},
			{address: net.IPv4(172, 16, 0, 0).To4(), prefix: 12},
			{address: net.IPv4(192, 168, 0, 0).To4(), prefix: 16},
		}
		for _, privateNetwork := range privateNetworks {
			parent := &net.IPNet{IP: privateNetwork.address, Mask: net.CIDRMask(privateNetwork.prefix, 32)}
			if prefixLength >= privateNetwork.prefix && parent.Contains(address) {
				return true
			}
		}
		return false
	}

	if addressBits == 128 && prefixLength >= 7 {
		address := cidr.IP.To16()
		if address == nil || cidr.IP.To4() != nil {
			return false
		}
		uniqueLocalNetwork := &net.IPNet{IP: net.ParseIP("fc00::"), Mask: net.CIDRMask(7, 128)}
		return uniqueLocalNetwork.Contains(address)
	}
	return false
}

func turnURLsEnv() []string {
	raw := strings.TrimSpace(os.Getenv("TURN_URLS"))
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

func validateTURNURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil || (!strings.EqualFold(parsed.Scheme, "turn") && !strings.EqualFold(parsed.Scheme, "turns")) || parsed.Opaque == "" || parsed.Host != "" || parsed.User != nil || strings.Contains(raw, "#") || parsed.ForceQuery {
		return errors.New("TURN_URLS entries must be valid turn: or turns: URLs")
	}
	if strings.TrimSpace(raw) != raw || strings.ContainsAny(raw, " \t\r\n") {
		return errors.New("TURN_URLS entries must not contain whitespace")
	}

	host, port, err := splitTURNAuthority(parsed.Opaque)
	if err != nil || !validTURNHost(host) {
		return errors.New("TURN_URLS entries must contain a valid hostname or IP address")
	}
	if port != "" {
		for _, digit := range port {
			if digit < '0' || digit > '9' {
				return errors.New("TURN_URLS ports must be decimal numbers")
			}
		}
		portNumber, parseErr := strconv.Atoi(port)
		if parseErr != nil || portNumber < 1 || portNumber > 65535 {
			return errors.New("TURN_URLS ports must be between 1 and 65535")
		}
	}
	query, err := url.ParseQuery(parsed.RawQuery)
	if err != nil {
		return errors.New("TURN_URLS query parameters are invalid")
	}
	for key, values := range query {
		if key != "transport" || len(values) != 1 || (values[0] != "udp" && values[0] != "tcp") {
			return errors.New("TURN_URLS supports only one transport=udp or transport=tcp parameter")
		}
		if strings.EqualFold(parsed.Scheme, "turns") && values[0] != "tcp" {
			return errors.New("turns: URLs require TCP transport")
		}
	}
	return nil
}

func splitTURNAuthority(authority string) (string, string, error) {
	if strings.HasPrefix(authority, "[") {
		closingBracket := strings.IndexByte(authority, ']')
		if closingBracket < 0 {
			return "", "", errors.New("invalid bracketed address")
		}
		host := authority[1:closingBracket]
		if !strings.Contains(host, ":") || net.ParseIP(host) == nil {
			return "", "", errors.New("brackets are reserved for IPv6 TURN addresses")
		}
		remainder := authority[closingBracket+1:]
		if remainder == "" {
			return host, "", nil
		}
		if !strings.HasPrefix(remainder, ":") || len(remainder) == 1 {
			return "", "", errors.New("invalid TURN port")
		}
		return host, remainder[1:], nil
	}
	if strings.ContainsAny(authority, "/@?#") {
		return "", "", errors.New("invalid TURN authority")
	}
	switch strings.Count(authority, ":") {
	case 0:
		return authority, "", nil
	case 1:
		host, port, _ := strings.Cut(authority, ":")
		if host == "" || port == "" {
			return "", "", errors.New("invalid TURN host or port")
		}
		return host, port, nil
	default:
		return "", "", errors.New("IPv6 TURN addresses must be bracketed")
	}
}

func validTURNHost(host string) bool {
	if net.ParseIP(host) != nil {
		return true
	}
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(strings.TrimSuffix(host, "."), ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, character := range label {
			if (character < 'a' || character > 'z') && (character < 'A' || character > 'Z') && (character < '0' || character > '9') && character != '-' {
				return false
			}
		}
	}
	return true
}

func (c Config) ServerTLSConfig() (*tls.Config, error) {
	certFile := strings.TrimSpace(c.TLSCertFile)
	keyFile := strings.TrimSpace(c.TLSKeyFile)
	if certFile == "" && keyFile == "" {
		return nil, nil
	}
	if certFile == "" || keyFile == "" {
		return nil, errors.New("TLS_CERT_FILE and TLS_KEY_FILE must be configured together")
	}

	publicURL, err := url.Parse(strings.TrimSpace(c.PublicBaseURL))
	if err != nil || publicURL.Scheme != "https" || publicURL.Hostname() == "" || publicURL.User != nil || publicURL.Opaque != "" || (publicURL.Path != "" && publicURL.Path != "/") || publicURL.RawQuery != "" || publicURL.Fragment != "" {
		return nil, errors.New("PUBLIC_BASE_URL must be an HTTPS service root when TLS is enabled")
	}

	certificate, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return nil, fmt.Errorf("load TLS certificate and key: %w", err)
	}
	leaf, err := x509.ParseCertificate(certificate.Certificate[0])
	if err != nil {
		return nil, fmt.Errorf("parse TLS leaf certificate: %w", err)
	}
	hasBasicConstraints := false
	for _, extension := range leaf.Extensions {
		if extension.Id.Equal([]int{2, 5, 29, 19}) {
			hasBasicConstraints = true
			break
		}
	}
	if !hasBasicConstraints || leaf.IsCA {
		return nil, errors.New("TLS server certificate must not be a certificate authority")
	}
	serverAuthentication := false
	for _, usage := range leaf.ExtKeyUsage {
		if usage == x509.ExtKeyUsageServerAuth || usage == x509.ExtKeyUsageAny {
			serverAuthentication = true
			break
		}
	}
	if !serverAuthentication {
		return nil, errors.New("TLS leaf certificate must allow server authentication")
	}
	if leaf.KeyUsage&x509.KeyUsageDigitalSignature == 0 {
		return nil, errors.New("TLS leaf certificate must allow digital signatures")
	}
	now := time.Now()
	if now.Before(leaf.NotBefore) || !now.Before(leaf.NotAfter) {
		return nil, errors.New("TLS leaf certificate is not currently valid")
	}
	if err := leaf.VerifyHostname(publicURL.Hostname()); err != nil {
		return nil, fmt.Errorf("TLS leaf certificate does not match PUBLIC_BASE_URL: %w", err)
	}
	certificate.Leaf = leaf

	return &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{certificate},
	}, nil
}

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func intEnv(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value <= 0 {
		return fallback
	}
	return value
}

func boundedIntEnv(key string, fallback, minimum, maximum int) int {
	value := intEnv(key, fallback)
	if value < minimum || value > maximum {
		return fallback
	}
	return value
}

func durationEnv(key string, fallback time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	value, err := time.ParseDuration(raw)
	if err != nil || value <= 0 {
		return fallback
	}
	return value
}

func boundedDurationEnv(key string, fallback, minimum, maximum time.Duration) time.Duration {
	value := durationEnv(key, fallback)
	if value < minimum || value > maximum {
		return fallback
	}
	return value
}

func levelEnv(key string, fallback slog.Level) slog.Level {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	case "info":
		return slog.LevelInfo
	default:
		return fallback
	}
}

func splitCSV(value string) []string {
	var out []string
	for _, part := range strings.Split(value, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func stunServersEnv() []ICEServer {
	urls := splitCSV(os.Getenv("STUN_URLS"))
	if len(urls) == 0 {
		return nil
	}
	return []ICEServer{{URLs: urls}}
}

func cidrsEnv(key string) []*net.IPNet {
	var out []*net.IPNet
	for _, value := range splitCSV(os.Getenv(key)) {
		_, network, err := net.ParseCIDR(value)
		if err == nil {
			out = append(out, network)
		}
	}
	return out
}

func DefaultAppOrigins() []string {
	return []string{
		"http://tauri.localhost",
		"https://tauri.localhost",
		"tauri://localhost",
		"http://localhost:1420",
		"http://127.0.0.1:1420",
	}
}

func appOriginsEnv() []string {
	raw, configured := os.LookupEnv("APP_ORIGINS")
	if !configured {
		return DefaultAppOrigins()
	}
	var out []string
	seen := make(map[string]struct{})
	for _, value := range splitCSV(raw) {
		origin, ok := NormalizeAppOrigin(value)
		if !ok {
			continue
		}
		if _, exists := seen[origin]; exists {
			continue
		}
		seen[origin] = struct{}{}
		out = append(out, origin)
	}
	return out
}

func NormalizeAppOrigin(value string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(value))
	if err != nil || u.Scheme == "" || u.Host == "" || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" && scheme != "tauri" {
		return "", false
	}
	hostname := strings.ToLower(u.Hostname())
	if hostname == "" {
		return "", false
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	host := hostname
	if strings.Contains(hostname, ":") {
		host = "[" + hostname + "]"
	}
	if port != "" {
		host = net.JoinHostPort(hostname, port)
	}
	return scheme + "://" + host, true
}

func IsAllowedAppOrigin(value string, allowed []string) bool {
	origin, ok := NormalizeAppOrigin(value)
	if !ok {
		return false
	}
	for _, candidate := range allowed {
		normalized, valid := NormalizeAppOrigin(candidate)
		if valid && origin == normalized {
			return true
		}
	}
	return false
}

func secretEnv(key string, allowEphemeral bool) string {
	value := strings.TrimSpace(os.Getenv(key))
	if len(value) >= 32 {
		return value
	}
	if !allowEphemeral {
		return value
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return ""
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}
