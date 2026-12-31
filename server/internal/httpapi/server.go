package httpapi

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"remoteassist/server/internal/config"
	"remoteassist/server/internal/identity"
	"remoteassist/server/internal/session"
)

var buildVersion = "development"

type Server struct {
	cfg          config.Config
	store        *session.Store
	logger       *slog.Logger
	identity     *identity.Service
	assist       *assistHub
	peers        *peerHub
	limiter      *ipLimiter
	loginLimiter *ipLimiter
	upgrader     websocket.Upgrader
	wsAuthSlots  chan struct{}
	directMu     sync.Mutex
}

func NewServer(cfg config.Config, store *session.Store, logger *slog.Logger, identityServices ...*identity.Service) *Server {
	if logger == nil {
		logger = slog.Default()
	}
	var identityService *identity.Service
	if len(identityServices) > 0 {
		identityService = identityServices[0]
	}
	if identityService == nil {
		mem := identity.NewMemoryStore()
		identityService, _ = identity.NewService(mem, identity.ServiceConfig{
			AccessSecret:       cfg.JWTSecret,
			RefreshSecret:      cfg.RefreshTokenSecret,
			AccessTTL:          cfg.AccessTokenTTL,
			RefreshTTL:         cfg.RefreshTokenTTL,
			DeviceOfflineAfter: cfg.DeviceOfflineAfter,
			Now:                time.Now,
		})
	}
	return &Server{
		cfg:          cfg,
		store:        store,
		logger:       logger,
		identity:     identityService,
		assist:       newAssistHub(),
		peers:        newPeerHub(),
		limiter:      newIPLimiter(cfg.RateLimitPerMinute, time.Minute),
		loginLimiter: newIPLimiter(cfg.LoginFailLimit, time.Minute),
		wsAuthSlots:  make(chan struct{}, 64),
		upgrader: websocket.Upgrader{
			ReadBufferSize:  1024,
			WriteBufferSize: 1024,
			CheckOrigin: func(r *http.Request) bool {
				origin := r.Header.Get("Origin")
				return origin == "" || config.IsAllowedAppOrigin(origin, cfg.AppOrigins)
			},
		},
	}
}

func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /api/v1/service/version", s.serviceVersion)
	mux.HandleFunc("POST /api/v1/auth/register", s.authRegister)
	mux.HandleFunc("POST /api/v1/auth/login", s.authLogin)
	mux.HandleFunc("POST /api/v1/auth/refresh", s.authRefresh)
	mux.HandleFunc("POST /api/v1/auth/logout", s.authLogout)
	mux.HandleFunc("GET /api/v1/auth/me", s.authMe)
	mux.HandleFunc("GET /api/v1/admin/status", s.adminStatus)
	mux.HandleFunc("POST /api/v1/devices/register", s.registerDevice)
	mux.HandleFunc("GET /api/v1/devices", s.listDevices)
	mux.HandleFunc("PATCH /api/v1/devices/{id}", s.updateDevice)
	mux.HandleFunc("DELETE /api/v1/devices/{id}", s.deleteDevice)
	mux.HandleFunc("POST /api/v1/devices/{id}/heartbeat", s.heartbeatDevice)
	mux.HandleFunc("POST /api/v1/devices/{id}/assist", s.requestDeviceAssist)
	mux.HandleFunc("POST /api/v1/devices/{id}/connect", s.connectDevice)
	mux.HandleFunc("GET /api/v1/devices/{id}/direct-sessions", s.pendingDeviceSessions)
	mux.HandleFunc("POST /api/v1/devices/{id}/direct-sessions/{sessionId}/accept", s.acceptDeviceSession)
	mux.HandleFunc("GET /api/v1/devices/{id}/assist-requests", s.listDeviceAssistRequests)
	mux.HandleFunc("POST /api/v1/assist-requests/{id}/resolve", s.resolveDeviceAssistRequest)
	mux.HandleFunc("GET /api/v1/ice-config", s.iceConfig)
	mux.HandleFunc("POST /api/v1/share-sessions", s.createShareSession)
	mux.HandleFunc("POST /api/v1/control-sessions/join", s.joinControlSession)
	mux.HandleFunc("POST /api/v1/share-sessions/{id}/approve", s.approveShareSession)
	mux.HandleFunc("POST /api/v1/share-sessions/{id}/reject", s.rejectShareSession)
	mux.HandleFunc("POST /api/v1/share-sessions/{id}/disconnect", s.disconnectShareSession)
	mux.HandleFunc("GET /api/v1/ws", s.websocket)
	return s.securityHeaders(s.cors(s.rateLimit(mux)))
}

// CloseWebSockets terminates active signaling peers and prevents new peers from registering.
func (s *Server) CloseWebSockets() {
	s.peers.closeAll()
}

func (s *Server) authRegister(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username string `json:"username"`
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	result, err := s.identity.Register(r.Context(), req.Username, req.Email, req.Password)
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (s *Server) authLogin(w http.ResponseWriter, r *http.Request) {
	if !s.loginLimiter.allow(clientIP(r, s.cfg.TrustedProxyCIDRs...)) {
		writeError(w, http.StatusTooManyRequests, "login_rate_limited")
		return
	}
	var req struct {
		Login    string `json:"login"`
		Password string `json:"password"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	result, err := s.identity.Login(r.Context(), req.Login, req.Password)
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) authRefresh(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RefreshToken string `json:"refreshToken"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	result, err := s.identity.Refresh(r.Context(), req.RefreshToken)
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) authLogout(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RefreshToken string `json:"refreshToken"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if err := s.identity.Logout(r.Context(), req.RefreshToken); err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) authMe(w http.ResponseWriter, r *http.Request) {
	user, err := s.identity.Me(r.Context(), bearerToken(r))
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": user})
}

func (s *Server) serviceVersion(w http.ResponseWriter, r *http.Request) {
	if _, err := s.identity.Me(r.Context(), bearerToken(r)); err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"version": buildVersion})
}

func (s *Server) adminStatus(w http.ResponseWriter, r *http.Request) {
	if _, err := s.identity.RequireAdmin(r.Context(), bearerToken(r)); err != nil {
		writeIdentityError(w, err)
		return
	}
	storage := "memory"
	if s.cfg.DatabaseURL != "" {
		storage = "postgresql"
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "identityStorage": storage, "requiresHostConsent": false, "deviceAccessPolicy": "same-account"})
}

func (s *Server) registerDevice(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DeviceName        string `json:"deviceName"`
		DeviceFingerprint string `json:"deviceFingerprint"`
		OSName            string `json:"osName"`
		AppVersion        string `json:"appVersion"`
		RefreshToken      string `json:"refreshToken"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	device, err := s.identity.RegisterDevice(r.Context(), bearerToken(r), req.DeviceName, req.DeviceFingerprint, req.OSName, req.AppVersion, req.RefreshToken)
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"device": device})
}

func (s *Server) listDevices(w http.ResponseWriter, r *http.Request) {
	devices, err := s.identity.ListDevices(r.Context(), bearerToken(r), r.URL.Query().Get("currentDeviceId"))
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": devices})
}

func (s *Server) updateDevice(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Note string `json:"note"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	device, err := s.identity.UpdateDevice(r.Context(), bearerToken(r), r.PathValue("id"), req.Note)
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"device": device})
}

func (s *Server) deleteDevice(w http.ResponseWriter, r *http.Request) {
	s.directMu.Lock()
	defer s.directMu.Unlock()
	if err := s.identity.RevokeDevice(r.Context(), bearerToken(r), r.PathValue("id")); err != nil {
		writeIdentityError(w, err)
		return
	}
	for _, id := range s.store.InvalidateDeviceSessions(r.PathValue("id")) {
		s.peers.closeSession(id)
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "revoked"})
}

func (s *Server) heartbeatDevice(w http.ResponseWriter, r *http.Request) {
	if !decodeEmptyOrObject(w, r) {
		return
	}
	device, err := s.identity.Heartbeat(r.Context(), bearerToken(r), r.PathValue("id"))
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"device": device})
}

func (s *Server) requestDeviceAssist(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ControllerDeviceID string `json:"controllerDeviceId"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	devices, err := s.identity.ListDevices(r.Context(), bearerToken(r), req.ControllerDeviceID)
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	var host, controller *identity.Device
	for i := range devices {
		if devices[i].ID == r.PathValue("id") {
			host = &devices[i]
		}
		if devices[i].ID == req.ControllerDeviceID {
			controller = &devices[i]
		}
	}
	if host == nil || controller == nil || !host.Online {
		writeError(w, http.StatusConflict, "device_not_available")
		return
	}
	request, err := s.assist.create(host.ID, controller.ID, controller.DeviceName)
	if errors.Is(err, ErrAssistRequestLimit) {
		writeError(w, http.StatusTooManyRequests, "assist_request_limit")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "assist_request_failed")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"request": request})
}

func (s *Server) listDeviceAssistRequests(w http.ResponseWriter, r *http.Request) {
	if _, err := s.identity.Heartbeat(r.Context(), bearerToken(r), r.PathValue("id")); err != nil {
		writeIdentityError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"requests": s.assist.pendingForHost(r.PathValue("id"))})
}

func (s *Server) resolveDeviceAssistRequest(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Status string `json:"status"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Status != "ACCEPTED" && req.Status != "REJECTED" {
		writeError(w, http.StatusBadRequest, "invalid_status")
		return
	}
	devices, err := s.identity.ListDevices(r.Context(), bearerToken(r), "")
	if err != nil {
		writeIdentityError(w, err)
		return
	}
	request, ok := s.assist.lookup(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	hostOwned := false
	for _, device := range devices {
		if device.ID == request.HostDeviceID {
			hostOwned = true
			break
		}
	}
	if !hostOwned {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	request, ok = s.assist.resolve(r.PathValue("id"), request.HostDeviceID, req.Status)
	if !ok {
		writeError(w, http.StatusConflict, "invalid_state")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"request": request})
}

func (s *Server) healthz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := s.identity.Ping(ctx); err != nil {
		s.logger.Error("identity store readiness check failed")
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) iceConfig(w http.ResponseWriter, r *http.Request) {
	if _, err := s.identity.Me(r.Context(), bearerToken(r)); err != nil {
		writeIdentityError(w, err)
		return
	}
	iceServers := make([]config.ICEServer, len(s.cfg.ICEServers))
	copy(iceServers, s.cfg.ICEServers)
	response := struct {
		ICEServers                []config.ICEServer `json:"iceServers"`
		CredentialLifetimeSeconds float64            `json:"credentialLifetimeSeconds,omitempty"`
	}{}
	if len(s.cfg.TURNURLs) > 0 {
		if len(s.cfg.TURNSecret) < 32 {
			writeError(w, http.StatusServiceUnavailable, "turn_unavailable")
			return
		}
		ttl := s.cfg.TURNCredentialTTL
		if ttl < time.Minute || ttl > 24*time.Hour {
			ttl = 10 * time.Minute
		}
		randomPart := make([]byte, 16)
		if _, err := rand.Read(randomPart); err != nil {
			writeError(w, http.StatusInternalServerError, "credential_generation_failed")
			return
		}
		issuedAt := time.Now()
		expiresAt := issuedAt.Add(ttl).Unix()
		username := strconv.FormatInt(expiresAt, 10) + ":" + base64.RawURLEncoding.EncodeToString(randomPart)
		mac := hmac.New(sha1.New, []byte(s.cfg.TURNSecret))
		_, _ = mac.Write([]byte(username))
		credential := base64.StdEncoding.EncodeToString(mac.Sum(nil))
		iceServers = append(iceServers, config.ICEServer{
			URLs:       append([]string(nil), s.cfg.TURNURLs...),
			Username:   username,
			Credential: credential,
		})
		response.CredentialLifetimeSeconds = turnCredentialLifetimeSeconds(issuedAt, expiresAt)
	}
	response.ICEServers = iceServers
	writeJSON(w, http.StatusOK, response)
}

func turnCredentialLifetimeSeconds(issuedAt time.Time, expiresAt int64) float64 {
	return time.Unix(expiresAt, 0).Sub(issuedAt).Seconds()
}

func (s *Server) createShareSession(w http.ResponseWriter, r *http.Request) {
	if _, err := s.identity.Me(r.Context(), bearerToken(r)); err != nil {
		writeIdentityError(w, err)
		return
	}
	if !decodeEmptyOrObject(w, r) {
		return
	}
	created, hostToken, err := s.store.CreateShareSession()
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"id":        created.ID,
		"code":      created.Code,
		"hostToken": hostToken,
		"state":     created.State,
		"expiresAt": created.ExpiresAt,
	})
}

func (s *Server) joinControlSession(w http.ResponseWriter, r *http.Request) {
	if _, err := s.identity.Me(r.Context(), bearerToken(r)); err != nil {
		writeIdentityError(w, err)
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	req.Code = strings.TrimSpace(req.Code)
	if len(req.Code) != 8 {
		writeError(w, http.StatusBadRequest, "invalid_code")
		return
	}
	joined, controllerToken, err := s.store.Join(req.Code)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"id":              joined.ID,
		"controllerToken": controllerToken,
		"state":           joined.State,
		"expiresAt":       joined.ExpiresAt,
	})
}

func (s *Server) approveShareSession(w http.ResponseWriter, r *http.Request) {
	var req tokenRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	updated, err := s.store.Approve(r.PathValue("id"), req.Token)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.peers.broadcastSystem(updated.ID, "approved")
	writeJSON(w, http.StatusOK, map[string]any{
		"id":              updated.ID,
		"state":           updated.State,
		"controllerToken": updated.ControllerToken,
		"expiresAt":       updated.ExpiresAt,
	})
}

func (s *Server) rejectShareSession(w http.ResponseWriter, r *http.Request) {
	var req tokenRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	updated, err := s.store.Reject(r.PathValue("id"), req.Token)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.peers.closeSession(updated.ID)
	writeJSON(w, http.StatusOK, map[string]any{"id": updated.ID, "state": updated.State})
}

func (s *Server) disconnectShareSession(w http.ResponseWriter, r *http.Request) {
	var req tokenRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	updated, err := s.store.Disconnect(r.PathValue("id"), req.Token)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.peers.closeSession(updated.ID)
	writeJSON(w, http.StatusOK, map[string]any{"id": updated.ID, "state": updated.State})
}

func (s *Server) websocket(w http.ResponseWriter, r *http.Request) {
	sessionID := r.URL.Query().Get("sessionId")
	role := r.URL.Query().Get("role")
	if sessionID == "" || r.URL.Query().Has("token") || (role != "host" && role != "controller") {
		writeError(w, http.StatusBadRequest, "invalid_ws_params")
		return
	}
	_, err := s.store.Get(sessionID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	select {
	case s.wsAuthSlots <- struct{}{}:
	default:
		writeError(w, http.StatusServiceUnavailable, "authentication_capacity_reached")
		return
	}
	authPending := true
	defer func() {
		if authPending {
			<-s.wsAuthSlots
		}
	}()
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		s.logger.Warn("websocket upgrade failed", "sessionId", sessionID, "error", err)
		return
	}
	// Authenticate in a bounded first frame, so session credentials never enter URL logs.
	conn.SetReadLimit(2048)
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var authentication struct {
		Type  string `json:"type"`
		Token string `json:"token"`
	}
	if err := conn.ReadJSON(&authentication); err != nil || (authentication.Type != "authenticate" && authentication.Type != "resume") {
		_ = conn.Close()
		return
	}
	token := authentication.Token
	resumed := authentication.Type == "resume"
	var current *session.Session
	if resumed {
		var actualRole string
		current, actualRole, err = s.store.ValidateToken(sessionID, token)
		if err == nil && actualRole != role {
			err = session.ErrInvalidToken
		}
	} else {
		current, err = s.store.ValidatePeerToken(sessionID, token, role, false)
	}
	if err != nil {
		if resumed && errors.Is(err, session.ErrExpired) {
			s.peers.closeSession(sessionID)
		}
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "invalid_authentication"), time.Now().Add(time.Second))
		_ = conn.Close()
		return
	}
	if !s.directSessionLive(r.Context(), current) {
		if resumed {
			s.disconnectAndCloseSession(sessionID, token)
		}
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "invalid_authentication"), time.Now().Add(time.Second))
		_ = conn.Close()
		return
	}
	<-s.wsAuthSlots
	authPending = false
	conn.SetReadLimit(s.cfg.MaxMessageBytes)
	peer := &peer{sessionID: current.ID, role: role, conn: conn, send: make(chan []byte, 16)}
	peerConnected := false
	if resumed {
		peerConnected, err = s.peers.resumePeer(peer, func(replacing bool) error {
			if replacing {
				if err := s.store.BeginPeerResume(sessionID, token, role, session.WebSocketResumeWindow); err != nil {
					return err
				}
			}
			_, err := s.store.ValidatePeerToken(sessionID, token, role, true)
			return err
		}, func() {
			_, _ = s.store.Disconnect(sessionID, token)
		})
	} else {
		peerConnected, err = s.peers.addWithPeerState(peer, func() {
			_, _ = s.store.Disconnect(sessionID, token)
		})
	}
	if err != nil {
		if errors.Is(err, session.ErrExpired) {
			s.peers.closeSession(sessionID)
		}
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "invalid_authentication"), time.Now().Add(time.Second))
		_ = conn.Close()
		return
	}
	defer peer.finishWithoutWriter()
	if _, actualRole, err := s.store.ValidateToken(sessionID, token); err != nil || actualRole != role {
		s.disconnectAndCloseSession(sessionID, token)
		return
	}
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := conn.WriteJSON(map[string]any{"type": "ready", "sessionId": sessionID, "ts": time.Now().UnixMilli(), "resumed": resumed, "peerConnected": peerConnected}); err != nil {
		s.disconnectAndCloseSession(sessionID, token)
		return
	}
	s.logger.Info("websocket connected", "sessionId", current.ID, "role", role)
	peer.startWriter(func() { go s.writePump(peer) })
	if state, err := s.store.Get(sessionID); err == nil && role == "host" && state.State == session.StateWaitingForHostApproval {
		notice, _ := json.Marshal(map[string]any{"type": "ping", "sessionId": sessionID, "ts": time.Now().UnixMilli()})
		s.peers.send(peer, notice)
	}
	s.readPump(peer, token)
}

func (s *Server) readPump(p *peer, token string) {
	defer func() {
		s.cleanupPeer(p, token)
		_ = p.conn.Close()
		s.logger.Info("websocket disconnected", "sessionId", p.sessionID, "role", p.role)
	}()
	lastActivity := time.Now()
	p.conn.SetPongHandler(func(string) error {
		lastActivity = time.Now()
		return p.conn.SetReadDeadline(lastActivity.Add(60 * time.Second))
	})
	var windowStart = time.Now()
	frames := 0
	for {
		_ = p.conn.SetReadDeadline(lastActivity.Add(60 * time.Second))
		msgType, payload, err := p.conn.ReadMessage()
		if err != nil {
			return
		}
		lastActivity = time.Now()
		if time.Since(windowStart) >= time.Second {
			windowStart = time.Now()
			frames = 0
		}
		frames++
		if frames > 120 {
			return
		}
		if msgType != websocket.TextMessage {
			continue
		}
		var msg wsMessage
		if err := json.Unmarshal(payload, &msg); err != nil || !validWSMessage(msg, p.sessionID, token) {
			s.writePeerError(p, "invalid_message")
			continue
		}
		current, role, err := s.store.ValidateToken(p.sessionID, token)
		if err != nil || role != p.role || !s.directSessionLive(context.Background(), current) {
			return
		}
		if msg.Type == "disconnect" {
			_, _ = s.store.Disconnect(p.sessionID, token)
			s.peers.closeSession(p.sessionID)
			return
		}
		if current.State != session.StateAuthorizedActive {
			if current.State != session.StateWaitingForHostApproval || p.role != "controller" || msg.Type != "ping" {
				s.writePeerError(p, "host_approval_required")
				continue
			}
		}
		if current.State == session.StateAuthorizedActive && msg.Type == "ping" && p.role == "controller" {
			body, _ := json.Marshal(map[string]any{"type": "pong", "sessionId": p.sessionID, "ts": msg.Timestamp})
			s.peers.send(p, body)
			continue
		}
		if (msg.Type == "offer" && p.role != "host") || (msg.Type == "answer" && p.role != "controller") {
			s.writePeerError(p, "invalid_signal_role")
			continue
		}
		// Authentication belongs to this socket and must never be exposed to its peer.
		msg.SessionToken = ""
		forwarded, err := json.Marshal(msg)
		if err != nil {
			return
		}
		s.peers.forward(p, forwarded)
	}
}

func (s *Server) cleanupPeer(p *peer, token string) {
	if s.peers.suspendSessionIfCurrent(p, func() error {
		return s.store.BeginPeerResume(p.sessionID, token, p.role, session.WebSocketResumeWindow)
	}, "peer_suspended", func() {
		_, _ = s.store.Disconnect(p.sessionID, token)
	}) {
		time.AfterFunc(session.WebSocketResumeWindow, func() {
			s.expirePeerResume(p.sessionID)
		})
		return
	}
	s.peers.closeSessionIfCurrent(p, func() {
		_, _ = s.store.Disconnect(p.sessionID, token)
	})
}

func (s *Server) expirePeerResume(sessionID string) {
	if _, err := s.store.Get(sessionID); err != nil {
		s.peers.closeSession(sessionID)
	}
}

func (s *Server) disconnectAndCloseSession(sessionID, token string) {
	_, _ = s.store.Disconnect(sessionID, token)
	s.peers.closeSession(sessionID)
}

func (s *Server) writePump(p *peer) {
	ticker := time.NewTicker(25 * time.Second)
	stateTicker := time.NewTicker(time.Second)
	defer ticker.Stop()
	defer stateTicker.Stop()
	defer func() {
		select {
		case <-p.shutdown:
			_ = p.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseGoingAway, "server_shutdown"), time.Now().Add(time.Second))
		default:
		}
		_ = p.conn.Close()
		close(p.writerDone)
	}()
	write := func(messageType int, payload []byte) error {
		if err := p.conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
			return err
		}
		return p.conn.WriteMessage(messageType, payload)
	}
	for {
		select {
		case <-p.shutdown:
			return
		default:
		}
		select {
		case <-p.shutdown:
			return
		case payload, ok := <-p.send:
			if !ok {
				return
			}
			if err := write(websocket.TextMessage, payload); err != nil {
				return
			}
		case <-ticker.C:
			if err := write(websocket.PingMessage, nil); err != nil {
				return
			}
		case <-stateTicker.C:
			current, err := s.store.Get(p.sessionID)
			if err != nil || current.State == session.StateDisconnected || current.State == session.StateRejected || current.State == session.StateExpired || !s.directSessionLive(context.Background(), current) {
				s.peers.closeSession(p.sessionID)
				return
			}
		}
	}
}

func (s *Server) writePeerError(p *peer, code string) {
	body, _ := json.Marshal(map[string]any{"type": "error", "code": code, "ts": time.Now().UnixMilli()})
	s.peers.send(p, body)
}

func validWSMessage(msg wsMessage, sessionID, token string) bool {
	if msg.SessionID != sessionID || msg.SessionToken != token || msg.Timestamp <= 0 {
		return false
	}
	if msg.TransportID != nil {
		if msg.Type != "offer" && msg.Type != "answer" && msg.Type != "ice" {
			return false
		}
		if !validWSTransportID(*msg.TransportID) {
			return false
		}
	}
	switch msg.Type {
	case "offer", "answer", "ice", "ping", "pong", "disconnect":
		return msg.Payload != nil || msg.Type == "disconnect" || msg.Type == "ping" || msg.Type == "pong"
	default:
		return false
	}
}

func validWSTransportID(value string) bool {
	if len(value) == 0 || len(value) > 32 {
		return false
	}
	for index := 0; index < len(value); index++ {
		character := value[index]
		if character >= 'a' && character <= 'z' || character >= '0' && character <= '9' || index > 0 && character == '-' {
			continue
		}
		return false
	}
	return true
}

func (s *Server) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		canonicalOrigin, validOrigin := config.NormalizeAppOrigin(origin)
		if origin == "" || !validOrigin || !config.IsAllowedAppOrigin(canonicalOrigin, s.cfg.AppOrigins) {
			if r.Method == http.MethodOptions || origin != "" {
				writeError(w, http.StatusForbidden, "origin_not_allowed")
				return
			}
			next.ServeHTTP(w, r)
			return
		}

		w.Header().Add("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Origin", canonicalOrigin)
		if r.Method == http.MethodOptions {
			w.Header().Add("Vary", "Access-Control-Request-Method")
			w.Header().Add("Vary", "Access-Control-Request-Headers")
			method := strings.ToUpper(strings.TrimSpace(r.Header.Get("Access-Control-Request-Method")))
			if !allowedCORSMethod(method) {
				writeError(w, http.StatusForbidden, "method_not_allowed")
				return
			}
			if !allowedCORSHeaders(r.Header.Get("Access-Control-Request-Headers")) {
				writeError(w, http.StatusForbidden, "headers_not_allowed")
				return
			}
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func allowedCORSMethod(method string) bool {
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

func allowedCORSHeaders(header string) bool {
	for _, value := range strings.Split(header, ",") {
		name := strings.ToLower(strings.TrimSpace(value))
		if name == "" {
			continue
		}
		if name != "authorization" && name != "content-type" {
			return false
		}
	}
	return true
}

func (s *Server) rateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.limiter.allow(clientIP(r, s.cfg.TrustedProxyCIDRs...)) {
			writeError(w, http.StatusTooManyRequests, "rate_limited")
			return
		}
		next.ServeHTTP(w, r)
	})
}

type tokenRequest struct {
	Token string `json:"token"`
}

type wsMessage struct {
	Type         string          `json:"type"`
	SessionID    string          `json:"sessionId"`
	SessionToken string          `json:"sessionToken,omitempty"`
	Timestamp    int64           `json:"ts"`
	TransportID  *string         `json:"transportId,omitempty"`
	Payload      json.RawMessage `json:"payload,omitempty"`
}

func decodeEmptyOrObject(w http.ResponseWriter, r *http.Request) bool {
	if r.Body == nil || r.ContentLength == 0 {
		return true
	}
	var body map[string]any
	return decodeJSON(w, r, &body)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 64*1024)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json")
		return false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid_json")
		return false
	}
	return true
}

func writeStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, session.ErrCapacity):
		writeError(w, http.StatusServiceUnavailable, "session_capacity_reached")
	case errors.Is(err, session.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found")
	case errors.Is(err, session.ErrExpired):
		writeError(w, http.StatusGone, "expired")
	case errors.Is(err, session.ErrInvalidToken):
		writeError(w, http.StatusUnauthorized, "invalid_token")
	case errors.Is(err, session.ErrInvalidState):
		writeError(w, http.StatusConflict, "invalid_state")
	default:
		writeError(w, http.StatusInternalServerError, "server_error")
	}
}

func writeIdentityError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, identity.ErrForbidden):
		writeError(w, http.StatusForbidden, "forbidden")
	case errors.Is(err, identity.ErrDeviceNoteTooLong):
		writeError(w, http.StatusBadRequest, "device_note_too_long")
	case errors.Is(err, identity.ErrInvalidInput):
		writeError(w, http.StatusBadRequest, "invalid_input")
	case errors.Is(err, identity.ErrConflict):
		writeError(w, http.StatusConflict, "conflict")
	case errors.Is(err, identity.ErrInvalidCredentials), errors.Is(err, identity.ErrUnauthorized), errors.Is(err, identity.ErrRevoked):
		writeError(w, http.StatusUnauthorized, "unauthorized")
	case errors.Is(err, identity.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found")
	default:
		writeError(w, http.StatusInternalServerError, "server_error")
	}
}

func bearerToken(r *http.Request) string {
	value := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(strings.ToLower(value), "bearer ") {
		return ""
	}
	return strings.TrimSpace(value[7:])
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSONStatus(w, status, map[string]string{"error": code})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	writeJSONStatus(w, status, value)
}

func writeJSONStatus(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func clientIP(r *http.Request, trustedProxies ...*net.IPNet) string {
	remoteHost := r.RemoteAddr
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		remoteHost = host
	} else {
		remoteHost = strings.TrimPrefix(strings.TrimSuffix(remoteHost, "]"), "[")
	}
	remoteIP := net.ParseIP(remoteHost)
	if remoteIP == nil {
		return r.RemoteAddr
	}
	if !isTrustedProxy(remoteIP, trustedProxies) {
		return remoteIP.String()
	}
	forwarded := strings.TrimSpace(r.Header.Get("X-Forwarded-For"))
	if forwarded == "" {
		return remoteIP.String()
	}
	chain := strings.Split(forwarded, ",")
	forwardedIPs := make([]net.IP, 0, len(chain))
	for _, value := range chain {
		ip := net.ParseIP(strings.TrimSpace(value))
		if ip == nil {
			return remoteIP.String()
		}
		forwardedIPs = append(forwardedIPs, ip)
	}
	forwardedIPs = append(forwardedIPs, remoteIP)
	for i := len(forwardedIPs) - 1; i >= 0; i-- {
		if !isTrustedProxy(forwardedIPs[i], trustedProxies) {
			return forwardedIPs[i].String()
		}
	}
	return remoteIP.String()
}

func isTrustedProxy(ip net.IP, trustedProxies []*net.IPNet) bool {
	for _, network := range trustedProxies {
		if network != nil && network.Contains(ip) {
			return true
		}
	}
	return false
}

type peer struct {
	sessionID  string
	role       string
	conn       *websocket.Conn
	send       chan []byte
	shutdown   chan struct{}
	writerDone chan struct{}
	writerOnce sync.Once
}

func (p *peer) startWriter(start func()) {
	p.writerOnce.Do(start)
}

func (p *peer) finishWithoutWriter() {
	p.writerOnce.Do(func() {
		if p.conn != nil {
			_ = p.conn.Close()
		}
		close(p.writerDone)
	})
}

type peerHub struct {
	mu     sync.RWMutex
	peers  map[string]map[string]*peer
	closed bool
}

func newPeerHub() *peerHub {
	return &peerHub{peers: map[string]map[string]*peer{}}
}

func (h *peerHub) hasRole(sessionID, role string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.peers[sessionID][role] != nil
}

func (h *peerHub) add(p *peer) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	if p.shutdown == nil {
		p.shutdown = make(chan struct{})
	}
	if p.writerDone == nil {
		p.writerDone = make(chan struct{})
	}
	if h.peers[p.sessionID] == nil {
		h.peers[p.sessionID] = map[string]*peer{}
	}
	if h.peers[p.sessionID][p.role] != nil {
		return false
	}
	h.peers[p.sessionID][p.role] = p
	return true
}

// addWithPeerState registers an initially authenticated role and queues its
// arrival notice under the same lock as the peerConnected snapshot. Any peer
// that arrives after the snapshot therefore receives peer_ready behind ready.
func (h *peerHub) addWithPeerState(p *peer, onNotificationFailure func()) (bool, error) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return false, errors.New("peer hub is closed")
	}
	if h.peers[p.sessionID] != nil && h.peers[p.sessionID][p.role] != nil {
		h.mu.Unlock()
		return false, errors.New("role_already_connected")
	}
	byRole := h.peers[p.sessionID]
	if byRole == nil {
		byRole = map[string]*peer{}
		h.peers[p.sessionID] = byRole
	}
	if p.shutdown == nil {
		p.shutdown = make(chan struct{})
	}
	if p.writerDone == nil {
		p.writerDone = make(chan struct{})
	}
	peerConnected := byRole[otherPeerRole(p.role)] != nil
	if peerConnected && !h.queueSystemToOtherRoleLocked(p, systemMessage(p.sessionID, "peer_ready", true)) {
		if onNotificationFailure != nil {
			onNotificationFailure()
		}
		peers := h.takeSessionLocked(p.sessionID)
		h.mu.Unlock()
		closePeerConnections(peers)
		return false, errors.New("peer notification queue is full")
	}
	byRole[p.role] = p
	h.mu.Unlock()
	return peerConnected, nil
}

// resumePeer authenticates and installs a resumed role while holding the hub
// lock. If the old transport is still present, its role-bound lease is created
// and consumed in the same critical section, and the peer_suspended notice is
// queued before the replacement can later queue peer_resumed.
func (h *peerHub) resumePeer(p *peer, authorize func(replacing bool) error, onNotificationFailure func()) (bool, error) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return false, errors.New("peer hub is closed")
	}
	byRole := h.peers[p.sessionID]
	var previous *peer
	if byRole != nil {
		previous = byRole[p.role]
	}
	if err := authorize(previous != nil); err != nil {
		h.mu.Unlock()
		return false, err
	}
	peerConnected := byRole != nil && byRole[otherPeerRole(p.role)] != nil
	if previous != nil {
		if !h.queueSystemToOtherRoleLocked(previous, systemMessage(p.sessionID, "peer_suspended", false)) {
			if onNotificationFailure != nil {
				onNotificationFailure()
			}
			peers := h.takeSessionLocked(p.sessionID)
			h.mu.Unlock()
			closePeerConnections(peers)
			return false, errors.New("peer notification queue is full")
		}
		delete(byRole, p.role)
		close(previous.send)
	} else {
		if h.peers[p.sessionID] == nil {
			h.peers[p.sessionID] = map[string]*peer{}
		}
		byRole = h.peers[p.sessionID]
	}
	if p.shutdown == nil {
		p.shutdown = make(chan struct{})
	}
	if p.writerDone == nil {
		p.writerDone = make(chan struct{})
	}
	byRole[p.role] = p
	if peerConnected && !h.queueSystemToOtherRoleLocked(p, systemMessage(p.sessionID, "peer_resumed", true)) {
		if onNotificationFailure != nil {
			onNotificationFailure()
		}
		peers := h.takeSessionLocked(p.sessionID)
		if previous != nil {
			peers = append(peers, previous)
		}
		h.mu.Unlock()
		closePeerConnections(peers)
		return false, errors.New("peer notification queue is full")
	}
	h.mu.Unlock()
	if previous != nil && previous.conn != nil {
		_ = previous.conn.Close()
	}
	return peerConnected, nil
}

func otherPeerRole(role string) string {
	if role == "host" {
		return "controller"
	}
	return "host"
}

func (h *peerHub) closeAll() {
	h.mu.Lock()
	h.closed = true
	peers := make([]*peer, 0)
	for sessionID, byRole := range h.peers {
		delete(h.peers, sessionID)
		for _, p := range byRole {
			close(p.shutdown)
			close(p.send)
			peers = append(peers, p)
		}
	}
	h.mu.Unlock()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for _, p := range peers {
		if p.conn == nil || p.writerDone == nil {
			continue
		}
		select {
		case <-p.writerDone:
		case <-deadline.C:
			for _, remaining := range peers {
				if remaining.conn != nil {
					_ = remaining.conn.Close()
				}
			}
			return
		}
	}
}

func (h *peerHub) remove(p *peer) bool {
	h.mu.Lock()
	if byRole := h.peers[p.sessionID]; byRole != nil && byRole[p.role] == p {
		delete(byRole, p.role)
		close(p.send)
		if len(byRole) == 0 {
			delete(h.peers, p.sessionID)
		}
		h.mu.Unlock()
		if p.conn != nil {
			_ = p.conn.Close()
		}
		return true
	}
	h.mu.Unlock()
	return false

}

func (h *peerHub) closeSession(sessionID string) {
	h.mu.Lock()
	peers := h.takeSessionLocked(sessionID)
	h.mu.Unlock()
	closePeerConnections(peers)
}

// The ownership check and state transition run before releasing the peer slot.
// A stale read pump therefore cannot disconnect a later connection for the role.
func (h *peerHub) closeSessionIfCurrent(p *peer, beforeClose func()) bool {
	h.mu.Lock()
	if h.peers[p.sessionID][p.role] != p {
		h.mu.Unlock()
		return false
	}
	beforeClose()
	peers := h.takeSessionLocked(p.sessionID)
	h.mu.Unlock()
	closePeerConnections(peers)
	return true
}

// suspendSessionIfCurrent releases one role for a bounded transport resume.
// It queues the suspension notice before releasing the hub lock, so a resumed
// peer cannot enqueue peer_resumed ahead of the event that granted its lease.
// Explicit session closure removes the peer first, so it cannot acquire a lease.
func (h *peerHub) suspendSessionIfCurrent(p *peer, beginResume func() error, typ string, onNotificationFailure func()) bool {
	h.mu.Lock()
	if h.peers[p.sessionID][p.role] != p || beginResume() != nil {
		h.mu.Unlock()
		return false
	}
	body := systemMessage(p.sessionID, typ, false)
	if !h.queueSystemToOtherRoleLocked(p, body) {
		if onNotificationFailure != nil {
			onNotificationFailure()
		}
		peers := h.takeSessionLocked(p.sessionID)
		h.mu.Unlock()
		closePeerConnections(peers)
		return false
	}
	byRole := h.peers[p.sessionID]
	delete(byRole, p.role)
	close(p.send)
	if len(byRole) == 0 {
		delete(h.peers, p.sessionID)
	}
	h.mu.Unlock()
	if p.conn != nil {
		_ = p.conn.Close()
	}
	return true
}

func systemMessage(sessionID, typ string, peerConnected bool) []byte {
	body, _ := json.Marshal(map[string]any{"type": typ, "sessionId": sessionID, "ts": time.Now().UnixMilli(), "peerConnected": peerConnected})
	return body
}

// queueSystemToOtherRoleLocked queues an already encoded system message while
// the caller holds h.mu (for reading or writing).
func (h *peerHub) queueSystemToOtherRoleLocked(p *peer, body []byte) bool {
	targetRole := otherPeerRole(p.role)
	target := h.peers[p.sessionID][targetRole]
	if target == nil {
		return true
	}
	select {
	case target.send <- body:
		return true
	default:
		return false
	}
}

func (h *peerHub) takeSessionLocked(sessionID string) []*peer {
	byRole := h.peers[sessionID]
	delete(h.peers, sessionID)
	peers := make([]*peer, 0, len(byRole))
	for _, p := range byRole {
		close(p.send)
		peers = append(peers, p)
	}
	return peers
}

func closePeerConnections(peers []*peer) {
	for _, p := range peers {
		if p.conn != nil {
			_ = p.conn.Close()
		}
	}
}

func (h *peerHub) send(p *peer, payload []byte) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.peers[p.sessionID][p.role] != p {
		return
	}
	select {
	case p.send <- payload:
	default:
	}
}

func (h *peerHub) forward(from *peer, payload []byte) {
	targetRole := "controller"
	if from.role == "controller" {
		targetRole = "host"
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.peers[from.sessionID][from.role] != from {
		return
	}
	target := h.peers[from.sessionID][targetRole]
	if target == nil {
		return
	}
	select {
	case target.send <- payload:
	default:
	}
}

func (h *peerHub) broadcastSystem(sessionID, typ string) {
	body, _ := json.Marshal(map[string]any{"type": typ, "sessionId": sessionID, "ts": time.Now().UnixMilli()})
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, p := range h.peers[sessionID] {
		select {
		case p.send <- body:
		default:
		}
	}
}

type ipLimiter struct {
	mu        sync.Mutex
	limit     int
	window    time.Duration
	maxKeys   int
	lastSweep time.Time
	requests  map[string][]time.Time
}

func newIPLimiter(limit int, window time.Duration) *ipLimiter {
	if limit <= 0 {
		limit = 120
	}
	if window <= 0 {
		window = time.Minute
	}
	return &ipLimiter{limit: limit, window: window, maxKeys: 4096, requests: map[string][]time.Time{}}
}

func (l *ipLimiter) allow(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	cutoff := now.Add(-l.window)
	if l.lastSweep.IsZero() || now.Sub(l.lastSweep) >= l.window {
		for key, seen := range l.requests {
			kept := seen[:0]
			for _, timestamp := range seen {
				if timestamp.After(cutoff) {
					kept = append(kept, timestamp)
				}
			}
			if len(kept) == 0 {
				delete(l.requests, key)
			} else {
				l.requests[key] = kept
			}
		}
		l.lastSweep = now
	}
	if _, exists := l.requests[ip]; !exists && len(l.requests) >= l.maxKeys {
		return false
	}
	kept := l.requests[ip][:0]
	for _, seen := range l.requests[ip] {
		if seen.After(cutoff) {
			kept = append(kept, seen)
		}
	}
	if len(kept) >= l.limit {
		l.requests[ip] = kept
		return false
	}
	l.requests[ip] = append(kept, now)
	return true
}
