// Command firefox-policy-generator serves a local web UI for building Firefox
// enterprise policy files from Mozilla's official policy schema.
package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"sync"
	"time"
)

// version is set at build time with -ldflags "-X main.version=v1.2.3".
var version = "dev"

const defaultAddr = "127.0.0.1:8765"

const (
	schemaURL = "https://raw.githubusercontent.com/mozilla/enterprise-admin-reference/main/schema/policies-schema.json"
	sourceURL = "https://raw.githubusercontent.com/mozilla/enterprise-admin-reference/main/schema/.source.json"
)

//go:embed web
var webFS embed.FS

//go:embed schema/policies-schema.json
var embeddedSchema []byte

type schemaCache struct {
	mu        sync.Mutex
	data      []byte
	source    string // "live" or "embedded"
	commit    string
	fetchedAt time.Time
	fetchErr  string
}

func (c *schemaCache) get(offline, refresh bool) schemaCache {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.data != nil && !refresh {
		return schemaCache{data: c.data, source: c.source, commit: c.commit, fetchedAt: c.fetchedAt, fetchErr: c.fetchErr}
	}
	c.fetchErr = ""
	if !offline {
		data, err := fetch(schemaURL)
		if err == nil && json.Valid(data) {
			c.data, c.source, c.fetchedAt = data, "live", time.Now()
			c.commit = ""
			if src, err := fetch(sourceURL); err == nil {
				var s struct {
					Commit string `json:"commit"`
				}
				if json.Unmarshal(src, &s) == nil {
					c.commit = s.Commit
				}
			}
			return schemaCache{data: c.data, source: c.source, commit: c.commit, fetchedAt: c.fetchedAt}
		}
		if err == nil {
			err = errors.New("downloaded schema is not valid JSON")
		}
		c.fetchErr = err.Error()
		log.Printf("could not fetch live schema, using the built-in copy: %v", err)
	}
	c.data, c.source, c.commit, c.fetchedAt = embeddedSchema, "embedded", "", time.Time{}
	return schemaCache{data: c.data, source: c.source, fetchErr: c.fetchErr}
}

func fetch(url string) ([]byte, error) {
	client := &http.Client{Timeout: 20 * time.Second}
	req, err := http.NewRequest(http.MethodGet, url, nil)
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
		return nil, fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 32<<20))
}

func main() {
	addr := flag.String("addr", defaultAddr, "address to listen on (port 0 picks a free port)")
	noBrowser := flag.Bool("no-browser", false, "do not open a web browser automatically")
	offline := flag.Bool("offline", false, "do not download the latest schema; use the copy built into this program")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Println("firefox-policy-generator", version)
		return
	}

	cache := &schemaCache{}
	static, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()
	files := http.FileServer(http.FS(static))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		// Always serve the files of the running version, never a cached older one.
		w.Header().Set("Cache-Control", "no-cache")
		files.ServeHTTP(w, r)
	})
	mux.HandleFunc("/api/schema", func(w http.ResponseWriter, r *http.Request) {
		s := cache.get(*offline, r.URL.Query().Get("refresh") == "1")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Schema-Source", s.source)
		w.Header().Set("X-Schema-Commit", s.commit)
		if s.fetchErr != "" {
			w.Header().Set("X-Schema-Error", s.fetchErr)
		}
		w.Write(s.data)
	})
	mux.HandleFunc("/api/info", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"version": version, "offline": *offline})
	})

	ln, err := net.Listen("tcp", *addr)
	if err != nil && *addr == defaultAddr {
		// The usual port is busy (maybe another copy is running): pick any free port.
		// Saved selections are kept per port, so they will not carry over in that case.
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	url := "http://" + ln.Addr().String() + "/"
	srv := &http.Server{Handler: localOnly(mux), ReadHeaderTimeout: 10 * time.Second}

	fmt.Printf("Firefox Policy Generator %s\n", version)
	fmt.Printf("Open %s in your browser. Press Ctrl+C to quit.\n", url)
	if !*noBrowser {
		if err := openBrowser(url); err != nil {
			fmt.Printf("Could not open a browser automatically (%v). Open the address above yourself.\n", err)
		}
	}

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	srv.Shutdown(ctx)
}

// localOnly rejects requests whose Host header is not a loopback address, which
// blocks DNS-rebinding attacks against the local server.
func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "localhost" {
			if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
				if !isListenHost(host) {
					http.Error(w, "forbidden host", http.StatusForbidden)
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

// isListenHost allows the host the user explicitly chose with -addr.
func isListenHost(host string) bool {
	f := flag.Lookup("addr")
	if f == nil {
		return false
	}
	h, _, err := net.SplitHostPort(f.Value.String())
	return err == nil && h != "" && h == host
}

func openBrowser(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	return cmd.Start()
}
