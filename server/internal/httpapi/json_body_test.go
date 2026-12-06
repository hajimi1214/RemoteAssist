package httpapi

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"remoteassist/server/internal/session"
)

func TestJSONRequestBodyValidationPrecedesSessionMutation(t *testing.T) {
	tests := []struct {
		name       string
		suffix     string
		unknownKey bool
		valid      bool
	}{
		{name: "one object", valid: true},
		{name: "trailing whitespace", suffix: " \r\n\t", valid: true},
		{name: "second document", suffix: " {}"},
		{name: "trailing garbage", suffix: " trailing"},
		{name: "malformed second document", suffix: ` {"unfinished":`},
		{name: "oversized whitespace suffix", suffix: strings.Repeat(" ", 64*1024)},
		{name: "oversized second document", suffix: ` {"ignored":"` + strings.Repeat("x", 64*1024) + `"}`},
		{name: "unknown field", unknownKey: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			cfg := testConfig()
			store := session.NewStore(session.StoreConfig{})
			t.Cleanup(store.Stop)
			created, token, err := store.CreateShareSession()
			if err != nil {
				t.Fatal("could not create test session")
			}
			body := map[string]string{"token": token}
			if test.unknownKey {
				body["unknown"] = "rejected"
			}
			encoded, err := json.Marshal(body)
			if err != nil {
				t.Fatal("could not encode test request")
			}
			request := httptest.NewRequest(http.MethodPost, "/api/v1/share-sessions/"+created.ID+"/disconnect", strings.NewReader(string(encoded)+test.suffix))
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			app := NewServer(cfg, store, slog.Default()).Routes()
			app.ServeHTTP(response, request)

			if test.valid {
				current, err := store.Get(created.ID)
				if response.Code != http.StatusOK || err != nil || current.State != session.StateDisconnected {
					t.Fatalf("valid request did not disconnect session: status=%d", response.Code)
				}
				return
			}
			if response.Code != http.StatusBadRequest || strings.TrimSpace(response.Body.String()) != `{"error":"invalid_json"}` {
				t.Fatalf("invalid body response=%d, want 400 invalid_json", response.Code)
			}
			current, role, err := store.ValidateToken(created.ID, token)
			if err != nil || role != "host" || current.State != session.StateWaitingForController {
				t.Fatal("invalid request mutated session state or capabilities")
			}
		})
	}
}
