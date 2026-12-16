package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"remoteassist/server/internal/session"
)

func TestWebSocketCredentialsUseFirstFrameOnly(t *testing.T) {
	app, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, token, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	legacy, response, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host")+"&token="+token, nil)
	if legacy != nil {
		legacy.Close()
	}
	if response != nil {
		defer response.Body.Close()
	}
	if err == nil || response == nil || response.StatusCode != http.StatusBadRequest {
		t.Fatal("URL credentials were accepted")
	}
	for _, frame := range []map[string]string{
		{"type": "offer", "token": token},
		{"type": "authenticate", "token": "invalid"},
		{"type": "authenticate", "token": strings.Repeat("x", 4096)},
	} {
		conn, _, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host"), nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := conn.WriteJSON(frame); err != nil {
			t.Fatal(err)
		}
		assertSocketClosed(t, conn)
		conn.Close()
		if app.peers.hasRole(created.ID, "host") {
			t.Fatal("unauthenticated connection was registered")
		}
	}
	// Invalid authentication must not end the actual session or block a valid host.
	valid := dialSessionPeer(t, server.URL, created.ID, token, "host")
	valid.Close()
}

func TestControllerArrivingBeforeHostStillPromptsForApproval(t *testing.T) {
	_, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	writeTestSignal(t, controller, created.ID, controllerToken, "ping")
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	if message := readTestSignal(t, host); message["type"] != "ping" {
		t.Fatalf("late host was not notified: %v", message)
	}
}

func TestWebSocketNegotiationRequiresHostApproval(t *testing.T) {
	app, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	if msg := readTestSignal(t, host); msg["type"] != "ping" {
		t.Fatalf("pending host prompt missing: %v", msg)
	}
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")

	writeTestSignal(t, host, created.ID, hostToken, "offer")
	if msg := readTestSignal(t, host); msg["code"] != "host_approval_required" {
		t.Fatalf("expected preapproval offer rejection, got %v", msg)
	}
	writeTestSignal(t, controller, created.ID, controllerToken, "ping")
	if msg := readTestSignal(t, host); msg["type"] != "ping" {
		t.Fatalf("preapproval request notification was not forwarded: %v", msg)
	}
	resp := httptest.NewRecorder()
	app.Routes().ServeHTTP(resp, jsonReq(http.MethodPost, "/api/v1/share-sessions/"+created.ID+"/approve", map[string]string{"token": hostToken}))
	if resp.Code != http.StatusOK || !strings.Contains(resp.Body.String(), "expiresAt") {
		t.Fatalf("approve did not include active expiry: status=%d body=%s", resp.Code, resp.Body.String())
	}
	if msg := readTestSignal(t, host); msg["type"] != "approved" {
		t.Fatalf("host approval notification missing: %v", msg)
	}
	if msg := readTestSignal(t, controller); msg["type"] != "approved" {
		t.Fatalf("controller approval notification missing: %v", msg)
	}
	writeTestSignal(t, host, created.ID, hostToken, "offer")
	msg := readTestSignal(t, controller)
	if msg["type"] != "offer" {
		t.Fatalf("authorized offer was not forwarded: %v", msg)
	}
	if _, leaked := msg["sessionToken"]; leaked {
		t.Fatal("peer received the host credential")
	}
}

func TestAuthorizedControllerWebSocketPingGetsLocalPong(t *testing.T) {
	_, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	if arrival := readTestSignalRaw(t, host); arrival["type"] != "peer_ready" || arrival["sessionId"] != created.ID || arrival["peerConnected"] != true {
		t.Fatal("host did not receive the controller arrival notification before the ping probe")
	}
	probeTimestamp := time.Now().UnixMilli()
	if err := controller.WriteJSON(map[string]any{
		"type": "ping", "sessionId": created.ID, "sessionToken": controllerToken,
		"ts": probeTimestamp, "payload": map[string]string{"value": "probe"},
	}); err != nil {
		t.Fatal(err)
	}

	pong := readTestSignal(t, controller)
	if pong["type"] != "pong" || pong["sessionId"] != created.ID || pong["ts"] != float64(probeTimestamp) {
		t.Fatalf("controller probe was not locally acknowledged with its timestamp: %#v", pong)
	}
	if _, leaked := pong["sessionToken"]; leaked {
		t.Fatal("websocket pong exposed the controller capability")
	}

	if err := host.SetReadDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	_, _, err = host.ReadMessage()
	if timeout, ok := err.(interface{ Timeout() bool }); !ok || !timeout.Timeout() {
		t.Fatalf("active controller ping should not be forwarded to host, read error=%v", err)
	}
}

func TestAuthorizedWebSocketPeerResumesAndContinuesForwarding(t *testing.T) {
	_, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	if err := host.Close(); err != nil {
		t.Fatal(err)
	}
	if message := readTestSignal(t, controller); message["type"] != "peer_suspended" || message["sessionId"] != created.ID || message["peerConnected"] != false {
		t.Fatalf("unexpected suspend notification: %v", message)
	}

	resumed, _, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host"), nil)
	if err != nil {
		t.Fatalf("host resume connection failed: %v", err)
	}
	t.Cleanup(func() { _ = resumed.Close() })
	if err := resumed.WriteJSON(map[string]string{"type": "resume", "token": hostToken}); err != nil {
		t.Fatal(err)
	}
	ready := readTestSignal(t, resumed)
	if ready["type"] != "ready" || ready["resumed"] != true || ready["peerConnected"] != true || ready["sessionId"] != created.ID {
		t.Fatalf("unexpected resume acknowledgement: %v", ready)
	}
	if message := readTestSignal(t, controller); message["type"] != "peer_resumed" || message["sessionId"] != created.ID || message["peerConnected"] != true {
		t.Fatalf("unexpected resume notification: %v", message)
	}

	writeTestSignal(t, resumed, created.ID, hostToken, "offer")
	if message := readTestSignal(t, controller); message["type"] != "offer" {
		t.Fatalf("resumed host signal was not forwarded: %v", message)
	}
}

func TestWebSocketReadySnapshotOrdersPeerReadyAcrossInitialAndResumedRoles(t *testing.T) {
	app, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}

	// The first role receives an offline snapshot. When the controller arrives,
	// its own ready snapshot reports the host and peer_ready is ordered onto the
	// already-registered host socket under the same hub lock.
	host, _, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = host.Close() })
	if err := host.WriteJSON(map[string]string{"type": "authenticate", "token": hostToken}); err != nil {
		t.Fatal(err)
	}
	hostReady := readTestSignalRaw(t, host)
	if hostReady["type"] != "ready" || hostReady["peerConnected"] != false {
		t.Fatalf("first host did not receive an offline peer snapshot: %v", hostReady)
	}
	controller, _, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "controller"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = controller.Close() })
	if err := controller.WriteJSON(map[string]string{"type": "authenticate", "token": controllerToken}); err != nil {
		t.Fatal(err)
	}
	controllerReady := readTestSignalRaw(t, controller)
	if controllerReady["type"] != "ready" || controllerReady["peerConnected"] != true {
		t.Fatalf("controller did not receive the online host snapshot: %v", controllerReady)
	}
	if event := readTestSignalRaw(t, host); event["type"] != "peer_ready" || event["sessionId"] != created.ID || event["peerConnected"] != true {
		t.Fatalf("host did not receive the controller-ready event: %v", event)
	}

	// A resumed host that registers before the controller gets the false
	// snapshot. The controller's later add emits peer_ready after that snapshot.
	if err := host.Close(); err != nil {
		t.Fatal(err)
	}
	if event := readTestSignalRaw(t, controller); event["type"] != "peer_suspended" || event["peerConnected"] != false {
		t.Fatalf("controller missed the host suspension: %v", event)
	}
	if err := controller.Close(); err != nil {
		t.Fatal(err)
	}
	// Controller disconnects and obtains its own resume window; host resume is
	// intentionally performed while the controller is already removed.
	waitForHubRole(t, app.peers, created.ID, "controller", false)

	resumedHost, _, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resumedHost.Close() })
	if err := resumedHost.WriteJSON(map[string]string{"type": "resume", "token": hostToken}); err != nil {
		t.Fatal(err)
	}
	resumedReady := readTestSignalRaw(t, resumedHost)
	if resumedReady["type"] != "ready" || resumedReady["resumed"] != true || resumedReady["peerConnected"] != false {
		t.Fatalf("unexpected offline peer resume snapshot: %v", resumedReady)
	}

	controller, _, err = websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "controller"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = controller.Close() })
	if err := controller.WriteJSON(map[string]string{"type": "resume", "token": controllerToken}); err != nil {
		t.Fatal(err)
	}
	controllerReady = readTestSignalRaw(t, controller)
	if controllerReady["type"] != "ready" || controllerReady["resumed"] != true || controllerReady["peerConnected"] != true {
		t.Fatalf("controller did not receive the resumed host snapshot: %v", controllerReady)
	}
	if event := readTestSignalRaw(t, resumedHost); event["type"] != "peer_resumed" || event["peerConnected"] != true {
		t.Fatalf("resumed host missed the controller-resumed event: %v", event)
	}
}

func waitForHubRole(t *testing.T, hub *peerHub, sessionID, role string, wantConnected bool) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if hub.hasRole(sessionID, role) == wantConnected {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("role %s connected=%t, want %t", role, hub.hasRole(sessionID, role), wantConnected)
}

func TestWebSocketResumeReplacesPeerStillInHubAndIgnoresLateCleanup(t *testing.T) {
	app, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	oldHost := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	defer controller.Close()
	defer oldHost.Close()

	app.peers.mu.RLock()
	oldPeer := app.peers.peers[created.ID]["host"]
	app.peers.mu.RUnlock()
	if oldPeer == nil {
		t.Fatal("initial host peer was not registered")
	}

	resumedHost, _, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host"), nil)
	if err != nil {
		t.Fatalf("resume websocket upgrade failed while old role remained in hub: %v", err)
	}
	defer resumedHost.Close()
	if err := resumedHost.WriteJSON(map[string]string{"type": "resume", "token": hostToken}); err != nil {
		t.Fatal(err)
	}
	ready := readTestSignal(t, resumedHost)
	if ready["type"] != "ready" || ready["resumed"] != true || ready["sessionId"] != created.ID {
		t.Fatalf("unexpected resume acknowledgement: %v", ready)
	}
	if message := readTestSignal(t, controller); message["type"] != "peer_suspended" || message["peerConnected"] != false {
		t.Fatalf("replacement did not suspend the previous signaling role first: %v", message)
	}
	if message := readTestSignal(t, controller); message["type"] != "peer_resumed" || message["peerConnected"] != true {
		t.Fatalf("replacement did not resume the signaling role second: %v", message)
	}

	app.peers.mu.RLock()
	currentPeer := app.peers.peers[created.ID]["host"]
	app.peers.mu.RUnlock()
	if currentPeer == nil || currentPeer == oldPeer {
		t.Fatal("resume did not atomically replace the old hub peer")
	}
	select {
	case <-oldPeer.writerDone:
	case <-time.After(time.Second):
		t.Fatal("replaced signaling writer did not stop")
	}

	// This is the same cleanup called by the old socket's readPump after its
	// server-side close wakes it. The hub ownership check must leave the new
	// role and its session capability intact.
	app.cleanupPeer(oldPeer, hostToken)
	if _, actualRole, err := store.ValidateToken(created.ID, hostToken); err != nil || actualRole != "host" {
		t.Fatalf("late cleanup invalidated the replacement session: role=%q err=%v", actualRole, err)
	}
	app.peers.mu.RLock()
	stillCurrent := app.peers.peers[created.ID]["host"] == currentPeer
	app.peers.mu.RUnlock()
	if !stillCurrent {
		t.Fatal("late cleanup removed the replacement signaling peer")
	}

	writeTestSignal(t, resumedHost, created.ID, hostToken, "offer")
	if message := readTestSignal(t, controller); message["type"] != "offer" {
		t.Fatalf("replacement signaling peer did not forward messages: %v", message)
	}
}

func TestPeerSuspendedIsQueuedBeforeConcurrentPeerResumed(t *testing.T) {
	const sessionID = "session-order"
	hub := newPeerHub()
	controller := &peer{sessionID: sessionID, role: "controller", send: make(chan []byte, 4)}
	oldHost := &peer{sessionID: sessionID, role: "host", send: make(chan []byte, 1)}
	if !hub.add(controller) || !hub.add(oldHost) {
		t.Fatal("could not register initial peers")
	}

	leaseStarted := make(chan struct{})
	allowSuspendCommit := make(chan struct{})
	suspendDone := make(chan bool, 1)
	go func() {
		suspendDone <- hub.suspendSessionIfCurrent(oldHost, func() error {
			close(leaseStarted)
			<-allowSuspendCommit
			return nil
		}, "peer_suspended", func() {})
	}()
	<-leaseStarted

	resumeBlockedByHub := make(chan struct{})
	type resumeResult struct {
		peerConnected bool
		err           error
	}
	resumeDone := make(chan resumeResult, 1)
	go func() {
		if hub.mu.TryLock() {
			hub.mu.Unlock()
			resumeDone <- resumeResult{err: errors.New("hub lock was not held")}
			return
		}
		close(resumeBlockedByHub)
		resumedHost := &peer{sessionID: sessionID, role: "host", send: make(chan []byte, 1)}
		peerConnected, err := hub.resumePeer(resumedHost, func(bool) error { return nil }, func() {})
		resumeDone <- resumeResult{peerConnected: peerConnected, err: err}
	}()
	<-resumeBlockedByHub
	// The resume may already be validated when it reaches the hub. It must wait
	// for the suspension event to enter the existing peer's FIFO send queue.
	close(allowSuspendCommit)
	if !<-suspendDone {
		t.Fatal("host did not enter the bounded suspension state")
	}
	resumed := <-resumeDone
	if resumed.err != nil || !resumed.peerConnected {
		t.Fatalf("resumed host peer snapshot/notification failed: result=%+v", resumed)
	}

	first, firstConnected := readHubSystemState(t, controller.send)
	second, secondConnected := readHubSystemState(t, controller.send)
	if first != "peer_suspended" || firstConnected || second != "peer_resumed" || !secondConnected {
		t.Fatalf("peer state notifications arrived with wrong order/state: %q connected=%t then %q connected=%t", first, firstConnected, second, secondConnected)
	}
}

func readHubSystemState(t *testing.T, messages <-chan []byte) (string, bool) {
	t.Helper()
	select {
	case raw := <-messages:
		var message struct {
			Type          string `json:"type"`
			PeerConnected bool   `json:"peerConnected"`
		}
		if err := json.Unmarshal(raw, &message); err != nil {
			t.Fatalf("decode queued system event: %v", err)
		}
		return message.Type, message.PeerConnected
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for queued system event")
		return "", false
	}
}

func TestExpiredWebSocketResumeClosesOtherPeer(t *testing.T) {
	start := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	var clock atomic.Int64
	clock.Store(start.UnixNano())
	app, store, server := newWebSocketTestServer(t, session.StoreConfig{
		Now: func() time.Time { return time.Unix(0, clock.Load()) },
	})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	if err := host.Close(); err != nil {
		t.Fatal(err)
	}
	if message := readTestSignal(t, controller); message["type"] != "peer_suspended" {
		t.Fatalf("unexpected suspend notification: %v", message)
	}

	clock.Add(int64(session.WebSocketResumeWindow))
	app.expirePeerResume(created.ID)
	assertSocketClosed(t, controller)
	closed, err := store.Get(created.ID)
	if err != nil || closed.State != session.StateDisconnected || closed.HostToken != "" || closed.ControllerToken != "" {
		t.Fatalf("expired websocket resume did not clear session capabilities: session=%#v err=%v", closed, err)
	}
}

func TestPeerStateNotificationQueueFullDisconnectsSession(t *testing.T) {
	for _, typ := range []string{"peer_suspended", "peer_resumed"} {
		t.Run(typ, func(t *testing.T) {
			app, store, _ := newWebSocketTestServer(t, session.StoreConfig{})
			created, hostToken, err := store.CreateShareSession()
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := store.Join(created.Code); err != nil {
				t.Fatal(err)
			}
			if _, err := store.Approve(created.ID, hostToken); err != nil {
				t.Fatal(err)
			}
			target := &peer{sessionID: created.ID, role: "controller", send: make(chan []byte, 1)}
			if !app.peers.add(target) {
				t.Fatal("could not register notification target")
			}
			target.send <- []byte("queued")
			source := &peer{sessionID: created.ID, role: "host", send: make(chan []byte, 1)}
			var sent bool
			if typ == "peer_suspended" {
				if !app.peers.add(source) {
					t.Fatal("could not register notification source")
				}
				sent = app.peers.suspendSessionIfCurrent(source, func() error {
					return store.BeginPeerResume(created.ID, hostToken, "host", session.WebSocketResumeWindow)
				}, typ, func() {
					_, _ = store.Disconnect(created.ID, hostToken)
				})
			} else {
				_, resumeErr := app.peers.resumePeer(source, func(bool) error { return nil }, func() {
					_, _ = store.Disconnect(created.ID, hostToken)
				})
				sent = resumeErr == nil
			}
			if sent {
				t.Fatal("full notification queue was reported as delivered")
			}
			if app.peers.hasRole(created.ID, "controller") {
				t.Fatal("queue failure left the other peer connected")
			}
			if _, _, err := store.ValidateToken(created.ID, hostToken); err == nil {
				t.Fatal("queue failure left host capability valid")
			}
		})
	}
}

func TestWebSocketDuplicateRoleDoesNotReplaceOriginal(t *testing.T) {
	_, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	duplicate, resp, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host"), nil)
	if resp != nil {
		defer resp.Body.Close()
	}
	if err != nil || duplicate == nil {
		t.Fatalf("duplicate host handshake did not reach first-frame authentication: response=%v err=%v", resp, err)
	}
	if err := duplicate.WriteJSON(map[string]string{"type": "authenticate", "token": hostToken}); err != nil {
		t.Fatal(err)
	}
	assertSocketClosed(t, duplicate)
	if err := duplicate.Close(); err != nil {
		t.Fatal(err)
	}
	writeTestSignal(t, host, created.ID, hostToken, "offer")
	if msg := readTestSignal(t, controller); msg["type"] != "offer" {
		t.Fatalf("duplicate attempt damaged the original connection: %v", msg)
	}
}

func TestSessionHTTPActionClosesBothWebSockets(t *testing.T) {
	for _, action := range []string{"reject", "disconnect"} {
		t.Run(action, func(t *testing.T) {
			app, store, server := newWebSocketTestServer(t, session.StoreConfig{})
			created, hostToken, err := store.CreateShareSession()
			if err != nil {
				t.Fatal(err)
			}
			_, controllerToken, err := store.Join(created.Code)
			if err != nil {
				t.Fatal(err)
			}
			host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
			controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
			resp := httptest.NewRecorder()
			app.Routes().ServeHTTP(resp, jsonReq(http.MethodPost, "/api/v1/share-sessions/"+created.ID+"/"+action, map[string]string{"token": hostToken}))
			if resp.Code != http.StatusOK {
				t.Fatalf("%s status=%d body=%s", action, resp.Code, resp.Body.String())
			}
			assertSocketClosed(t, host)
			assertSocketClosed(t, controller)
			if _, _, err := store.ValidateToken(created.ID, controllerToken); err == nil {
				t.Fatal("terminal session still accepted controller token")
			}
		})
	}
}

func TestServerShutdownClosesPeersAndRejectsNewConnections(t *testing.T) {
	app, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")

	app.CloseWebSockets()
	app.CloseWebSockets()
	assertSocketClosedWithCode(t, host, websocket.CloseGoingAway)
	assertSocketClosedWithCode(t, controller, websocket.CloseGoingAway)
	if app.peers.hasRole(created.ID, "host") || app.peers.hasRole(created.ID, "controller") {
		t.Fatal("server shutdown retained a websocket peer")
	}

	late, _, err := websocket.DefaultDialer.Dial(sessionWSURL(server.URL, created.ID, "host"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := late.WriteJSON(map[string]string{"type": "authenticate", "token": hostToken}); err != nil {
		t.Fatal(err)
	}
	assertSocketClosed(t, late)
	_ = late.Close()
	if app.peers.hasRole(created.ID, "host") {
		t.Fatal("server accepted a websocket peer after shutdown")
	}

	store.Shutdown()
	if _, _, err := store.ValidateToken(created.ID, hostToken); err == nil {
		t.Fatal("server shutdown left the host capability valid")
	}
}

func TestHTTPServerShutdownClosesHijackedWebSockets(t *testing.T) {
	store := session.NewStore(session.StoreConfig{CleanupInterval: time.Hour})
	app := NewServer(testConfig(), store, slog.New(slog.NewTextHandler(io.Discard, nil)))
	server := httptest.NewUnstartedServer(app.Routes())
	server.Config.RegisterOnShutdown(app.CloseWebSockets)
	server.Start()
	t.Cleanup(func() {
		server.Close()
		store.Stop()
	})

	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := server.Config.Shutdown(ctx); err != nil {
		t.Fatalf("HTTP server shutdown failed: %v", err)
	}
	assertSocketClosedWithCode(t, host, websocket.CloseGoingAway)
	assertSocketClosedWithCode(t, controller, websocket.CloseGoingAway)
}

func TestSessionExpiryClosesIdleWebSockets(t *testing.T) {
	var clock atomic.Int64
	clock.Store(time.Date(2026, 11, 19, 0, 0, 0, 0, time.UTC).UnixNano())
	_, store, server := newWebSocketTestServer(t, session.StoreConfig{
		ActiveTTL: time.Minute,
		Now:       func() time.Time { return time.Unix(0, clock.Load()) },
	})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	clock.Add(int64(time.Minute))
	assertSocketClosed(t, host)
	assertSocketClosed(t, controller)
}

func TestWebSocketDisconnectSignalClosesBothPeers(t *testing.T) {
	_, store, server := newWebSocketTestServer(t, session.StoreConfig{})
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	host := dialSessionPeer(t, server.URL, created.ID, hostToken, "host")
	controller := dialSessionPeer(t, server.URL, created.ID, controllerToken, "controller")
	writeTestSignal(t, controller, created.ID, controllerToken, "disconnect")
	assertSocketClosed(t, host)
	assertSocketClosed(t, controller)
}

func TestPeerHubStaleCleanupCannotEndLaterPeer(t *testing.T) {
	hub := newPeerHub()
	old := &peer{sessionID: "session", role: "host", send: make(chan []byte, 16)}
	if !hub.add(old) || !hub.remove(old) {
		t.Fatal("could not register and remove initial peer")
	}
	current := &peer{sessionID: "session", role: "host", send: make(chan []byte, 16)}
	if !hub.add(current) {
		t.Fatal("could not register later peer")
	}
	ended := false
	if hub.closeSessionIfCurrent(old, func() { ended = true }) || ended || !hub.hasRole("session", "host") {
		t.Fatal("stale cleanup terminated a later peer")
	}
	hub.closeSession("session")
}

func TestPeerHubConcurrentForwardRemoveAndClose(t *testing.T) {
	for i := 0; i < 64; i++ {
		hub := newPeerHub()
		host := &peer{sessionID: "session", role: "host", send: make(chan []byte, 16)}
		controller := &peer{sessionID: "session", role: "controller", send: make(chan []byte, 16)}
		if !hub.add(host) || !hub.add(controller) {
			t.Fatal("initial peer registration failed")
		}
		var wg sync.WaitGroup
		for operation := 0; operation < 6; operation++ {
			wg.Add(1)
			go func(operation int) {
				defer wg.Done()
				for j := 0; j < 20; j++ {
					switch operation {
					case 0:
						hub.forward(host, []byte("offer"))
					case 1:
						hub.forward(controller, []byte("answer"))
					case 2:
						hub.broadcastSystem("session", "approved")
					case 3:
						hub.send(host, []byte("error"))
					case 4:
						hub.remove(host)
					default:
						hub.closeSession("session")
					}
				}
			}(operation)
		}
		wg.Wait()
		hub.closeSession("session")
	}
}

func newWebSocketTestServer(t *testing.T, cfg session.StoreConfig) (*Server, *session.Store, *httptest.Server) {
	t.Helper()
	cfg.CleanupInterval = time.Hour
	store := session.NewStore(cfg)
	app := NewServer(testConfig(), store, slog.New(slog.NewTextHandler(io.Discard, nil)))
	server := httptest.NewServer(app.Routes())
	t.Cleanup(func() {
		app.peers.mu.RLock()
		ids := make([]string, 0, len(app.peers.peers))
		for id := range app.peers.peers {
			ids = append(ids, id)
		}
		app.peers.mu.RUnlock()
		for _, id := range ids {
			app.peers.closeSession(id)
		}
		server.Close()
		store.Stop()
	})
	return app, store, server
}

func sessionWSURL(baseURL, sessionID, role string) string {
	return "ws" + strings.TrimPrefix(baseURL, "http") + "/api/v1/ws?" + url.Values{
		"sessionId": {sessionID}, "role": {role},
	}.Encode()
}

func dialSessionPeer(t *testing.T, baseURL, sessionID, token, role string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial(sessionWSURL(baseURL, sessionID, role), nil)
	if err != nil {
		t.Fatalf("%s websocket connection failed: %v", role, err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.WriteJSON(map[string]string{"type": "authenticate", "token": token}); err != nil {
		t.Fatal(err)
	}
	if message := readTestSignal(t, conn); message["type"] != "ready" {
		t.Fatalf("authentication was not acknowledged: %v", message)
	}
	return conn
}

func writeTestSignal(t *testing.T, conn *websocket.Conn, sessionID, token, typ string) {
	t.Helper()
	if err := conn.WriteJSON(map[string]any{"type": typ, "sessionId": sessionID, "sessionToken": token, "ts": time.Now().UnixMilli(), "payload": map[string]string{"value": "test"}}); err != nil {
		t.Fatal(err)
	}
}

func readTestSignal(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	for {
		message := readTestSignalRaw(t, conn)
		// Most lifecycle tests assert application signaling, not the initial
		// role-presence event. Dedicated readiness tests use the raw reader.
		if message["type"] == "peer_ready" {
			continue
		}
		return message
	}
}

func readTestSignalRaw(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var result map[string]any
	if err := conn.ReadJSON(&result); err != nil {
		t.Fatal(err)
	}
	return result
}

func assertSocketClosed(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var err error
	for i := 0; i < 32; i++ {
		_, _, err = conn.ReadMessage()
		if err != nil {
			break
		}
	}
	if err == nil {
		t.Fatal("expected websocket to close")
	}
	if networkError, ok := err.(interface{ Timeout() bool }); ok && networkError.Timeout() {
		t.Fatal("websocket remained open until the read deadline")
	}
}

func assertSocketClosedWithCode(t *testing.T, conn *websocket.Conn, expectedCode int) {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for i := 0; i < 32; i++ {
		_, _, err := conn.ReadMessage()
		if err == nil {
			continue
		}
		var closeErr *websocket.CloseError
		if !errors.As(err, &closeErr) || closeErr.Code != expectedCode {
			t.Fatalf("websocket close error=%v, want close code %d", err, expectedCode)
		}
		return
	}
	t.Fatal("websocket remained open after server shutdown")
}
