package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// reference checks values against policies-schema.json for the tests. It follows
// the same rules as checkValue in web/app.js.
type reference struct {
	policies    map[string]any
	definitions map[string]any
}

func decode(t *testing.T, raw []byte) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
	return v
}

func loadReference(t *testing.T) *reference {
	t.Helper()
	doc := decode(t, embeddedSchema).(map[string]any)
	return &reference{doc["properties"].(map[string]any), doc["definitions"].(map[string]any)}
}

func (r *reference) resolve(n any) map[string]any {
	node, _ := n.(map[string]any)
	for ref, ok := node["$ref"].(string); ok; ref, ok = node["$ref"].(string) {
		merged := map[string]any{}
		def, _ := r.definitions[strings.TrimPrefix(ref, "#/definitions/")].(map[string]any)
		for k, v := range def {
			merged[k] = v
		}
		for k, v := range node {
			if k != "$ref" {
				merged[k] = v
			}
		}
		node = merged
	}
	return node
}

// matches reports whether s fits a pattern from the schema. Go can't read
// patterns with a negative lookahead; those count as a match.
func matches(pattern, s string) bool {
	re, err := regexp.Compile(pattern)
	return err != nil || re.MatchString(s)
}

func asList(v any) []any {
	if l, ok := v.([]any); ok {
		return l
	}
	if v == nil {
		return nil
	}
	return []any{v}
}

func hasType(v any, typ string) bool {
	switch x := v.(type) {
	case bool:
		return typ == "boolean"
	case string:
		return typ == "string"
	case float64:
		return typ == "number" || typ == "integer" && x == float64(int64(x)) || typ == "boolean" && (x == 0 || x == 1)
	case []any:
		return typ == "array"
	case map[string]any:
		return typ == "object"
	}
	return false
}

// check says why v doesn't fit the schema node, or returns "".
func (r *reference) check(n, v any, path string) string {
	node := r.resolve(n)
	if s, ok := v.(string); ok && node["contentMediaType"] == "application/json" {
		if err := json.Unmarshal([]byte(s), &v); err != nil {
			return path + " must be valid JSON"
		}
	}
	if types := asList(node["type"]); len(types) > 0 && !slices.ContainsFunc(types, func(t any) bool { return hasType(v, t.(string)) }) {
		return fmt.Sprintf("%s = %v: want %v", path, v, types)
	}
	if enum := asList(node["enum"]); len(enum) > 0 && !slices.ContainsFunc(enum, func(e any) bool { return reflect.DeepEqual(e, v) }) {
		return fmt.Sprintf("%s = %v: not one of the options", path, v)
	}
	if c, ok := node["const"]; ok && !reflect.DeepEqual(c, v) {
		return fmt.Sprintf("%s = %v: want %v", path, v, c)
	}
	for _, key := range []string{"anyOf", "oneOf"} {
		alts := asList(node[key])
		if len(alts) > 0 && !slices.ContainsFunc(alts, func(a any) bool { return r.check(a, v, path) == "" }) {
			return fmt.Sprintf("%s = %v: none of the allowed forms", path, v)
		}
	}
	switch x := v.(type) {
	case string:
		if l, ok := node["maxLength"].(float64); ok && len(x) > int(l) {
			return path + " is too long"
		}
		if l, ok := node["minLength"].(float64); ok && len(x) < int(l) {
			return path + " is too short"
		}
		if p, ok := node["pattern"].(string); ok && !matches(p, x) {
			return fmt.Sprintf("%s = %q does not match %s", path, x, p)
		}
		if node["format"] == "moz-url" {
			if u, err := url.Parse(x); err != nil || u.Scheme == "" {
				return fmt.Sprintf("%s = %q is not a full address", path, x)
			}
		}
	case []any:
		if l, ok := node["minItems"].(float64); ok && len(x) < int(l) {
			return path + " has too few values"
		}
		for i, e := range x {
			if msg := r.check(node["items"], e, fmt.Sprintf("%s[%d]", path, i)); msg != "" {
				return msg
			}
		}
	case map[string]any:
		for _, k := range asList(node["required"]) {
			if _, ok := x[k.(string)]; !ok {
				return fmt.Sprintf("%s needs %s", path, k)
			}
		}
		props, _ := node["properties"].(map[string]any)
		patterns, _ := node["patternProperties"].(map[string]any)
		for k, e := range x {
			sub, known := props[k]
			for p, pn := range patterns {
				if !known && matches(p, k) {
					sub, known = pn, true
				}
			}
			if !known {
				// Firefox ignores an option it doesn't know, so in a template it is a mistake.
				if len(props) > 0 {
					return fmt.Sprintf("%s has no option %s", path, k)
				}
				continue
			}
			if msg := r.check(sub, e, path+"."+k); msg != "" {
				return msg
			}
		}
	}
	return ""
}
