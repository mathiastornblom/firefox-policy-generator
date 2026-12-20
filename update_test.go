package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestParseVersion(t *testing.T) {
	for in, want := range map[string][3]int{"v1.2.3": {1, 2, 3}, "1.4": {1, 4, 0}, "v2": {2, 0, 0}} {
		got, ok := parseVersion(in)
		if !ok || got != want {
			t.Errorf("parseVersion(%q) = %v, %v; want %v", in, got, ok, want)
		}
	}
	for _, in := range []string{"dev", "", "v1.2.3-rc1", "v1.2.3.4", "v1.x"} {
		if _, ok := parseVersion(in); ok {
			t.Errorf("parseVersion(%q) should fail", in)
		}
	}
}

const releasesJSON = `[
 {"tag_name":"v1.10.0","name":"v1.10.0","html_url":"https://example.test/v1.10.0","body":"## What's Changed\n* Banner","published_at":"2026-12-20T10:00:00Z"},
 {"tag_name":"v2.0.0-rc1","html_url":"x","prerelease":true},
 {"tag_name":"v3.0.0","html_url":"x","draft":true},
 {"tag_name":"v2.0.0-rc2","html_url":"x"},
 {"tag_name":"v1.4.0","name":"Picker","html_url":"https://example.test/v1.4.0","body":"Picker"},
 {"tag_name":"v1.3.0","html_url":"https://example.test/v1.3.0"},
 {"tag_name":"v1.2.0","html_url":"https://example.test/v1.2.0"}
]`

func withReleases(t *testing.T, status int, body string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	old := releasesURL
	releasesURL = srv.URL
	t.Cleanup(func() { releasesURL = old })
}

func TestCheckForUpdate(t *testing.T) {
	withReleases(t, http.StatusOK, releasesJSON)

	info := checkForUpdate("v1.3.0", "")
	if !info.Checked || !info.Available || info.Latest != "v1.10.0" || info.URL != "https://example.test/v1.10.0" {
		t.Fatalf("unexpected result: %+v", info)
	}
	if len(info.Newer) != 2 || info.Newer[0].Tag != "v1.10.0" || info.Newer[1].Tag != "v1.4.0" {
		t.Fatalf("newer releases: %+v", info.Newer)
	}
	if info.Newer[0].Name != "" || info.Newer[1].Name != "Picker" || info.Newer[0].Notes == "" {
		t.Errorf("names or notes: %+v", info.Newer)
	}

	if info := checkForUpdate("v1.10.0", ""); !info.Checked || info.Available || len(info.Newer) != 0 {
		t.Errorf("up to date: %+v", info)
	}
	if info := checkForUpdate("dev", ""); info.Checked || info.Skipped == "" {
		t.Errorf("dev build should skip: %+v", info)
	}
	if info := checkForUpdate("v1.0.0", "offline mode"); info.Checked || info.Skipped != "offline mode" {
		t.Errorf("offline should skip: %+v", info)
	}
}

func TestCheckForUpdateFailure(t *testing.T) {
	withReleases(t, http.StatusForbidden, `{"message":"rate limited"}`)
	info := checkForUpdate("v1.0.0", "")
	if info.Checked || info.Available || info.Error == "" {
		t.Errorf("failure should be reported quietly: %+v", info)
	}
}

func TestCheckForUpdateUnreachable(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close() // nothing listens on this address any more
	old := releasesURL
	releasesURL = srv.URL
	t.Cleanup(func() { releasesURL = old })
	info := checkForUpdate("v1.0.0", "")
	if info.Checked || info.Available || info.Error == "" {
		t.Errorf("an unreachable server should be reported quietly: %+v", info)
	}
}
