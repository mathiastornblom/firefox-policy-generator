package main

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Templates are named, ready-made policy sets from the community repository
// github.com/mathiastornblom/browser-policy-templates. The program downloads the
// firefox folder's index.json when it starts and falls back to the copy built
// into the program (community/firefox.json) when it can't.
const defaultCommunityURL = "https://raw.githubusercontent.com/mathiastornblom/browser-policy-templates/main/firefox/index.json"

// communityRepo is shown in the page, so people can find and contribute templates.
const communityRepo = "https://github.com/mathiastornblom/browser-policy-templates"

// communityURL can be changed with -community-url, for example to use a fork.
var communityURL = defaultCommunityURL

//go:embed community/firefox.json
var embeddedCommunity []byte

// CommunityTemplate is one template. Values are checked against the policy
// templates in the page before they are used, so they stay plain JSON here.
type CommunityTemplate struct {
	ID          string                     `json:"id"`
	Name        string                     `json:"name"`
	Description string                     `json:"description"`
	Tags        []string                   `json:"tags,omitempty"`
	Author      string                     `json:"author,omitempty"`
	Browsers    []string                   `json:"browsers,omitempty"`
	MinVersion  int                        `json:"minVersion,omitempty"`
	Review      []string                   `json:"review,omitempty"`
	Notes       string                     `json:"notes,omitempty"`
	Policies    map[string]json.RawMessage `json:"policies,omitempty"`
	Recommended map[string]json.RawMessage `json:"recommended,omitempty"`
}

type communityIndex struct {
	Schema    int                 `json:"schema"`
	Templates []CommunityTemplate `json:"templates"`
}

// TemplateSource tells where a template comes from.
type TemplateSource struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Repo  string `json:"repo,omitempty"` // web page of the repository
	URL   string `json:"url"`            // the index.json that was read
	Kind  string `json:"kind"`           // community, listed (in sources.json) or yours (added in the page)
	OK    bool   `json:"ok"`
	Count int    `json:"count"`
	// Reason says in plain words why the source could not be read.
	Reason string `json:"reason,omitempty"`
}

// SourcedTemplate is a template with the id of the source it came from.
type SourcedTemplate struct {
	CommunityTemplate
	Source string `json:"source"`
}

// CommunityResult is what /api/community-templates returns.
type CommunityResult struct {
	Source    string            `json:"source"` // live or embedded: the community repository itself
	URL       string            `json:"url"`
	Repo      string            `json:"repo"`
	Reason    string            `json:"reason,omitempty"` // why the community download failed
	FetchedAt time.Time         `json:"fetchedAt,omitzero"`
	Sources   []TemplateSource  `json:"sources"`
	Templates []SourcedTemplate `json:"templates"`
}

// parseCommunity reads an index file and drops templates that are not usable.
func parseCommunity(data []byte) ([]CommunityTemplate, error) {
	var idx communityIndex
	if err := json.Unmarshal(data, &idx); err != nil {
		return nil, fmt.Errorf("%w: %v", errParse, err)
	}
	if idx.Schema != 1 {
		return nil, fmt.Errorf("%w: unknown template index schema %d", errParse, idx.Schema)
	}
	out := make([]CommunityTemplate, 0, len(idx.Templates))
	seen := map[string]bool{}
	for _, t := range idx.Templates {
		if t.ID == "" || t.Name == "" || seen[t.ID] || len(t.Policies)+len(t.Recommended) == 0 {
			continue
		}
		seen[t.ID] = true
		out = append(out, t)
	}
	return out, nil
}

// sourcesURL lists other people's template repositories (sources.json in the community repository).
var sourcesURL = defaultSourcesURL

const defaultSourcesURL = "https://raw.githubusercontent.com/mathiastornblom/browser-policy-templates/main/sources.json"

// templateFolder is this program's folder in a template repository.
const templateFolder = "firefox"

const maxSources = 20

type sourcesFile struct {
	Schema  int `json:"schema"`
	Sources []struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		Repo        string `json:"repo"`
		Branch      string `json:"branch,omitempty"`
		Description string `json:"description,omitempty"`
	} `json:"sources"`
}

var (
	ownerRepo = regexp.MustCompile(`^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/([A-Za-z0-9._-]{1,100})$`)
	branchRe  = regexp.MustCompile(`^[A-Za-z0-9._/-]{1,100}$`)
)

// resolveSource turns what people type (owner/name, a GitHub link, or the
// https address of an index.json) into the index address and a web page.
func resolveSource(input, branch string) (indexURL, repo string, err error) {
	in := strings.TrimSpace(input)
	in = strings.TrimSuffix(strings.TrimSuffix(in, "/"), ".git")
	if branch == "" {
		branch = "HEAD"
	}
	if !branchRe.MatchString(branch) || strings.Contains(branch, "..") {
		return "", "", fmt.Errorf("%q is not a branch name", branch)
	}
	if strings.HasPrefix(in, "https://github.com/") {
		parts := strings.Split(strings.TrimPrefix(in, "https://github.com/"), "/")
		if len(parts) >= 4 && parts[2] == "tree" {
			branch = strings.Join(parts[3:], "/")
		}
		if len(parts) < 2 {
			return "", "", fmt.Errorf("%q is not a GitHub repository", input)
		}
		in = parts[0] + "/" + parts[1]
	}
	if m := ownerRepo.FindStringSubmatch(in); m != nil {
		return fmt.Sprintf("https://raw.githubusercontent.com/%s/%s/%s/%s/index.json", m[1], m[2], branch, templateFolder),
			fmt.Sprintf("https://github.com/%s/%s", m[1], m[2]), nil
	}
	u, perr := url.Parse(in)
	if perr != nil || u.Scheme != "https" || u.Host == "" || !strings.HasSuffix(u.Path, ".json") {
		return "", "", fmt.Errorf("%q is not a GitHub repository (owner/name) or an https address of an index.json", input)
	}
	return u.String(), "", nil
}

type sourceResult struct {
	templates []CommunityTemplate
	err       error
}

type communityCache struct {
	mu      sync.Mutex
	result  *CommunityResult // the community repository and the sources it lists
	listed  []TemplateSource
	sources map[string]sourceResult // by index address
}

// get returns the community templates plus those of the listed sources and of
// the extra sources people added in the page.
func (c *communityCache) get(offline, refresh bool, extra ...string) (*CommunityResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if refresh || c.result == nil {
		c.sources = map[string]sourceResult{}
		if err := c.loadCommunity(offline); err != nil {
			return nil, err
		}
	}
	out := &CommunityResult{Source: c.result.Source, URL: c.result.URL, Repo: c.result.Repo, Reason: c.result.Reason, FetchedAt: c.result.FetchedAt}
	out.Sources = append(out.Sources, c.result.Sources...)
	out.Templates = append(out.Templates, c.result.Templates...)

	// Listed sources first, then the ones added in the page.
	todo := append([]TemplateSource{}, c.listed...)
	seen := map[string]bool{communityURL: true}
	for _, s := range todo {
		seen[s.URL] = true
	}
	for i, in := range extra {
		if len(todo) >= maxSources {
			break
		}
		idx, repo, err := resolveSource(in, "")
		s := TemplateSource{ID: fmt.Sprintf("yours-%d", i+1), Name: in, Repo: repo, URL: idx, Kind: "yours"}
		if err != nil {
			s.Reason = err.Error()
			out.Sources = append(out.Sources, s)
			continue
		}
		if seen[idx] || (repo != "" && repo == communityRepo) {
			continue
		}
		seen[idx] = true
		todo = append(todo, s)
	}
	if offline {
		for _, s := range todo {
			s.Reason = "Not downloaded in offline mode."
			out.Sources = append(out.Sources, s)
		}
		return out, nil
	}
	// Download the sources not read yet, at the same time. The cache stays locked
	// meanwhile, so a second request waits instead of seeing half-read sources.
	var missing []string
	for _, s := range todo {
		if _, ok := c.sources[s.URL]; !ok {
			missing = append(missing, s.URL)
		}
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	for _, u := range missing {
		wg.Add(1)
		go func(u string) {
			defer wg.Done()
			list, err := fetchIndex(u)
			mu.Lock()
			c.sources[u] = sourceResult{templates: list, err: err}
			mu.Unlock()
		}(u)
	}
	wg.Wait()
	for _, s := range todo {
		r := c.sources[s.URL]
		var hs *httpStatusError
		if errors.As(r.err, &hs) && hs.code == http.StatusNotFound {
			s.Reason = fmt.Sprintf("No %s/index.json found there. Check the name, and that the repository is public and has a %s folder with an index.json.", templateFolder, templateFolder)
		} else if r.err != nil {
			s.Reason = friendlyErrorFor(s.URL, r.err)
		} else {
			s.OK, s.Count = true, len(r.templates)
			for _, t := range r.templates {
				out.Templates = append(out.Templates, SourcedTemplate{t, s.ID})
			}
		}
		out.Sources = append(out.Sources, s)
	}
	return out, nil
}

// loadCommunity reads the community repository and its list of sources.
func (c *communityCache) loadCommunity(offline bool) error {
	res := &CommunityResult{URL: communityURL, Repo: communityRepo}
	src := TemplateSource{ID: "community", Name: "Community templates", Repo: communityRepo, URL: communityURL, Kind: "community"}
	var list []CommunityTemplate
	if !offline {
		var err error
		list, err = fetchIndex(communityURL)
		if err == nil {
			res.Source, res.FetchedAt = "live", time.Now()
			log.Printf("downloaded %d community templates", len(list))
		} else {
			res.Reason = friendlyErrorFor(communityURL, err)
			log.Printf("could not download the community templates, using the built-in copy: %s (%v)", res.Reason, err)
		}
	}
	if res.Source == "" {
		var err error
		if list, err = parseCommunity(embeddedCommunity); err != nil {
			return err
		}
		res.Source = "embedded"
	}
	src.OK, src.Count, src.Reason = true, len(list), res.Reason
	res.Sources = []TemplateSource{src}
	for _, t := range list {
		res.Templates = append(res.Templates, SourcedTemplate{t, "community"})
	}
	c.result = res
	c.listed = nil
	if !offline {
		listed, err := fetchSources()
		if err != nil {
			log.Printf("could not read the list of template sources: %v", err)
		}
		c.listed = listed
	}
	return nil
}

// fetchSources reads sources.json from the community repository.
func fetchSources() ([]TemplateSource, error) {
	data, err := download(sourcesURL, 1<<20)
	if err != nil {
		return nil, err
	}
	var f sourcesFile
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("%w: %v", errParse, err)
	}
	if f.Schema != 1 {
		return nil, fmt.Errorf("%w: unknown sources schema %d", errParse, f.Schema)
	}
	var out []TemplateSource
	ids := map[string]bool{"community": true}
	for _, s := range f.Sources {
		idx, repo, err := resolveSource(s.Repo, s.Branch)
		if err != nil || s.ID == "" || ids[s.ID] || len(out) >= maxSources {
			continue
		}
		ids[s.ID] = true
		name := s.Name
		if name == "" {
			name = s.Repo
		}
		out = append(out, TemplateSource{ID: "listed-" + s.ID, Name: name, Repo: repo, URL: idx, Kind: "listed"})
	}
	return out, nil
}

func download(u string, limit int64) ([]byte, error) {
	client := newHTTPClient(15 * time.Second)
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "firefox-policy-generator/"+version)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &httpStatusError{code: resp.StatusCode, url: u}
	}
	return io.ReadAll(io.LimitReader(resp.Body, limit))
}

var errEmptyIndex = errors.New("the template list is empty")

// fetchIndex downloads and reads a template index.
func fetchIndex(u string) ([]CommunityTemplate, error) {
	data, err := download(u, 4<<20)
	if err != nil {
		return nil, err
	}
	list, err := parseCommunity(data)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, errEmptyIndex
	}
	return list, nil
}
