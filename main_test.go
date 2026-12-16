package main

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestEmbeddedSchema(t *testing.T) {
	var s struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(embeddedSchema, &s); err != nil {
		t.Fatalf("embedded schema is not valid JSON: %v", err)
	}
	if len(s.Properties) < 100 {
		t.Fatalf("embedded schema has only %d policies", len(s.Properties))
	}
}

func TestWebFilesEmbedded(t *testing.T) {
	for _, f := range []string{"web/index.html", "web/app.js", "web/style.css"} {
		if _, err := fs.Stat(webFS, f); err != nil {
			t.Errorf("%s not embedded: %v", f, err)
		}
	}
}

func TestLocalOnly(t *testing.T) {
	h := localOnly(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	for host, want := range map[string]int{
		"127.0.0.1:8765": http.StatusOK,
		"localhost:8765": http.StatusOK,
		"[::1]:8765":     http.StatusOK,
		"evil.example":   http.StatusForbidden,
	} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Host = host
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("host %s: got %d, want %d", host, w.Code, want)
		}
	}
}
