package trace

import (
	"path/filepath"
	"strings"
)

// ValidHost reports whether host may be passed to the program.
func ValidHost(host string) bool {
	if len(host) == 0 || len(host) > 253 {
		return false
	}

	name := strings.TrimSuffix(host, ".")

	if name == "" {
		return false
	}

	for _, label := range strings.Split(name, ".") {
		if !validLabel(label) {
			return false
		}
	}

	return true
}

func validLabel(label string) bool {
	if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
		return false
	}

	for index := 0; index < len(label); index++ {
		character := label[index]

		if character == '-' || character >= '0' && character <= '9' || character >= 'A' && character <= 'Z' ||
			character >= 'a' && character <= 'z' {
			continue
		}

		return false
	}

	return true
}

// ResolveProgram turns the --traceroute value into what exec gets.
func ResolveProgram(value, pluginDir string) string {
	if value == "" {
		return "traceroute"
	}

	if !strings.Contains(value, "/") {
		return value
	}

	if filepath.IsAbs(value) {
		return value
	}

	return filepath.Join(pluginDir, value)
}
