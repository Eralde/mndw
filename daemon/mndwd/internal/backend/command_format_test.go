package backend

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// An upload is refused when a command file is neither a script whose #! line the device can read nor a program: the
// kernel would answer "exec format error" at the first start. The check of a plugin that is already installed stays as
// it was, so such a plugin is not worse off. The reason is in the CLI's words where the CLI has them.
func TestStagingRefusesAFileThatIsNeitherScriptNorProgram(t *testing.T) {
	program := "\x7fELF" + strings.Repeat("\x00", 16)
	tests := []struct {
		name    string
		content string
		reason  string // empty: the file is allowed
		// installedRefuses is true for a #! line that ValidateCommand already refuses; every other file is accepted by it.
		installedRefuses bool
	}{
		{name: "script", content: "#!/bin/sh\nexit 0\n"},
		{name: "script with env", content: "#!/usr/bin/env sh\nexit 0\n"},
		{name: "script with one line only", content: "#!/bin/sh"},
		{name: "program", content: program},
		{name: "text without a #! line", content: "echo hi\n", reason: "neither a script that starts with #!"},
		{name: "empty file", content: "", reason: "neither a script that starts with #!"},
		{name: "one byte", content: "x", reason: "neither a script that starts with #!"},
		{name: "cut-off program", content: program[:19], reason: "neither a script that starts with #!"},
		{name: "Windows program", content: "MZ" + strings.Repeat("\x00", 30), reason: "neither a script that starts with #!"},
		{name: "no program after #!", content: "#!\nexit 0\n", reason: "its first line has no program after #!", installedRefuses: true},
		{name: "program by name only", content: "#!sh\nexit 0\n", reason: `names "sh", which is not an absolute path such as /bin/sh`},
		{name: "Windows line break", content: "#!/bin/sh\r\nexit 0\n", reason: "Windows line break"},
		{name: "env with a path", content: "#!/usr/bin/env /bin/sh\n", reason: `must be "#!/usr/bin/env name" with one program name`, installedRefuses: true},
		{name: "first line too long", content: "#!" + strings.Repeat("a", CommandHeadBytes), reason: "longer than 4096 bytes", installedRefuses: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			pluginDir := t.TempDir()

			if err := os.Mkdir(filepath.Join(pluginDir, "backend"), 0o755); err != nil {
				t.Fatal(err)
			}

			if err := os.WriteFile(filepath.Join(pluginDir, "backend", "run"), []byte(test.content), 0o755); err != nil {
				t.Fatal(err)
			}

			for name, check := range map[string]func(string, string) (ValidatedCommand, error){
				"upload":   ValidateCommandForStaging,
				"approval": ValidateCommandForApproval,
			} {
				_, err := check(pluginDir, "backend/run")

				var problem *CommandProblem

				switch {
				case test.reason == "" && err != nil:
					t.Fatalf("%s refused a good file: %v", name, err)
				case test.reason != "" && (!errors.As(err, &problem) || !strings.Contains(err.Error(), test.reason)):
					t.Fatalf("%s error = %v, want a problem that says %q", name, err, test.reason)
				}
			}

			// A plugin that is installed already is checked as before, so a file it had stays what it was.
			if _, installed := ValidateCommand(pluginDir, "backend/run"); (installed != nil) != test.installedRefuses {
				t.Fatalf("ValidateCommand = %v, want a refusal: %t", installed, test.installedRefuses)
			}
		})
	}
}
