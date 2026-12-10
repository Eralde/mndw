package services

import "testing"

func TestParseDevExecSSH(t *testing.T) {
	got, err := ParseDevExecSSH(`{"target":"root@router.lan:2222","control":"/tmp/mndw-ssh/m"}`)

	if err != nil || got.Target != "root@router.lan:2222" || got.Control != "/tmp/mndw-ssh/m" {
		t.Fatalf("ParseDevExecSSH = %+v, %v", got, err)
	}

	got, err = ParseDevExecSSH(`{"target":"root@router","control":"/tmp/m","record":{"program":"traceroute","dir":"/src/p/test/scenarios"}}`)

	if err != nil || got.Record == nil || *got.Record != (DevExecRecord{Program: "traceroute", Dir: "/src/p/test/scenarios"}) {
		t.Fatalf("ParseDevExecSSH with record = %+v, %v", got, err)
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
		"record no dir":   `{"target":"root@router","control":"/tmp/m","record":{"program":"traceroute"}}`,
		"record rel dir":  `{"target":"root@router","control":"/tmp/m","record":{"program":"traceroute","dir":"test"}}`,
		"record a path":   `{"target":"root@router","control":"/tmp/m","record":{"program":"/opt/bin/tr","dir":"/t"}}`,
		"record extra":    `{"target":"root@router","control":"/tmp/m","record":{"program":"tr","dir":"/t","x":1}}`,
	} {
		if got, err := ParseDevExecSSH(value); err == nil {
			t.Errorf("%s: ParseDevExecSSH(%q) = %+v, want an error", name, value, got)
		}
	}
}
