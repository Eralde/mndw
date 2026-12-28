package backend

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type ValidatedCommand struct {
	Path string
}

// CommandProblem says why a command file cannot be run, in words for the author of the plugin. The wording is the
// CLI's where it has one (`tooling/cli/src/remove-command.ts`).
type CommandProblem struct {
	Command string
	Reason  string
}

func (p *CommandProblem) Error() string {
	return fmt.Sprintf("command %q cannot be run: %s", p.Command, p.Reason)
}

func ValidateCommand(pluginDir, relative string) (ValidatedCommand, error) {
	return validateCommand(pluginDir, relative, commandRules{})
}

// ValidateCommandForStaging checks command paths, shebangs and the kind of file (CheckCommandHead) before an update
// is staged. Staged
// commands are not executable yet, so this skips only the executable-bit requirement.
func ValidateCommandForStaging(pluginDir, relative string) (ValidatedCommand, error) {
	return validateCommand(pluginDir, relative, commandRules{allowNonExecutable: true, requireFormat: true})
}

// ValidateCommandForApproval is ValidateCommand for the moment a plugin's files are accepted on the device, after its
// packages are installed: the same checks plus the kind of file (CheckCommandHead). The upload checks the same bytes
// before it extracts anything. ValidateCommand, which runs when a plugin is used, does not ask for it, so a plugin that
// is already installed is not refused for a file it had before.
func ValidateCommandForApproval(pluginDir, relative string) (ValidatedCommand, error) {
	return validateCommand(pluginDir, relative, commandRules{requireFormat: true})
}

// validateBuiltinCommand permits the trusted dev-only builtin root symlink used by `mndw dev`.
// It keeps command-path symlink rejection unchanged.
func validateBuiltinCommand(pluginDir, relative string) (ValidatedCommand, error) {
	return validateCommand(pluginDir, relative, commandRules{allowRootSymlink: true})
}

// validateHostScript checks a script that a host process reads (a Lua backend). The daemon never executes it,
// so it needs no executable bit and no interpreter line; every path rule stays.
func validateHostScript(pluginDir, relative string, allowRootSymlink bool) (ValidatedCommand, error) {
	return validateCommand(pluginDir, relative, commandRules{allowRootSymlink: allowRootSymlink, script: true})
}

// ValidateHostScript is the check the supervisor makes of a Lua backend's script when it starts the plugin. An
// approval or an upload makes the same check, so a script that the host reads is not held to the rules of a program.
func ValidateHostScript(pluginDir, relative string) (ValidatedCommand, error) {
	return validateHostScript(pluginDir, relative, false)
}

type commandRules struct {
	allowRootSymlink   bool
	allowNonExecutable bool
	script             bool
	// requireFormat holds the file to CheckCommandHead: a #! script the device can read, or an ELF program.
	requireFormat bool
}

func validateCommand(pluginDir, relative string, rules commandRules) (ValidatedCommand, error) {
	if relative == "" || !filepath.IsLocal(filepath.FromSlash(relative)) || strings.ContainsAny(relative, `\\`) {
		return ValidatedCommand{}, fmt.Errorf("command path is not safe: %q", relative)
	}

	for _, segment := range strings.Split(relative, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return ValidatedCommand{}, fmt.Errorf("command path contains unsafe segment: %q", relative)
		}
	}

	root := filepath.Clean(pluginDir)
	rootInfo, err := os.Lstat(root)
	if err != nil {
		return ValidatedCommand{}, fmt.Errorf("inspect plugin directory: %w", err)
	}

	if rootInfo.Mode()&os.ModeSymlink != 0 {
		if !rules.allowRootSymlink {
			return ValidatedCommand{}, fmt.Errorf("plugin directory is not a real directory: %q", pluginDir)
		}

		rootInfo, err = os.Stat(root)
		if err != nil {
			return ValidatedCommand{}, fmt.Errorf("inspect plugin directory: %w", err)
		}
	}

	if !rootInfo.IsDir() {
		return ValidatedCommand{}, fmt.Errorf("plugin directory is not a real directory: %q", pluginDir)
	}

	commandRoot, err := os.OpenRoot(root)
	if err != nil {
		return ValidatedCommand{}, fmt.Errorf("inspect plugin directory: %w", err)
	}

	defer func() {
		_ = commandRoot.Close()
	}()

	relPath := filepath.FromSlash(relative)
	current := "."

	// exec takes a path, not a Root, so reject symlinks; the returned path is what exec runs.
	for _, segment := range strings.Split(relPath, string(filepath.Separator)) {
		current = filepath.Join(current, segment)
		info, lstatErr := commandRoot.Lstat(current)

		if lstatErr != nil {
			return ValidatedCommand{}, fmt.Errorf("inspect command path: %w", lstatErr)
		}

		if info.Mode()&os.ModeSymlink != 0 {
			return ValidatedCommand{}, fmt.Errorf("command path contains symlink: %q", relative)
		}
	}

	info, err := commandRoot.Stat(relPath)
	if err != nil {
		return ValidatedCommand{}, fmt.Errorf("inspect command: %w", err)
	}

	if !info.Mode().IsRegular() {
		return ValidatedCommand{}, fmt.Errorf("command is not a regular file: %q", relative)
	}

	if rules.script {
		return ValidatedCommand{Path: filepath.Join(root, relPath)}, nil
	}

	if !rules.allowNonExecutable && info.Mode().Perm()&0o111 == 0 {
		return ValidatedCommand{}, fmt.Errorf("command is not executable: %q", relative)
	}

	file, err := commandRoot.Open(relPath)
	if err != nil {
		return ValidatedCommand{}, fmt.Errorf("open command: %w", err)
	}

	defer func() {
		_ = file.Close()
	}()

	if err := validateShebang(file, relative, rules.requireFormat); err != nil {
		return ValidatedCommand{}, err
	}

	return ValidatedCommand{Path: filepath.Join(root, relPath)}, nil
}

const (
	// CommandHeadBytes is how much of a command file's start CheckCommandHead needs: the longest #! line the kernel
	// reads.
	CommandHeadBytes = 4096
	// ELFMagic starts every ELF program, and ELFHeaderLength is the part of the header the architecture check reads,
	// through e_machine. A shorter file is cut off and cannot be a program.
	ELFMagic        = "\x7fELF"
	ELFHeaderLength = 20

	neitherReason = "it is neither a script that starts with #! (for example #!/bin/sh) nor a program built for the device"
)

// CheckCommandHead is the one rule for what kind of file a command is, read from the file's first bytes: a script
// whose #! line the device can use, or an ELF program. head is the start of the file, at most CommandHeadBytes long (a
// shorter file is passed whole). It looks at bytes only: whether the interpreter is installed is a question for the
// device, answered later. A plugin that is already installed is not held to it, see ValidateCommand.
func CheckCommandHead(head []byte, relative string) error {
	if !bytes.HasPrefix(head, []byte("#!")) {
		if len(head) >= ELFHeaderLength && bytes.HasPrefix(head, []byte(ELFMagic)) {
			return nil
		}

		return &CommandProblem{Command: relative, Reason: neitherReason}
	}

	if _, reason := shebangLine(head, true); reason != "" {
		return &CommandProblem{Command: relative, Reason: reason}
	}

	return nil
}

// shebangLine parses the #! line at the start of head and returns the program that must exist, or the reason the
// line cannot work. strict adds what only a new plugin is held to: the program is an absolute path (the kernel does
// not search PATH) and the line does not end with a carriage return (the kernel would take it for part of the name).
func shebangLine(head []byte, strict bool) (interpreter, reason string) {
	lineEnd := bytes.IndexByte(head, '\n')

	if lineEnd < 0 && len(head) >= CommandHeadBytes {
		return "", "its first line is longer than 4096 bytes"
	}

	line := string(head)

	if lineEnd >= 0 {
		line = line[:lineEnd]
	}

	if strict && strings.HasSuffix(line, "\r") {
		return "", "its #! line ends with a Windows line break (CR LF), which the device reads as part of the program name"
	}

	fields := strings.Fields(strings.TrimSpace(strings.TrimPrefix(line, "#!")))

	if len(fields) == 0 {
		return "", "its first line has no program after #!"
	}

	interpreter = fields[0]

	if interpreter == "/usr/bin/env" || interpreter == "/bin/env" {
		if len(fields) != 2 || strings.ContainsAny(fields[1], `/\\`) {
			return "", `its #! line must be "#!/usr/bin/env name" with one program name`
		}

		return fields[1], ""
	}

	if !filepath.IsAbs(interpreter) && (strict || strings.Contains(interpreter, "/")) {
		return "", fmt.Sprintf("its #! line names %q, which is not an absolute path such as /bin/sh", interpreter)
	}

	return interpreter, ""
}

// validateShebang checks the start of a command file. Without requireFormat it is the check a plugin faces every time
// it is used: only a #! line is looked at, and a file of any other kind passes. With it the file must also pass
// CheckCommandHead.
func validateShebang(file *os.File, relative string, requireFormat bool) error {
	head := make([]byte, CommandHeadBytes)
	read, err := io.ReadFull(file, head[:2])

	if err != nil {
		if read < 2 && (err == io.EOF || err == io.ErrUnexpectedEOF) {
			if requireFormat {
				return CheckCommandHead(head[:read], relative)
			}

			return nil
		}

		return fmt.Errorf("read command: %w", err)
	}

	script := bytes.HasPrefix(head, []byte("#!"))

	if !script && !requireFormat {
		return nil
	}

	more, err := io.ReadFull(file, head[2:])
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return fmt.Errorf("read command: %w", err)
	}

	head = head[:2+more]

	if requireFormat {
		if err := CheckCommandHead(head, relative); err != nil {
			return err
		}
	}

	if !script {
		return nil
	}

	interpreter, reason := shebangLine(head, false)

	if reason != "" {
		return &CommandProblem{Command: relative, Reason: reason}
	}

	if _, err := exec.LookPath(interpreter); err != nil {
		return &CommandProblem{Command: relative, Reason: fmt.Sprintf("the program %q on its #! line is not installed on the device", interpreter)}
	}

	return nil
}
