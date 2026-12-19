package main

import (
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	defaultSchemaURL = "https://raw.githubusercontent.com/mozilla/enterprise-admin-reference/main/schema/policies-schema.json"
	defaultSourceURL = "https://raw.githubusercontent.com/mozilla/enterprise-admin-reference/main/schema/.source.json"
)

// schemaURL can be changed with -schema-url, for example to use a local mirror.
var schemaURL = defaultSchemaURL

//go:embed schema/policies-schema.json
var embeddedSchema []byte

// downloaded counts the bytes received during the current download.
var downloaded atomic.Int64

// DownloadStatus is what the page shows about the policy reference download.
type DownloadStatus struct {
	State    string    `json:"state"` // idle, downloading, live, embedded
	Offline  bool      `json:"offline"`
	URL      string    `json:"url"`
	Started  time.Time `json:"started,omitzero"`
	Finished time.Time `json:"finished,omitzero"`
	Bytes    int64     `json:"bytes"`
	Elapsed  float64   `json:"elapsed"` // seconds
	Commit   string    `json:"commit,omitempty"`
	Policies int       `json:"policies,omitempty"`
	Reason   string    `json:"reason,omitempty"` // plain-language reason the download failed
	Detail   string    `json:"detail,omitempty"` // the technical error
}

type schemaResult struct {
	data     []byte // the reference with a "locks" list added to each policy (see conflicts.go)
	source   string // "live" or "embedded"
	commit   string
	fetchErr string
}

type schemaCache struct {
	stMu   sync.Mutex
	status DownloadStatus

	mu  sync.Mutex
	res *schemaResult
}

func (c *schemaCache) get(offline, refresh bool) schemaResult {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.res != nil && !refresh {
		return *c.res
	}
	var reason, detail string
	if !offline {
		start := time.Now()
		downloaded.Store(0)
		c.setStatus(func(s *DownloadStatus) {
			*s = DownloadStatus{State: "downloading", URL: schemaURL, Started: start}
		})
		data, err := fetch(schemaURL, 90*time.Second)
		if err == nil {
			var n int
			if n, err = countPolicies(data); err == nil {
				commit := ""
				if src, err := fetch(defaultSourceURL, 15*time.Second); err == nil {
					var s struct {
						Commit string `json:"commit"`
					}
					if json.Unmarshal(src, &s) == nil {
						commit = s.Commit
					}
				}
				log.Printf("downloaded the policy reference (%d policies, %.1f MB) in %s", n, float64(downloaded.Load())/1e6, time.Since(start).Round(time.Millisecond))
				c.res = &schemaResult{data: withLocks(data), source: "live", commit: commit}
				c.setStatus(func(s *DownloadStatus) {
					s.State, s.Finished, s.Commit, s.Policies = "live", time.Now(), commit, n
				})
				return *c.res
			}
		}
		reason, detail = friendlyError(err), err.Error()
		log.Printf("could not download the policy reference, using the built-in copy: %s (%v)", reason, err)
	}
	n, _ := countPolicies(embeddedSchema)
	c.res = &schemaResult{data: withLocks(embeddedSchema), source: "embedded", fetchErr: reason}
	c.setStatus(func(s *DownloadStatus) {
		s.State, s.Offline, s.URL, s.Finished = "embedded", offline, schemaURL, time.Now()
		s.Reason, s.Detail, s.Policies = reason, detail, n
	})
	return *c.res
}

func (c *schemaCache) setStatus(f func(*DownloadStatus)) {
	c.stMu.Lock()
	defer c.stMu.Unlock()
	f(&c.status)
}

// Status reports the download state without waiting for a download to finish.
func (c *schemaCache) Status() DownloadStatus {
	c.stMu.Lock()
	defer c.stMu.Unlock()
	s := c.status
	if s.State == "" {
		s.State = "idle"
	}
	s.Bytes = downloaded.Load()
	if !s.Started.IsZero() {
		end := s.Finished
		if end.IsZero() || s.State == "downloading" {
			end = time.Now()
		}
		s.Elapsed = end.Sub(s.Started).Seconds()
	}
	return s
}

var errParse = errors.New("could not read the policy reference")

func countPolicies(data []byte) (int, error) {
	var s struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(data, &s); err != nil {
		return 0, fmt.Errorf("%w: %v", errParse, err)
	}
	if len(s.Properties) == 0 {
		return 0, fmt.Errorf("%w: no policies found", errParse)
	}
	return len(s.Properties), nil
}

func newHTTPClient(timeout time.Duration) *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone() // keeps HTTPS_PROXY / HTTP_PROXY support
	tr.DialContext = (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	tr.TLSHandshakeTimeout = 10 * time.Second
	tr.ResponseHeaderTimeout = 20 * time.Second
	c := &http.Client{Timeout: timeout, Transport: tr}
	if newHTTPClientHook != nil {
		newHTTPClientHook(c)
	}
	return c
}

// newHTTPClientHook lets tests change the HTTP clients, for example to trust a test server.
var newHTTPClientHook func(*http.Client)

type httpStatusError struct {
	code int
	url  string
}

func (e *httpStatusError) Error() string {
	return fmt.Sprintf("GET %s: HTTP %d %s", e.url, e.code, http.StatusText(e.code))
}

func fetch(u string, timeout time.Duration) ([]byte, error) {
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "firefox-policy-generator/"+version)
	resp, err := newHTTPClient(timeout).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &httpStatusError{code: resp.StatusCode, url: u}
	}
	return io.ReadAll(io.LimitReader(countingReader{resp.Body}, 32<<20))
}

// countingReader adds the bytes it reads to the download counter.
type countingReader struct{ r io.Reader }

func (c countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	downloaded.Add(int64(n))
	return n, err
}

// friendlyError explains a download error in plain language.
func friendlyError(err error) string { return friendlyErrorFor(schemaURL, err) }

// friendlyErrorFor explains an error downloading from rawURL in plain language.
func friendlyErrorFor(rawURL string, err error) string {
	host := "the download server"
	if u, e := url.Parse(rawURL); e == nil && u.Host != "" {
		host = u.Host
	}
	var dnsErr *net.DNSError
	var certErr *tls.CertificateVerificationError
	var unknownAuth x509.UnknownAuthorityError
	var httpErr *httpStatusError
	var netErr net.Error
	switch {
	case errors.As(err, &dnsErr):
		return fmt.Sprintf("Could not look up %s. The computer may be offline, or DNS is blocked.", host)
	case errors.As(err, &certErr), errors.As(err, &unknownAuth):
		return fmt.Sprintf("The secure connection to %s was not trusted. A proxy or firewall that inspects HTTPS traffic may be in the way.", host)
	case errors.As(err, &httpErr):
		switch httpErr.code {
		case http.StatusProxyAuthRequired:
			return "A proxy server asks for a login (HTTP 407). Set HTTPS_PROXY with credentials, or download on another network."
		case http.StatusForbidden, http.StatusUnavailableForLegalReasons:
			return fmt.Sprintf("Access to %s was refused (HTTP %d). A proxy or web filter may be blocking it.", host, httpErr.code)
		}
		return fmt.Sprintf("%s answered with an error (HTTP %d).", host, httpErr.code)
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Sprintf("The connection to %s was refused. A firewall may be blocking it.", host)
	case errors.Is(err, syscall.ECONNRESET), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF):
		return fmt.Sprintf("The connection to %s was cut off. A firewall or proxy may be blocking it.", host)
	case errors.Is(err, syscall.ENETUNREACH), errors.Is(err, syscall.EHOSTUNREACH):
		return "There is no network route to the internet. The computer may be offline."
	case errors.As(err, &netErr) && netErr.Timeout():
		return fmt.Sprintf("The connection to %s timed out. A firewall may be silently blocking it, or the network is very slow.", host)
	case errors.Is(err, errEmptyIndex):
		return "The template list there has no templates yet."
	case errors.Is(err, errParse) && rawURL != schemaURL:
		return "The file was downloaded but could not be read. Its format may have changed."
	case errors.Is(err, errParse):
		return "The policy reference was downloaded but could not be read. A proxy may have returned a block page instead, or the format has changed."
	}
	return fmt.Sprintf("The download from %s failed.", host)
}
