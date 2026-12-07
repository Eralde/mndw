//go:build linux

package run

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestHostKillsGuestThatIgnoresEOF(t *testing.T) {
	for _, test := range []struct {
		name   string
		script func(string) string
	}{
		{name: "ready timeout", script: func(pidFile string) string {
			return fmt.Sprintf(`{"noReady":true,"ignoreEOF":true,"exitAfterMs":4000,"pidFile":%q}`, pidFile)
		}},
		{name: "unknown message type", script: func(pidFile string) string {
			return fmt.Sprintf(`{"unknownType":true,"ignoreEOF":true,"exitAfterMs":4000,"pidFile":%q}`, pidFile)
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			pidFile := filepath.Join(dir, "guest.pid")
			args, environment := guestTestArgs(t, dir, test.script(pidFile), `{}`)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

			defer cancel()

			var stderr bytes.Buffer
			done := make(chan int, 1)
			started := time.Now()

			go func() {
				readyTimeout := time.Second

				if test.name == "ready timeout" {
					readyTimeout = 40 * time.Millisecond
				}

				done <- mainWith(ctx, args, mainConfig{lookup: lookupMap(environment), stderr: &stderr, readyTimeout: readyTimeout})
			}()

			fast := true
			var status int

			select {
			case status = <-done:
			case <-time.After(time.Second):
				fast = false

				select {
				case status = <-done:
				case <-time.After(4 * time.Second):
					t.Fatal("host did not stop after the guest's self-exit deadline")
				}
			}

			if !fast {
				t.Errorf("host took %s to stop a guest that ignored EOF, want about one second or less", time.Since(started))
			}

			if status != 1 {
				t.Fatalf("host status = %d, want guest failure status 1", status)
			}

			data, err := os.ReadFile(pidFile)
			if err != nil {
				t.Fatalf("read guest PID: %v", err)
			}

			pid, err := strconv.Atoi(string(data))
			if err != nil {
				t.Fatalf("parse guest PID %q: %v", data, err)
			}

			if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
				t.Fatalf("guest PID %d still exists after host return: %v", pid, err)
			}

			if test.name == "ready timeout" && !bytes.Contains(stderr.Bytes(), []byte("guest did not become ready")) {
				t.Fatalf("ready timeout stderr = %q", stderr.String())
			}

			if test.name == "unknown message type" && !bytes.Contains(stderr.Bytes(), []byte(`unknown message type "not-a-type"`)) {
				t.Fatalf("unknown-type stderr = %q", stderr.String())
			}
		})
	}
}
