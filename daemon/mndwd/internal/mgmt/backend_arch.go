package mgmt

import (
	"archive/zip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
)

// Platform names the OS and architecture that uploaded backend binaries must match.
type Platform struct {
	GOOS   string
	GOARCH string
}

// ELF header facts the check reads. The constants are local because debug/elf would add DWARF and
// compression code to a binary that ships on flash-constrained routers.
const (
	elfHeaderLen = backend.ELFHeaderLength // through e_machine, the last field the check reads
	elfMagic     = backend.ELFMagic
	elfClassOff  = 4
	elfDataOff   = 5
	elfMachOff   = 18

	elfClass32 = 1
	elfClass64 = 2
	elfLSB     = 1
	elfMSB     = 2

	machineMIPS    = 8
	machineX86_64  = 62
	machineARM     = 40
	machineAARCH64 = 183
)

type elfIdentity struct {
	class   byte
	data    byte
	machine uint16
}

// deviceELF is the ELF identity of a backend built by `mndw build-backend` for each supported GOARCH.
var deviceELF = map[string]elfIdentity{
	"arm64":  {class: elfClass64, data: elfLSB, machine: machineAARCH64},
	"mips":   {class: elfClass32, data: elfMSB, machine: machineMIPS},
	"mipsle": {class: elfClass32, data: elfLSB, machine: machineMIPS},
	"amd64":  {class: elfClass64, data: elfLSB, machine: machineX86_64},
}

// deviceNames uses the product target names that `mndw zip --target` accepts.
var deviceNames = map[string]string{
	"arm64":  "aarch64",
	"mips":   "mips",
	"mipsle": "mipsel",
	"amd64":  "x86_64",
}

var machOMagics = [][4]byte{
	{0xfe, 0xed, 0xfa, 0xce},
	{0xfe, 0xed, 0xfa, 0xcf},
	{0xce, 0xfa, 0xed, 0xfe},
	{0xcf, 0xfa, 0xed, 0xfe},
	{0xca, 0xfe, 0xba, 0xbe},
}

// checkBackendArch inspects every declared backend command in the archive and reports the first
// executable whose format cannot run on the platform. Scripts, unreadable entries and unknown
// platforms are skipped: the former run anywhere, the latter are reported by extraction.
func checkBackendArch(zr *zip.Reader, m *manifest.Manifest, platform Platform) *httpx.APIError {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone || platform.GOOS != "linux" {
		return nil
	}

	want, known := deviceELF[platform.GOARCH]

	if !known {
		return nil
	}

	for _, command := range backendCommands(m) {
		found, mismatch := inspectCommand(zr, command, want)

		if !mismatch {
			continue
		}

		return httpx.NewError(http.StatusBadRequest, httpx.CodeBackendArchMismatch,
			"backend binary does not match the device architecture").
			WithDetail(fmt.Sprintf("%s: built for %s, device is %s", command, found, deviceNames[platform.GOARCH]))
	}

	return nil
}

// checkCommandFiles reads the start of every declared command in the archive and refuses one that is neither a script
// the device can read nor an ELF program (backend.CheckCommandHead), before anything is extracted. A Lua backend's
// script is read by the host and never run, so it is left alone. A missing or unreadable entry is skipped:
// validation and extraction own those errors.
func checkCommandFiles(zr *zip.Reader, m *manifest.Manifest) *httpx.APIError {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return nil
	}

	for _, command := range backendCommands(m) {
		if isLuaScript(m, command) {
			continue
		}

		header, ok := readEntryHeader(zr, command)

		if !ok {
			continue
		}

		if err := backend.CheckCommandHead(header, command); err != nil {
			return commandProblemError(err, command)
		}
	}

	return nil
}

// commandProblemError is the answer for a command file that cannot be run: the reason goes into detail, because that
// is what the dashboard shows after its own sentence.
func commandProblemError(err error, command string) *httpx.APIError {
	var problem *backend.CommandProblem

	if errors.As(err, &problem) {
		return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "backend command cannot be run").WithDetail(problem.Error())
	}

	return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "backend command failed static validation").WithDetail(command)
}

// backendCommands lists each command a backend declares, once: the service command, every route command, then the
// removal script. Every check that walks the declared commands uses it, so a new kind of command is added here only.
func backendCommands(m *manifest.Manifest) []string {
	commands := make([]string, 0, len(m.Backend.Routes)+2)
	seen := make(map[string]struct{}, len(m.Backend.Routes)+2)

	add := func(command string) {
		if _, dup := seen[command]; command == "" || dup {
			return
		}

		seen[command] = struct{}{}
		commands = append(commands, command)
	}

	add(m.Backend.Command)

	for _, route := range m.Backend.Routes {
		add(route.Command)
	}

	add(m.Backend.RemoveCommand)

	return commands
}

// inspectCommand reads the archive entry's header and returns what the binary is built for when it
// does not match want.
func inspectCommand(zr *zip.Reader, command string, want elfIdentity) (found string, mismatch bool) {
	header, ok := readEntryHeader(zr, command)

	if !ok {
		return "", false
	}

	switch {
	case len(header) >= 2 && header[0] == '#' && header[1] == '!':
		return "", false
	case len(header) >= 4 && string(header[:4]) == elfMagic:
		return describeELF(header, want)
	case len(header) >= 4 && isMachO(header[:4]):
		return "macOS", true
	case len(header) >= 2 && header[0] == 'M' && header[1] == 'Z':
		return "Windows", true
	}

	return "", false
}

// readEntryHeader returns up to backend.CommandHeadBytes leading bytes of the named entry. Names are compared the
// way extraction resolves them (cleaned) and the last duplicate wins, because that is the file left on
// disk. A missing entry or a read failure reports false: validation and extraction own those errors.
func readEntryHeader(zr *zip.Reader, name string) ([]byte, bool) {
	var entry *zip.File

	for _, file := range zr.File {
		if path.Clean(file.Name) == name {
			entry = file
		}
	}

	if entry == nil {
		return nil, false
	}

	rc, err := entry.Open()
	if err != nil {
		return nil, false
	}

	defer func() {
		_ = rc.Close()
	}()

	// Never ask for more than the entry holds, so any read error means corrupt data, not a short file.
	header := make([]byte, min(uint64(backend.CommandHeadBytes), entry.UncompressedSize64))

	if _, err := io.ReadFull(rc, header); err != nil {
		return nil, false
	}

	return header, true
}

func isMachO(magic []byte) bool {
	for _, candidate := range machOMagics {
		if string(candidate[:]) == string(magic) {
			return true
		}
	}

	return false
}

func describeELF(header []byte, want elfIdentity) (found string, mismatch bool) {
	if len(header) < elfHeaderLen {
		return "truncated ELF", true
	}

	got := elfIdentity{class: header[elfClassOff], data: header[elfDataOff]}

	// The kernel refuses these too; naming a machine here would read as "built for mipsel, device is mipsel".
	if (got.class != elfClass32 && got.class != elfClass64) || (got.data != elfLSB && got.data != elfMSB) {
		return "invalid ELF header", true
	}

	var order binary.ByteOrder = binary.LittleEndian

	if got.data == elfMSB {
		order = binary.BigEndian
	}

	got.machine = order.Uint16(header[elfMachOff : elfMachOff+2])

	if got == want {
		return "", false
	}

	return elfName(got, want), true
}

func elfName(got, want elfIdentity) string {
	var name string

	switch got.machine {
	case machineMIPS:
		name = "mipsel"

		if got.data == elfMSB {
			name = "mips"
		}
	case machineAARCH64:
		name = "aarch64"
	case machineX86_64:
		name = "x86_64"
	case machineARM:
		name = "arm"
	default:
		name = fmt.Sprintf("ELF machine %d", got.machine)
	}

	// Name the word size only when it is the sole difference, otherwise the name already tells them apart.
	if got.machine == want.machine && got.data == want.data {
		switch got.class {
		case elfClass64:
			name += " 64-bit"
		case elfClass32:
			name += " 32-bit"
		}
	}

	return name
}
