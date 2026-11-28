package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Through the real loop, with the compact profile's 8 KiB output limit: the
// model gets total_count before the rows, the source and times it sent
// loosely are resolved in the step, and the notes say how they were read.
func TestAgentLoopToolResultsAreOrderedAndNormalised(t *testing.T) {
	clearAgentTestEnv(t)
	path := filepath.Join(t.TempDir(), "agent.log")
	var lines strings.Builder
	for i := 0; i < 40; i++ {
		fmt.Fprintf(&lines, "2026-10-28T10:00:%02dZ ERROR checkout failed %s\n", i, strings.Repeat("y", 600))
	}
	if err := os.WriteFile(path, []byte(lines.String()), 0600); err != nil {
		t.Fatal(err)
	}
	var turns atomic.Int32
	var toolResult atomic.Value
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(200)
			return
		}
		var body struct {
			Messages []struct {
				Content json.RawMessage `json:"content"`
			} `json:"messages"`
			Stream bool `json:"stream"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		switch turns.Add(1) {
		case 1:
			writeAgentProxyTestReply(w, body.Stream, "tool_use", []any{map[string]any{"type": "tool_use", "id": "one", "name": "ingest_local", "input": map[string]any{"path": path}}})
		case 2:
			writeAgentProxyTestReply(w, body.Stream, "tool_use", []any{map[string]any{"type": "tool_use", "id": "two", "name": "query_logs", "input": map[string]any{"query": "checkout", "source": "AGENT", "start_time": "2026-10-28 10:00", "end_time": "2026-10-28", "limit": "100"}}})
		default:
			var results []struct {
				Type      string `json:"type"`
				ToolUseID string `json:"tool_use_id"`
				Content   string `json:"content"`
			}
			json.Unmarshal(body.Messages[len(body.Messages)-1].Content, &results)
			for _, r := range results {
				if r.ToolUseID == "two" {
					toolResult.Store(r.Content)
				}
			}
			writeAgentProxyTestReply(w, body.Stream, "end_turn", []any{map[string]any{"type": "text", "text": "40 checkout failures."}})
		}
	}))
	defer proxy.Close()
	t.Setenv("LOGSONIC_AGENT_PROXY_URL", proxy.URL+"/v1/messages")
	t.Setenv("LOGSONIC_AGENT_PROXY_KEY", "test-key")
	t.Setenv("LOGSONIC_AGENT_PROFILE", "compact")
	srv, err := NewServer(Config{Host: "localhost", Port: ":0", StoragePath: t.TempDir(), Timeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.services.CloseStorage()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	body, _ := json.Marshal(map[string]any{"messages": []any{map[string]string{"role": "user", "content": "Import " + path + " and find checkout errors"}}, "stream": true})
	var out struct {
		Steps []struct {
			Tool  string         `json:"tool"`
			Input map[string]any `json:"input"`
		} `json:"steps"`
	}
	if err := json.Unmarshal(postApprovedAgentChat(t, ts.URL, string(body)), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Steps) < 2 || out.Steps[1].Tool != "query_logs" {
		t.Fatalf("steps %+v", out.Steps)
	}
	in := out.Steps[1].Input
	if in["source"] != "agent.log" || in["start_time"] != "2026-10-28T10:00:00Z" || in["end_time"] != "2026-10-29T00:00:00Z" {
		t.Fatalf("step input not normalised: %v", in)
	}
	content, _ := toolResult.Load().(string)
	if len(content) == 0 || len(content) > 8*1024 {
		t.Fatalf("tool result %d bytes", len(content))
	}
	for _, pair := range [][2]string{{`"total_count":40`, `"logs"`}, {`"truncated":true`, `"logs"`}, {`"notes"`, `"logs"`}} {
		if a, b := strings.Index(content, pair[0]), strings.Index(content, pair[1]); a < 0 || b < 0 || a > b {
			t.Fatalf("%s should precede %s: %.400s", pair[0], pair[1], content)
		}
	}
	if !strings.Contains(content, `source \"AGENT\" read as \"agent.log\"`) || strings.Contains(content, `"_raw"`) {
		t.Fatalf("notes or compact rows: %.600s", content)
	}
}

// The detect route sits behind the same loopback and origin check as the
// other agent settings routes. The handler never runs here, so nothing is
// probed.
func TestAgentDetectRouteIsLoopbackOnly(t *testing.T) {
	ts := newAgentTestServer(t)
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/agent/detect", nil)
	req.Header.Set("Origin", "https://attacker.example")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status %d", resp.StatusCode)
	}
}
