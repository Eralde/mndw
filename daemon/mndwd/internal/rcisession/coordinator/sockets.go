package coordinator

import (
	"context"
	"fmt"

	"mndwd/internal/backend"
	"mndwd/internal/manifest"
	"mndwd/internal/rcisession/model"
	rcisessionsocket "mndwd/internal/rcisession/socket"
)

func (c *Coordinator) ReconcileSockets() {
	c.reconcileSockets(true)
}

func (c *Coordinator) reconcileSockets(pokeActivation bool) {
	if c == nil || c.service == nil || c.reconciler == nil || c.registry == nil || c.store == nil {
		return
	}

	c.mu.Lock()

	report, changed, err := c.reconcileSocketsLocked()
	poke := c.activationPoke

	c.mu.Unlock()

	if err != nil {
		c.logger.Error("persistent RCI socket reconciliation failed", "reason", "reconcile", "error", err)
	}

	for plugin := range report.StartErrors {
		c.logger.Error("persistent RCI socket start failed", "plugin", plugin, "reason", "reconcile")
	}

	if pokeActivation && changed && poke != nil {
		poke()
	}
}

func (c *Coordinator) ControllerCapabilityAvailable() bool {
	if c == nil || c.service == nil {
		return false
	}

	return c.service.ControllerSupport() == model.SupportSupported
}

func (c *Coordinator) CapabilityChanged(plugin string) error {
	if c == nil || c.service == nil || c.reconciler == nil {
		return nil
	}

	c.mu.Lock()

	report, changed, err := c.reconcileSocketsLocked()
	poke := c.activationPoke
	available := report.Desired[plugin] && !report.Active[plugin]

	c.mu.Unlock()

	if changed && poke != nil {
		poke()
	}

	if err != nil {
		return err
	}

	if available {
		return persistentRCISocketStartError{plugin: plugin, cause: report.StartErrors[plugin]}
	}

	return nil
}

type persistentRCISocketStartError struct {
	plugin string
	cause  error
}

func (e persistentRCISocketStartError) Error() string {
	return fmt.Sprintf("persistent RCI socket start failed: plugin %s socket unavailable", e.plugin)
}

func (e persistentRCISocketStartError) Unwrap() error { return e.cause }

func (persistentRCISocketStartError) PersistentRCISocketStartFailed() bool { return true }

func (c *Coordinator) reconcileSocketsLocked() (rcisessionsocket.ReconcileReport, bool, error) {
	bindings := make([]rcisessionsocket.Binding, 0)

	for _, plugin := range c.registry.PersistentRCIBackendPlugins() {
		if !hasPersistentRCICapability(plugin.Manifest) {
			continue
		}

		if !isService(plugin.Manifest) {
			continue
		}

		retained, removing := c.registry.PersistentRCIGrantsForRemoval(plugin.Name)
		grants := rcisessionsocket.Grants{
			CanRead:  c.store.HasCapabilityGrant(plugin.Name, manifest.PersistentRCISessionReadCapability),
			CanWrite: c.store.HasCapabilityGrant(plugin.Name, manifest.PersistentRCISessionWriteCapability),
		}
		grants.CanRead = grants.CanRead || grants.CanWrite

		if removing {
			grants = rcisessionsocket.Grants{CanRead: retained.CanRead, CanWrite: retained.CanWrite}
		}

		if !grants.CanRead && !grants.CanWrite {
			continue
		}

		paths, err := backend.NewRuntimePaths(c.runtimeRoot, plugin.Name)
		if err == nil && paths.RCISessionSocket != "" {
			bindings = append(bindings, rcisessionsocket.Binding{
				PluginID: plugin.Name,
				Path:     paths.RCISessionSocket,
				Grants:   grants,
			})
		}
	}

	present := c.service.SessionPresent()

	report, err := c.reconciler.Reconcile(context.Background(), bindings, present)
	changed := c.publishActivationSnapshotLocked(present)

	return report, changed, err
}

func isService(m *manifest.Manifest) bool {
	return m != nil && m.Backend.Kind == manifest.BackendKindService && m.Backend.ProtocolVersion == 1
}

func hasPersistentRCICapability(m *manifest.Manifest) bool {
	if m == nil {
		return false
	}

	for _, capability := range m.Capabilities {
		if manifest.IsPersistentRCICapability(capability) {
			return true
		}
	}

	return false
}
