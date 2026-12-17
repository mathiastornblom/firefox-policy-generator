package main

import (
	"encoding/json"
	"testing"
)

func TestLocksFromSchema(t *testing.T) {
	locks, err := policyLocks(embeddedSchema)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		target, by, when string
		value            any
	}{
		{"Bookmarks", "ManagedBookmarks", "set", nil}, // from the schema text
		{"AppAutoUpdate", "DisableAppUpdate", "equals", true},
		{"BackgroundAppUpdate", "AppAutoUpdate", "equals", false},
		{"DisableFirefoxAccounts", "DisableAccounts", "set", nil},
		{"SanitizeOnShutdown", "ClearOnShutdown", "set", nil},
	}
	for _, w := range want {
		found := false
		for _, l := range locks[w.target] {
			if l.By == w.by && l.When == w.when && l.Value == w.value && l.Reason != "" {
				found = true
			}
		}
		if !found {
			t.Errorf("%s: no lock by %s %s %v; have %+v", w.target, w.by, w.when, w.value, locks[w.target])
		}
	}
	// Per-extension precedence must not lock a whole list.
	for _, name := range []string{"ExtensionInstallAllowlist", "ExtensionInstallBlocklist", "ExtensionInstallForcelist", "Proxy"} {
		if l := locks[name]; len(l) > 0 {
			t.Errorf("%s should not be locked: %+v", name, l)
		}
	}
	// Every lock names policies that exist, and no pair locks each other.
	var s struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	json.Unmarshal(embeddedSchema, &s)
	for target, ls := range locks {
		if s.Properties[target] == nil {
			t.Errorf("lock on unknown policy %s", target)
		}
		for _, l := range ls {
			if s.Properties[l.By] == nil {
				t.Errorf("%s locked by unknown policy %s", target, l.By)
			}
			for _, back := range locks[l.By] {
				if back.By == target {
					t.Errorf("%s and %s lock each other", target, l.By)
				}
			}
		}
	}
}

// A lock whose winning policy is not in the loaded reference is dropped.
func TestLockDroppedWhenPolicyMissing(t *testing.T) {
	var doc map[string]any
	if err := json.Unmarshal(embeddedSchema, &doc); err != nil {
		t.Fatal(err)
	}
	props := doc["properties"].(map[string]any)
	delete(props, "ManagedBookmarks")
	delete(props, "DisableAppUpdate")
	b, _ := json.Marshal(doc)
	locks, err := policyLocks(b)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Bookmarks", "AppAutoUpdate", "AppUpdateURL"} {
		for _, l := range locks[name] {
			if l.By == "ManagedBookmarks" || l.By == "DisableAppUpdate" {
				t.Errorf("%s still locked by missing %s", name, l.By)
			}
		}
	}
	if len(locks["AppAutoUpdate"]) != 0 {
		t.Errorf("AppAutoUpdate should have no locks: %+v", locks["AppAutoUpdate"])
	}
}

// Rules are read from the text of whatever reference is loaded, not a fixed list.
func TestLocksFromNewText(t *testing.T) {
	doc := []byte(`{"properties": {
		"OldThing":   {"type": "boolean", "description": "Does a thing. Use ` + "`NewThing`" + ` instead."},
		"NewThing":   {"type": "boolean", "description": "Does a thing better."},
		"Feature":    {"type": "object", "description": "Configure a feature. If ` + "`MasterSwitch`" + ` is set to false, this policy has no effect."},
		"MasterSwitch": {"type": "boolean", "description": "Turn everything off."},
		"Modern":     {"type": "boolean", "description": "This policy supersedes ` + "`LegacyOne`" + `."},
		"LegacyOne":  {"type": "boolean", "description": "Old."},
		"Cookies":    {"type": "object", "description": "Cookies."},
		"Clearing":   {"type": "object", "description": "Clear History, Cookies and Cache. This policy has no effect if Cookies is set."}
	}}`)
	locks, err := policyLocks(doc)
	if err != nil {
		t.Fatal(err)
	}
	check := func(target, by, when string, value any) {
		t.Helper()
		for _, l := range locks[target] {
			if l.By == by && l.When == when && l.Value == value {
				return
			}
		}
		t.Errorf("%s: no lock by %s %s %v; have %+v", target, by, when, value, locks[target])
	}
	check("OldThing", "NewThing", "set", nil)
	check("Feature", "MasterSwitch", "equals", false)
	check("LegacyOne", "Modern", "set", nil)
	// "Cookies" as a plain word is not taken as the policy name.
	if l := locks["Clearing"]; len(l) > 0 {
		t.Errorf("Clearing should not be locked by an unquoted word: %+v", l)
	}
}

func TestWithLocksKeepsSchema(t *testing.T) {
	out := withLocks(embeddedSchema)
	var s struct {
		Properties map[string]struct {
			Locks []Lock `json:"locks"`
		} `json:"properties"`
		Definitions map[string]json.RawMessage `json:"definitions"`
	}
	if err := json.Unmarshal(out, &s); err != nil {
		t.Fatal(err)
	}
	n, _ := countPolicies(embeddedSchema)
	if len(s.Properties) != n || len(s.Definitions) == 0 {
		t.Fatalf("policies %d (want %d), definitions %d", len(s.Properties), n, len(s.Definitions))
	}
	if len(s.Properties["Bookmarks"].Locks) == 0 {
		t.Error("Bookmarks has no locks in the served document")
	}
}
