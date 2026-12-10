package services

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
)

// DevExecSSH is the value of DevExecSSHEnv: where the remote runner sends a plugin's system programs.
type DevExecSSH struct {
	// Target is the SSH destination, user@router or user@router:port.
	Target string `json:"target"`
	// Control is the path of the OpenSSH master connection's control socket.
	Control string `json:"control"`
	// Record, when set, saves every run of one program as a scenario file (`mndw dev --record`).
	Record *DevExecRecord `json:"record,omitempty"`
}

// DevExecRecord names the recorded program and the directory its scenario files go to.
type DevExecRecord struct {
	// Program is a bare program name, as the plugin declares it in exec:.
	Program string `json:"program"`
	// Dir is an absolute path: the plugin's test/scenarios in its source tree.
	Dir string `json:"dir"`
}

// ParseDevExecSSH reads the value of DevExecSSHEnv: one JSON object with target and control, an optional record,
// and no other fields.
func ParseDevExecSSH(value string) (DevExecSSH, error) {
	var setting DevExecSSH

	decoder := json.NewDecoder(strings.NewReader(value))

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(&setting); err != nil {
		return DevExecSSH{}, fmt.Errorf("%s is not a JSON object with target and control: %w", DevExecSSHEnv, err)
	}

	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return DevExecSSH{}, fmt.Errorf("%s has text after its JSON object", DevExecSSHEnv)
	}

	if setting.Target == "" || setting.Control == "" {
		return DevExecSSH{}, errors.New(DevExecSSHEnv + " needs both target and control")
	}

	if strings.HasPrefix(setting.Target, "-") || strings.ContainsAny(setting.Target, " \t\r\n") {
		return DevExecSSH{}, fmt.Errorf("%s: %q is not an SSH destination", DevExecSSHEnv, setting.Target)
	}

	if record := setting.Record; record != nil {
		if record.Program == "" || strings.ContainsRune(record.Program, '/') || !filepath.IsAbs(record.Dir) {
			return DevExecSSH{}, fmt.Errorf("%s: record needs a program name without a path and an absolute dir", DevExecSSHEnv)
		}
	}

	return setting, nil
}
