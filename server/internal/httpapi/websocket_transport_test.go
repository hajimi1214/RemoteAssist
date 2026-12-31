package httpapi

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestWebSocketTransportIDValidationAndForwarding(t *testing.T) {
	base := wsMessage{
		Type:         "offer",
		SessionID:    "session",
		SessionToken: "token",
		Timestamp:    1,
		Payload:      json.RawMessage("{\"type\":\"offer\",\"sdp\":\"v=0\"}"),
	}
	if !validWSMessage(base, "session", "token") {
		t.Fatal("legacy offer without a transport ID must remain valid")
	}

	for _, transportID := range []string{"primary", "native-video"} {
		t.Run(transportID, func(t *testing.T) {
			message := base
			message.TransportID = &transportID
			if !validWSMessage(message, "session", "token") {
				t.Fatal("valid transport ID was rejected")
			}
			message.SessionToken = ""
			encoded, err := json.Marshal(message)
			if err != nil {
				t.Fatal(err)
			}
			var forwarded wsMessage
			if err := json.Unmarshal(encoded, &forwarded); err != nil {
				t.Fatal(err)
			}
			if forwarded.TransportID == nil || *forwarded.TransportID != transportID {
				t.Fatalf("transport ID was not preserved: got %v", forwarded.TransportID)
			}
			if forwarded.SessionToken != "" {
				t.Fatal("socket token must not be forwarded")
			}
		})
	}

	for _, transportID := range []string{"", "-native", "Native", "native_video", strings.Repeat("a", 33)} {
		t.Run("reject_"+transportID, func(t *testing.T) {
			message := base
			message.TransportID = &transportID
			if validWSMessage(message, "session", "token") {
				t.Fatal("malformed transport ID was accepted")
			}
		})
	}

	ping := base
	ping.Type = "ping"
	validID := "native-video"
	ping.TransportID = &validID
	if validWSMessage(ping, "session", "token") {
		t.Fatal("transport IDs are only valid on offer, answer, and ICE messages")
	}
}
