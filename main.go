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
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"time"
)

// version is set at build time with -ldflags "-X main.version=v1.2.3".
var version = "dev"

const defaultAddr = "127.0.0.1:8765"

//go:embed web
var webFS embed.FS

func main() {
	addr := flag.String("addr", defaultAddr, "address to listen on (port 0 picks a free port)")
	noBrowser := flag.Bool("no-browser", false, "do not open a web browser automatically")
	offline := flag.Bool("offline", false, "do not download anything; use the policy reference and templates built into this program")
	showVersion := flag.Bool("version", false, "print the version and exit")
	noUpdateCheck := flag.Bool("no-update-check", false, "do not ask GitHub whether a newer version of this program is out")
	flag.StringVar(&schemaURL, "schema-url", defaultSchemaURL, "where to download the policy reference (policies-schema.json) from")
	flag.StringVar(&communityURL, "community-url", defaultCommunityURL, "where to download the community templates index from")
	flag.StringVar(&sourcesURL, "sources-url", defaultSourcesURL, "where to download the list of other template repositories (sources.json) from")
	flag.StringVar(&releasesURL, "releases-url", defaultReleasesURL, "where to ask for the list of releases of this program")
	flag.Parse()

	if *showVersion {
		fmt.Println("firefox-policy-generator", version)
		return
	}

	cache := &schemaCache{}
	community := &communityCache{}
	updates := &updateChecker{}
	updateSkip := ""
	switch {
	case *offline:
		updateSkip = "offline mode"
	case *noUpdateCheck:
		updateSkip = "turned off with -no-update-check"
	}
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
		res := cache.get(*offline, r.URL.Query().Get("refresh") == "1")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Schema-Source", res.source)
		w.Header().Set("X-Schema-Commit", res.commit)
		if res.fetchErr != "" {
			w.Header().Set("X-Schema-Error", res.fetchErr)
		}
		w.Write(res.data)
	})
	mux.HandleFunc("/api/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		s := cache.Status()
		s.Offline = s.Offline || *offline
		json.NewEncoder(w).Encode(s)
	})
	mux.HandleFunc("/api/community-templates", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		res, err := community.get(*offline, q.Get("refresh") == "1", q["extra"]...)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		enc := json.NewEncoder(w)
		enc.SetEscapeHTML(false)
		enc.Encode(res)
	})
	mux.HandleFunc("/api/info", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"version": version, "offline": *offline})
	})

	mux.HandleFunc("/api/update", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		enc := json.NewEncoder(w)
		enc.SetEscapeHTML(false)
		enc.Encode(updates.get(version, updateSkip))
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

	// Start downloading the policy reference now, so the page has it sooner.
	go cache.get(*offline, false)
	go community.get(*offline, false)
	go updates.get(version, updateSkip)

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
