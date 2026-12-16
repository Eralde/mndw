package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/cloud"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/folder"
	"device-backup-page/internal/naming"
	"device-backup-page/internal/router"
	"device-backup-page/internal/service"
	"device-backup-page/internal/store"
)

const diskUUID = "d4d01d6d-bba0-45dd-adcd-16c9ea80c1d0"

type fakeRouter struct{ release chan struct{} }

func (fakeRouter) BackupStatus(context.Context) (router.BackupStatus, error) {
	return router.BackupStatus{PasswordSet: true}, nil
}

func (fakeRouter) Identity(context.Context) (router.Identity, error) {
	return router.Identity{HWID: "KN-3811", Sandbox: "nightly", Release: "6.0", Mode: "router"}, nil
}

func (fakeRouter) Clock(context.Context) (router.Clock, error) { return router.Clock{}, nil }

func (f fakeRouter) Copy(_ context.Context, _, _, _ string) error {
	<-f.release

	return &router.CopyError{Code: "1", Message: "stop here"}
}

type fakeDisks struct{ mount string }

func (f fakeDisks) Resolve(_ context.Context, uuid string) (disk.Disk, error) {
	if uuid != diskUUID {
		return disk.Disk{}, disk.ErrNotFound
	}

	return disk.Disk{UUID: uuid, Mount: f.mount, Dev: devOf(f.mount), FreeBytes: 1 << 40, Usable: true}, nil
}

func (f fakeDisks) List(context.Context) ([]disk.Disk, error) {
	return []disk.Disk{{UUID: diskUUID, Mount: f.mount, Dev: devOf(f.mount), FSType: "ext4", Usable: true, Entware: true, TotalBytes: 9, FreeBytes: 4}}, nil
}

type fakeCloudRemote struct {
	uploadErr error
	deleteErr error
}

func (f *fakeCloudRemote) Upload(_ context.Context, _ string, _ io.ReadSeeker, _ int64, _ func(int64)) error {
	return f.uploadErr
}

func (*fakeCloudRemote) Stat(context.Context, string) (cloud.Entry, error) {
	return cloud.Entry{}, cloud.ErrNotFound
}

func (*fakeCloudRemote) List(context.Context) ([]cloud.Entry, error) { return []cloud.Entry{}, nil }

func (f *fakeCloudRemote) Delete(context.Context, string) error { return f.deleteErr }

type api struct {
	handler http.Handler
	store   *store.Store
	dir     string
	release chan struct{}
	once    sync.Once
	remote  *fakeCloudRemote
}

// unblock lets a run that waits in the fake router go on.
func (a *api) unblock() {
	a.once.Do(func() { close(a.release) })
}

func newAPI(t *testing.T) *api {
	t.Helper()

	storage, err := store.Open(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	mount := t.TempDir()
	a := &api{store: storage, dir: filepath.Join(mount, "mndw-backups"), release: make(chan struct{})}

	if err := os.MkdirAll(a.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, stop := context.WithCancel(context.Background())
	remote := &fakeCloudRemote{}
	svc := service.New(ctx, service.Options{
		Router: fakeRouter{release: a.release}, Disks: fakeDisks{mount: mount}, Store: storage,
		Now:            func() time.Time { return time.Date(2026, time.December, 13, 12, 0, 0, 0, time.UTC) },
		NewCloudRemote: func(store.Cloud) (cloud.Remote, error) { return remote, nil },
		Backup:         backup.Options{MinCopyBytes: 1},
	})

	a.handler = New(svc, "device-backup-page", 1)
	a.remote = remote

	// A run still going would write into the temp dir while it is removed.
	t.Cleanup(func() {
		a.unblock()
		stop()
		svc.Wait()
	})

	return a
}

func (a *api) call(method, target, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, target, strings.NewReader(body))
	recorder := httptest.NewRecorder()

	a.handler.ServeHTTP(recorder, request)

	return recorder
}

func decoded(t *testing.T, recorder *httptest.ResponseRecorder) map[string]any {
	t.Helper()

	var body map[string]any

	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("%v in %q", err, recorder.Body.String())
	}

	return body
}

func errorCode(t *testing.T, recorder *httptest.ResponseRecorder) string {
	t.Helper()

	body := decoded(t, recorder)
	detail, _ := body["error"].(map[string]any)
	code, _ := detail["code"].(string)

	if body["ok"] != false {
		t.Fatalf("got %v", body)
	}

	return code
}

func TestRoutesAnswerOnlyTheirOwnMethod(t *testing.T) {
	a := newAPI(t)

	tests := []struct {
		method, target string
		status         int
	}{
		{"GET", "/_mndw/ready", 200},
		{"GET", "/status", 200},
		{"POST", "/status", 405},
		{"GET", "/run", 405},
		{"GET", "/settings", 405},
		{"GET", "/cloud/settings", 405},
		{"GET", "/cloud/upload", 405},
		{"GET", "/cloud/forget", 405},
		{"GET", "/nope", 404},
		{"GET", "/copies/some-name", 404},
	}

	for _, test := range tests {
		if got := a.call(test.method, test.target, "").Code; got != test.status {
			t.Errorf("%s %s: got %d, want %d", test.method, test.target, got, test.status)
		}
	}

	ready := decoded(t, a.call("GET", "/_mndw/ready", ""))

	if ready["pluginId"] != "device-backup-page" || ready["protocolVersion"] != float64(1) {
		t.Fatalf("got %v", ready)
	}
}

func TestCloudRoutesAndStatusNeverReturnEitherSecret(t *testing.T) {
	a := newAPI(t)
	webDAV := `{"enabled":true,"kind":"webdav","folder":"mndw-backups","keepCloud":7,"noDelete":false,"webdav":{"url":"https://cloud.example.test/dav/","user":"router","password":"webdav-secret"},"force":true}`

	webDAVSaved := a.call("POST", "/cloud/settings", webDAV)

	if webDAVSaved.Code != http.StatusOK {
		t.Fatalf("save WebDAV: %d %s", webDAVSaved.Code, webDAVSaved.Body)
	}

	a.remote.uploadErr = &cloud.Error{Code: cloud.CodeAuth, RemoteStatus: 401, Step: "put"}
	webDAVFailed := a.call("POST", "/cloud/settings", strings.Replace(webDAV, `,"force":true`, "", 1))
	a.remote.uploadErr = nil

	answers := []*httptest.ResponseRecorder{
		webDAVSaved,
		webDAVFailed,
		a.call("GET", "/status", ""),
		a.call("POST", "/cloud/upload", `{}`),
		a.call("POST", "/cloud/forget", `{}`),
		a.call("GET", "/status", ""),
	}

	for _, answer := range answers {
		if strings.Contains(answer.Body.String(), "webdav-secret") {
			t.Errorf("WebDAV secret in response: %s", answer.Body)
		}
	}

	s3 := `{"enabled":true,"kind":"s3","folder":"mndw-backups","keepCloud":7,"noDelete":false,"s3":{"endpoint":"s3.example.test","region":"us-east-1","bucket":"router-backups","accessKey":"visible-access-key","secretKey":"s3-secret"},"force":true}`
	s3Saved := a.call("POST", "/cloud/settings", s3)

	if s3Saved.Code != http.StatusOK {
		t.Fatalf("save S3: %d %s", s3Saved.Code, s3Saved.Body)
	}

	answers = []*httptest.ResponseRecorder{
		s3Saved, a.call("POST", "/cloud/upload", `{}`), a.call("GET", "/status", ""),
		a.call("POST", "/cloud/forget", `{}`), a.call("GET", "/status", ""),
	}

	for _, answer := range answers {
		if strings.Contains(answer.Body.String(), "s3-secret") {
			t.Errorf("S3 secret in response: %s", answer.Body)
		}
	}

	if !strings.Contains(s3Saved.Body.String(), "visible-access-key") {
		t.Fatalf("access key should be shown: %s", s3Saved.Body)
	}
}

func TestACloudCheckAnswersTheProbeAndSavesNothing(t *testing.T) {
	a := newAPI(t)
	form := `{"enabled":true,"kind":"webdav","folder":"mndw-backups","keepCloud":7,"noDelete":false,"webdav":{"url":"https://cloud.example.test/dav/","user":"router","password":"check-secret"},"check":true}`

	passed := a.call("POST", "/cloud/settings", form)

	if passed.Code != http.StatusOK || strings.Contains(passed.Body.String(), "settings") {
		t.Fatalf("a passed check: %d %s", passed.Code, passed.Body)
	}

	a.remote.uploadErr = &cloud.Error{Code: cloud.CodeAuth, RemoteStatus: 401, Step: "put"}

	if failed := a.call("POST", "/cloud/settings", form); failed.Code != http.StatusUnprocessableEntity {
		t.Fatalf("a failed check: %d %s", failed.Code, failed.Body)
	}

	if status := a.call("GET", "/status", ""); strings.Contains(status.Body.String(), `"url":"https://cloud.example.test`) {
		t.Fatalf("a check must save nothing: %s", status.Body)
	}
}

func TestSchedulePreviewAnswersFieldsAndErrorsAs200(t *testing.T) {
	a := newAPI(t)

	good := decoded(t, a.call("POST", "/schedule/preview", `{"cron":"30 3 * * 1-5","count":2}`))

	if good["ok"] != true || len(good["next"].([]any)) != 2 || good["zone"] != "UTC" {
		t.Fatalf("got %v", good)
	}

	bad := a.call("POST", "/schedule/preview", `{"cron":"0 25 * * *"}`)
	body := decoded(t, bad)

	if bad.Code != 200 || body["ok"] != false || body["error"].(map[string]any)["code"] != "out-of-range" {
		t.Fatalf("got %d %v", bad.Code, body)
	}
}

func TestSettingsRoute(t *testing.T) {
	a := newAPI(t)
	body := `{"enabled":true,"cron":"30 3 * * *","keepLocal":7,"disk":"` + diskUUID + `","subfolder":"mndw-backups"}`

	saved := a.call("POST", "/settings", body)

	if saved.Code != 200 || decoded(t, saved)["settings"].(map[string]any)["disk"] != diskUUID {
		t.Fatalf("got %d %s", saved.Code, saved.Body)
	}

	tests := []struct {
		name, body string
		status     int
		code       string
	}{
		{"an unknown field", `{"cron":"30 3 * * *","oops":1}`, 400, "bad-request"},
		{"not json", `nope`, 400, "bad-request"},
		{"a disk the router does not list", strings.Replace(body, diskUUID, "7080000", 1), 409, "disk-missing"},
		{"a cron the parser refuses", strings.Replace(body, "30 3 * * *", "* 3 * * *", 1), 400, "bad-cron"},
	}

	for _, test := range tests {
		got := a.call("POST", "/settings", test.body)

		if got.Code != test.status || errorCode(t, got) != test.code {
			t.Errorf("%s: got %d %s", test.name, got.Code, got.Body)
		}
	}

	cron := decoded(t, a.call("POST", "/settings", strings.Replace(body, "30 3 * * *", "* 3 * * *", 1)))["error"].(map[string]any)

	if cron["schedule"].(map[string]any)["code"] != "one-minute" {
		t.Fatalf("the parser's error must reach the page: %v", cron)
	}
}

func TestRunRoute(t *testing.T) {
	a := newAPI(t)

	if got := a.call("POST", "/run", ""); got.Code != 409 || errorCode(t, got) != "no-disk" {
		t.Fatalf("without a disk: %d %s", got.Code, got.Body)
	}

	_ = a.store.SaveSettings(store.Settings{Cron: store.DefaultCron, KeepLocal: 7, Disk: diskUUID, Subfolder: "mndw-backups"})

	if got := a.call("POST", "/run", ""); got.Code != http.StatusAccepted || decoded(t, got)["started"] != true {
		t.Fatalf("got %d %s", got.Code, got.Body)
	}

	if got := a.call("POST", "/run", ""); got.Code != 409 || errorCode(t, got) != "already-running" {
		t.Fatalf("second run: %d %s", got.Code, got.Body)
	}

	if status := decoded(t, a.call("GET", "/status", "")); status["run"].(map[string]any)["running"] != true {
		t.Fatalf("got %v", status["run"])
	}

	a.unblock()
}

func TestStatusAndDisksShapes(t *testing.T) {
	a := newAPI(t)

	status := decoded(t, a.call("GET", "/status", ""))

	for _, key := range []string{"settings", "run", "last", "zone", "now"} {
		if _, ok := status[key]; !ok {
			t.Errorf("status has no %q: %v", key, status)
		}
	}

	if status["settings"].(map[string]any)["cron"] != "30 3 * * *" || status["settings"].(map[string]any)["keepLocal"] != float64(7) {
		t.Fatalf("defaults missing: %v", status["settings"])
	}

	disks := decoded(t, a.call("GET", "/disks", ""))["disks"].([]any)

	if len(disks) != 1 || disks[0].(map[string]any)["entware"] != true || disks[0].(map[string]any)["uuid"] != diskUUID {
		t.Fatalf("got %v", disks)
	}
}

func seedCopy(t *testing.T, a *api, name string, content string) {
	t.Helper()

	if err := os.WriteFile(filepath.Join(a.dir, name), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	copies, _ := a.store.Index()

	if err := a.store.SaveIndex(append(copies, store.Copy{
		Name: name, Size: int64(len(content)), Time: time.Date(2026, time.December, 12, 20, 23, 6, 0, time.UTC),
		Disk: diskUUID, Folder: "mndw-backups",
	})); err != nil {
		t.Fatal(err)
	}
}

func TestDownloadStreamsAListedCopyAsAnAttachment(t *testing.T) {
	a := newAPI(t)
	name := "KN-3811_nightly_6.0_router_backup_2026-12-12T20-23-06.000Z"

	_ = a.store.SaveSettings(store.Settings{Cron: store.DefaultCron, KeepLocal: 7, Disk: diskUUID, Subfolder: "mndw-backups"})

	seedCopy(t, a, name, "0123456789")

	// A file that is on the disk but not in the index is never served.
	if err := os.WriteFile(filepath.Join(a.dir, "secret"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	got := a.call("GET", "/download?name="+name, "")

	if got.Code != 200 || got.Body.String() != "0123456789" {
		t.Fatalf("got %d %q", got.Code, got.Body)
	}

	header := got.Header()

	if header.Get("Content-Disposition") != `attachment; filename="`+name+`"` || header.Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("headers %v", header)
	}

	ranged := httptest.NewRequest("GET", "/download?name="+name, nil)

	ranged.Header.Set("Range", "bytes=2-4")

	recorder := httptest.NewRecorder()

	a.handler.ServeHTTP(recorder, ranged)

	if body, _ := io.ReadAll(recorder.Body); recorder.Code != http.StatusPartialContent || string(body) != "234" {
		t.Fatalf("range: %d %q", recorder.Code, body)
	}

	for _, target := range []string{"/download?name=secret", "/download?name=../" + name, "/download", "/download?name="} {
		if got := a.call("GET", target, ""); got.Code != 404 || errorCode(t, got) != "not-found" {
			t.Errorf("%s: got %d %s", target, got.Code, got.Body)
		}
	}
}

func TestCopiesAndDeleteRoutes(t *testing.T) {
	a := newAPI(t)
	name := "KN-3811_nightly_6.0_router_backup_2026-12-12T20-23-06.000Z"

	_ = a.store.SaveSettings(store.Settings{Cron: store.DefaultCron, KeepLocal: 7, Disk: diskUUID, Subfolder: "mndw-backups"})

	seedCopy(t, a, name, "abc")

	list := decoded(t, a.call("GET", "/copies", ""))
	items := list["copies"].([]any)

	if list["diskPresent"] != true || len(items) != 1 || items[0].(map[string]any)["name"] != name || items[0].(map[string]any)["size"] != float64(3) {
		t.Fatalf("got %v", list)
	}

	if got := a.call("POST", "/copies/delete", `{"name":"secret"}`); got.Code != 404 {
		t.Fatalf("got %d %s", got.Code, got.Body)
	}

	if got := a.call("POST", "/copies/delete", `{"name":"`+name+`"}`); got.Code != 200 {
		t.Fatalf("got %d %s", got.Code, got.Body)
	}

	if _, err := os.Stat(filepath.Join(a.dir, name)); !os.IsNotExist(err) {
		t.Fatalf("the file must be gone: %v", err)
	}

	if items := decoded(t, a.call("GET", "/copies", ""))["copies"].([]any); len(items) != 0 {
		t.Fatalf("got %v", items)
	}
}

// A disk that is away has no free space to report: a zero would read as "full". The route leaves both keys out, and the
// remembered copies stay listed.
func TestCopiesOfADiskThatIsAwayLeaveOutTheFreeSpace(t *testing.T) {
	a := newAPI(t)
	away := "11111111-2222-3333-4444-555555555555"
	name := "KN-3811_nightly_6.0_router_backup_2026-12-12T20-23-06.000Z"

	_ = a.store.SaveSettings(store.Settings{Cron: store.DefaultCron, KeepLocal: 7, Disk: away, Subfolder: "mndw-backups"})

	if err := a.store.SaveIndex([]store.Copy{{Name: name, Disk: away, Folder: "mndw-backups", Size: 3}}); err != nil {
		t.Fatal(err)
	}

	list := decoded(t, a.call("GET", "/copies", ""))

	if list["diskPresent"] != false || len(list["copies"].([]any)) != 1 {
		t.Fatalf("got %v", list)
	}

	for _, key := range []string{"freeBytes", "neededBytes"} {
		if _, found := list[key]; found {
			t.Errorf("%s must be absent while the disk is away: %v", key, list)
		}
	}
}

func TestAnUnconfirmedCopyIsMarkedInTheListAndAFolderLinkIsRefused(t *testing.T) {
	a := newAPI(t)
	name := "KN-3811_nightly_6.0_router_backup_2026-12-12T20-23-06.000Z"
	linked := "KN-3811_nightly_6.0_router_backup_2026-12-11T20-23-06.000Z"

	_ = a.store.SaveSettings(store.Settings{Cron: store.DefaultCron, KeepLocal: 7, Disk: diskUUID, Subfolder: "mndw-backups"})

	name = naming.Unconfirmed(name)

	seedCopy(t, a, name, "abc")

	copies, _ := a.store.Index()

	items := decoded(t, a.call("GET", "/copies", ""))["copies"].([]any)

	if len(items) != 1 || items[0].(map[string]any)["unconfirmed"] != true {
		t.Fatalf("got %v", items)
	}

	// The folder is replaced by a link to a folder holding a listed name.
	outside := t.TempDir()

	if err := os.WriteFile(filepath.Join(outside, linked), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	_ = a.store.SaveIndex(append(copies, store.Copy{Name: linked, Disk: diskUUID, Folder: "mndw-backups"}))

	if err := os.Rename(a.dir, a.dir+".moved"); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(outside, a.dir); err != nil {
		t.Fatal(err)
	}

	for _, target := range []string{"/download?name=" + linked, "/copies"} {
		got := a.call("GET", target, "")

		if got.Code != 409 || errorCode(t, got) != "unsafe-folder" || strings.Contains(got.Body.String(), "secret") {
			t.Errorf("%s: got %d %s", target, got.Code, got.Body)
		}
	}
}

func TestABodyWithAnythingAfterTheFirstValueIsRefused(t *testing.T) {
	a := newAPI(t)
	good := `{"enabled":false,"cron":"30 3 * * *","keepLocal":7,"disk":"` + diskUUID + `","subfolder":"mndw-backups"}`

	for name, body := range map[string]string{
		"a second object": good + good,
		"garbage":         good + " nope",
		"a stray brace":   good + "}",
		"a number":        good + " 7",
	} {
		if got := a.call("POST", "/settings", body); got.Code != 400 || errorCode(t, got) != "bad-request" {
			t.Errorf("%s: got %d %s", name, got.Code, got.Body)
		}
	}

	if _, found := a.store.Index(); found || a.store.Settings().Disk != "" {
		t.Fatal("a refused body must change nothing")
	}

	if got := a.call("POST", "/settings", good+" \n\t"); got.Code != 200 {
		t.Fatalf("white space after the value is fine: got %d %s", got.Code, got.Body)
	}
}

// devOf is the device number of the file system that holds the test's directory:
// the mount list is not read in tests, so the fake disk reports this one.
func devOf(path string) string {
	dev, err := folder.DeviceOf(path)
	if err != nil {
		panic(err)
	}

	return dev
}
