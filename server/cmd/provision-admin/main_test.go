package main

import "testing"

func TestValidateProvisionInputs(t *testing.T) {
	validURL := "postgres://bootstrap@db.example.test/remoteassist?sslmode=require"
	cases := []struct {
		name       string
		username   string
		confirm    string
		adminURL   string
		runtimeURL string
		wantError  bool
	}{
		{name: "valid", username: "operator", confirm: provisionConfirmation, adminURL: validURL},
		{name: "invalid username", username: "operator name", confirm: provisionConfirmation, adminURL: validURL, wantError: true},
		{name: "missing confirmation", username: "operator", adminURL: validURL, wantError: true},
		{name: "missing admin URL", username: "operator", confirm: provisionConfirmation, wantError: true},
		{name: "wrong scheme", username: "operator", confirm: provisionConfirmation, adminURL: "https://db.example.test/remoteassist", wantError: true},
		{name: "runtime URL reused", username: "operator", confirm: provisionConfirmation, adminURL: validURL, runtimeURL: validURL, wantError: true},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			err := validateProvisionInputs(test.username, test.confirm, test.adminURL, test.runtimeURL)
			if (err != nil) != test.wantError {
				t.Fatalf("validateProvisionInputs() error=%v, wantError=%t", err, test.wantError)
			}
		})
	}
}

func TestProvisionConfirmationIsExact(t *testing.T) {
	if provisionConfirmation != "PROMOTE_ADMIN" {
		t.Fatalf("confirmation changed unexpectedly: %q", provisionConfirmation)
	}
}

func TestProvisionAuditIDIsOpaqueAndUnique(t *testing.T) {
	first, err := newProvisionAuditID()
	if err != nil {
		t.Fatal(err)
	}
	second, err := newProvisionAuditID()
	if err != nil {
		t.Fatal(err)
	}
	if first == second || len(first) != len("aud_")+32 || len(second) != len("aud_")+32 {
		t.Fatalf("audit IDs must be opaque, fixed-length and unique: %q %q", first, second)
	}
}
