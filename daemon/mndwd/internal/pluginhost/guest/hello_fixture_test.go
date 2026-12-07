package guest

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

type helloFixtureFrame struct {
	From   string `json:"from"`
	Header string `json:"header"`
}

func TestHelloFrameMatchesFixtureHeaders(t *testing.T) {
	fixtureDirectory := helloFixtureDirectory(t)

	for _, name := range []string{"handshake", "host-timers"} {
		t.Run(name, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join(fixtureDirectory, name+".json"))
			if err != nil {
				t.Fatalf("read %s fixture: %v", name, err)
			}

			var fixture struct {
				Frames []helloFixtureFrame `json:"frames"`
			}

			if err := json.Unmarshal(data, &fixture); err != nil {
				t.Fatalf("decode %s fixture: %v", name, err)
			}

			var expectedHeader string
			var values struct {
				Plugin struct {
					ID      string `json:"id"`
					Dir     string `json:"dir"`
					DataDir string `json:"dataDir"`
				} `json:"plugin"`
				Args         []string `json:"args"`
				Capabilities []string `json:"capabilities"`
				Clock        string   `json:"clock"`
			}

			for _, fixtureFrame := range fixture.Frames {
				if fixtureFrame.From != "host" {
					continue
				}

				var message struct {
					Type string `json:"t"`
				}

				if err := json.Unmarshal([]byte(fixtureFrame.Header), &message); err != nil {
					t.Fatalf("decode %s fixture host frame: %v", name, err)
				}

				if message.Type != "hello" {
					continue
				}

				if expectedHeader != "" {
					t.Fatalf("%s fixture has more than one host hello", name)
				}

				expectedHeader = fixtureFrame.Header

				if err := json.Unmarshal([]byte(fixtureFrame.Header), &values); err != nil {
					t.Fatalf("decode %s fixture hello: %v", name, err)
				}
			}

			if expectedHeader == "" {
				t.Fatalf("%s fixture has no host hello", name)
			}

			value := New(Config{
				PluginID:     values.Plugin.ID,
				PluginDir:    values.Plugin.Dir,
				DataDir:      values.Plugin.DataDir,
				Args:         values.Args,
				Capabilities: values.Capabilities,
				HostClock:    values.Clock == "host",
			}).helloFrame()

			encodedHeader, err := json.Marshal(value.Header)
			if err != nil {
				t.Fatalf("encode hello header: %v", err)
			}

			if string(encodedHeader) != expectedHeader {
				t.Fatalf("encoded hello header differs from %s fixture\n got: %s\nwant: %s", name, encodedHeader, expectedHeader)
			}
		})
	}
}

func helloFixtureDirectory(t *testing.T) string {
	t.Helper()

	if directory := os.Getenv("MNDW_HOSTPROTO_FIXTURE_DIR"); directory != "" {
		return directory
	}

	_, source, _, ok := runtime.Caller(0)

	if !ok {
		t.Fatal("resolve hello fixture test source path")
	}

	return filepath.Clean(filepath.Join(filepath.Dir(source), "../../../../../contracts/hostproto/fixtures"))
}
