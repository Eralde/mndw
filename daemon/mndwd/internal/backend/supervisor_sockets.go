package backend

import (
	"github.com/coder/websocket"
)

type socketCloser interface {
	Close(code websocket.StatusCode, reason string) error
}

func closeSockets(connections []socketCloser) {
	for _, conn := range connections {
		_ = conn.Close(websocket.StatusServiceRestart, "mndw updating")
	}
}

func (s *Supervisor) trackSocket(conn socketCloser, pluginID string) (func(), bool) {
	s.mu.Lock()

	if s.platformMaintenance {
		s.unlock()

		return func() {}, false
	}

	for trackedPluginID, record := range s.plugins {
		if trackedPluginID != pluginID {
			if _, tracked := record.sockets[conn]; tracked {
				delete(record.sockets, conn)
				s.prunePluginRecordLocked(trackedPluginID)
			}
		}
	}

	record := s.ensurePluginRecordLocked(pluginID)

	if record.sockets == nil {
		record.sockets = make(map[socketCloser]struct{})
	}

	record.sockets[conn] = struct{}{}

	s.unlock()

	return func() {
		s.untrackSocket(conn)
	}, true
}

func (s *Supervisor) untrackSocket(conn socketCloser) {
	s.mu.Lock()

	for pluginID, record := range s.plugins {
		if _, tracked := record.sockets[conn]; tracked {
			delete(record.sockets, conn)
			s.prunePluginRecordLocked(pluginID)
		}
	}

	s.unlock()
}

func (s *Supervisor) closePluginSockets(pluginID string) {
	s.mu.Lock()

	connections := make([]socketCloser, 0)

	if record := s.plugins[pluginID]; record != nil {
		for conn := range record.sockets {
			connections = append(connections, conn)
		}
	}

	s.unlock()

	closeSockets(connections)
}

func (s *Supervisor) beginPlatformMaintenance() {
	s.mu.Lock()

	s.platformMaintenance = true
	connections := make([]socketCloser, 0)

	for _, record := range s.plugins {
		for conn := range record.sockets {
			connections = append(connections, conn)
		}
	}

	s.unlock()

	closeSockets(connections)
}

func (s *Supervisor) platformMaintenanceActive() bool {
	s.mu.Lock()

	defer s.unlock()

	return s.platformMaintenance
}
