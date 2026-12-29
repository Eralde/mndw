package repository

import (
	"regexp"
	"strconv"
	"strings"
)

var sdkVersionPrefix = regexp.MustCompile(`^(\d+)(?:\.(\d+)(?:\.|$|[-+]))?`)

// CompatibilityLevel returns the mndw compatibility level used by the index contract.
func CompatibilityLevel(sdkVersion string) (string, bool) {
	match := sdkVersionPrefix.FindStringSubmatch(strings.TrimSpace(sdkVersion))

	if len(match) == 0 {
		return "", false
	}

	major, err := strconv.ParseUint(match[1], 10, 64)
	if err != nil {
		return "", false
	}

	if major != 0 {
		return strconv.FormatUint(major, 10), true
	}

	if len(match) < 3 || match[2] == "" {
		return "0", true
	}

	minor, minorErr := strconv.ParseUint(match[2], 10, 64)

	if minorErr != nil {
		return "", false
	}

	return "0." + strconv.FormatUint(minor, 10), true
}
