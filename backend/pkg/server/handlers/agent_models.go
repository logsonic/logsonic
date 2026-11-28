package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	agentModelsTimeout  = 10 * time.Second
	agentModelsMaxBody  = 4 << 20
	agentModelsMaxPages = 5
	agentModelsMax      = 500
)

type agentModel struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
	// From a local server's model details; absent when unknown. Tools is a
	// pointer so "no tool support" differs from "not reported".
	Tools         *bool `json:"tools,omitempty"`
	ContextWindow int   `json:"context_window,omitempty"`
}

// agentModelsKey picks the key for listing models at endpoint u. A key the
// page sends is the user's own, typed next to that URL. Otherwise a stored
// key goes only where the agent would send it anyway: the saved key to its
// host, LOGSONIC_AGENT_PROXY_KEY to the configured endpoint's host, and
// ANTHROPIC_API_KEY to https://api.anthropic.com and OPENAI_API_KEY to
// https://api.openai.com. The page can name any URL, so no stored key may
// follow it elsewhere.
func agentModelsKey(u *url.URL, typed string, saved agentSavedSettings) string {
	if typed != "" {
		return typed
	}
	host := strings.ToLower(u.Host)
	if v := os.Getenv("LOGSONIC_AGENT_PROXY_KEY"); v != "" {
		if cfg, err := url.Parse(resolveAgentConfig(saved).URL); err == nil && strings.EqualFold(cfg.Host, host) {
			return v
		}
	}
	if saved.APIKey != "" && strings.EqualFold(saved.APIKeyHost, host) {
		return saved.APIKey
	}
	if u.Scheme == "https" && strings.EqualFold(u.Hostname(), "api.anthropic.com") {
		return os.Getenv("ANTHROPIC_API_KEY")
	}
	if u.Scheme == "https" && strings.EqualFold(u.Hostname(), "api.openai.com") {
		return os.Getenv("OPENAI_API_KEY")
	}
	return ""
}

// agentModelsURL turns a Messages endpoint (…/v1/messages) or a Chat
// Completions endpoint (…/chat/completions) into the model list beside it
// (…/v1/models, or …/models for OpenRouter's /api/v1/chat/completions).
// Anthropic, OpenAI-compatible servers, LiteLLM and Ollama all serve that
// route.
func agentModelsURL(u *url.URL) *url.URL {
	out := *u
	if strings.HasSuffix(u.Path, "/v1/messages") {
		out.Path = strings.TrimSuffix(u.Path, "/v1/messages") + "/v1/models"
	} else {
		out.Path = strings.TrimSuffix(u.Path, "/chat/completions") + "/models"
	}
	out.RawQuery, out.Fragment = "", ""
	return &out
}

// agentModelsList is the shared shape of an Anthropic and an OpenAI model
// list: data[].id. Anthropic adds display_name, type "model" and
// has_more/last_id paging; OpenAI adds object "model" and owned_by.
type agentModelsList struct {
	Data []struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
		Type        string `json:"type"`
	} `json:"data"`
	HasMore bool   `json:"has_more"`
	LastID  string `json:"last_id"`
	// Ollama's native /api/tags.
	Models []struct {
		Name string `json:"name"`
	} `json:"models"`
}

type agentModelsHTTPError struct{ status int }

func (e agentModelsHTTPError) Error() string {
	switch e.status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return fmt.Sprintf("the endpoint rejected the API key (HTTP %d)", e.status)
	case http.StatusNotFound:
		return "the endpoint has no model list (HTTP 404); type the model name"
	}
	return fmt.Sprintf("the endpoint answered HTTP %d", e.status)
}

func getAgentModelsPage(ctx context.Context, client *http.Client, target *url.URL, key string) (agentModelsList, error) {
	var out agentModelsList
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return out, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("anthropic-version", "2023-06-01")
	if key != "" {
		// Anthropic reads x-api-key; OpenAI-compatible servers and
		// LiteLLM read the bearer token. Both carry the same key to the
		// same host.
		req.Header.Set("x-api-key", key)
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := client.Do(req)
	if err != nil {
		// url.Error repeats the method and URL; the host is enough.
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return out, fmt.Errorf("cannot reach %s: %v", target.Host, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, agentModelsHTTPError{resp.StatusCode}
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, agentModelsMaxBody+1))
	if err != nil {
		return out, err
	}
	if len(data) > agentModelsMaxBody {
		return out, errors.New("model list too large")
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return out, errors.New("the endpoint did not return a JSON model list")
	}
	return out, nil
}

// listAgentModels fetches the model list for a Messages endpoint. Redirects
// are refused, so the key is never forwarded to another host.
func listAgentModels(ctx context.Context, endpoint *url.URL, key string) ([]agentModel, string, error) {
	ctx, cancel := context.WithTimeout(ctx, agentModelsTimeout)
	defer cancel()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	target := agentModelsURL(endpoint)
	models := []agentModel{}
	seen := map[string]bool{}
	style := ""
	for page := 0; page < agentModelsMaxPages; page++ {
		list, err := getAgentModelsPage(ctx, client, target, key)
		if err != nil {
			var httpErr agentModelsHTTPError
			// Older Ollama builds have no /v1/models; their native list
			// is /api/tags on the same local server.
			if page == 0 && errors.As(err, &httpErr) && httpErr.status == http.StatusNotFound && isLoopbackEndpoint(endpoint) {
				tags := &url.URL{Scheme: endpoint.Scheme, Host: endpoint.Host, Path: "/api/tags"}
				if list, err = getAgentModelsPage(ctx, client, tags, key); err == nil {
					for _, m := range list.Models {
						if m.Name != "" && !seen[m.Name] && len(models) < agentModelsMax {
							seen[m.Name] = true
							models = append(models, agentModel{ID: m.Name})
						}
					}
					sort.Slice(models, func(i, j int) bool { return models[i].ID < models[j].ID })
					return models, "ollama", nil
				}
			}
			return nil, "", err
		}
		for _, m := range list.Data {
			if m.ID == "" || seen[m.ID] || len(models) >= agentModelsMax {
				continue
			}
			seen[m.ID] = true
			models = append(models, agentModel{ID: m.ID, Name: m.DisplayName})
			if style == "" {
				if m.Type == "model" || m.DisplayName != "" {
					style = "anthropic"
				} else {
					style = "openai"
				}
			}
		}
		if !list.HasMore || list.LastID == "" || len(models) >= agentModelsMax {
			break
		}
		next := *target
		q := url.Values{"limit": {"1000"}, "after_id": {list.LastID}}
		next.RawQuery = q.Encode()
		target = &next
	}
	if style == "" {
		style = "openai"
	}
	// Anthropic lists newest first, which is the useful order; OpenAI
	// order is arbitrary, so sort it.
	if style == "openai" {
		sort.Slice(models, func(i, j int) bool { return models[i].ID < models[j].ID })
	}
	return models, style, nil
}

func isLoopbackEndpoint(u *url.URL) bool {
	switch strings.ToLower(u.Hostname()) {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	return false
}

// HandleAgentModels lists the models an endpoint offers, for the model
// picker in Settings > Agent. The page may send an endpoint and key it has
// not saved yet; see agentModelsKey for which stored key is used otherwise.
func (h *Services) HandleAgentModels(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	var req agentEndpointRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeAgentError(w, http.StatusBadRequest, "invalid models request", nil)
		return
	}
	cfg, saved, err := h.agentRequestConfig(req)
	if err != nil {
		writeAgentError(w, http.StatusBadRequest, err.Error(), nil)
		return
	}
	endpoint, _ := url.Parse(cfg.URL)
	models, style, err := listAgentModels(r.Context(), endpoint, agentModelsKey(endpoint, strings.TrimSpace(req.APIKey), saved))
	if err != nil {
		writeAgentError(w, http.StatusBadGateway, "Could not list models: "+err.Error(), nil)
		return
	}
	if origin := agentOllamaOrigin(endpoint); origin != "" {
		ollamaModelDetails(r.Context(), origin, models)
	}
	json.NewEncoder(w).Encode(map[string]any{"models": models, "style": style, "url": agentModelsURL(endpoint).String()})
}

// Bounds for reading model details from a local server: the first
// agentModelDetailsMax models, a few at a time, within one short deadline.
const (
	agentModelDetailsMax      = 40
	agentModelDetailsParallel = 4
	agentModelDetailsTimeout  = 3 * time.Second
)

// agentOllamaOrigin is the origin of an endpoint that is a local Ollama (the
// same rule as the context window lookup), or "".
func agentOllamaOrigin(u *url.URL) string {
	if u == nil || !agentLoopbackHost(u.Hostname()) || !agentOllamaPorts[u.Port()] {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// ollamaModelDetails fills tools and context_window from a local Ollama:
// the loaded window from /api/ps, else num_ctx from /api/show. A model with
// neither runs with a window Ollama sizes at load time, so its window is
// left out (unknown) rather than guessed. No key is sent and redirects are
// refused. Models it cannot read keep both fields empty.
func ollamaModelDetails(ctx context.Context, origin string, models []agentModel) {
	ctx, cancel := context.WithTimeout(ctx, agentModelDetailsTimeout)
	defer cancel()
	client := agentProxyClient(agentModelDetailsTimeout)
	loaded := ollamaLoaded(ctx, client, origin)
	sem := make(chan struct{}, agentModelDetailsParallel)
	var wg sync.WaitGroup
	for i := range models[:min(len(models), agentModelDetailsMax)] {
		wg.Add(1)
		sem <- struct{}{}
		go func(m *agentModel) {
			defer func() { <-sem; wg.Done() }()
			m.ContextWindow = ollamaLoadedWindow(loaded, m.ID)
			show, ok := ollamaShow(ctx, client, origin, m.ID)
			if !ok {
				return
			}
			m.Tools = show.tools()
			// Only an exact window: a guess is reported as unknown.
			if w, exact := show.window(); m.ContextWindow == 0 && exact {
				m.ContextWindow = w
			}
		}(&models[i])
	}
	wg.Wait()
}

// agentDetectTarget is a local model server the detect route looks for.
type agentDetectTarget struct {
	Name, Kind, Origin, URL string
}

// agentDetectTargets are the only addresses GET /agent/detect probes. They
// are fixed: the page cannot name another host, and no key is ever sent.
// Tests replace them with local fakes.
var agentDetectTargets = []agentDetectTarget{
	{Name: "Ollama", Kind: "ollama", Origin: "http://localhost:11434", URL: "http://localhost:11434/v1/chat/completions"},
	{Name: "LM Studio", Kind: "lmstudio", Origin: "http://localhost:1234", URL: "http://localhost:1234/v1/chat/completions"},
}

const agentDetectTimeout = 1500 * time.Millisecond

type agentDetectEndpoint struct {
	Name     string       `json:"name"`
	Provider string       `json:"provider"`
	URL      string       `json:"url"`
	Models   []agentModel `json:"models"`
}

// HandleAgentDetect reports which local model servers answer and their
// models, for the setup step in Settings > Agent. Servers that do not answer
// within agentDetectTimeout are left out.
func (h *Services) HandleAgentDetect(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	targets := agentDetectTargets
	found := make([]*agentDetectEndpoint, len(targets))
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			found[i] = agentDetect(r.Context(), t)
		}()
	}
	wg.Wait()
	out := []agentDetectEndpoint{}
	for _, e := range found {
		if e != nil {
			out = append(out, *e)
		}
	}
	json.NewEncoder(w).Encode(map[string]any{"endpoints": out})
}

func agentDetect(ctx context.Context, t agentDetectTarget) *agentDetectEndpoint {
	listCtx, cancel := context.WithTimeout(ctx, agentDetectTimeout)
	defer cancel()
	client := agentProxyClient(agentDetectTimeout)
	base, err := url.Parse(t.Origin)
	if err != nil {
		return nil
	}
	var models []agentModel
	switch t.Kind {
	case "ollama":
		list, err := getAgentModelsPage(listCtx, client, base.JoinPath("/api/tags"), "")
		if err != nil {
			return nil
		}
		for _, m := range list.Models {
			if m.Name != "" && len(models) < agentModelsMax {
				models = append(models, agentModel{ID: m.Name})
			}
		}
		sort.Slice(models, func(i, j int) bool { return models[i].ID < models[j].ID })
		ollamaModelDetails(ctx, t.Origin, models)
	case "lmstudio":
		var ok bool
		if models, ok = lmStudioModels(listCtx, client, base); !ok {
			list, err := getAgentModelsPage(listCtx, client, base.JoinPath("/v1/models"), "")
			if err != nil {
				return nil
			}
			for _, m := range list.Data {
				if m.ID != "" && len(models) < agentModelsMax {
					models = append(models, agentModel{ID: m.ID})
				}
			}
		}
		sort.Slice(models, func(i, j int) bool { return models[i].ID < models[j].ID })
	default:
		return nil
	}
	if models == nil {
		models = []agentModel{}
	}
	return &agentDetectEndpoint{Name: t.Name, Provider: agentProviderOpenAI, URL: t.URL, Models: models}
}

// lmStudioModels reads LM Studio's own model list, which says which models
// take tools and the window a loaded model runs with. Embedding models are
// left out. ok is false when the route is missing (older LM Studio).
func lmStudioModels(ctx context.Context, client *http.Client, base *url.URL) ([]agentModel, bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base.JoinPath("/api/v0/models").String(), nil)
	if err != nil {
		return nil, false
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, false
	}
	defer resp.Body.Close()
	var list struct {
		Data []struct {
			ID           string   `json:"id"`
			Type         string   `json:"type"`
			Loaded       int      `json:"loaded_context_length"`
			Capabilities []string `json:"capabilities"`
		} `json:"data"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, agentModelsMaxBody)).Decode(&list) != nil {
		return nil, false
	}
	models := []agentModel{}
	for _, m := range list.Data {
		if m.ID == "" || m.Type == "embeddings" || len(models) >= agentModelsMax {
			continue
		}
		item := agentModel{ID: m.ID, ContextWindow: m.Loaded}
		if m.Capabilities != nil {
			tools := false
			for _, c := range m.Capabilities {
				if c == "tool_use" {
					tools = true
				}
			}
			item.Tools = &tools
		}
		models = append(models, item)
	}
	return models, true
}
