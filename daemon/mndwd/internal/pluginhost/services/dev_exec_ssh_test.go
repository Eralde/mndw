package services

import "testing"

func TestParseDevExecSSH(t *testing.T) {
	got, err := ParseDevExecSSH(`{"target":"root@router.lan:2222","control":"/tmp/mndw-ssh/m"}`)

	if err != nil || got.Target != "root@router.lan:2222" || got.Control != "/tmp/mndw-ssh/m" {
		t.Fatalf("ParseDevExecSSH = %+v, %v", got, err)
	}
}

func TestParseDevExecSSHRefusesWhatItCannotUse(t *testing.T) {
	for name, value := range map[string]string{
		"empty":           ``,
		"not json":        `root@router`,
		"no control":      `{"target":"root@router"}`,
		"no target":       `{"control":"/tmp/m"}`,
		"unknown field":   `{"target":"root@router","control":"/tmp/m","extra":1}`,
		"option as host":  `{"target":"-oProxyCommand=x","control":"/tmp/m"}`,
		"trailing text":   `{"target":"root@router","control":"/tmp/m"} x`,
		"stray brace":     `{"target":"root@router","control":"/tmp/m"}}`,
		"stray bracket":   `{"target":"root@router","control":"/tmp/m"}]`,
		"second object":   `{"target":"root@router","control":"/tmp/m"} {}`,
		"blank in target": `{"target":"root@rou ter","control":"/tmp/m"}`,
	} {
		if got, err := ParseDevExecSSH(value); err == nil {
			t.Errorf("%s: ParseDevExecSSH(%q) = %+v, want an error", name, value, got)
		}
	}
}
