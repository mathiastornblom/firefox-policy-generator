package main

import "testing"

// TestEluxList checks web/elux.json, the policies eLux sets for Firefox itself:
// every name exists in the policy reference and every fixed value fits it.
func TestEluxList(t *testing.T) {
	raw, err := webFS.ReadFile("web/elux.json")
	if err != nil {
		t.Fatal(err)
	}
	list := decode(t, raw).(map[string]any)
	ref := loadReference(t)
	defaults := list["defaults"].(map[string]any)
	launch := list["launch"].(map[string]any)
	if len(defaults) < 25 || len(launch) < 8 {
		t.Fatalf("only %d defaults and %d settings at launch", len(defaults), len(launch))
	}
	for name, v := range defaults {
		if ref.policies[name] == nil {
			t.Errorf("%s is not in the policy reference", name)
		} else if msg := ref.check(ref.policies[name], v, name); msg != "" {
			t.Error(msg)
		}
	}
	for name, v := range launch {
		s := v.(map[string]any)
		if ref.policies[name] == nil {
			t.Errorf("%s is not in the policy reference", name)
			continue
		}
		if s["when"] == nil || s["sets"] == nil {
			t.Errorf("%s: say when eLux sets it and to what", name)
		}
		if fixed, ok := s["fixed"]; ok {
			if msg := ref.check(ref.policies[name], fixed, name); msg != "" {
				t.Error(msg)
			}
		}
	}
	// Policies eLux still sets but Firefox no longer knows.
	for name := range list["unused"].(map[string]any) {
		if ref.policies[name] != nil {
			t.Errorf("%s is in the policy reference; move it to defaults", name)
		}
	}
	for _, name := range list["merged"].([]any) {
		if ref.policies[name.(string)] == nil {
			t.Errorf("%s is not in the policy reference", name)
		}
	}
}
