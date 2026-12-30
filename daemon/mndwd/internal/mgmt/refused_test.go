package mgmt

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"mndwd/internal/manifest"
	"mndwd/internal/opkg"
	"mndwd/internal/state"
)

type listWithRefused struct {
	Plugins []ListEntry    `json:"plugins"`
	Refused []RefusedEntry `json:"refused"`
}

func getListWithRefused(t *testing.T, srv *httptest.Server) (listWithRefused, map[string]json.RawMessage) {
	t.Helper()

	response, err := http.Get(srv.URL + "/api/mgmt/list")
	if err != nil {
		t.Fatalf("GET list: %v", err)
	}

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET list status = %d, want %d", response.StatusCode, http.StatusOK)
	}

	var raw map[string]json.RawMessage

	if err := json.NewDecoder(response.Body).Decode(&raw); err != nil {
		t.Fatal(err)
	}

	var list listWithRefused

	for key, target := range map[string]any{"plugins": &list.Plugins, "refused": &list.Refused} {
		if value, exists := raw[key]; exists {
			if err := json.Unmarshal(value, target); err != nil {
				t.Fatalf("decode %s: %v", key, err)
			}
		}
	}

	return list, raw
}

// refuseStoredManifest makes the stored manifest one this mndwd refuses (an unknown key), as a stricter rule in a
// later release would, and sets the record fields the list must show instead of the manifest's.
func refuseStoredManifest(t *testing.T, store *state.Store, name, version, label string) {
	t.Helper()

	err := store.Mutate(func(st *state.State) error {
		record := st.Plugins[name]
		record.Manifest = json.RawMessage(strings.TrimSuffix(strings.TrimSpace(string(record.Manifest)), "}") + `,"futureField":true}`)
		record.Version = version
		record.Label = label

		return nil
	})
	if err != nil {
		t.Fatalf("refuse stored manifest of %s: %v", name, err)
	}
}

func TestListShowsRefusedPluginFromItsRecordAndKeepsTheRest(t *testing.T) {
	manager := &recordingDeleteManager{Manager: opkg.NewStub(discardLogger())}
	srv, store, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"curl"})
	uploadAndApprovePackagePlugin(t, srv, "other", []string{"jq"})

	if list, raw := getListWithRefused(t, srv); len(list.Refused) != 0 || raw["refused"] != nil {
		t.Fatalf("a list without a refused plugin carries refused = %s", raw["refused"])
	}

	refuseStoredManifest(t, store, "other", "7.7.7", "Record label")

	list, _ := getListWithRefused(t, srv)

	if _, listed := findEntry(list.Plugins, "other"); listed {
		t.Fatal("a refused plugin has a list entry")
	}

	if _, listed := findEntry(list.Plugins, "svc"); !listed {
		t.Fatal("a refused plugin removed another plugin from the list")
	}

	if len(list.Refused) != 1 {
		t.Fatalf("refused = %+v, want one entry", list.Refused)
	}

	got := list.Refused[0]

	if got.Name != "other" || got.Version != "7.7.7" || got.Label != "Record label" ||
		got.Approval != state.ApprovalApproved || got.Reason.Code != refusedReasonInvalid ||
		!strings.Contains(got.Reason.Detail, "futureField") || got.InstalledAt == "" {
		t.Fatalf("refused entry = %+v, want the record's name, version and label and an invalid reason that names the key", got)
	}
}

func TestRefusedReasonSaysWhenTheManifestVersionIsUnknown(t *testing.T) {
	manager := &recordingDeleteManager{Manager: opkg.NewStub(discardLogger())}
	srv, store, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"curl"})

	err := store.Mutate(func(st *state.State) error {
		var fields map[string]json.RawMessage

		if err := json.Unmarshal(st.Plugins["svc"].Manifest, &fields); err != nil {
			return err
		}

		fields["manifestVersion"] = json.RawMessage("2")

		changed, err := json.Marshal(fields)
		if err != nil {
			return err
		}

		st.Plugins["svc"].Manifest = changed

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	list, _ := getListWithRefused(t, srv)

	if len(list.Refused) != 1 || list.Refused[0].Reason.Code != refusedReasonUnsupportedVersion {
		t.Fatalf("refused = %+v, want one entry with the unsupported-version reason", list.Refused)
	}
}

// What the person is told depends on why the manifest is refused: only a manifest of a higher version is "from another
// mndw"; a damaged record is not, and no sentence of the JSON decoder (it names Go types) reaches the page.
func TestRefusedReasonFollowsTheCauseOfTheRefusal(t *testing.T) {
	for _, tc := range []struct {
		name         string
		manifest     string
		wantCode     refusedReason
		wantDetail   string
		avoidInError string
	}{
		{name: "higher version", manifest: `{"manifestVersion":2}`, wantCode: refusedReasonUnsupportedVersion, wantDetail: "manifest version 2"},
		{name: "no version", manifest: `{"name":"x"}`, wantCode: refusedReasonInvalid, wantDetail: "manifestVersion is missing"},
		{name: "version zero", manifest: `{"manifestVersion":0}`, wantCode: refusedReasonInvalid, wantDetail: "manifestVersion is missing"},
		{name: "not an object", manifest: `["manifestVersion"]`, wantCode: refusedReasonInvalid, wantDetail: "not a JSON object", avoidInError: "Go value"},
		{name: "unknown key", manifest: `{"manifestVersion":1,"futureField":true}`, wantCode: refusedReasonInvalid, wantDetail: "futureField"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := manifest.Validate([]byte(tc.manifest))

			if err == nil {
				t.Fatalf("manifest %s is accepted", tc.manifest)
			}

			got := refusedReasonFrom(err)

			if got.Code != tc.wantCode || !strings.Contains(got.Detail, tc.wantDetail) {
				t.Fatalf("reason = %+v, want code %s and a detail with %q", got, tc.wantCode, tc.wantDetail)
			}

			if tc.avoidInError != "" && strings.Contains(got.Detail, tc.avoidInError) {
				t.Fatalf("detail %q names Go internals", got.Detail)
			}
		})
	}
}

func TestRefusedReasonDetailIsBounded(t *testing.T) {
	long := strings.Repeat("é", maxRefusedDetailRunes*3)

	got := refusedReasonFrom(&manifestErrorForTest{text: long}).Detail

	if runes := []rune(got); len(runes) != maxRefusedDetailRunes || runes[len(runes)-1] != '…' {
		t.Fatalf("detail has %d runes and ends with %q, want %d runes ending with an ellipsis", len(runes), runes[len(runes)-1], maxRefusedDetailRunes)
	}
}

type manifestErrorForTest struct{ text string }

func (e *manifestErrorForTest) Error() string { return e.text }

func TestRefusedPluginDoesNotStopThePackageQuestionOfOthers(t *testing.T) {
	manager := &recordingDeleteManager{Manager: opkg.NewStub(discardLogger())}
	srv, store, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"curl", "jq", "ttyd"})
	uploadAndApprovePackagePlugin(t, srv, "other", []string{"curl"})
	refuseStoredManifest(t, store, "other", "1.0.0", "Other")

	// The question is answered, and the package a refused plugin declares stays: it may run again after an upgrade.
	if got := getDeletePackages(t, srv, "svc"); !reflect.DeepEqual(got, []string{"jq", "ttyd"}) {
		t.Fatalf("delete package candidates = %v, want [jq ttyd]", got)
	}

	answer := deletePluginWithBody(t, srv, map[string]any{
		"name": "svc", "deletePackages": true, "packages": []string{"curl", "jq"},
	})

	if !reflect.DeepEqual(manager.removeCalls, []string{"jq"}) {
		t.Fatalf("Remove calls = %v, want [jq]; curl is declared by the refused plugin", manager.removeCalls)
	}

	encoded, err := json.Marshal(answer["packages"])
	if err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(encoded), `"name":"curl","status":"refused"`) {
		t.Fatalf("package results = %s, want curl refused", encoded)
	}
}

func TestRefusedPluginCanBeDeletedAndItsPackagesAreLeftAlone(t *testing.T) {
	manager := &recordingDeleteManager{Manager: opkg.NewStub(discardLogger())}
	srv, store, _ := newDeletePackageHarness(t, manager)

	uploadAndApprovePackagePlugin(t, srv, "svc", []string{"jq"})
	refuseStoredManifest(t, store, "svc", "1.0.0", "Service")

	if got := getDeletePackages(t, srv, "svc"); len(got) != 0 {
		t.Fatalf("delete package candidates of a refused plugin = %v, want none", got)
	}

	answer := deletePluginWithBody(t, srv, map[string]any{
		"name": "svc", "deletePackages": true, "packages": []string{"jq"},
	})

	if _, exists := store.Get("svc"); exists {
		t.Fatal("refused plugin record remains after delete")
	}

	if len(manager.removeCalls) != 0 {
		t.Fatalf("Remove calls = %v, want none: a refused manifest names nothing to remove", manager.removeCalls)
	}

	if packages, _ := answer["packages"].([]any); len(packages) != 0 {
		t.Fatalf("package results = %v, want none", packages)
	}
}

// The last look before a package goes counts the refused plugin too, as the first look does: the plugin may have
// been approved after the question was asked.
func TestPackageClaimCheckCountsRefusedApprovedPlugins(t *testing.T) {
	_, store, handler, _ := newLifecycleHarness(t, &lifecycleTestRuntime{}, nil)

	seedGoldenPlugin(t, store, "refused-approved", state.ApprovalApproved, false, `{"backend":{"packages":["curl"]},"futureField":1}`, time.Time{})
	seedGoldenPlugin(t, store, "refused-pending", state.ApprovalPending, false, `{"backend":{"packages":["jq"]},"futureField":1}`, time.Time{})

	if !handler.plugins.isClaimedByApprovedPlugin("curl") {
		t.Fatal("a package of an approved plugin with a refused manifest is not claimed")
	}

	if handler.plugins.isClaimedByApprovedPlugin("jq") {
		t.Fatal("a package of a plugin that was never approved is claimed")
	}
}

func TestDeclaredPackagesOfReadsARefusedManifestOnlyToProtect(t *testing.T) {
	for _, tc := range []struct {
		name     string
		manifest string
		want     []string
	}{
		{name: "accepted manifest", manifest: backendManifest, want: []string{"curl"}},
		{name: "refused manifest keeps its names", manifest: `{"backend":{"packages":["curl","jq"]},"futureField":1}`, want: []string{"curl", "jq"}},
		{name: "names that are not text are dropped", manifest: `{"backend":{"packages":["curl",7,null,""]}}`, want: []string{"curl"}},
		{name: "not JSON", manifest: `{"backend":`, want: nil},
		{name: "no backend", manifest: `{"manifestVersion":9}`, want: []string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := declaredPackagesOf(&state.Plugin{Manifest: json.RawMessage(tc.manifest)})

			if len(got) != len(tc.want) || (len(got) > 0 && !reflect.DeepEqual(got, tc.want)) {
				t.Fatalf("declaredPackagesOf(%s) = %v, want %v", tc.manifest, got, tc.want)
			}
		})
	}
}

// The removal script comes from the daemon's record of a manifest it accepts. A refused manifest is not that: the
// plugin is deleted, its data goes, and the script it declares never runs.
func TestRefusedPluginsRemovalScriptNeverRuns(t *testing.T) {
	h := newScriptHarness(t)

	refuseStoredManifest(t, h.store, "svc", "1.0.0", "Service")

	answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

	if _, exists := h.store.Get("svc"); exists {
		t.Fatal("refused plugin record remains after delete")
	}

	if len(h.runtime.removeCalls) != 0 {
		t.Fatalf("script runs = %d, want none for a refused manifest", len(h.runtime.removeCalls))
	}

	if _, has := answer["removeScript"]; has {
		t.Fatalf("answer = %v, want no removeScript", answer)
	}

	if fileExists(filepath.Join(h.runtime.dataRoot, "svc", "data.json")) {
		t.Fatal("the data of the deleted plugin remains")
	}
}
