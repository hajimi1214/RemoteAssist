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

func TestAuthAndDeviceEndpoints(t *testing.T) {
	app := testServer()

	register := httptest.NewRecorder()
	app.ServeHTTP(register, jsonReq(http.MethodPost, "/api/v1/auth/register", map[string]string{
		"username": "alice",
		"email":    "alice@example.com",
		"password": "correct horse battery",
	}))
	if register.Code != http.StatusCreated {
		t.Fatalf("register status=%d body=%s", register.Code, register.Body.String())
	}
	var auth struct {
		AccessToken  string `json:"accessToken"`
		RefreshToken string `json:"refreshToken"`
	}
	if err := json.Unmarshal(register.Body.Bytes(), &auth); err != nil {
		t.Fatal(err)
	}

	me := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	req.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	app.ServeHTTP(me, req)
	if me.Code != http.StatusOK {
		t.Fatalf("me status=%d body=%s", me.Code, me.Body.String())
	}

	deviceResp := httptest.NewRecorder()
	req = jsonReq(http.MethodPost, "/api/v1/devices/register", map[string]string{
		"deviceName":        "Alice PC",
		"deviceFingerprint": "fp-1",
		"osName":            "Windows 11",
		"appVersion":        "0.2.0",
	})
	req.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	app.ServeHTTP(deviceResp, req)
	if deviceResp.Code != http.StatusCreated {
		t.Fatalf("device register status=%d body=%s", deviceResp.Code, deviceResp.Body.String())
	}
	var deviceBody struct {
		Device struct {
			ID string `json:"id"`
		} `json:"device"`
	}
	_ = json.Unmarshal(deviceResp.Body.Bytes(), &deviceBody)

	listResp := httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/v1/devices?currentDeviceId="+deviceBody.Device.ID, nil)
	req.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	app.ServeHTTP(listResp, req)
	if listResp.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", listResp.Code, listResp.Body.String())
	}

	deleteResp := httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodDelete, "/api/v1/devices/"+deviceBody.Device.ID, nil)
	req.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	app.ServeHTTP(deleteResp, req)
	if deleteResp.Code != http.StatusOK {
		t.Fatalf("delete status=%d body=%s", deleteResp.Code, deleteResp.Body.String())
	}
}

func TestUpdateDeviceNoteLimitReturnsFixedErrorWithoutChangingStoredNote(t *testing.T) {
	app := testServer()
	auth := registerTestUser(t, app)
	deviceID := registerTestDevice(t, app, auth.AccessToken, "Note PC", "note-limit-fingerprint")

	update := func(note string) *httptest.ResponseRecorder {
		t.Helper()
		req := jsonReq(http.MethodPatch, "/api/v1/devices/"+deviceID, map[string]string{"note": note})
		req.Header.Set("Authorization", "Bearer "+auth.AccessToken)
		resp := httptest.NewRecorder()
		app.ServeHTTP(resp, req)
		return resp
	}

	const originalNote = "desk"
	if resp := update(originalNote); resp.Code != http.StatusOK {
		t.Fatalf("initial device note update status=%d body=%s", resp.Code, resp.Body.String())
	}

	sensitiveMarker := "private-note-marker"
	tooLong := strings.Repeat("x", 121) + sensitiveMarker
	resp := update(tooLong)
	if resp.Code != http.StatusBadRequest {
		t.Fatalf("overlong device note status=%d body=%s, want 400", resp.Code, resp.Body.String())
	}
	var errorBody struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &errorBody); err != nil {
		t.Fatalf("decode fixed validation error: %v; body=%s", err, resp.Body.String())
	}
	if errorBody.Error != "device_note_too_long" {
		t.Fatalf("overlong device note error=%q, want device_note_too_long", errorBody.Error)
	}
	if strings.Contains(resp.Body.String(), sensitiveMarker) {
		t.Fatal("validation response exposed the submitted note")
	}

	list := httptest.NewRecorder()
	listRequest := httptest.NewRequest(http.MethodGet, "/api/v1/devices?currentDeviceId="+deviceID, nil)
	listRequest.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	app.ServeHTTP(list, listRequest)
	if list.Code != http.StatusOK {
		t.Fatalf("list devices after rejected note status=%d body=%s", list.Code, list.Body.String())
	}
	var listed struct {
		Devices []struct {
			Note string `json:"note"`
		} `json:"devices"`
	}
	if err := json.Unmarshal(list.Body.Bytes(), &listed); err != nil {
		t.Fatalf("decode devices after rejected note: %v; body=%s", err, list.Body.String())
	}
	if len(listed.Devices) != 1 || listed.Devices[0].Note != originalNote {
		t.Fatalf("rejected note changed stored device value: %#v, want note %q", listed.Devices, originalNote)
	}
}

func TestDeviceRevocationKeepsAnotherDevicesRefreshSession(t *testing.T) {
	app := testServer()
	deviceAAuth := registerTestUser(t, app)
	deviceA := registerTestDevice(t, app, deviceAAuth.AccessToken, "Device A", "device-a", deviceAAuth.RefreshToken)

	login := httptest.NewRecorder()
	app.ServeHTTP(login, jsonReq(http.MethodPost, "/api/v1/auth/login", map[string]string{
		"login":    "bob",
		"password": "correct horse battery",
	}))
	if login.Code != http.StatusOK {
		t.Fatalf("second device login status=%d body=%s", login.Code, login.Body.String())
	}
	var deviceBAuth struct {
		AccessToken  string `json:"accessToken"`
		RefreshToken string `json:"refreshToken"`
	}
	if err := json.Unmarshal(login.Body.Bytes(), &deviceBAuth); err != nil {
		t.Fatal(err)
	}
	registerB := httptest.NewRecorder()
	registerBRequest := jsonReq(http.MethodPost, "/api/v1/devices/register", map[string]string{
		"deviceName":        "Device B",
		"deviceFingerprint": "device-b",
		"osName":            "Windows",
		"appVersion":        "1.0.0",
		"refreshToken":      deviceBAuth.RefreshToken,
	})
	registerBRequest.Header.Set("Authorization", "Bearer "+deviceBAuth.AccessToken)
	app.ServeHTTP(registerB, registerBRequest)
	if registerB.Code != http.StatusCreated {
		t.Fatalf("second device registration status=%d body=%s", registerB.Code, registerB.Body.String())
	}
	if strings.Contains(registerB.Body.String(), deviceBAuth.RefreshToken) {
		t.Fatal("device registration response exposed the refresh token")
	}
	var deviceBBody struct {
		Device struct {
			ID string `json:"id"`
		} `json:"device"`
	}
	if err := json.Unmarshal(registerB.Body.Bytes(), &deviceBBody); err != nil {
		t.Fatal(err)
	}
	deviceB := deviceBBody.Device.ID

	revokeA := httptest.NewRecorder()
	revokeRequest := httptest.NewRequest(http.MethodDelete, "/api/v1/devices/"+deviceA, nil)
	revokeRequest.Header.Set("Authorization", "Bearer "+deviceAAuth.AccessToken)
	app.ServeHTTP(revokeA, revokeRequest)
	if revokeA.Code != http.StatusOK {
		t.Fatalf("device A revocation status=%d body=%s", revokeA.Code, revokeA.Body.String())
	}
	oldTokenMe := httptest.NewRecorder()
	oldTokenRequest := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	oldTokenRequest.Header.Set("Authorization", "Bearer "+deviceAAuth.AccessToken)
	app.ServeHTTP(oldTokenMe, oldTokenRequest)
	if oldTokenMe.Code != http.StatusUnauthorized {
		t.Fatalf("device A access token remained valid after revocation: status=%d body=%s", oldTokenMe.Code, oldTokenMe.Body.String())
	}

	refreshA := httptest.NewRecorder()
	app.ServeHTTP(refreshA, jsonReq(http.MethodPost, "/api/v1/auth/refresh", map[string]string{"refreshToken": deviceAAuth.RefreshToken}))
	if refreshA.Code != http.StatusUnauthorized {
		t.Fatalf("revoked device A refresh status=%d body=%s", refreshA.Code, refreshA.Body.String())
	}
	refreshB := httptest.NewRecorder()
	app.ServeHTTP(refreshB, jsonReq(http.MethodPost, "/api/v1/auth/refresh", map[string]string{"refreshToken": deviceBAuth.RefreshToken}))
	if refreshB.Code != http.StatusOK {
		t.Fatalf("unrevoked device B refresh status=%d body=%s", refreshB.Code, refreshB.Body.String())
	}
	var rotatedB struct {
		AccessToken  string `json:"accessToken"`
		RefreshToken string `json:"refreshToken"`
	}
	if err := json.Unmarshal(refreshB.Body.Bytes(), &rotatedB); err != nil || rotatedB.RefreshToken == "" || rotatedB.AccessToken == "" {
		t.Fatalf("device B refresh did not issue rotated access and refresh tokens: body=%s err=%v", refreshB.Body.String(), err)
	}
	oldDeviceBMe := httptest.NewRecorder()
	oldDeviceBRequest := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	oldDeviceBRequest.Header.Set("Authorization", "Bearer "+deviceBAuth.AccessToken)
	app.ServeHTTP(oldDeviceBMe, oldDeviceBRequest)
	if oldDeviceBMe.Code != http.StatusUnauthorized {
		t.Fatalf("pre-revocation device B access token remained valid: status=%d body=%s", oldDeviceBMe.Code, oldDeviceBMe.Body.String())
	}

	devices := httptest.NewRecorder()
	listRequest := httptest.NewRequest(http.MethodGet, "/api/v1/devices?currentDeviceId="+deviceB, nil)
	listRequest.Header.Set("Authorization", "Bearer "+rotatedB.AccessToken)
	app.ServeHTTP(devices, listRequest)
	if devices.Code != http.StatusOK || !strings.Contains(devices.Body.String(), `"id":"`+deviceB+`"`) || strings.Contains(devices.Body.String(), `"id":"`+deviceA+`"`) {
		t.Fatalf("device A revocation changed the wrong device list: status=%d body=%s", devices.Code, devices.Body.String())
	}
}

func TestOldStyleRegistrationCannotReactivateRevokedDevice(t *testing.T) {
	app := testServer()
	auth := registerTestUser(t, app)
	deviceID := registerTestDevice(t, app, auth.AccessToken, "Legacy device", "legacy-fp", auth.RefreshToken)

	revoke := httptest.NewRecorder()
	revokeRequest := httptest.NewRequest(http.MethodDelete, "/api/v1/devices/"+deviceID, nil)
	revokeRequest.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	app.ServeHTTP(revoke, revokeRequest)
	if revoke.Code != http.StatusOK {
		t.Fatalf("device revocation status=%d body=%s", revoke.Code, revoke.Body.String())
	}

	login := httptest.NewRecorder()
	app.ServeHTTP(login, jsonReq(http.MethodPost, "/api/v1/auth/login", map[string]string{
		"login":    "bob",
		"password": "correct horse battery",
	}))
	if login.Code != http.StatusOK {
		t.Fatalf("login after device revocation status=%d body=%s", login.Code, login.Body.String())
	}
	var currentAuth struct {
		AccessToken string `json:"accessToken"`
	}
	if err := json.Unmarshal(login.Body.Bytes(), &currentAuth); err != nil || currentAuth.AccessToken == "" {
		t.Fatalf("login after device revocation returned no current access token: body=%s err=%v", login.Body.String(), err)
	}

	oldStyleRegister := jsonReq(http.MethodPost, "/api/v1/devices/register", map[string]string{
		"deviceName":        "Legacy device",
		"deviceFingerprint": "legacy-fp",
		"osName":            "Windows",
		"appVersion":        "1.0.0",
	})
	oldStyleRegister.Header.Set("Authorization", "Bearer "+currentAuth.AccessToken)
	reactivated := httptest.NewRecorder()
	app.ServeHTTP(reactivated, oldStyleRegister)
	if reactivated.Code == http.StatusCreated {
		t.Fatal("old-style registration without a refresh token reactivated the revoked device")
	}

	list := httptest.NewRecorder()
	listRequest := httptest.NewRequest(http.MethodGet, "/api/v1/devices", nil)
	listRequest.Header.Set("Authorization", "Bearer "+currentAuth.AccessToken)
	app.ServeHTTP(list, listRequest)
	if list.Code != http.StatusOK || strings.Contains(list.Body.String(), `"id":"`+deviceID+`"`) {
		t.Fatalf("rejected old-style registration changed revoked device visibility: status=%d body=%s", list.Code, list.Body.String())
	}
}

func TestDeviceAssistRequestEndpoint(t *testing.T) {
	app := testServer()
	auth := registerTestUser(t, app)
	host := registerTestDevice(t, app, auth.AccessToken, "Host PC", "host-fp")
	controller := registerTestDevice(t, app, auth.AccessToken, "Controller PC", "controller-fp")

	req := jsonReq(http.MethodPost, "/api/v1/devices/"+host+"/assist", map[string]string{"controllerDeviceId": controller})
	req.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	resp := httptest.NewRecorder()
	app.ServeHTTP(resp, req)
	if resp.Code != http.StatusCreated {
		t.Fatalf("assist request status=%d body=%s", resp.Code, resp.Body.String())
	}
	var created struct {
		Request struct {
			ID string `json:"id"`
		} `json:"request"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/v1/devices/"+host+"/assist-requests", nil)
	req.Header.Set("Authorization", "Bearer "+auth.AccessToken)
	resp = httptest.NewRecorder()
	app.ServeHTTP(resp, req)
	if resp.Code != http.StatusOK {
		t.Fatalf("assist list status=%d body=%s", resp.Code, resp.Body.String())
	}

	unauthorized := httptest.NewRecorder()
	app.ServeHTTP(unauthorized, jsonReq(http.MethodPost, "/api/v1/assist-requests/"+created.Request.ID+"/resolve", map[string]string{"status": "ACCEPTED"}))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized resolve status=%d body=%s", unauthorized.Code, unauthorized.Body.String())
	}

	resolve := func() *httptest.ResponseRecorder {
		request := jsonReq(http.MethodPost, "/api/v1/assist-requests/"+created.Request.ID+"/resolve", map[string]string{"status": "ACCEPTED"})
		request.Header.Set("Authorization", "Bearer "+auth.AccessToken)
		result := httptest.NewRecorder()
		app.ServeHTTP(result, request)
		return result
	}
	if result := resolve(); result.Code != http.StatusOK {
		t.Fatalf("assist resolve status=%d body=%s", result.Code, result.Body.String())
	}
	if result := resolve(); result.Code != http.StatusConflict {
		t.Fatalf("repeat assist resolve status=%d body=%s", result.Code, result.Body.String())
	}
}

func TestDeviceAssistRequestLimitReturnsTooManyRequests(t *testing.T) {
	cfg := testConfig()
	store := session.NewStore(session.StoreConfig{})
	defer store.Stop()
	server := NewServer(cfg, store, slog.Default())
	server.assist = newAssistHub(assistHubConfig{GlobalLimit: 1})
	app := server.Routes()
	auth := registerTestUser(t, app)
	host := registerTestDevice(t, app, auth.AccessToken, "Host", "host")
	first := registerTestDevice(t, app, auth.AccessToken, "Controller A", "controller-a")
	second := registerTestDevice(t, app, auth.AccessToken, "Controller B", "controller-b")
	for i, controller := range []string{first, second} {
		request := jsonReq(http.MethodPost, "/api/v1/devices/"+host+"/assist", map[string]string{"controllerDeviceId": controller})
		request.Header.Set("Authorization", "Bearer "+auth.AccessToken)
		response := httptest.NewRecorder()
		app.ServeHTTP(response, request)
		want := http.StatusCreated
		if i == 1 {
			want = http.StatusTooManyRequests
		}
		if response.Code != want {
			t.Fatalf("request %d status=%d want=%d body=%s", i, response.Code, want, response.Body.String())
		}
	}
}

func TestAssistResolveRequiresHostOwnership(t *testing.T) {
	app := testServer()
	owner := registerTestUser(t, app)
	other := registerNamedTestUser(t, app, "carol", "carol@example.com")
	host := registerTestDevice(t, app, owner.AccessToken, "Host PC", "owned-host")
	controller := registerTestDevice(t, app, owner.AccessToken, "Controller PC", "owned-controller")
	create := jsonReq(http.MethodPost, "/api/v1/devices/"+host+"/assist", map[string]string{"controllerDeviceId": controller})
	create.Header.Set("Authorization", "Bearer "+owner.AccessToken)
	created := httptest.NewRecorder()
	app.ServeHTTP(created, create)
	var body struct {
		Request struct {
			ID string `json:"id"`
		} `json:"request"`
	}
	if err := json.Unmarshal(created.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}

	resolve := jsonReq(http.MethodPost, "/api/v1/assist-requests/"+body.Request.ID+"/resolve", map[string]string{"status": "ACCEPTED"})
	resolve.Header.Set("Authorization", "Bearer "+other.AccessToken)
	resp := httptest.NewRecorder()
	app.ServeHTTP(resp, resolve)
	if resp.Code != http.StatusNotFound {
		t.Fatalf("non-owner resolve status=%d body=%s", resp.Code, resp.Body.String())
	}
}

func registerTestUser(t *testing.T, app http.Handler) struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
} {
	return registerNamedTestUser(t, app, "bob", "bob@example.com")
}

func registerNamedTestUser(t *testing.T, app http.Handler, username, email string) struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
} {
	t.Helper()
	resp := httptest.NewRecorder()
	app.ServeHTTP(resp, jsonReq(http.MethodPost, "/api/v1/auth/register", map[string]string{
		"username": username,
		"email":    email,
		"password": "correct horse battery",
	}))
	if resp.Code != http.StatusCreated {
		t.Fatalf("register status=%d body=%s", resp.Code, resp.Body.String())
	}
	var auth struct {
		AccessToken  string `json:"accessToken"`
		RefreshToken string `json:"refreshToken"`
	}
	_ = json.Unmarshal(resp.Body.Bytes(), &auth)
	return auth
}

func registerTestDevice(t *testing.T, app http.Handler, token, name, fp string, refreshTokens ...string) string {
	t.Helper()
	requestBody := map[string]string{
		"deviceName":        name,
		"deviceFingerprint": fp,
		"osName":            "Windows 11",
		"appVersion":        "0.2.0",
	}
	if len(refreshTokens) > 0 {
		requestBody["refreshToken"] = refreshTokens[0]
	}
	req := jsonReq(http.MethodPost, "/api/v1/devices/register", requestBody)
	req.Header.Set("Authorization", "Bearer "+token)
	resp := httptest.NewRecorder()
	app.ServeHTTP(resp, req)
	if resp.Code != http.StatusCreated {
		t.Fatalf("device register status=%d body=%s", resp.Code, resp.Body.String())
	}
	var body struct {
		Device struct {
			ID string `json:"id"`
		} `json:"device"`
	}
	_ = json.Unmarshal(resp.Body.Bytes(), &body)
	return body.Device.ID
}
