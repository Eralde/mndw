package backend

import (
	"strings"

	"mndwd/internal/redact"
)

const stderrRedacted = "[redacted]"

func redactStderrLines(lines []string) []string {
	redacted := make([]string, 0, len(lines))

	for _, line := range lines {
		line = redact.Line(line, stderrRedacted)

		if strings.ContainsRune(line, '\x00') {
			line = strings.ReplaceAll(line, "\x00", stderrRedacted)
		}

		redacted = append(redacted, line)
	}

	return redacted
}
