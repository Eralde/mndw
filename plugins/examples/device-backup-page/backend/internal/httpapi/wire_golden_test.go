package httpapi

import (
	"bytes"
	"encoding/json"
	"flag"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/naming"
	"device-backup-page/internal/service"
	"device-backup-page/internal/store"
)

// The goldens are the answers the page's tests are built from, so the page and
// this backend cannot drift apart. Regenerate them with
// `go test ./internal/httpapi -run TestWireGoldens -update`.
var update = flag.Bool("update", false, "rewrite the wire goldens")

const goldenDir = "../../testdata/wire"

// previewCrons are the texts whose preview answers the page reads: the three
// quick choices, near misses of each, the day rules and every parser code.
var previewCrons = []string{
	"30 3 * * *",
	"0 4 * * *",
	"0 4 * * 1",
	"30 3 * * 1",
	"15 4 * * 1",
	"15 4 * * 0",
	"15 4 28 * *",
	"30 3 1 * *",
	"0 4 * * 1-5",
	"0 4 * * 1,3,5",
	"0 4 * * 0",
	"0 4 * * 7",
	"0 4 15 * *",
	"0 4 1 * *",
	"0 4 29 * *",
	"0 4 */2 * *",
	"0 4 2/2 * *",
	"0 4 1 * 1",
	"0 4 */2 * 1",
	"0 4 * 3-5 *",
	"0 4 * jan,jun *",
	"0 3,15 * * *",
	"30 */6 * * *",
	"15 * * * *",
	"0 */2 * * *",
	"0 8-20 * * *",
	"0 25 * * *",
	"* 3 * * *",
	"0,30 3 * * *",
	"0 4 * *",
	"0 4 * * * *",
	"@daily",
	"0 4 ? * *",
	"0 4 L * *",
	"0 4 * * 5#2",
	"TZ=Europe/Berlin 0 4 * * *",
	"0 4 * * mon-fri",
	"0 4 * * foo",
	"0 4 5-1 * *",
	"0 4 */40 * *",
	"0 4 x * *",
	"0 0 30 2 *",
	"0 4 * * 8",
}

func writeGolden(t *testing.T, name string, value any) {
	t.Helper()

	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}

	var pretty bytes.Buffer

	if err := json.Indent(&pretty, raw, "", "  "); err != nil {
		t.Fatal(err)
	}

	pretty.WriteByte('\n')

	path := filepath.Join(goldenDir, name+".golden.json")

	if *update {
		if err := os.MkdirAll(goldenDir, 0o755); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(path, pretty.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}

		return
	}

	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run with -update to create it)", err)
	}

	if !bytes.Equal(want, pretty.Bytes()) {
		t.Errorf("%s differs from the answer of the backend; run with -update and review the diff\n%s", name, pretty.Bytes())
	}
}

// answer is one recorded response: the HTTP status and the JSON body.
type answer struct {
	Status int            `json:"status"`
	Body   map[string]any `json:"body"`
}

func record(t *testing.T, recorder *httptest.ResponseRecorder) answer {
	t.Helper()

	return answer{Status: recorder.Code, Body: decoded(t, recorder)}
}

func TestWireGoldens(t *testing.T) {
	a := newAPI(t)

	initialStatus := record(t, a.call("GET", "/status", ""))

	writeGolden(t, "status-new", initialStatus)

	previews := map[string]any{}

	for _, text := range previewCrons {
		body, err := json.Marshal(map[string]any{"cron": text, "count": 3})
		if err != nil {
			t.Fatal(err)
		}

		previews[text] = record(t, a.call("POST", "/schedule/preview", string(body))).Body
	}

	writeGolden(t, "previews", previews)

	writeGolden(t, "disks", record(t, a.call("GET", "/disks", "")))

	failures := map[string]any{
		"settings-bad-cron":      record(t, a.call("POST", "/settings", settingsJSON(diskUUID, "mndw-backups", "0 25 * * *", 7))),
		"settings-bad-subfolder": record(t, a.call("POST", "/settings", settingsJSON(diskUUID, "../x", "30 3 * * *", 7))),
		"settings-bad-keep":      record(t, a.call("POST", "/settings", settingsJSON(diskUUID, "mndw-backups", "30 3 * * *", 31))),
		"settings-disk-missing":  record(t, a.call("POST", "/settings", settingsJSON("7080000", "mndw-backups", "30 3 * * *", 7))),
		"settings-no-disk":       record(t, a.call("POST", "/settings", `{"enabled":true,"cron":"30 3 * * *","keepLocal":7,"disk":"","subfolder":"mndw-backups"}`)),
		"run-no-disk":            record(t, a.call("POST", "/run", "")),
		"copies-no-disk":         record(t, a.call("GET", "/copies", "")),
	}

	saved := a.call("POST", "/settings", settingsJSON(diskUUID, "mndw-backups", "30 3 * * *", 7))

	writeGolden(t, "settings-saved", record(t, saved))

	cloudSettings := `{"enabled":false,"kind":"webdav","folder":"mndw-backups","keepCloud":7,"noDelete":true,"webdav":{"url":"https://cloud.example.test/dav/","user":"router","password":"cloud-test-password"}}`

	a.remote.uploadErr = &cloud.Error{Code: cloud.CodeAuth, RemoteStatus: 401, Step: "put"}

	writeGolden(t, "cloud-check-failed", record(t, a.call("POST", "/cloud/settings", cloudSettings)))

	afterFailedCheck := record(t, a.call("GET", "/status", ""))

	if !reflect.DeepEqual(initialStatus.Body["cloud"], afterFailedCheck.Body["cloud"]) {
		t.Fatalf("failed cloud check changed saved settings: before=%#v after=%#v", initialStatus.Body["cloud"], afterFailedCheck.Body["cloud"])
	}

	a.remote.uploadErr = nil
	a.remote.deleteErr = &cloud.Error{Code: cloud.CodeForbidden}

	writeGolden(t, "cloud-saved", record(t, a.call("POST", "/cloud/settings", cloudSettings)))

	a.remote.deleteErr = nil

	name := "KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z"
	unconfirmed := naming.Unconfirmed("KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-11T20-23-06.813Z")

	seedCopy(t, a, name, "0123456789")
	seedCopy(t, a, unconfirmed, "012345")

	copies, _ := a.store.Index()

	for index := range copies {
		copies[index].DurationMs = 13_000
	}

	copies[1].Time = time.Date(2026, time.December, 11, 20, 23, 6, 0, time.UTC)

	if err := a.store.SaveIndex(copies); err != nil {
		t.Fatal(err)
	}

	sentAt := time.Date(2026, time.December, 13, 12, 10, 0, 0, time.UTC)

	if err := a.store.UpdateCloudState(func(state *store.CloudState) {
		state.Sent = []store.CloudSent{{Name: name, At: sentAt}}
	}); err != nil {
		t.Fatal(err)
	}

	settings := a.store.Cloud()
	settings.Enabled = true

	if err := a.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}

	writeGolden(t, "copies", record(t, a.call("GET", "/copies", "")))
	writeGolden(t, "status-cloud-sent", record(t, a.call("GET", "/status", "")))

	if err := a.store.UpdateCloudState(func(state *store.CloudState) {
		state.Last = &store.CloudLast{
			Name: name, Code: cloud.CodeServer, RemoteStatus: 502, Step: "put", Host: "cloud.example.test",
			At: time.Date(2026, time.December, 13, 12, 15, 0, 0, time.UTC),
		}
	}); err != nil {
		t.Fatal(err)
	}

	writeGolden(t, "status-cloud-failed", record(t, a.call("GET", "/status", "")))

	baseStatus := record(t, a.call("GET", "/status", ""))
	copyStatus := func(snapshot service.CloudSnapshot) answer {
		body := make(map[string]any, len(baseStatus.Body))

		for key, value := range baseStatus.Body {
			body[key] = value
		}

		body["cloud"] = cloudOf(snapshot)

		return answer{Status: baseStatus.Status, Body: body}
	}

	writeGolden(t, "status-cloud-uploading", copyStatus(service.CloudSnapshot{
		Settings: settings,
		Upload: cloud.Status{
			Name: name, BytesSent: 4096, Size: 8192,
		},
	}))

	writeGolden(t, "status-cloud-retry", copyStatus(service.CloudSnapshot{
		Settings: settings,
		State: store.CloudState{Last: &store.CloudLast{
			Name: name, OK: false, Code: cloud.CodeDiskAway, Step: "open", Host: "cloud.example.test",
			At: time.Date(2026, time.December, 13, 12, 15, 0, 0, time.UTC),
		}},
		Upload: cloud.Status{RetryAt: time.Date(2026, time.December, 13, 12, 20, 0, 0, time.UTC)},
	}))

	if err := a.store.SaveCloud(store.Cloud{
		Enabled: true, Kind: "s3", Folder: "mndw-backups", KeepCloud: 7,
		S3: &store.CloudS3{
			Endpoint: "https://s3.example.test", Region: "us-east-1", Bucket: "router-backups",
			AccessKey: "visible-key", SecretKey: "never-in-wire",
		},
	}); err != nil {
		t.Fatal(err)
	}

	writeGolden(t, "status-cloud-s3", record(t, a.call("GET", "/status", "")))

	if err := a.store.SaveCloud(store.Cloud{Kind: "webdav", Folder: store.DefaultSubfolder, KeepCloud: store.DefaultKeepCloud}); err != nil {
		t.Fatal(err)
	}

	writeRun := func(run store.Run, missed *time.Time) {
		t.Helper()

		if err := a.store.SaveState(store.State{Last: &run, Missed: missed}); err != nil {
			t.Fatal(err)
		}
	}

	finished := time.Date(2026, time.December, 13, 3, 30, 14, 0, time.UTC)
	started := finished.Add(-14 * time.Second)

	writeRun(store.Run{
		Trigger: "scheduled", StartedAt: started, FinishedAt: finished, OK: true, DurationMs: 14_000,
		Size: 33_902_592, Name: name,
	}, nil)

	writeGolden(t, "status-ok", record(t, a.call("GET", "/status", "")))

	missed := time.Date(2026, time.December, 12, 3, 30, 0, 0, time.UTC)

	writeRun(store.Run{
		Trigger: "scheduled", Attempt: 3, StartedAt: started, FinishedAt: finished, OK: false, Code: "copy-failed",
		Message: "no space left on device", DurationMs: 2_000,
	}, &missed)

	writeGolden(t, "status-failed", record(t, a.call("GET", "/status", "")))

	failures["delete-not-found"] = record(t, a.call("POST", "/copies/delete", `{"name":"nothing"}`))
	failures["cloud-settings-bad-url"] = record(t, a.call("POST", "/cloud/settings", `{"enabled":true,"kind":"webdav","folder":"mndw-backups","keepCloud":7,"webdav":{"url":"http://bad.example.test/","user":"router","password":"x"}}`))
	failures["cloud-upload-off"] = record(t, a.call("POST", "/cloud/upload", `{}`))

	writeGolden(t, "errors", failures)
}

func settingsJSON(disk, subfolder, cron string, keep int) string {
	body, _ := json.Marshal(map[string]any{
		"enabled": true, "cron": cron, "keepLocal": keep, "disk": disk, "subfolder": subfolder,
	})

	return string(body)
}
