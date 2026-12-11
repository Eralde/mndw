// Package ping runs one system ping command and converts its output into a latency sample. The ping-widget daemon
// calls it for each configured host.
package ping

import (
	"context"
	"errors"
	"log"
	"os/exec"
	"regexp"
	"strconv"
	"sync"
	"time"

	"ping-widget/internal/model"
)

var pingTimePattern = regexp.MustCompile(`time=([0-9]+(?:\.[0-9]+)?)`)

// missingPing logs once that ping is not installed: without the line, every host would only show as down. The backend
// finds programs in Entware's directories alone, so it is Entware's ping that must be there.
var missingPing sync.Once

func RunOnce(hostIP string, timeout time.Duration) model.Sample {
	now := time.Now().UTC().Format(time.RFC3339)

	if hostIP == "" {
		return model.Sample{Success: false, At: now}
	}

	ctx, cancel := context.WithTimeout(context.Background(), timeout)

	defer cancel()

	command := exec.CommandContext(ctx, "ping", "-c", "1", "-W", "2", hostIP)
	output, err := command.CombinedOutput()
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			missingPing.Do(func() { log.Printf("ping-widget: %v; install ping in Entware with opkg", err) })
		}

		return model.Sample{Success: false, At: now}
	}

	match := pingTimePattern.FindSubmatch(output)

	if len(match) < 2 {
		return model.Sample{Success: false, At: now}
	}

	latency, parseErr := strconv.ParseFloat(string(match[1]), 64)

	if parseErr != nil {
		return model.Sample{Success: false, At: now}
	}

	return model.Sample{
		Success:   true,
		LatencyMs: latency,
		At:        now,
	}
}
