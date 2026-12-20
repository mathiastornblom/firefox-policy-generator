package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const defaultReleasesURL = "https://api.github.com/repos/mathiastornblom/firefox-policy-generator/releases?per_page=30"

// releasesURL can be changed with -releases-url, for example in tests.
var releasesURL = defaultReleasesURL

// Release is one published release that is newer than the running version.
type Release struct {
	Tag       string    `json:"tag"`
	Name      string    `json:"name,omitempty"`
	URL       string    `json:"url"`
	Published time.Time `json:"published,omitzero"`
	Notes     string    `json:"notes,omitempty"` // the release notes, in GitHub Markdown
}

// UpdateInfo tells the page whether a newer release is out.
type UpdateInfo struct {
	Current   string    `json:"current"`
	Checked   bool      `json:"checked"`           // false when the check was skipped (offline, -no-update-check, dev build)
	Available bool      `json:"available"`         // a newer release exists
	Latest    string    `json:"latest,omitempty"`  // tag of the newest release
	URL       string    `json:"url,omitempty"`     // page of the newest release
	Newer     []Release `json:"newer,omitempty"`   // every release newer than the running one, newest first
	Error     string    `json:"error,omitempty"`   // why the check failed; the page stays quiet about it
	Skipped   string    `json:"skipped,omitempty"` // why the check was skipped
}

// updateChecker asks GitHub once per run which releases exist.
type updateChecker struct {
	once sync.Once
	info UpdateInfo
}

func (u *updateChecker) get(current string, skip string) UpdateInfo {
	u.once.Do(func() { u.info = checkForUpdate(current, skip) })
	return u.info
}

func checkForUpdate(current, skip string) UpdateInfo {
	info := UpdateInfo{Current: current}
	if skip != "" {
		info.Skipped = skip
		return info
	}
	cur, ok := parseVersion(current)
	if !ok {
		info.Skipped = "this build has no release version"
		return info
	}
	req, err := http.NewRequest(http.MethodGet, releasesURL, nil)
	if err != nil {
		info.Error = err.Error()
		return info
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "firefox-policy-generator/"+current)
	resp, err := newHTTPClient(15 * time.Second).Do(req)
	if err != nil {
		info.Error = friendlyErrorFor(releasesURL, err)
		return info
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		info.Error = fmt.Sprintf("GitHub answered %s", resp.Status)
		return info
	}
	var list []struct {
		TagName     string    `json:"tag_name"`
		Name        string    `json:"name"`
		HTMLURL     string    `json:"html_url"`
		Body        string    `json:"body"`
		Draft       bool      `json:"draft"`
		Prerelease  bool      `json:"prerelease"`
		PublishedAt time.Time `json:"published_at"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&list); err != nil {
		info.Error = "could not read the list of releases: " + err.Error()
		return info
	}
	info.Checked = true
	type ranked struct {
		v [3]int
		r Release
	}
	var newer []ranked
	for _, r := range list {
		if r.Draft || r.Prerelease {
			continue
		}
		v, ok := parseVersion(r.TagName)
		if !ok || compareVersions(v, cur) <= 0 {
			continue
		}
		name := r.Name
		if name == r.TagName {
			name = ""
		}
		newer = append(newer, ranked{v, Release{Tag: r.TagName, Name: name, URL: r.HTMLURL, Published: r.PublishedAt, Notes: strings.TrimSpace(r.Body)}})
	}
	sort.Slice(newer, func(i, j int) bool { return compareVersions(newer[i].v, newer[j].v) > 0 })
	for _, n := range newer {
		info.Newer = append(info.Newer, n.r)
	}
	if len(info.Newer) > 0 {
		info.Available = true
		info.Latest = info.Newer[0].Tag
		info.URL = info.Newer[0].URL
	}
	return info
}

// parseVersion reads "v1.2.3" or "1.2" into its numbers. Versions with a
// pre-release suffix such as "v1.2.3-rc1" are not parsed, so they are never offered.
func parseVersion(s string) ([3]int, bool) {
	var v [3]int
	s = strings.TrimPrefix(strings.TrimSpace(s), "v")
	parts := strings.Split(s, ".")
	if s == "" || len(parts) > 3 {
		return v, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return v, false
		}
		v[i] = n
	}
	return v, true
}

func compareVersions(a, b [3]int) int {
	for i := range a {
		if a[i] != b[i] {
			if a[i] > b[i] {
				return 1
			}
			return -1
		}
	}
	return 0
}
