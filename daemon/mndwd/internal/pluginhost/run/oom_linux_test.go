//go:build linux

package run

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestHostRaisesOomScoreAdj(t *testing.T) {
	if os.Getenv("MNDW_OOM_SCORE_HELPER") == "1" {
		time.AfterFunc(15*time.Second, func() { os.Exit(3) })

		baseline, err := os.ReadFile("/proc/self/oom_score_adj")
		if err != nil {
			t.Fatalf("read baseline oom_score_adj: %v", err)
		}

		baselineValue, parseErr := strconv.Atoi(strings.TrimSpace(string(baseline)))

		if parseErr != nil {
			t.Fatalf("parse baseline oom_score_adj %q: %v", baseline, parseErr)
		}

		fmt.Printf("oom_score_adj_baseline=%d\n", baselineValue)

		if baselineValue >= oomScoreAdjustment {
			return
		}

		_ = Main([]string{"--lua", "missing.lua"})
		value, err := os.ReadFile("/proc/self/oom_score_adj")
		if err != nil {
			t.Fatalf("read oom_score_adj: %v", err)
		}

		fmt.Printf("oom_score_adj=%s\n", strings.TrimSpace(string(value)))

		return
	}

	command := exec.Command(os.Args[0], "-test.run=^TestHostRaisesOomScoreAdj$")
	command.Env = append(os.Environ(), "MNDW_OOM_SCORE_HELPER=1")
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("OOM helper failed: %v\n%s", err, output)
	}

	const marker = "oom_score_adj="
	const baselineMarker = "oom_score_adj_baseline="
	baselineValue := -1
	adjustedValue := -1

	for _, line := range strings.Split(string(output), "\n") {
		if strings.HasPrefix(line, baselineMarker) {
			parsed, parseErr := strconv.Atoi(strings.TrimPrefix(line, baselineMarker))

			if parseErr != nil {
				t.Fatalf("invalid baseline marker %q: %v", line, parseErr)
			}

			baselineValue = parsed

			continue
		}

		if strings.HasPrefix(line, marker) {
			parsed, parseErr := strconv.Atoi(strings.TrimPrefix(line, marker))

			if parseErr != nil {
				t.Fatalf("invalid adjusted marker %q: %v", line, parseErr)
			}

			adjustedValue = parsed
		}
	}

	if baselineValue < 0 {
		t.Fatalf("helper output %q has no baseline oom_score_adj marker", output)
	}

	if baselineValue >= oomScoreAdjustment {
		t.Skipf("baseline oom_score_adj %d is already at least %d", baselineValue, oomScoreAdjustment)
	}

	if adjustedValue != oomScoreAdjustment {
		t.Fatalf("oom_score_adj = %d, want exact value %d (baseline %d)", adjustedValue, oomScoreAdjustment, baselineValue)
	}
}
