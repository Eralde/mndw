package eventsocket

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"mndwd/internal/events"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginnotice"
	"mndwd/internal/registry"
)

type binding struct {
	path   string
	label  string
	topics []string
}

type Reconciler struct {
	runtimeRoot string
	bus         *events.Bus
	logger      *slog.Logger
	notices     *noticeRateLimiter
	mu          sync.Mutex
	servers     map[string]*Server
	closed      bool
}

func NewReconciler(runtimeRoot string, bus *events.Bus, logger *slog.Logger) *Reconciler {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Reconciler{
		runtimeRoot: runtimeRoot,
		bus:         bus,
		logger:      logger,
		notices:     newNoticeRateLimiter(),
		servers:     make(map[string]*Server),
	}
}

func (r *Reconciler) Reconcile(plugins []*registry.Plugin) {
	if r == nil || r.bus == nil {
		return
	}

	desired := make(map[string]binding)

	for _, plugin := range plugins {
		if plugin == nil || plugin.Manifest == nil || plugin.RemovalPending || plugin.BackendServable() != nil {
			continue
		}

		if !validPluginID(plugin.Name) {
			r.logger.Warn("event socket plugin ID is invalid", "plugin", plugin.Name)

			continue
		}

		backend := plugin.Manifest.Backend

		if backend.Kind != manifest.BackendKindService {
			continue
		}

		topics := eventTopics(plugin.Manifest.Capabilities)

		if len(topics) > 0 {
			if _, err := events.ParseTopicFilter(topics); err != nil {
				r.logger.Warn("event socket grant is invalid", "plugin", plugin.Name, "error", err)

				continue
			}
		}

		label := pluginnotice.LabelForManifest(plugin.Name, plugin.Dir, plugin.Manifest)

		desired[plugin.Name] = binding{
			path:   filepath.Join(r.runtimeRoot, plugin.Name, "events.sock"),
			label:  label,
			topics: topics,
		}
	}

	r.mu.Lock()

	defer r.mu.Unlock()

	if r.closed {
		return
	}

	active := make(map[string]struct{}, len(desired))

	for pluginID := range desired {
		active[pluginID] = struct{}{}
	}

	r.notices.ForgetExpired(r.notices.now(), active)

	for pluginID, server := range r.servers {
		want, exists := desired[pluginID]

		if exists && slices.Equal(server.topics, want.topics) && server.path == want.path && server.label == want.label {
			_, err := os.Lstat(server.path)

			if err == nil {
				continue
			}

			if !errors.Is(err, os.ErrNotExist) {
				r.logger.Warn("event socket inspect failed", "plugin", pluginID, "error", err)

				continue
			}
		}

		if err := server.Close(); err != nil {
			r.logger.Warn("event socket close failed", "plugin", pluginID, "error", err)
		}

		delete(r.servers, pluginID)
	}

	pluginIDs := make([]string, 0, len(desired))

	for pluginID := range desired {
		pluginIDs = append(pluginIDs, pluginID)
	}

	slices.Sort(pluginIDs)

	for _, pluginID := range pluginIDs {
		if _, exists := r.servers[pluginID]; exists {
			continue
		}

		want := desired[pluginID]
		server := newServer(want.path, pluginID, want.label, want.topics, r.bus, r.logger, r.notices)

		if err := server.Start(); err != nil {
			r.logger.Warn("event socket start failed", "plugin", pluginID, "error", err)

			continue
		}

		r.servers[pluginID] = server
	}
}

func (r *Reconciler) Close() {
	if r == nil {
		return
	}

	r.mu.Lock()

	if r.closed {
		r.mu.Unlock()

		return
	}

	r.closed = true
	servers := r.servers
	r.servers = make(map[string]*Server)

	type closeResult struct {
		pluginID string
		err      error
	}

	results := make(chan closeResult, len(servers))
	var workers sync.WaitGroup

	for pluginID, server := range servers {
		workers.Add(1)

		go func(pluginID string, server *Server) {
			defer workers.Done()

			results <- closeResult{pluginID: pluginID, err: server.Close()}
		}(pluginID, server)
	}

	workers.Wait()
	close(results)

	for result := range results {
		if result.err != nil {
			r.logger.Warn("event socket close failed", "plugin", result.pluginID, "error", result.err)
		}
	}

	r.mu.Unlock()
}

func eventTopics(capabilities []string) []string {
	topics := make([]string, 0)
	seen := make(map[string]struct{})

	for _, capability := range capabilities {
		if !strings.HasPrefix(capability, "events:") {
			continue
		}

		for _, topic := range strings.Split(strings.TrimPrefix(capability, "events:"), ",") {
			topic = strings.TrimSpace(topic)

			if topic == "" {
				continue
			}

			if _, exists := seen[topic]; exists {
				continue
			}

			seen[topic] = struct{}{}
			topics = append(topics, topic)
		}
	}

	slices.Sort(topics)

	return topics
}

func validPluginID(pluginID string) bool {
	return pluginID != "" && pluginID != "." && pluginID != ".." &&
		filepath.Base(pluginID) == pluginID && !strings.ContainsAny(pluginID, `/\\`)
}
