package mgmt

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"mndwd/internal/opkg"
	"mndwd/internal/state"
)

type recordingDeleteManager struct {
	opkg.Manager
	pluginDir          string
	removeError        func(string) error
	removeCalls        []string
	filesGone          []bool
	assessmentOverride map[string]opkg.RemovalAssessment
}

func closeTestBody(t *testing.T, body interface{ Close() error }) {
	t.Helper()

	if err := body.Close(); err != nil {
		t.Errorf("close response body: %v", err)
	}
}

func (m *recordingDeleteManager) AssessRemoval(
	ctx context.Context,
	packages []string,
) ([]opkg.RemovalAssessment, error) {
	if m.assessmentOverride == nil {
		return m.Manager.AssessRemoval(ctx, packages)
	}

	assessments := make([]opkg.RemovalAssessment, 0, len(packages))

	for _, name := range packages {
		assessment, exists := m.assessmentOverride[name]

		if !exists {
			assessment.Name = name
		}

		assessments = append(assessments, assessment)
	}

	return assessments, nil
}

func (m *recordingDeleteManager) Remove(ctx context.Context, packages []string) error {
	for _, name := range packages {
		m.removeCalls = append(m.removeCalls, name)
		_, err := os.Stat(m.pluginDir)
		m.filesGone = append(m.filesGone, errors.Is(err, os.ErrNotExist))

		if m.removeError != nil {
			if err := m.removeError(name); err != nil {
				return err
			}
		}
	}

	return m.Manager.Remove(ctx, packages)
}

func uploadAndApprovePackagePlugin(t *testing.T, srv *httptest.Server, name string, packages []string) {
	t.Helper()

	manifestJSON := strings.Replace(backendManifest, `"name": "svc"`, `"name": "`+name+`"`, 1)
	manifestJSON = strings.Replace(manifestJSON, `"packages": ["curl"]`, `"packages": ["`+strings.Join(packages, `", "`)+`"]`, 1)
	response := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  manifestJSON,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want %d", response.StatusCode, http.StatusAccepted)
	}

	approved := postName(t, srv, "/api/mgmt/approve", name)

	closeTestBody(t, approved.Body)

	if approved.StatusCode != http.StatusOK {
		t.Fatalf("approve status = %d, want %d", approved.StatusCode, http.StatusOK)
	}
}

func getDeletePackages(t *testing.T, srv *httptest.Server, name string) []string {
	t.Helper()

	response, err := http.Get(srv.URL + "/api/mgmt/delete-packages/" + name)
	if err != nil {
		t.Fatalf("GET delete packages: %v", err)
	}

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET delete packages status = %d, want %d", response.StatusCode, http.StatusOK)
	}

	var body struct {
		Packages []string `json:"packages"`
	}

	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}

	return body.Packages
}

func deletePluginWithBody(t *testing.T, srv *httptest.Server, body map[string]any) map[string]any {
	t.Helper()

	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}

	response, err := http.Post(srv.URL+"/api/mgmt/delete", "application/json", bytes.NewReader(encoded))
	if err != nil {
		t.Fatalf("POST delete: %v", err)
	}

	return decodeDeleteAnswer(t, response, http.StatusOK)
}

func newDeletePackageHarness(t *testing.T, manager *recordingDeleteManager) (*httptest.Server, *state.Store, Config) {
	t.Helper()

	srv, store, _, cfg := newLifecycleHarnessWith(t, &lifecycleTestRuntime{}, nil, func(cfg *Config) {
		cfg.OpkgManager = manager
	})
	manager.pluginDir = filepath.Join(cfg.UserPluginsDir, "svc")

	return srv, store, cfg
}

func TestDeletePackageCandidatesExcludeOtherApprovedPluginClaims(t *testing.T) {
	manager := &recordingDeleteManager{Manager: opkg.NewStub(discardLogger())}
	srv, _, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"curl", "jq"})
	uploadAndApprovePackagePlugin(t, srv, "other", []string{"curl"})

	if got := getDeletePackages(t, srv, "svc"); !reflect.DeepEqual(got, []string{"jq"}) {
		t.Fatalf("delete package candidates = %v, want [jq]", got)
	}
}

func TestDeleteRemovesPackagesAfterPluginFilesAndReportsRefusedPackage(t *testing.T) {
	manager := &recordingDeleteManager{
		Manager: opkg.NewStub(discardLogger()),
		removeError: func(name string) error {
			if name == "curl" {
				return &opkg.DependencyConflictError{Package: name, DependedBy: []string{"new-dependent"}}
			}

			return nil
		},
	}
	srv, store, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"curl", "jq"})

	candidates := getDeletePackages(t, srv, "svc")
	answer := deletePluginWithBody(t, srv, map[string]any{
		"name": "svc", "deletePackages": true, "packages": append(candidates, "ttyd"),
	})

	if _, exists := store.Get("svc"); exists {
		t.Fatal("plugin record remains after delete")
	}

	if !reflect.DeepEqual(manager.removeCalls, []string{"curl", "jq"}) {
		t.Fatalf("Remove calls = %v, want [curl jq]", manager.removeCalls)
	}

	if !reflect.DeepEqual(manager.filesGone, []bool{true, true}) {
		t.Fatalf("plugin files existed during Remove calls: %v", manager.filesGone)
	}

	var packages []struct {
		Name   string `json:"name"`
		Status string `json:"status"`
	}
	encoded, err := json.Marshal(answer["packages"])
	if err != nil {
		t.Fatal(err)
	}

	if err := json.Unmarshal(encoded, &packages); err != nil {
		t.Fatal(err)
	}

	if len(packages) != 2 || packages[0].Name != "curl" || packages[0].Status != "refused" ||
		packages[1].Name != "jq" || packages[1].Status != "removed" {
		t.Fatalf("package results = %#v, want curl refused and jq removed", packages)
	}
}

func TestDeleteRemovesPluginPackagesDependentsFirst(t *testing.T) {
	manager := &recordingDeleteManager{
		Manager: opkg.NewStub(discardLogger()),
		assessmentOverride: map[string]opkg.RemovalAssessment{
			"curl":    {Name: "curl", Installed: true},
			"libcurl": {Name: "libcurl", Installed: true, Required: true, Dependents: []string{"curl"}},
		},
	}
	srv, _, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"libcurl", "curl"})

	candidates := getDeletePackages(t, srv, "svc")

	if !reflect.DeepEqual(candidates, []string{"libcurl", "curl"}) {
		t.Fatalf("delete package candidates = %v, want [libcurl curl]", candidates)
	}

	answer := deletePluginWithBody(t, srv, map[string]any{
		"name": "svc", "deletePackages": true, "packages": candidates,
	})

	if !reflect.DeepEqual(manager.removeCalls, []string{"curl", "libcurl"}) {
		t.Fatalf("Remove calls = %v, want dependents first [curl libcurl]", manager.removeCalls)
	}

	var packages []struct {
		Name   string `json:"name"`
		Status string `json:"status"`
	}
	encoded, err := json.Marshal(answer["packages"])
	if err != nil {
		t.Fatal(err)
	}

	if err := json.Unmarshal(encoded, &packages); err != nil {
		t.Fatal(err)
	}

	if len(packages) != 2 || packages[0].Name != "libcurl" || packages[0].Status != "removed" ||
		packages[1].Name != "curl" || packages[1].Status != "removed" {
		t.Fatalf("package results = %#v, want declaration order with both removed", packages)
	}
}

func TestGetDeletePackagesReturnsNotFoundForUnknownAndEmptyForBuiltinOrUnapproved(t *testing.T) {
	manager := &recordingDeleteManager{Manager: opkg.NewStub(discardLogger())}
	srv, _, cfg := newDeletePackageHarness(t, manager)

	response, err := http.Get(srv.URL + "/api/mgmt/delete-packages/unknown")
	if err != nil {
		t.Fatal(err)
	}

	closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown delete package status = %d, want 404", response.StatusCode)
	}

	writeBuiltinFixture(t, cfg, "builtin")

	builtinDisabled := postName(t, srv, "/api/mgmt/disable", "builtin")

	closeTestBody(t, builtinDisabled.Body)

	if builtinDisabled.StatusCode != http.StatusOK {
		t.Fatalf("builtin disable status = %d, want 200", builtinDisabled.StatusCode)
	}

	if got := getDeletePackages(t, srv, "builtin"); len(got) != 0 {
		t.Fatalf("builtin delete package candidates = %v, want empty", got)
	}

	pending := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	if pending.StatusCode != http.StatusAccepted {
		closeTestBody(t, pending.Body)
		t.Fatalf("unapproved plugin upload status = %d, want 202", pending.StatusCode)
	}

	closeTestBody(t, pending.Body)

	if got := getDeletePackages(t, srv, "svc"); len(got) != 0 {
		t.Fatalf("unapproved delete package candidates = %v, want empty", got)
	}
}

func TestDeletePackageBusyFailureDoesNotUndoPluginDelete(t *testing.T) {
	manager := &recordingDeleteManager{
		Manager:     opkg.NewStub(discardLogger()),
		removeError: func(string) error { return opkg.ErrBusy },
	}
	srv, store, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"curl", "jq"})

	answer := deletePluginWithBody(t, srv, map[string]any{
		"name": "svc", "deletePackages": true, "packages": []string{"curl", "jq"},
	})

	if _, exists := store.Get("svc"); exists {
		t.Fatal("plugin record remains after opkg busy failure")
	}

	if !reflect.DeepEqual(manager.removeCalls, []string{"curl", "jq"}) {
		t.Fatalf("Remove calls = %v, want both packages", manager.removeCalls)
	}

	var packages []struct {
		Name   string `json:"name"`
		Status string `json:"status"`
	}
	encoded, err := json.Marshal(answer["packages"])
	if err != nil {
		t.Fatal(err)
	}

	if err := json.Unmarshal(encoded, &packages); err != nil {
		t.Fatal(err)
	}

	if len(packages) != 2 || packages[0].Status != "failed" || packages[1].Status != "failed" {
		t.Fatalf("package results = %#v, want two failed results", packages)
	}
}

func TestDeleteWithoutDeletePackagesFlagKeepsLegacyBehavior(t *testing.T) {
	manager := &recordingDeleteManager{Manager: opkg.NewStub(discardLogger())}
	srv, store, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"curl"})

	answer := deletePluginWithBody(t, srv, map[string]any{"name": "svc"})

	if _, exists := store.Get("svc"); exists {
		t.Fatal("plugin record remains after delete")
	}

	if len(manager.removeCalls) != 0 {
		t.Fatalf("Remove calls = %v, want none when deletePackages is omitted", manager.removeCalls)
	}

	if got := answer["packages"].([]any); len(got) != 0 {
		t.Fatalf("package results = %v, want empty", got)
	}
}
