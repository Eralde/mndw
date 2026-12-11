package ping

import (
	"bytes"
	"log"
	"strings"
	"testing"
	"time"
)

func TestMissingPingIsLoggedOnce(t *testing.T) {
	var output bytes.Buffer

	previous := log.Writer()

	log.SetOutput(&output)
	t.Cleanup(func() { log.SetOutput(previous) })
	t.Setenv("PATH", t.TempDir())

	for range 2 {
		if sample := RunOnce("192.0.2.1", time.Second); sample.Success {
			t.Fatalf("sample = %+v, want a failure without ping", sample)
		}
	}

	if got := output.String(); strings.Count(got, "install ping in Entware with opkg") != 1 {
		t.Fatalf("log = %q, want one line that says to install ping", got)
	}
}
