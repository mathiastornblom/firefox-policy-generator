package main

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// deprecatedParts are options inside a policy that Mozilla's policy pages call
// deprecated. The schema has no field for it, so they are listed here.
var deprecatedParts = []string{
	"Cookies.Default", "Cookies.AcceptThirdParty", "Cookies.RejectTracker", "Cookies.ExpireAtSessionEnd",
	"FirefoxHome.Pocket", "FirefoxHome.SponsoredPocket", "FirefoxHome.Snippets",
	"FirefoxSuggest.ImproveSuggest", "Proxy.FTPProxy",
	"SanitizeOnShutdown.Downloads", "SanitizeOnShutdown.OfflineApps", "UserMessaging.WhatsNew",
}

var deprecatedPolicies = []string{"Bookmarks", "DisablePocket", "DisablePrivateBrowsing"}

var (
	reOtherSystems = regexp.MustCompile(`(?i)\bonly (?:applicable to|affects|applies to|available on|supported on|works on) (?:Windows|macOS)`)
	reNotLinux     = regexp.MustCompile(`(?i)no effect on Linux|not (?:supported|available) on Linux`)
	reDeprecated   = regexp.MustCompile(`(?i)\bthis policy (?:is|has been) deprecated|^deprecated\b`)
)

// worksOnLinux reads the compatibility notes; the schema has no platform field.
func worksOnLinux(notes string) bool {
	if reNotLinux.MatchString(notes) {
		return false
	}
	return !reOtherSystems.MatchString(notes) || strings.Contains(notes, "Linux")
}

// TestEmbeddedCommunityTemplates checks the built-in starter templates against
// the built-in policy reference, so a template never loads with skipped settings.
func TestEmbeddedCommunityTemplates(t *testing.T) {
	list, err := parseCommunity(embeddedCommunity)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) < 8 {
		t.Fatalf("only %d templates", len(list))
	}
	ref := loadReference(t)
	locks, err := policyLocks(embeddedSchema)
	if err != nil {
		t.Fatal(err)
	}
	for _, tm := range list {
		for _, b := range tm.Browsers {
			if b != "firefox" {
				t.Errorf("%s: unknown browser %q", tm.ID, b)
			}
		}
		if len(tm.Recommended) > 0 {
			t.Errorf("%s: Firefox has no recommended level; use policies", tm.ID)
		}
		for name, raw := range tm.Policies {
			node, ok := ref.policies[name].(map[string]any)
			if !ok {
				t.Errorf("%s: %s is not in the policy reference", tm.ID, name)
				continue
			}
			v := decode(t, raw)
			if msg := ref.check(node, v, name); msg != "" {
				t.Errorf("%s: %s", tm.ID, msg)
			}
			compat, _ := node["x-compatibility"].(map[string]any)
			if ff, _ := compat["firefox"].(map[string]any); ff["version_added"] == nil || ff["version_added"] == false || ff["version_removed"] != nil {
				t.Errorf("%s: %s is not in the latest Firefox", tm.ID, name)
			}
			if notes := fmt.Sprint(compat["notes"]); !worksOnLinux(notes) {
				t.Errorf("%s: %s does not work on Linux: %s", tm.ID, name, notes)
			}
			if desc, _ := node["description"].(string); reDeprecated.MatchString(desc) || slices.Contains(deprecatedPolicies, name) {
				t.Errorf("%s: %s is deprecated", tm.ID, name)
			}
			if m, ok := v.(map[string]any); ok {
				for k := range m {
					if slices.Contains(deprecatedParts, name+"."+k) {
						t.Errorf("%s: %s.%s is deprecated", tm.ID, name, k)
					}
				}
			}
			// No setting may be switched off by another setting of the same template.
			for _, l := range locks[name] {
				by, ok := tm.Policies[l.By]
				if ok && (l.When == "set" || reflect.DeepEqual(decode(t, by), l.Value)) {
					t.Errorf("%s: %s has no effect because of %s", tm.ID, name, l.By)
				}
			}
		}
		for _, r := range tm.Review {
			if _, ok := tm.Policies[r]; !ok {
				t.Errorf("%s: review names %s, which the template does not set", tm.ID, r)
			}
		}
		// Example addresses have to be listed in review.
		for name, raw := range tm.Policies {
			if bytes.Contains(raw, []byte("example.com")) && !slices.Contains(tm.Review, name) {
				t.Errorf("%s: %s has an example address but is not in review", tm.ID, name)
			}
		}
	}
}

// TestReferenceCheck makes sure the checks above accept Mozilla's own examples
// and reject wrong values.
func TestReferenceCheck(t *testing.T) {
	ref := loadReference(t)
	for name, n := range ref.policies {
		node := n.(map[string]any)
		examples, _ := node["examples"].([]any)
		for _, ex := range examples {
			if msg := ref.check(node, ex, name); msg != "" {
				t.Errorf("Mozilla's example is rejected: %s", msg)
			}
		}
	}
	for name, bad := range map[string][]string{
		"DisableTelemetry":   {`"yes"`, `[]`, `{}`},
		"HttpsOnlyMode":      {`"on"`, `true`},
		"Homepage":           {`"https://example.com"`, `{"URL":"not an address"}`, `{"StartPage":"home"}`},
		"Permissions":        {`{"Camera":{"Allow":["meet.example.com"]}}`, `{"Camera":{"Allow":"https://meet.example.com"}}`},
		"SearchEngines":      {`{"Add":[{"Name":"No address"}]}`},
		"ExtensionSettings":  {`{"*":{"installation_mode":"block"}}`},
		"SanitizeOnShutdown": {`"all"`, `{"Cache":"yes"}`},
	} {
		for _, raw := range bad {
			if msg := ref.check(ref.policies[name], decode(t, []byte(raw)), name); msg == "" {
				t.Errorf("%s accepts %s", name, raw)
			}
		}
	}
	if worksOnLinux("Only applicable to Windows.") || worksOnLinux("Only affects macOS.") || worksOnLinux("Has no effect on Linux.") || !worksOnLinux("Only applicable to Windows and some Linux desktops.") || !worksOnLinux("") {
		t.Error("worksOnLinux reads the notes wrongly")
	}
}

func TestParseCommunity(t *testing.T) {
	if _, err := parseCommunity([]byte(`{"schema":2,"templates":[]}`)); err == nil {
		t.Error("unknown schema accepted")
	}
	if _, err := parseCommunity([]byte(`not json`)); err == nil {
		t.Error("bad JSON accepted")
	}
	list, err := parseCommunity([]byte(`{"schema":1,"templates":[
		{"id":"a","name":"A","description":"","policies":{"X":true}},
		{"id":"a","name":"Duplicate","policies":{"X":true}},
		{"id":"","name":"No id","policies":{"X":true}},
		{"id":"empty","name":"No settings"},
		{"id":"b","name":"B","recommended":{"Y":1}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 || list[0].ID != "a" || list[1].ID != "b" {
		t.Errorf("got %+v", list)
	}
}

func TestResolveSource(t *testing.T) {
	for in, want := range map[string]string{
		"acme/policy-templates":                                "https://raw.githubusercontent.com/acme/policy-templates/HEAD/firefox/index.json",
		"https://github.com/acme/policy-templates":             "https://raw.githubusercontent.com/acme/policy-templates/HEAD/firefox/index.json",
		"https://github.com/acme/policy-templates.git":         "https://raw.githubusercontent.com/acme/policy-templates/HEAD/firefox/index.json",
		"https://github.com/acme/policy-templates/tree/stable": "https://raw.githubusercontent.com/acme/policy-templates/stable/firefox/index.json",
		"https://example.com/templates/index.json":             "https://example.com/templates/index.json",
	} {
		got, _, err := resolveSource(in, "")
		if err != nil || got != want {
			t.Errorf("%s: got %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "http://example.com/index.json", "file:///etc/passwd", "acme", "https://example.com/page", "a/b/c"} {
		if got, _, err := resolveSource(bad, ""); err == nil {
			t.Errorf("%q accepted as %q", bad, got)
		}
	}
	if _, _, err := resolveSource("acme/x", "../main"); err == nil {
		t.Error("bad branch accepted")
	}
}

func TestCommunityFetchAndFallback(t *testing.T) {
	oldC, oldS := communityURL, sourcesURL
	defer func() { communityURL, sourcesURL = oldC, oldS }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/missing", "/sources-missing":
			http.NotFound(w, r)
		case "/sources.json":
			// A listed source whose address is not on GitHub is skipped.
			w.Write([]byte(`{"schema":1,"sources":[{"id":"x","name":"X","repo":"not a repo"}]}`))
		case "/other/index.json":
			w.Write([]byte(`{"schema":1,"templates":[{"id":"live","name":"Other","description":"x","policies":{"ShowHomeButton":false}}]}`))
		default:
			w.Write([]byte(`{"schema":1,"templates":[{"id":"live","name":"Live","description":"x","policies":{"ShowHomeButton":true}}]}`))
		}
	}))
	defer srv.Close()
	// The test server is plain http; resolveSource only takes https, so extra sources
	// are tested through a source address it rejects and through the listed sources.
	communityURL = srv.URL + "/index.json"
	sourcesURL = srv.URL + "/sources.json"
	res, err := (&communityCache{}).get(false, false, "not/a/repo/at/all", "acme")
	if err != nil || res.Source != "live" || len(res.Templates) != 1 || res.Templates[0].ID != "live" || res.Templates[0].Source != "community" {
		t.Fatalf("live: %+v %v", res, err)
	}
	if len(res.Sources) != 3 || res.Sources[1].Kind != "yours" || res.Sources[1].Reason == "" {
		t.Errorf("sources: %+v", res.Sources)
	}

	communityURL = srv.URL + "/missing"
	sourcesURL = srv.URL + "/sources-missing"
	res, err = (&communityCache{}).get(false, false)
	if err != nil || res.Source != "embedded" || res.Reason == "" || len(res.Templates) < 5 {
		t.Fatalf("fallback: %+v %v", res, err)
	}

	res, err = (&communityCache{}).get(true, false, "acme/templates")
	if err != nil || res.Source != "embedded" || res.Reason != "" || len(res.Sources) != 2 || res.Sources[1].OK {
		t.Fatalf("offline: %+v %v", res, err)
	}
}

func TestListedAndExtraSources(t *testing.T) {
	oldC, oldS := communityURL, sourcesURL
	defer func() { communityURL, sourcesURL = oldC, oldS }()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sources.json":
			w.Write([]byte(`{"schema":1,"sources":[{"id":"team","name":"Team","repo":"` + "https://" + r.Host + `/team/index.json"}]}`))
		case "/team/index.json":
			w.Write([]byte(`{"schema":1,"templates":[{"id":"t1","name":"Team one","description":"x","policies":{"ShowHomeButton":true}}]}`))
		case "/gone/index.json":
			http.NotFound(w, r)
		case "/mine/index.json":
			w.Write([]byte(`{"schema":1,"templates":[{"id":"m1","name":"Mine","description":"x","policies":{"ShowHomeButton":true}}]}`))
		default:
			w.Write([]byte(`{"schema":1,"templates":[{"id":"c1","name":"Community","description":"x","policies":{"ShowHomeButton":true}}]}`))
		}
	}))
	defer srv.Close()
	oldClient := newHTTPClientHook
	newHTTPClientHook = func(c *http.Client) { c.Transport = srv.Client().Transport }
	defer func() { newHTTPClientHook = oldClient }()

	communityURL = srv.URL + "/index.json"
	sourcesURL = srv.URL + "/sources.json"
	res, err := (&communityCache{}).get(false, false, srv.URL+"/mine/index.json", srv.URL+"/gone/index.json")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, tm := range res.Templates {
		got[tm.ID] = tm.Source
	}
	if got["c1"] != "community" || got["t1"] != "listed-team" || got["m1"] != "yours-1" || len(got) != 3 {
		t.Errorf("templates: %v", got)
	}
	if len(res.Sources) != 4 || !res.Sources[1].OK || !res.Sources[2].OK || res.Sources[3].OK || res.Sources[3].Reason == "" {
		t.Errorf("sources: %+v", res.Sources)
	}
}
