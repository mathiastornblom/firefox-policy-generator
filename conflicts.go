package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// Lock says that a policy has no effect while another policy is set, or is set
// to a given value. The page greys out a locked row and shows Reason on hover.
type Lock struct {
	By     string `json:"by"`              // the policy that wins
	When   string `json:"when"`            // "set" (any value) or "equals"
	Value  any    `json:"value,omitempty"` // for "equals"
	Reason string `json:"reason"`          // the sentence that says so
}

// The locks are worked out from the policy reference every time it is loaded
// (each live download and the built-in copy), so a new download brings its own
// rules. Most come from the description texts in policies-schema.json; a few
// well-known conflicts that the schema text does not state are in knownLocks.
var (
	reSentenceEnd = regexp.MustCompile(`([.!?])\s+`)
	reWord        = regexp.MustCompile("[`'\"]?[A-Za-z][A-Za-z0-9]+[`'\"]?")
	reCamel       = regexp.MustCompile(`^[A-Z][a-z0-9]+[A-Z]`)

	// The sentence names a replacement: "Use 'ManagedBookmarks' instead."
	reInstead = regexp.MustCompile(`(?i)\b(?:use|using|switch to)\b.*\binstead\b|\bdeprecated\b.*\buse\b`)
	// The described policy has no effect in some case.
	reMoot = regexp.MustCompile(`(?i)(this policy(?:'s value)? (?:setting )?(?:has no effect|is ignored|will be ignored|does nothing)|has no effect (?:unless|if|when)|is ignored (?:unless|if|when)|(?:it )?takes precedence and (?:this policy )?is ignored|overrides this policy|supersedes this policy|only takes effect if)`)
	// The described policy wins over the policies named in the sentence.
	reOverrides = regexp.MustCompile(`(?i)(this (?:policy|setting) (?:will )?(?:overrides?|supersedes?)\b|this (?:policy|setting) takes precedence over\b)`)
	// Rules that only apply to some entries, fields or sites of a policy, so they
	// must not lock the whole setting.
	rePartial = regexp.MustCompile(`(?i)\b(?:entry|entries|for the same|one field at a time|for that extension|for specific|for some|configures? ` + "`" + `|does not include|does not contain)\b`)

	reUnless  = regexp.MustCompile(`(?i)\bunless\b`)
	reOnTrue  = regexp.MustCompile("(?i)\\b(?:is|are) (?:set to )?`?(?:Enabled|true)`?|\\bset to `?(?:Enabled|true)`?|\\benabled\\b")
	reOnFalse = regexp.MustCompile("(?i)\\b(?:is|are) (?:set to )?`?(?:Disabled|false)`?|\\bset to `?(?:Disabled|false)`?|\\bdisabled\\b")
	reOnUnset = regexp.MustCompile(`(?i)\b(?:unset|not set|left unset|empty)\b`)
	reOnSet   = regexp.MustCompile(`(?i)\b(?:is (?:also )?set|is specified|if present|is configured|is used|are used|takes precedence|overrides|supersedes)\b`)
	reCode    = regexp.MustCompile("`([^`]+)`")
)

// knownLock is a conflict that Mozilla documents on its policy pages but that is
// not stated in policies-schema.json. Each entry is used only when both policies
// exist in the loaded reference.
type knownLock struct {
	target string
	lock   Lock
	why    string // why the entry is here; kept next to the rule for review
}

var knownLocks = []knownLock{
	// Update policies: with DisableAppUpdate on, Firefox never checks for or installs
	// updates, so the policies that tune how updates happen have nothing to act on.
	{"AppAutoUpdate", Lock{By: "DisableAppUpdate", When: "equals", Value: true,
		Reason: "If you have disabled updates via DisableAppUpdate, this policy has no effect."},
		"Mozilla docs, AppAutoUpdate page"},
	{"BackgroundAppUpdate", Lock{By: "DisableAppUpdate", When: "equals", Value: true,
		Reason: "The BackgroundAppUpdate policy has no effect if you have disabled updates via the DisableAppUpdate policy."},
		"Mozilla docs, BackgroundAppUpdate page"},
	{"BackgroundAppUpdate", Lock{By: "AppAutoUpdate", When: "equals", Value: false,
		Reason: "The BackgroundAppUpdate policy has no effect if you have disabled automatic updates via the AppAutoUpdate policy."},
		"Mozilla docs, BackgroundAppUpdate page"},
	{"AppUpdateURL", Lock{By: "DisableAppUpdate", When: "equals", Value: true,
		Reason: "DisableAppUpdate turns off application updates, so Firefox never contacts an update server."},
		"follows from DisableAppUpdate: no update check, so the update URL is never used"},
	{"AppUpdatePin", Lock{By: "DisableAppUpdate", When: "equals", Value: true,
		Reason: "DisableAppUpdate turns off application updates, so there is no update to pin to a version."},
		"follows from DisableAppUpdate: no updates, so a version pin never applies"},
	{"ManualAppUpdateOnly", Lock{By: "DisableAppUpdate", When: "equals", Value: true,
		Reason: "DisableAppUpdate turns off application updates, including manual ones."},
		"follows from DisableAppUpdate: manual update checks are off too"},

	// Accounts and Sync.
	{"DisableFirefoxAccounts", Lock{By: "DisableAccounts", When: "set",
		Reason: "If DisableAccounts is also set, it takes precedence and DisableFirefoxAccounts is ignored."},
		"Mozilla docs, DisableFirefoxAccounts page"},
	{"Sync", Lock{By: "DisableAccounts", When: "equals", Value: true,
		Reason: "DisableAccounts turns off account-based services, including sync."},
		"Sync needs a Firefox account; the schema says DisableAccounts includes sync but does not name the Sync policy"},
	{"Sync", Lock{By: "DisableFirefoxAccounts", When: "equals", Value: true,
		Reason: "DisableFirefoxAccounts turns off Firefox Accounts integration (Sync)."},
		"Sync needs a Firefox account; the schema text says (Sync) but does not name the Sync policy"},

	// Passwords.
	{"PrimaryPassword", Lock{By: "DisableMasterPasswordCreation", When: "equals", Value: true,
		Reason: "If both DisableMasterPasswordCreation and PrimaryPassword are used, DisableMasterPasswordCreation takes precedence."},
		"Mozilla docs, PrimaryPassword and DisableMasterPasswordCreation pages"},

	// Superseded policies.
	{"SanitizeOnShutdown", Lock{By: "ClearOnShutdown", When: "set",
		Reason: "ClearOnShutdown supersedes this policy. When both are set, SanitizeOnShutdown is ignored entirely."},
		"Mozilla docs, SanitizeOnShutdown and ClearOnShutdown pages"},
	{"DisablePrivateBrowsing", Lock{By: "PrivateBrowsingModeAvailability", When: "set",
		Reason: "PrivateBrowsingModeAvailability supersedes DisablePrivateBrowsing."},
		"Mozilla docs, PrivateBrowsingModeAvailability page"},

	// Not listed on purpose:
	// - Proxy Mode vs HTTPProxy/SSLProxy/AutoConfigURL: these are fields of the one
	//   Proxy policy, not separate policies, so there is no row to lock.
	// - DisableTelemetry: Mozilla documents no policy that it switches off.
	// - ExtensionInstallAllowlist/Blocklist/Forcelist vs ExtensionSettings: the
	//   precedence is per extension, so neither list is ignored as a whole.
	// - TranslateEnabled vs AIControls, DisableBuiltinPDFViewer vs Handlers,
	//   DataLossPrevention vs ContentAnalysis: they only win when a certain field
	//   inside the other policy is set, which a whole-policy lock can't express.
}

type schemaNode struct {
	Type        any                        `json:"type"`
	Description string                     `json:"description"`
	Compat      map[string]any             `json:"x-compatibility"`
	Properties  map[string]json.RawMessage `json:"properties"`
	OneOf       []struct {
		Const any `json:"const"`
	} `json:"oneOf"`
}

// textOf is one piece of text from the schema and whether it describes the
// policy as a whole (its description and notes) or only a field inside it.
type textOf struct {
	text  string
	whole bool
}

// policyLocks reads the locks for every policy in policies-schema.json.
func policyLocks(doc []byte) (map[string][]Lock, error) {
	var s struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(doc, &s); err != nil {
		return nil, err
	}
	nodes := make(map[string]*schemaNode, len(s.Properties))
	texts := make(map[string][]textOf, len(s.Properties))
	for name, raw := range s.Properties {
		var n schemaNode
		if err := json.Unmarshal(raw, &n); err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		nodes[name] = &n
		var tree any
		if json.Unmarshal(raw, &tree) == nil {
			texts[name] = collectTexts(tree, true, nil)
		}
	}
	return computeLocks(nodes, texts), nil
}

// collectTexts gathers descriptions and compatibility notes, depth first.
func collectTexts(v any, whole bool, out []textOf) []textOf {
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			switch k {
			case "examples", "default", "const", "title":
				continue
			case "description":
				if s, ok := x[k].(string); ok {
					out = append(out, textOf{s, whole})
				}
			case "x-compatibility":
				if c, ok := x[k].(map[string]any); ok {
					if s, ok := c["notes"].(string); ok {
						out = append(out, textOf{s, whole})
					}
				}
			default:
				out = collectTexts(x[k], false, out)
			}
		}
	case []any:
		for _, e := range x {
			out = collectTexts(e, false, out)
		}
	}
	return out
}

func computeLocks(nodes map[string]*schemaNode, texts map[string][]textOf) map[string][]Lock {
	locks := map[string][]Lock{}
	add := func(target string, l Lock) {
		if nodes[target] == nil || nodes[l.By] == nil || l.By == target {
			return
		}
		for _, have := range locks[target] {
			if have.By == l.By && have.When == l.When && have.Value == l.Value {
				return
			}
		}
		locks[target] = append(locks[target], l)
	}

	names := make([]string, 0, len(nodes))
	for n := range nodes {
		names = append(names, n)
	}
	sort.Strings(names)

	for _, name := range names {
		for _, t := range texts[name] {
			for _, s := range sentences(t.text) {
				refs := policyNames(s, name, nodes)
				if len(refs) == 0 || rePartial.MatchString(s) {
					continue
				}
				// "Use 'ManagedBookmarks' instead." in the policy's own description or
				// notes: the replacement is what Firefox admins should use.
				if t.whole && reInstead.MatchString(s) {
					for _, r := range refs {
						add(name, Lock{By: r, When: "set", Reason: s})
					}
					continue
				}
				selfIgnored := strings.Contains(s, name+" is ignored") || strings.Contains(s, "`"+name+"` is ignored")
				if (reMoot.MatchString(s) || selfIgnored) && len(refs) == 1 {
					if l, ok := mootLock(s, refs[0], nodes[refs[0]]); ok {
						add(name, l)
					}
					continue
				}
				if reOverrides.MatchString(s) {
					for _, r := range refs {
						add(r, Lock{By: name, When: "set", Reason: name + ": " + s})
					}
					continue
				}
				// "... and `X` is ignored" in this policy's text: this one wins over X.
				for _, r := range refs {
					if strings.Contains(s, r+" is ignored") || strings.Contains(s, "`"+r+"` is ignored") {
						add(r, Lock{By: name, When: "set", Reason: name + ": " + s})
					}
				}
			}
		}
	}

	for _, k := range knownLocks {
		add(k.target, k.lock)
	}

	// Two policies that each switch the other off would both be locked; drop such pairs.
	lockedBy := func(target, by string) bool {
		for _, l := range locks[target] {
			if l.By == by {
				return true
			}
		}
		return false
	}
	out := map[string][]Lock{}
	for target, ls := range locks {
		for _, l := range ls {
			if !lockedBy(l.By, target) {
				out[target] = append(out[target], l)
			}
		}
	}
	return out
}

// mootLock works out when the sentence says the described policy has no effect.
func mootLock(s, by string, ctl *schemaNode) (Lock, bool) {
	l := Lock{By: by, Reason: s}
	boolean := ctl != nil && ctl.Type == "boolean"
	lower := strings.ToLower(s)
	switch {
	case reUnless.MatchString(s):
		// "has no effect unless X is enabled": locked while X is false.
		if !boolean {
			return l, false
		}
		switch {
		case reOnTrue.MatchString(s):
			l.When, l.Value = "equals", false
		case reOnFalse.MatchString(s):
			l.When, l.Value = "equals", true
		default:
			return l, false
		}
	case reOnUnset.MatchString(s):
		// "If X is unset, this policy has no effect" is a dependency, not a conflict.
		return l, false
	case boolean && reOnTrue.MatchString(s):
		l.When, l.Value = "equals", true
	case boolean && reOnFalse.MatchString(s):
		l.When, l.Value = "equals", false
	case ctl != nil && len(ctl.OneOf) > 0 && enumValue(s, ctl) != nil:
		l.When, l.Value = "equals", enumValue(s, ctl)
	case reOnSet.MatchString(s), strings.Contains(lower, "overrides this policy"), strings.Contains(lower, "supersedes this policy"):
		l.When = "set"
	default:
		return l, false
	}
	return l, true
}

// enumValue returns the allowed value of ctl that the sentence names in backticks.
func enumValue(s string, ctl *schemaNode) any {
	for _, m := range reCode.FindAllStringSubmatch(s, -1) {
		for _, o := range ctl.OneOf {
			if fmt.Sprint(o.Const) == m[1] {
				return o.Const
			}
		}
	}
	return nil
}

// sentences splits a text into sentences.
func sentences(text string) []string {
	var out []string
	for _, para := range strings.Split(text, "\n") {
		for _, s := range strings.Split(reSentenceEnd.ReplaceAllString(para, "$1\x00"), "\x00") {
			if s = strings.TrimSpace(s); s != "" {
				out = append(out, s)
			}
		}
	}
	return out
}

// policyNames returns the policy names in s, other than self, in order. Names
// that are also plain English words (Proxy, Cookies, Handlers…) count only when
// quoted, as in `Cookies` or 'Cookies'; CamelCase names count anywhere.
func policyNames(s, self string, known map[string]*schemaNode) []string {
	var out []string
	seen := map[string]bool{self: true}
	for _, w := range reWord.FindAllString(s, -1) {
		bare := strings.Trim(w, "`'\"")
		quoted := bare != w
		if known[bare] == nil || seen[bare] || !(quoted || reCamel.MatchString(bare)) {
			continue
		}
		seen[bare] = true
		out = append(out, bare)
	}
	return out
}

// withLocks adds a "locks" list to every policy in policies-schema.json that
// another policy can switch off, and returns the document for the page. If the
// document can't be read, it is returned unchanged.
func withLocks(doc []byte) []byte {
	locks, err := policyLocks(doc)
	if err != nil || len(locks) == 0 {
		return doc
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(doc, &top) != nil {
		return doc
	}
	var props map[string]json.RawMessage
	if json.Unmarshal(top["properties"], &props) != nil {
		return doc
	}
	for name, ls := range locks {
		var node map[string]json.RawMessage
		if json.Unmarshal(props[name], &node) != nil {
			continue
		}
		b, err := json.Marshal(ls)
		if err != nil {
			continue
		}
		node["locks"] = b
		if props[name], err = json.Marshal(node); err != nil {
			return doc
		}
	}
	var err2 error
	if top["properties"], err2 = json.Marshal(props); err2 != nil {
		return doc
	}
	out, err := json.Marshal(top)
	if err != nil {
		return doc
	}
	return out
}
