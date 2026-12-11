package runner

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var shellName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// quoteWord writes word for a POSIX shell, once: in single quotes, and each single quote inside it is written as
// quote, backslash, quote, quote (close the string, add an escaped quote, open it again).
func quoteWord(word string) string {
	return "'" + strings.ReplaceAll(word, "'", `'\''`) + "'"
}

// markerPrefix starts every marker line of one run. The token is random, so a program cannot fake a marker.
func markerPrefix(token string) string {
	return "mndw-dev " + token + " "
}

// remoteScript is the whole remote command of one run: the login shell on the router runs it, with no `sh -c` and no
// positional parameters inside (the router's /bin/sh drops them). Every word is quoted into the text, once. It is one
// line, joined with "; ": the router's /bin/sh has only been measured on one-line commands. Only an argument that
// itself holds a newline makes it longer. path is the PATH to set on the router; empty leaves the login shell's own.
//
// A bare name is looked up with `command -v` on path alone, as the device's host looks it up on its own PATH: the
// spec's env never reaches this shell. It is set only on the program's start, as assignments before the command, so a
// PATH there cannot widen the lookup, and no variable there (IFS, or the one that holds the path found) can change
// what the script does. The program still gets the whole env, PATH included.
func remoteScript(token string, program Program, path string) (string, error) {
	if program.Path == "" {
		return "", errors.New("runner: program path is required")
	}

	name := remoteProgram(program)
	words := append([]string{token, name, path, program.PluginID}, program.Args...)

	words = append(words, program.Env...)

	for _, word := range words {
		if strings.IndexByte(word, 0) >= 0 {
			return "", errors.New("runner: a remote command cannot carry a NUL byte")
		}
	}

	marker := func(kind string) string {
		return "echo mndw-dev " + quoteWord(token) + " " + kind + " >&2"
	}
	quotedName := quoteWord(name)
	parts := []string{
		"read a b c d pgrp rest </proc/$$/stat",
		"[ \"$pgrp\" = \"$$\" ] || { " + marker("not-leader") + "; exit 125; }",
	}

	if path != "" {
		parts = append(parts, "PATH="+quoteWord(path)+"; export PATH")
	}

	start := quotedName

	if strings.Contains(name, "/") {
		parts = append(parts,
			"[ -e "+quotedName+" ] || { "+marker("not-found")+"; exit 127; }",
			"[ -x "+quotedName+" ] || { "+marker("not-executable")+"; exit 126; }",
		)
	} else {
		parts = append(parts, "mndw_program=$(command -v "+quotedName+") || { "+marker("not-found")+"; exit 127; }")
		start = `"$mndw_program"`
	}

	assignments := ""

	for _, entry := range program.Env {
		variable, value, ok := strings.Cut(entry, "=")

		if !ok || variable == "" {
			continue
		}

		if !shellName.MatchString(variable) {
			return "", fmt.Errorf("runner: environment name %q cannot be set through a remote shell", variable)
		}

		assignments += variable + "=" + quoteWord(value) + " "
	}

	if program.PluginID != "" {
		assignments += "MNDW_PLUGIN_ID=" + quoteWord(program.PluginID) + " "
	}

	run := assignments + start

	for _, argument := range program.Args {
		run += " " + quoteWord(argument)
	}

	parts = append(parts,
		run+" </dev/null & pid=$!",
		marker(`start "$$" "$pid"`),
		`wait "$pid"; code=$?`,
		marker(`exit "$code"`),
		`exit "$code"`,
	)

	return strings.Join(parts, "; "), nil
}

// remoteProgram is what the router is asked to run. A bare name is what the plugin wrote. An absolute path is sent as
// the plugin spelled it (Argv0), not as the host resolved it on the development machine, where /bin may be /usr/bin
// and /tmp may be /private/tmp: only the router can resolve it.
func remoteProgram(program Program) string {
	if strings.HasPrefix(program.Path, "/") && strings.HasPrefix(program.Argv0, "/") {
		return program.Argv0
	}

	return program.Path
}
