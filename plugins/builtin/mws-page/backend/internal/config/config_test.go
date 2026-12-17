package config

import (
	"io"
	"os"
	"testing"
	"time"
)

func TestParseAppliesIOTimeoutOverride(t *testing.T) {
	cfg, err := Parse([]string{"--io-timeout=17s"}, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}

	if cfg.IOTimeout != 17*time.Second {
		t.Fatalf("config = %#v", cfg)
	}
}

func TestParseRejectsNonPositiveLimits(t *testing.T) {
	if _, err := Parse([]string{"--io-timeout=0"}, func(string) string { return "" }); err == nil {
		t.Fatal("Parse() error = nil")
	}
}

func TestParseWritesNothingForABadFlag(t *testing.T) {
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}

	previous := os.Stderr
	os.Stderr = writer

	_, parseErr := Parse([]string{"--bogus"}, func(string) string { return "" })

	os.Stderr = previous

	_ = writer.Close()

	output, readErr := io.ReadAll(reader)

	_ = reader.Close()

	if parseErr == nil {
		t.Fatal("Parse() error = nil, want an unknown-flag error")
	}

	if readErr != nil || len(output) != 0 {
		t.Fatalf("Parse() wrote %q to stderr (read error %v), want nothing: the caller reports the error", output, readErr)
	}
}
