package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestServiceVersionRequiresAuthentication(t *testing.T) {
	app := testServer()
	for _, token := range []string{"", "invalid-token"} {
		request := httptest.NewRequest(http.MethodGet, "/api/v1/service/version", nil)
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		response := httptest.NewRecorder()
		app.ServeHTTP(response, request)
		if response.Code != http.StatusUnauthorized {
			t.Errorf("token %q status=%d body=%s, want %d", token, response.Code, response.Body.String(), http.StatusUnauthorized)
		}
	}
}

func TestServiceVersionIsAvailableToAuthenticatedUsers(t *testing.T) {
	app := testServer()
	auth := registerTestUser(t, app)
	request := httptest.NewRequest(http.MethodGet, "/api/v1/service/version", nil)
	request.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	response := httptest.NewRecorder()
	app.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("service version status=%d body=%s, want %d", response.Code, response.Body.String(), http.StatusOK)
	}
	var body struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Version != buildVersion {
		t.Fatalf("service version=%q, want %q", body.Version, buildVersion)
	}
}
