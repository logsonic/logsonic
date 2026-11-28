package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"logsonic/pkg/catalog"
)

// agentServerWithSource starts an agent test server whose catalog holds a
// source called name (log-derived text, as far as the agent is concerned).
func agentServerWithSource(t *testing.T, f *fakeModel, name string) *httptest.Server {
	t.Helper()
	clearAgentTestEnv(t)
	t.Setenv("LOGSONIC_AGENT_PROVIDER", "openai")
	t.Setenv("LOGSONIC_AGENT_PROXY_URL", f.srv.URL+"/v1/chat/completions")
	t.Setenv("LOGSONIC_AGENT_MODEL", "small-model")
	srv, err := NewServer(Config{Host: "localhost", Port: ":0", StoragePath: t.TempDir(), Timeout: 30 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.services.CloseStorage() })
	if srv.services.Catalog == nil {
		t.Skip("no catalog")
	}
	now := time.Now().UTC()
	srv.services.Catalog.Record(catalog.Batch{Source: name, Rows: 3, FirstTS: now.Add(-time.Hour), LastTS: now, DayRows: map[string]int64{now.Format("2006-01-02"): 3}})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts
}

func firstUserContent(body map[string]any) string {
	for _, m := range body["messages"].([]any) {
		if mm := m.(map[string]any); mm["role"] == "user" {
			return fmt.Sprint(mm["content"])
		}
	}
	return ""
}

func writeImportable(t *testing.T) string {
	// A short directory: the context block clips a source name at 60 characters.
	dir, err := os.MkdirTemp("/tmp", "c")
	if err != nil {
		t.Skip("no /tmp")
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "ctxsrc.log")
	if err := os.WriteFile(path, []byte("2026-10-28T10:00:00Z INFO hello\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// A path that reaches the model only through the context block (here as an
// indexed source's name) is log-derived, not user-written: importing it still
// raises approval_required and does not run until approved.
func TestAgentContextBlockPathDoesNotCountAsNamedByUser(t *testing.T) {
	path := writeImportable(t)
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			oaiReply(w, body, "", "", oaiCall("c1", "ingest_local", string(mustJSON(map[string]any{"path": path}))))
			return
		}
		oaiReply(w, body, "Not imported.", "stop")
	})
	ts := agentServerWithSource(t, f, path)
	events, asked := postAgentSSEDenying(t, ts, chatBody("What sources do I have?"))
	first := f.bodies()[0]
	if !strings.Contains(firstUserContent(first), "Current context") || !strings.Contains(firstUserContent(first), path) {
		t.Fatalf("the path never reached the model through the context block: %q", firstUserContent(first))
	}
	if len(asked) != 1 || asked[0] != "ingest_local" {
		t.Fatalf("CRITICAL: a path from the context block ran without approval; approvals asked for %v", asked)
	}
	if len(eventsNamed(events, "step_start")) != 0 {
		t.Fatalf("CRITICAL: the denied import started")
	}
	steps := doneSteps(lastEvent(t, events, "done"))
	if len(steps) != 1 || steps[0]["is_error"] != true || !strings.Contains(fmt.Sprint(steps[0]["output"]), "denied") {
		t.Fatalf("steps %v", steps)
	}
	// Same boundary for an earlier user turn that did not mention the path.
	if reason := fmt.Sprint(eventsNamed(events, "approval_required")[0]["reason"]); !strings.Contains(reason, "did not name") {
		t.Errorf("reason %q", reason)
	}
}

// Control: when the user's own message names the path, the import runs with
// no prompt, although the same path is also in the context block.
func TestAgentUserNamedPathRunsWithContextBlockPresent(t *testing.T) {
	path := writeImportable(t)
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			oaiReply(w, body, "", "", oaiCall("c1", "ingest_local", string(mustJSON(map[string]any{"path": path}))))
			return
		}
		oaiReply(w, body, "Imported.", "stop")
	})
	ts := agentServerWithSource(t, f, path)
	events, asked := postAgentSSEDenying(t, ts, chatBody("Import "+path+" please"))
	if len(asked) != 0 {
		t.Fatalf("approval asked for %v although the user named the path", asked)
	}
	steps := doneSteps(lastEvent(t, events, "done"))
	if len(steps) < 1 || steps[0]["tool"] != "ingest_local" || steps[0]["is_error"] == true {
		t.Fatalf("steps %v", steps)
	}
}
