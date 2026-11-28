package trace

import (
	"strings"
	"testing"
)

func TestValidHost(t *testing.T) {
	longLabel := strings.Repeat("a", 63)
	longName := longLabel + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 61)

	valid := []string{
		"example.com",
		"example.com.",
		"a",
		"1.1.1.1",
		"999.1.1.1",
		"1.2.3",
		"xn--e1afmkfd.xn--p1ai",
		"A-b.c0",
		longLabel,
		longName,
	}

	for _, host := range valid {
		if !ValidHost(host) {
			t.Errorf("ValidHost(%q) = false, want true", host)
		}
	}

	invalid := []string{
		"",
		".",
		"a..b",
		".a",
		"a..",
		"-h",
		"a-",
		"-a.b",
		"a.-b",
		"a b",
		" a",
		"a\n",
		"::1",
		"a_b",
		"a/b",
		"пример.рф",
		strings.Repeat("a", 64),
		longLabel + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 62),
	}

	for _, host := range invalid {
		if ValidHost(host) {
			t.Errorf("ValidHost(%q) = true, want false", host)
		}
	}
}

func TestResolveProgram(t *testing.T) {
	tests := []struct {
		value     string
		pluginDir string
		want      string
	}{
		{value: "", pluginDir: "/p", want: "traceroute"},
		{value: "traceroute6", pluginDir: "/p", want: "traceroute6"},
		{value: "/opt/bin/traceroute", pluginDir: "/p", want: "/opt/bin/traceroute"},
		{value: "backend/fake-traceroute.sh", pluginDir: "/p", want: "/p/backend/fake-traceroute.sh"},
		{value: "./x", pluginDir: "/p", want: "/p/x"},
	}

	for _, test := range tests {
		if got := ResolveProgram(test.value, test.pluginDir); got != test.want {
			t.Errorf("ResolveProgram(%q, %q) = %q, want %q", test.value, test.pluginDir, got, test.want)
		}
	}
}
