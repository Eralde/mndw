package store

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func open(t *testing.T) (*Store, string) {
	t.Helper()

	dir := filepath.Join(t.TempDir(), "data")
	store, err := Open(dir)

	if err != nil {
		t.Fatal(err)
	}

	return store, dir
}

func TestSettingsStartAsTheOwnersDefaults(t *testing.T) {
	store, _ := open(t)

	want := Settings{Cron: "30 3 * * *", KeepLocal: 7, Subfolder: "mndw-backups"}

	if got := store.Settings(); got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestFilesRoundTripAndStayPrivate(t *testing.T) {
	store, dir := open(t)
	saved := Settings{Enabled: true, Cron: "0 4 * * 1", KeepLocal: 3, Disk: "u", Subfolder: "b", SavedAt: time.Unix(1_800_000_000, 0).UTC()}

	if err := store.SaveSettings(saved); err != nil {
		t.Fatal(err)
	}

	if got := store.Settings(); got != saved {
		t.Fatalf("got %+v", got)
	}

	if err := store.SaveIndex([]Copy{{Name: "a", Size: 5}}); err != nil {
		t.Fatal(err)
	}

	if copies, found := store.Index(); !found || len(copies) != 1 || copies[0].Name != "a" {
		t.Fatalf("got %+v, %v", copies, found)
	}

	entries, _ := os.ReadDir(dir)

	for _, entry := range entries {
		info, _ := entry.Info()

		if info.Mode().Perm() != 0o600 {
			t.Errorf("%s has mode %v, want 0600 and no temporary file left behind", entry.Name(), info.Mode())
		}
	}
}

func TestCloudFileIsPrivateAndStoresOnlyItsSelectedKind(t *testing.T) {
	store, dir := open(t)
	want := Cloud{
		Enabled: true, Kind: "s3", Folder: "mndw-backups", KeepCloud: 7, NoDelete: true,
		S3: &CloudS3{
			Endpoint: "https://s3.example.com", Region: "eu-west-1", Bucket: "router-backups",
			AccessKey: "access", SecretKey: "secret",
		},
		WebDAV: &CloudWebDAV{URL: "https://dav.example.com/", User: "router", Password: "inactive-secret"},
	}

	if err := store.SaveCloud(want); err != nil {
		t.Fatal(err)
	}

	got := store.Cloud()
	want.WebDAV = nil

	if got.Kind != want.Kind || got.S3 == nil || *got.S3 != *want.S3 || got.WebDAV != nil ||
		got.Folder != want.Folder || got.NoDelete != want.NoDelete {
		t.Fatal("selected S3 settings did not round trip")
	}

	info, err := os.Stat(filepath.Join(dir, "cloud.json"))
	if err != nil {
		t.Fatal(err)
	}

	if gotMode := info.Mode().Perm(); gotMode != 0o600 {
		t.Fatalf("cloud.json mode %04o, want 0600", gotMode)
	}

	data, err := os.ReadFile(filepath.Join(dir, "cloud.json"))
	if err != nil {
		t.Fatal(err)
	}

	if strings.Contains(string(data), "inactive-secret") || strings.Contains(string(data), "\"webdav\"") {
		t.Fatal("inactive WebDAV block was persisted")
	}

	for _, key := range []string{
		`"enabled":true`, `"kind":"s3"`, `"folder":"mndw-backups"`, `"keepCloud":7`, `"noDelete":true`,
		`"endpoint"`, `"region"`, `"bucket"`, `"accessKey"`, `"secretKey"`,
	} {
		if !strings.Contains(string(data), key) {
			t.Errorf("cloud.json is missing %s", key)
		}
	}
}

func TestCloudWebDAVBlockRoundTrips(t *testing.T) {
	store, dir := open(t)
	want := Cloud{
		Enabled: true, Kind: "webdav", Folder: DefaultSubfolder, KeepCloud: DefaultKeepCloud,
		WebDAV: &CloudWebDAV{URL: "https://dav.example.com/remote.php/dav/", User: "router", Password: "password"},
	}

	if err := store.SaveCloud(want); err != nil {
		t.Fatal(err)
	}

	got := store.Cloud()

	if got.WebDAV == nil || *got.WebDAV != *want.WebDAV || got.S3 != nil {
		t.Fatal("WebDAV settings did not round trip as the only kind block")
	}

	data, err := os.ReadFile(filepath.Join(dir, "cloud.json"))
	if err != nil {
		t.Fatal(err)
	}

	for _, key := range []string{`"kind":"webdav"`, `"url"`, `"user"`, `"password"`} {
		if !strings.Contains(string(data), key) {
			t.Errorf("cloud.json is missing %s", key)
		}
	}
}

func TestCloudStateKeepsOwedAttemptWithoutRetryTime(t *testing.T) {
	store, dir := open(t)
	want := CloudState{
		Sent: []CloudSent{{Name: "copy", At: time.Unix(1_800_000_000, 0).UTC()}},
		Owed: &CloudOwed{Name: "next-copy", Attempt: 2},
		Last: &CloudLast{
			Name: "next-copy", OK: false, Code: "cloud-server", RemoteStatus: 502, Step: "put",
			Host: "cloud.example.com", At: time.Unix(1_800_000_100, 0).UTC(),
		},
		Warning: "cloud-delete-failed",
	}

	if err := store.UpdateCloudState(func(state *CloudState) { *state = want }); err != nil {
		t.Fatal(err)
	}

	got := store.CloudState()

	if got.Owed == nil || *got.Owed != *want.Owed || len(got.Sent) != 1 ||
		got.Sent[0].Name != want.Sent[0].Name || !got.Sent[0].At.Equal(want.Sent[0].At) {
		t.Fatal("cloud state did not round trip")
	}

	if got.Last == nil || got.Last.Name != want.Last.Name || got.Last.OK != want.Last.OK ||
		got.Last.Code != want.Last.Code || got.Last.RemoteStatus != want.Last.RemoteStatus ||
		got.Last.Step != want.Last.Step || got.Last.Host != want.Last.Host || !got.Last.At.Equal(want.Last.At) {
		t.Fatal("last cloud result did not round trip")
	}

	if got.Warning != want.Warning {
		t.Fatalf("warning %q, want %q", got.Warning, want.Warning)
	}

	data, err := os.ReadFile(filepath.Join(dir, "cloud-state.json"))
	if err != nil {
		t.Fatal(err)
	}

	for _, key := range []string{`"sent"`, `"owed"`, `"attempt":2`, `"last"`, `"remoteStatus":502`, `"warning"`} {
		if !strings.Contains(string(data), key) {
			t.Errorf("cloud-state.json is missing %s", key)
		}
	}
}

func TestCloudFilesLoadLegacyUnusedFields(t *testing.T) {
	storage, dir := open(t)
	cloudJSON := `{"enabled":true,"kind":"webdav","folder":"mndw-backups","keepCloud":7,` +
		`"savedAt":"2026-12-15T12:00:00Z","webdav":{"url":"https://dav.example.com/",` +
		`"user":"router","password":"secret"}}`
	if err := os.WriteFile(filepath.Join(dir, "cloud.json"), []byte(cloudJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := storage.Cloud(); !got.Enabled || got.WebDAV == nil || got.WebDAV.User != "router" {
		t.Fatalf("legacy cloud settings did not load: %+v", got)
	}

	stateJSON := `{"sent":[{"name":"copy","at":"2026-12-15T12:00:00Z"}],` +
		`"owed":{"name":"next-copy","attempt":2},` +
		`"last":{"name":"next-copy","ok":false,"code":"cloud-server",` +
		`"at":"2026-12-15T12:01:00Z"},"remote":{"count":7,"newest":"copy"}}`
	if err := os.WriteFile(filepath.Join(dir, "cloud-state.json"), []byte(stateJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	state := storage.CloudState()
	if len(state.Sent) != 1 || state.Sent[0].Name != "copy" || state.Owed == nil || state.Owed.Attempt != 2 ||
		state.Last == nil || state.Last.Name != "next-copy" || state.Last.Code != "cloud-server" {
		t.Fatalf("legacy cloud state did not load: %+v", state)
	}
}

func TestSaveCloudClearsStateWhenDestinationChanges(t *testing.T) {
	base := Cloud{
		Enabled: true, Kind: "webdav", Folder: "backups",
		WebDAV: &CloudWebDAV{URL: "https://dav.example.test/", User: "router", Password: "old-secret"},
	}
	s3 := Cloud{
		Enabled: true, Kind: "s3", Folder: "backups",
		S3: &CloudS3{Endpoint: "https://s3.example.test", Bucket: "router-backups", AccessKey: "key", SecretKey: "secret"},
	}
	cases := []struct {
		name     string
		previous Cloud
		next     Cloud
		clear    bool
	}{

		{name: "folder", next: func() Cloud { next := base; next.Folder = "other"; return next }(), clear: true},
		{name: "address", next: func() Cloud {
			next := base
			next.WebDAV = &CloudWebDAV{URL: "https://other.example.test/", User: "router"}

			return next
		}(), clear: true},
		{name: "user", next: func() Cloud {
			next := base
			next.WebDAV = &CloudWebDAV{URL: "https://dav.example.test/", User: "other"}

			return next
		}(), clear: true},
		{name: "kind", next: s3, clear: true},
		{name: "bucket", previous: s3, next: func() Cloud {
			next := s3
			next.S3 = &CloudS3{Endpoint: "https://s3.example.test", Bucket: "other-bucket"}

			return next
		}(), clear: true},
		{name: "S3 address", previous: s3, next: func() Cloud {
			next := s3
			next.S3 = &CloudS3{Endpoint: "https://other.example.test", Bucket: "router-backups"}

			return next
		}(), clear: true},
		{name: "secret only", next: func() Cloud {
			next := base
			next.WebDAV = &CloudWebDAV{URL: base.WebDAV.URL, User: base.WebDAV.User, Password: "new-secret"}

			return next
		}()},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			storage, _ := open(t)
			previous := test.previous

			if previous.Kind == "" {
				previous = base
			}

			if err := storage.SaveCloud(previous); err != nil {
				t.Fatal(err)
			}

			want := CloudState{Sent: []CloudSent{{Name: "copy"}}, Owed: &CloudOwed{Name: "copy", Attempt: 2}}

			if err := storage.UpdateCloudState(func(state *CloudState) { *state = want }); err != nil {
				t.Fatal(err)
			}

			statePath := filepath.Join(storage.dir, "cloud-state.json")
			stateFile, err := os.Stat(statePath)
			if err != nil {
				t.Fatal(err)
			}

			if err := storage.SaveCloud(test.next); err != nil {
				t.Fatal(err)
			}

			got := storage.CloudState()

			if test.clear {
				if got.Owed != nil || len(got.Sent) != 0 || got.Last != nil || got.Warning != "" {
					t.Fatalf("state after destination change %+v", got)
				}

				if _, err := os.Stat(statePath); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("state file after destination change: %v", err)
				}
			} else if got.Owed == nil || len(got.Sent) != 1 {
				t.Fatalf("same destination lost state: %+v", got)
			} else {
				after, err := os.Stat(statePath)
				if err != nil {
					t.Fatal(err)
				}

				if !os.SameFile(stateFile, after) {
					t.Fatal("same destination rewrote cloud state")
				}
			}
		})
	}
}

func TestOpenRemovesCloudTemporarySettingsFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	tempPath := filepath.Join(dir, "cloud.json.tmp-power-cut")
	otherTempPath := filepath.Join(dir, "cloud-state.json.tmp-keep")

	if err := os.WriteFile(tempPath, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(otherTempPath, []byte("state"), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := Open(dir); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(tempPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cloud temporary file remains: %v", err)
	}

	if _, err := os.Stat(otherTempPath); err != nil {
		t.Fatalf("unrelated temporary file was removed: %v", err)
	}
}

func TestForgetCloudRemovesSettingsStateAndTemporaryFiles(t *testing.T) {
	store, dir := open(t)

	if err := store.SaveCloud(Cloud{Kind: "webdav", Folder: DefaultSubfolder, KeepCloud: DefaultKeepCloud}); err != nil {
		t.Fatal(err)
	}

	if err := store.UpdateCloudState(func(state *CloudState) {
		state.Owed = &CloudOwed{Name: "copy", Attempt: 1}
	}); err != nil {
		t.Fatal(err)
	}

	tempPath := filepath.Join(dir, "cloud.json.tmp-leftover")

	if err := os.WriteFile(tempPath, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := store.ForgetCloud(); err != nil {
		t.Fatal(err)
	}

	for _, name := range []string{"cloud.json", "cloud-state.json", "cloud.json.tmp-leftover"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s remains after forget: %v", name, err)
		}
	}
}

func TestADamagedFileReadsAsAbsent(t *testing.T) {
	store, dir := open(t)

	for _, name := range []string{"settings.json", "index.json", "state.json", "cloud.json", "cloud-state.json"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(`{"cron": 5, oops`), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if got := store.Settings(); got.Cron != DefaultCron || got.KeepLocal != DefaultKeepLocal {
		t.Fatalf("settings %+v, want the defaults", got)
	}

	if copies, found := store.Index(); found || copies != nil {
		t.Fatalf("index %+v, %v, want it lost so that it is rebuilt", copies, found)
	}

	if state := store.State(); state.Last != nil {
		t.Fatalf("state %+v", state)
	}

	if cloud := store.Cloud(); cloud.Enabled || cloud.Kind != "webdav" || cloud.Folder != DefaultSubfolder ||
		cloud.KeepCloud != DefaultKeepCloud {
		t.Fatal("cloud did not return disabled defaults")
	}

	if state := store.CloudState(); state.Owed != nil || state.Last != nil || state.Warning != "" || len(state.Sent) != 0 {
		t.Fatalf("cloud state %+v, want empty state", state)
	}
}

func TestClearIndexForgetsIt(t *testing.T) {
	store, _ := open(t)

	if err := store.ClearIndex(); err != nil {
		t.Fatalf("clearing a missing index: %v", err)
	}

	_ = store.SaveIndex([]Copy{})

	if err := store.ClearIndex(); err != nil {
		t.Fatal(err)
	}

	if _, found := store.Index(); found {
		t.Fatal("the index must be gone")
	}
}

func TestStateUpdatesDoNotUndoEachOther(t *testing.T) {
	store, _ := open(t)
	inside, release := make(chan struct{}), make(chan struct{})
	missed := time.Unix(1_800_000_000, 0).UTC()
	done := make(chan error, 2)

	// The end of a run is in the middle of its update when a missed slot comes.
	go func() {
		done <- store.UpdateState(func(state *State) {
			close(inside)
			<-release

			state.Last = &Run{Code: "timeout"}
		})
	}()

	<-inside

	go func() {
		done <- store.UpdateState(func(state *State) { state.Missed = &missed })
	}()

	close(release)

	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}

	state := store.State()

	if state.Last == nil || state.Last.Code != "timeout" || state.Missed == nil || !state.Missed.Equal(missed) {
		t.Fatalf("got %+v: both changes must be there", state)
	}
}
