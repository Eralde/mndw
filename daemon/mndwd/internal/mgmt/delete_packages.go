package mgmt

import (
	"context"
	"errors"
	"net/http"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/opkg"
	"mndwd/internal/state"
)

type deletePackageResult struct {
	Name   string `json:"name"`
	Status string `json:"status"`
}

type deletePackagePolicy struct {
	Declared    []string
	Assessments map[string]opkg.RemovalAssessment
	Shared      map[string]bool
}

func (h *pluginsAPI) handleDeletePackages(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")

	if name == "" {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "name is required"))

		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), opkgTimeout)

	defer cancel()

	policy, exists, err := h.getDeletePackagePolicy(ctx, name)

	if !exists {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no such plugin: "+name))

		return
	}

	if err != nil {
		h.logger.Warn("failed to assess plugin packages for removal", "plugin", name, "error", err)
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadGateway, httpx.CodeOpkgFailed,
			"could not check plugin packages for removal"))

		return
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, map[string][]string{"packages": policy.removable()})
}

func (h *pluginsAPI) getDeletePackagePolicy(ctx context.Context, name string) (deletePackagePolicy, bool, error) {
	plugin, exists := h.store.Get(name)

	if !exists {
		return deletePackagePolicy{}, false, nil
	}

	if plugin.Approval != state.ApprovalApproved || plugin.Source == state.SourceBuiltin {
		return deletePackagePolicy{}, true, nil
	}

	validated, err := manifest.Validate(plugin.Manifest)
	if err != nil {
		return deletePackagePolicy{}, true, err
	}

	policy := deletePackagePolicy{
		Declared:    uniquePackageNames(backendPackages(validated)),
		Assessments: make(map[string]opkg.RemovalAssessment),
		Shared:      make(map[string]bool),
	}

	if len(policy.Declared) == 0 {
		return policy, true, nil
	}

	for otherName, other := range h.store.Snapshot().Plugins {
		if otherName == name || other == nil || other.Approval != state.ApprovalApproved {
			continue
		}

		otherManifest, validationErr := manifest.Validate(other.Manifest)

		if validationErr != nil {
			return policy, true, validationErr
		}

		for _, packageName := range backendPackages(otherManifest) {
			policy.Shared[packageName] = true
		}
	}

	assessments, err := h.opkg.AssessRemoval(ctx, policy.Declared)
	if err != nil {
		return policy, true, err
	}

	for _, assessment := range assessments {
		policy.Assessments[assessment.Name] = assessment
	}

	return policy, true, nil
}

func (p deletePackagePolicy) removable() []string {
	return p.removableFrom(p.Declared)
}

func (p deletePackagePolicy) removableFrom(selected []string) []string {
	removable := make(map[string]struct{}, len(selected))

	for _, name := range selected {
		assessment, exists := p.Assessments[name]

		if !exists || !assessment.Installed || name == "mndw" || p.Shared[name] {
			continue
		}

		removable[name] = struct{}{}
	}

	for changed := true; changed; {
		changed = false

		for name := range removable {
			assessment := p.Assessments[name]

			for _, dependent := range assessment.Dependents {
				if _, included := removable[dependent]; included {
					continue
				}

				delete(removable, name)

				changed = true

				break
			}
		}
	}

	packages := make([]string, 0, len(removable))

	for _, name := range selected {
		if _, exists := removable[name]; exists {
			packages = append(packages, name)
		}
	}

	return packages
}

func uniquePackageNames(packages []string) []string {
	seen := make(map[string]struct{}, len(packages))
	unique := make([]string, 0, len(packages))

	for _, name := range packages {
		if _, exists := seen[name]; exists {
			continue
		}

		seen[name] = struct{}{}
		unique = append(unique, name)
	}

	return unique
}

func selectDeletePackageNames(declared, requested []string) []string {
	if requested == nil {
		return nil
	}

	allowed := make(map[string]struct{}, len(declared))

	for _, name := range declared {
		allowed[name] = struct{}{}
	}

	selected := make([]string, 0, len(requested))
	seen := make(map[string]struct{}, len(requested))

	for _, name := range requested {
		if _, exists := allowed[name]; !exists {
			continue
		}

		if _, exists := seen[name]; exists {
			continue
		}

		seen[name] = struct{}{}
		selected = append(selected, name)
	}

	return selected
}

func (h *pluginsAPI) removeDeletePackages(
	ctx context.Context,
	plugin string,
	requested []string,
	policy deletePackagePolicy,
	policyErr error,
) []deletePackageResult {
	if requested == nil {
		requested = policy.removable()
	}

	removable := make(map[string]struct{}, len(requested))

	for _, name := range policy.removableFrom(requested) {
		removable[name] = struct{}{}
	}

	statuses := make(map[string]string, len(requested))
	removalQueue := make([]string, 0, len(requested))

	for _, name := range requested {
		if policyErr != nil {
			statuses[name] = "failed"

			h.logger.Warn("failed to check plugin package before removal", "plugin", plugin, "package", name,
				"error", policyErr)

			continue
		}

		assessment, exists := policy.Assessments[name]

		if !exists {
			statuses[name] = "failed"

			h.logger.Warn("package removal assessment missing", "plugin", plugin, "package", name)

			continue
		}

		if !assessment.Installed {
			statuses[name] = "removed"

			continue
		}

		if _, safeToRemove := removable[name]; !safeToRemove {
			statuses[name] = "refused"

			continue
		}

		claimed, err := h.isClaimedByApprovedPlugin(name)
		if err != nil {
			statuses[name] = "failed"

			h.logger.Warn("failed to check current plugin package claims", "plugin", plugin, "package", name,
				"error", err)

			continue
		}

		if claimed {
			statuses[name] = "refused"

			continue
		}

		removalQueue = append(removalQueue, name)
	}

	for _, name := range orderDeletePackages(removalQueue, policy.Assessments) {
		packageCtx, cancel := context.WithTimeout(ctx, opkgTimeout)
		err := h.opkg.Remove(packageCtx, []string{name})

		cancel()

		if err == nil {
			statuses[name] = "removed"

			continue
		}

		var conflict *opkg.DependencyConflictError

		if errors.As(err, &conflict) {
			statuses[name] = "refused"

			h.logger.Warn("plugin package removal refused by opkg", "plugin", plugin, "package", name, "error", err)

			continue
		}

		statuses[name] = "failed"

		h.logger.Warn("plugin package removal failed", "plugin", plugin, "package", name, "error", err)
	}

	results := make([]deletePackageResult, 0, len(requested))

	for _, name := range requested {
		results = append(results, deletePackageResult{Name: name, Status: statuses[name]})
	}

	return results
}

func orderDeletePackages(packages []string, assessments map[string]opkg.RemovalAssessment) []string {
	selected := make(map[string]struct{}, len(packages))

	for _, name := range packages {
		selected[name] = struct{}{}
	}

	state := make(map[string]uint8, len(packages))
	ordered := make([]string, 0, len(packages))
	var visit func(string)
	visit = func(name string) {
		if state[name] != 0 {
			return
		}

		state[name] = 1

		for _, dependent := range assessments[name].Dependents {
			if _, exists := selected[dependent]; exists {
				visit(dependent)
			}
		}

		state[name] = 2
		ordered = append(ordered, name)
	}

	for _, name := range packages {
		visit(name)
	}

	return ordered
}

func (h *pluginsAPI) isClaimedByApprovedPlugin(packageName string) (bool, error) {
	for _, plugin := range h.store.Snapshot().Plugins {
		if plugin == nil || plugin.Approval != state.ApprovalApproved {
			continue
		}

		validated, err := manifest.Validate(plugin.Manifest)
		if err != nil {
			return false, err
		}

		for _, declared := range backendPackages(validated) {
			if declared == packageName {
				return true, nil
			}
		}
	}

	return false, nil
}
