package backend

import (
	"math"
	"net/http"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

type backendStatusBlocker struct {
	Capability   string `json:"capability"`
	Reason       string `json:"reason"`
	Prerequisite string `json:"prerequisite,omitempty"`
}

type backendStatusResponse struct {
	Kind               string                 `json:"kind"`
	State              BackendState           `json:"state"`
	RetryAfterSeconds  *int                   `json:"retryAfterSeconds"`
	Blockers           []backendStatusBlocker `json:"blockers,omitempty"`
	RequiredProtocol   *int                   `json:"requiredProtocol,omitempty"`
	SupportedProtocols *[]int                 `json:"supportedProtocols,omitempty"`
}

func retryAfterSeconds(now time.Time, next *time.Time) *int {
	if next == nil || !next.After(now) {
		return nil
	}

	seconds := int(math.Ceil(next.Sub(now).Seconds()))

	return &seconds
}

func (g *Gateway) projectBackendStatus(plugin *registry.Plugin, now time.Time) backendStatusResponse {
	response := backendStatusResponse{RetryAfterSeconds: nil}

	if plugin == nil || plugin.Manifest == nil || plugin.Manifest.Backend.Kind == manifest.BackendKindNone {
		response.State = BackendStateUnavailable

		return response
	}

	kind := plugin.Manifest.Backend.Kind

	response.Kind = string(kind)

	// Approval precedes the enabled flag: uploaded backends are stored as
	// pending with enabled=false, so checking enabled first would report the
	// normal pending state as "disabled" and make "not-approved" unreachable.
	if plugin.Approval != state.ApprovalApproved {
		response.State = BackendStateNotApproved

		return response
	}

	if !plugin.Enabled {
		response.State = BackendStateDisabled

		return response
	}

	// An unmet activation prerequisite is a steady state, distinct from the
	// transient traffic gate. Report it ahead of maintenance so the frontend can
	// render the missing prerequisite rather than a generic "under maintenance".
	if g.activationGates != nil && plugin.Manifest.Backend.Kind == manifest.BackendKindService {
		if blockers := g.activationGates.Evaluate(plugin.Name, plugin.Manifest.Capabilities); len(blockers) > 0 {
			response.State = BackendStateBlocked
			response.Blockers = make([]backendStatusBlocker, 0, len(blockers))

			for _, blocker := range blockers {
				response.Blockers = append(response.Blockers, backendStatusBlocker{
					Capability:   blocker.Capability,
					Reason:       string(blocker.Reason),
					Prerequisite: string(blocker.Prerequisite),
				})
			}

			return response
		}
	}

	if g.isMaintenance(plugin.Name) {
		response.State = BackendStateMaintenance
		response.RetryAfterSeconds = intPointer(2)

		return response
	}

	if plugin.Manifest.Backend.Kind == manifest.BackendKindExec {
		response.State = BackendStateReady

		return response
	}

	if plugin.Manifest.Backend.Kind != manifest.BackendKindService {
		response.State = BackendStateUnavailable

		return response
	}

	requiredProtocol := plugin.Manifest.Backend.ProtocolVersion

	supportedProtocols := g.runtime.SupportedProtocols()

	if _, incompatible := g.incompatibility(plugin.Manifest.Backend); incompatible {
		response.State = BackendStateIncompatible
		response.RequiredProtocol = intPointer(requiredProtocol)
		response.SupportedProtocols = &supportedProtocols

		return response
	}

	status := g.runtime.Status(plugin.Name)

	switch status.State {
	case StateReady:
		response.State = BackendStateReady
	case StateStarting, StateBackoff:
		response.State = BackendStateStarting
		response.RetryAfterSeconds = retryAfterSeconds(now, status.NextAttemptAt)
	case StateCapacityBlocked:
		response.State = BackendStateStarting
	case StateStopped, StateFailed:
		response.State = BackendStateUnavailable
	default:
		response.State = BackendStateUnavailable
	}

	return response
}

func intPointer(value int) *int {
	return &value
}

func (g *Gateway) handleStatus(writer http.ResponseWriter, request *http.Request) {
	writer = httpx.NewNoCORSResponseWriter(writer)

	writer.Header().Set("Cache-Control", "no-store")

	if !g.authenticate(writer, request) {
		return
	}

	plugin, found := g.registry.Resolve(request.PathValue("name"))

	if !found || plugin.Manifest == nil || plugin.Manifest.Backend.Kind == manifest.BackendKindNone {
		g.writeError(writer, httpx.NewError(http.StatusNotFound, httpx.CodeRouteNotFound, "no such backend route"))

		return
	}

	httpx.WriteJSON(writer, g.logger, http.StatusOK, g.projectBackendStatus(plugin, g.now()))
}

func (g *Gateway) now() time.Time {
	return g.runtime.Now()
}
