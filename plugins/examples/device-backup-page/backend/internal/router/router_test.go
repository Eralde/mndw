package router

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"reflect"
	"testing"
	"time"

	"mndw.local/rcisock"
)

type request struct {
	method, path string
	body         string
}

// fakeRequester answers by path and records what was sent.
type fakeRequester struct {
	answers map[string]Response
	err     error
	sent    []request
}

func (f *fakeRequester) Do(_ context.Context, method, path string, body []byte) (Response, error) {
	f.sent = append(f.sent, request{method, path, string(body)})

	if f.err != nil {
		return Response{}, f.err
	}

	if answer, ok := f.answers[path]; ok {
		return answer, nil
	}

	return Response{Status: http.StatusNotFound}, nil
}

func ok(body string) Response {
	return Response{Status: http.StatusOK, Body: []byte(body)}
}

func fixture(t *testing.T, name string) []byte {
	t.Helper()

	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}

	return data
}

func TestParseMediaOffersExternalPartitionsOnly(t *testing.T) {
	partitions, err := ParseMedia(fixture(t, "media.json"))
	if err != nil {
		t.Fatal(err)
	}

	want := Partition{
		Medium: "Media0", Manufacturer: "Samsung", Product: "PSSD T7", UUID: "d4d01d6d-bba0-45dd-adcd-16c9ea80c1d0",
		FSType: "ext4", Mounted: true, TotalBytes: 2000398934016,
	}

	if len(partitions) != 1 || partitions[0] != want {
		t.Fatalf("got %+v, want only %+v (the internal flash, bus mtd, is never offered)", partitions, want)
	}
}

// A router with a built-in NVMe slot reports the drive as bus pcie, with partitions keyed Partition1, Partition2 and
// no block name. The swap partition shares the medium with the data one and is no place for backups.
func TestParseMediaOffersTheNVMeDataPartitionAndNotItsSwap(t *testing.T) {
	partitions, err := ParseMedia(fixture(t, "media-nvme.json"))
	if err != nil {
		t.Fatal(err)
	}

	want := Partition{
		Medium: "Media0", Product: "CT500P3SSD8", UUID: "b3e8deee-a3ea-4fe0-b6db-d8d37e5fd708",
		Label: "EXT4-GI1NdTQm", FSType: "ext4", Mounted: true, TotalBytes: 488984395776,
	}

	if len(partitions) != 1 || partitions[0] != want {
		t.Fatalf("got %+v, want only %+v (not the internal flash, bus mtd, and not the swap partition)", partitions, want)
	}
}

func TestParseMediaReadsTheOtherShapes(t *testing.T) {
	tests := []struct {
		name string
		body string
		want Partition
	}{
		{
			name: "wrapped in device, one partition without a key",
			body: `{"device":{"Media0":{"bus":"usb","partition":{"name":"sda1","uuid":"AB12-CD34","state":"UNMOUNTED"}}}}`,
			want: Partition{Medium: "Media0", Name: "sda1", UUID: "AB12-CD34"},
		},
		{
			name: "total as a number, state in lower case",
			body: `{"Media1":{"bus":"USB","partition":{"P":{"uuid":"u1","state":"mounted","total":1024}}}}`,
			want: Partition{Medium: "Media1", UUID: "u1", Mounted: true, TotalBytes: 1024},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			partitions, err := ParseMedia([]byte(test.body))
			if err != nil || len(partitions) != 1 || partitions[0] != test.want {
				t.Fatalf("got %+v, %v; want %+v", partitions, err, test.want)
			}
		})
	}
}

func TestCopyCommandBuildsTheDocumentedRequest(t *testing.T) {
	got, err := CopyCommand("d4d01d6d-bba0-45dd-adcd-16c9ea80c1d0", "mndw-backups", "mndw-incoming-abcdefghij12")
	if err != nil {
		t.Fatal(err)
	}

	want := `{"copy":{"source":"flash:/backup","destination":"d4d01d6d-bba0-45dd-adcd-16c9ea80c1d0:/mndw-backups/mndw-incoming-abcdefghij12"}}`

	if string(got) != want {
		t.Fatalf("got %s", got)
	}
}

func TestCopyCommandRefusesFreeText(t *testing.T) {
	const (
		uuid     = "d4d01d6d"
		folder   = "mndw-backups"
		incoming = "mndw-incoming-abcdefghij12"
	)

	long := make([]byte, 65)

	for index := range long {
		long[index] = 'a'
	}

	tests := []struct{ name, uuid, folder, incoming string }{
		{"uuid with a colon", "flash:", folder, incoming},
		{"uuid with a slash", "a/b", folder, incoming},
		{"empty uuid", "", folder, incoming},
		{"folder starting with a dot", uuid, ".hidden", incoming},
		{"folder going up", uuid, "..", incoming},
		{"folder with a slash", uuid, "a/b", incoming},
		{"folder with a space", uuid, "my backups", incoming},
		{"folder too long", uuid, string(long), incoming},
		{"incoming of another shape", uuid, folder, "backup"},
		{"incoming with capitals", uuid, folder, "mndw-incoming-ABCDEFGHIJ12"},
		{"incoming too short", uuid, folder, "mndw-incoming-abc"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, err := CopyCommand(test.uuid, test.folder, test.incoming); !errors.Is(err, ErrBadCommand) {
				t.Fatalf("got %v, want ErrBadCommand", err)
			}
		})
	}
}

func TestCopyAnswers(t *testing.T) {
	tests := []struct {
		name    string
		status  int
		body    string
		want    string // "" is success
		checkFn func(*CopyError) bool
	}{
		{name: "copied", status: 200, body: string(fixture(t, "copy-ok.json"))},
		{name: "folder missing", status: 200, body: string(fixture(t, "copy-no-such-file.json")), want: "3867624",
			checkFn: (*CopyError).NoSuchFile},
		{name: "unknown disk", status: 200, body: string(fixture(t, "copy-unknown-filesystem.json")), want: "3867684",
			checkFn: (*CopyError).UnknownFilesystem},
		{name: "other error keeps the router's words", status: 200, body: string(fixture(t, "copy-other-error.json")),
			want: "1"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			long := &fakeRequester{answers: map[string]Response{"rci/": {Status: test.status, Body: []byte(test.body)}}}
			err := New(nil, long).Copy(context.Background(), "d4d01d6d", "mndw-backups", "mndw-incoming-abcdefghij12")

			if test.want == "" {
				if err != nil {
					t.Fatal(err)
				}

				return
			}

			var refusal *CopyError

			if !errors.As(err, &refusal) || refusal.Code != test.want || refusal.Message == "" {
				t.Fatalf("got %v, want a refusal with code %s", err, test.want)
			}

			if test.checkFn != nil && !test.checkFn(refusal) {
				t.Fatalf("the refusal %s is not recognized", test.want)
			}
		})
	}
}

func TestCopyNeedsTheRouterToConfirm(t *testing.T) {
	for _, body := range []string{`{}`, `{"copy":{"status":[]}}`, `not json`} {
		long := &fakeRequester{answers: map[string]Response{"rci/": ok(body)}}

		err := New(nil, long).Copy(context.Background(), "d4d01d6d", "f", "mndw-incoming-abcdefghij12")

		if err == nil || errors.As(err, new(*CopyError)) {
			t.Fatalf("%s: got %v, want an unexpected-answer error", body, err)
		}
	}
}

func TestCopyGoesOverTheLongConnectionOnly(t *testing.T) {
	short := &fakeRequester{err: errors.New("the short connection must not carry copy")}
	long := &fakeRequester{answers: map[string]Response{"rci/": ok(string(fixture(t, "copy-ok.json")))}}

	if err := New(short, long).Copy(context.Background(), "d4d01d6d", "f", "mndw-incoming-abcdefghij12"); err != nil {
		t.Fatal(err)
	}

	if len(short.sent) != 0 || len(long.sent) != 1 || long.sent[0].method != http.MethodPost {
		t.Fatalf("short %v, long %v", short.sent, long.sent)
	}
}

func TestReads(t *testing.T) {
	short := &fakeRequester{answers: map[string]Response{
		"rci/show/system/backup/status": ok(`{"state":"NO_CONFIGURATION","password-set":false}`),
		"rci/show/version":              ok(`{"hw_id":"KN-3811","sandbox":"nightly","release":"6.00.A.0.0-0","model":"Hopper (KN-3811)"}`),
		"rci/show/system/mode":          ok(`{"active":"router","selected":"router"}`),
		"rci/show/clock/date":           ok(`{"year":2026,"tz":[{"locality":"Europe/Brussels","rule":"CET-1CEST,M3.5.0,M10.5.0/3"}]}`),
	}}
	rt := New(short, nil)
	ctx := context.Background()

	if status, err := rt.BackupStatus(ctx); err != nil || status.PasswordSet {
		t.Fatalf("backup status %+v, %v: the missing password must show", status, err)
	}

	identity, err := rt.Identity(ctx)
	if want := (Identity{HWID: "KN-3811", Sandbox: "nightly", Release: "6.00.A.0.0-0", Mode: "router"}); err != nil || identity != want {
		t.Fatalf("identity %+v, %v", identity, err)
	}

	clock, err := rt.Clock(ctx)
	if want := (Clock{Locality: "Europe/Brussels", Rule: "CET-1CEST,M3.5.0,M10.5.0/3"}); err != nil || clock != want {
		t.Fatalf("clock %+v, %v", clock, err)
	}

	for _, request := range short.sent {
		if request.body == probeBody {
			continue
		}

		if request.method != http.MethodGet || request.body != "" {
			t.Fatalf("a read must be a plain GET, got %+v", request)
		}
	}
}

const probeBody = `{"probe":"system backup password set"}`

func TestBackupStatusAsksFirstWhetherTheFirmwareHasTheKeyCommand(t *testing.T) {
	statusAnswer := ok(`{"state":"IDLE","password-set":true}`)

	t.Run("a firmware without the command is unsupported and its status is not read", func(t *testing.T) {
		short := &fakeRequester{answers: map[string]Response{
			"rci/":                          ok(`{"probe":{"found":false}}`),
			"rci/show/system/backup/status": statusAnswer,
		}}

		if _, err := New(short, nil).BackupStatus(context.Background()); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("got %v, want ErrUnsupported", err)
		}

		if want := []request{{http.MethodPost, "rci/", probeBody}}; !reflect.DeepEqual(short.sent, want) {
			t.Fatalf("sent %+v, want only the probe", short.sent)
		}
	})

	t.Run("a firmware with the command goes on to the status", func(t *testing.T) {
		short := &fakeRequester{answers: map[string]Response{
			"rci/":                          ok(`{"probe":{"found":true}}`),
			"rci/show/system/backup/status": statusAnswer,
		}}

		status, err := New(short, nil).BackupStatus(context.Background())

		if err != nil || !status.PasswordSet {
			t.Fatalf("got %+v, %v", status, err)
		}

		if len(short.sent) != 2 || short.sent[0] != (request{http.MethodPost, "rci/", probeBody}) {
			t.Fatalf("sent %+v, want the probe and then the status", short.sent)
		}
	})

	t.Run("a probe that fails or says nothing leaves the decision to the status", func(t *testing.T) {
		for name, answer := range map[string]Response{
			"not found":           {Status: http.StatusNotFound},
			"a server error":      {Status: http.StatusInternalServerError, Body: []byte(`{"probe":{"found":false}}`)},
			"not json":            ok(`not json`),
			"no probe answer":     ok(`{}`),
			"no found flag":       ok(`{"probe":{}}`),
			"found is not a flag": ok(`{"probe":{"found":"no"}}`),
		} {
			t.Run(name, func(t *testing.T) {
				short := &fakeRequester{answers: map[string]Response{
					"rci/":                          answer,
					"rci/show/system/backup/status": statusAnswer,
				}}

				if status, err := New(short, nil).BackupStatus(context.Background()); err != nil || !status.PasswordSet {
					t.Fatalf("got %+v, %v, want the status to decide", status, err)
				}
			})
		}
	})

	t.Run("a probe that cannot be sent keeps the error of the status read", func(t *testing.T) {
		short := &fakeRequester{err: ErrUnreachable}

		if _, err := New(short, nil).BackupStatus(context.Background()); !errors.Is(err, ErrUnreachable) {
			t.Fatalf("got %v, want ErrUnreachable", err)
		}
	})
}

func TestReadsOfOlderFirmware(t *testing.T) {
	ctx := context.Background()

	t.Run("no backup status is an unsupported firmware", func(t *testing.T) {
		if _, err := New(&fakeRequester{}, nil).BackupStatus(ctx); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("an answer without the password flag does not stop a run", func(t *testing.T) {
		short := &fakeRequester{answers: map[string]Response{"rci/show/system/backup/status": ok(`{"state":"X"}`)}}

		if status, err := New(short, nil).BackupStatus(ctx); err != nil || !status.PasswordSet {
			t.Fatalf("got %+v, %v", status, err)
		}
	})

	t.Run("unreadable identity leaves fields empty", func(t *testing.T) {
		identity, err := New(&fakeRequester{}, nil).Identity(ctx)

		if err != nil || identity != (Identity{}) {
			t.Fatalf("got %+v, %v", identity, err)
		}
	})
}

// dropConnection as an answer makes the server close the connection instead.
var dropConnection = rcisock.ResponseFrame{Status: -1}

// socketServer answers one connection of the session socket: a hello, then each
// request with the next canned frame. It keeps the connection open until the
// client closes it, as mndwd does, so that a last answer is never raced by the
// close.
func socketServer(t *testing.T, conn net.Conn, answers ...rcisock.ResponseFrame) {
	t.Helper()

	reader := rcisock.NewReader[rcisock.RequestFrame](conn, 1<<16)

	go func() {
		defer conn.Close()

		if hello, err := reader.Next(); err != nil || hello.Hello == nil {
			return
		}

		_ = rcisock.WriteFrame(conn, rcisock.ResponseFrame{Hello: &rcisock.ServerHello{Proto: rcisock.ProtocolVersion, OK: true}})

		for _, answer := range answers {
			request, err := reader.Next()
			if err != nil {
				return
			}

			if answer.Status == dropConnection.Status {
				return
			}

			answer.ID = &request.ID

			_ = rcisock.WriteFrame(conn, answer)
		}

		for {
			if _, err := reader.Next(); err != nil {
				return
			}
		}
	}()
}

func TestClientMapsTheSocketsWords(t *testing.T) {
	remote := func(code string) rcisock.ResponseFrame {
		return rcisock.ResponseFrame{Error: &rcisock.Error{Code: code, Message: code}}
	}
	tests := []struct {
		name   string
		answer rcisock.ResponseFrame
		want   error
	}{
		{"write not permitted", remote("write-not-permitted"), ErrNoAccess},
		{"no session", remote("no-session-for-target"), ErrNoAccess},
		{"session invalid", remote("session-invalid"), ErrNoAccess},
		{"target unreachable, which is mndwd's 60 s limit too", remote("target-unreachable"), ErrUnreachable},
		{"unsupported firmware", remote("unsupported-firmware"), ErrUnsupported},
		{"an answer", rcisock.ResponseFrame{Status: 200, Body: []byte(`{"a":1}`)}, nil},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client := NewClient(func(context.Context) (net.Conn, error) {
				server, client := net.Pipe()

				socketServer(t, server, test.answer)

				return client, nil
			}, "device-backup-page", time.Second)

			defer client.Close()

			response, err := client.Do(context.Background(), http.MethodGet, "rci/show/media", nil)

			if test.want == nil {
				if err != nil || response.Status != 200 || string(response.Body) != `{"a":1}` {
					t.Fatalf("got %+v, %v", response, err)
				}

				return
			}

			if !errors.Is(err, test.want) {
				t.Fatalf("got %v, want %v", err, test.want)
			}
		})
	}
}

func TestClientConnectsAgainAfterTheConnectionIsLost(t *testing.T) {
	dials := 0
	client := NewClient(func(context.Context) (net.Conn, error) {
		dials++

		server, client := net.Pipe()

		// The first connection is dropped by the other side at the first request.
		if dials == 1 {
			socketServer(t, server, dropConnection)
		} else {
			socketServer(t, server, rcisock.ResponseFrame{Status: 200, Body: []byte(`{}`)})
		}

		return client, nil
	}, "device-backup-page", time.Second)

	defer client.Close()

	if _, err := client.Do(context.Background(), http.MethodGet, "rci/show/media", nil); !errors.Is(err, ErrUnreachable) {
		t.Fatalf("got %v, want the lost connection reported", err)
	}

	if _, err := client.Do(context.Background(), http.MethodGet, "rci/show/media", nil); err != nil || dials != 2 {
		t.Fatalf("got %v after %d dials, want a second connection to work", err, dials)
	}
}

func TestClientWithoutASocketHasNoAccess(t *testing.T) {
	client := NewClient(func(context.Context) (net.Conn, error) { return nil, errors.New("no such file") }, "p", time.Second)

	if _, err := client.Do(context.Background(), http.MethodGet, "rci/show/media", nil); !errors.Is(err, ErrNoAccess) {
		t.Fatalf("got %v", err)
	}
}
