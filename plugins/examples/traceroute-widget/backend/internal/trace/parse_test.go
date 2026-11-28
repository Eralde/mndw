package trace

import (
	"encoding/json"
	"testing"
)

func TestParseLine(t *testing.T) {
	tests := []struct {
		name string
		line string
		want string
	}{
		{
			name: "two probes from one address",
			line: " 1  192.168.1.1  0.412 ms  0.301 ms",
			want: `{"ttl":1,"probes":[{"address":"192.168.1.1","rttMs":0.412},{"address":"192.168.1.1","rttMs":0.301}]}`,
		},
		{
			name: "probe then timeout",
			line: " 2  10.20.0.1  1.2 ms  *",
			want: `{"ttl":2,"probes":[{"address":"10.20.0.1","rttMs":1.2},{"timeout":true}]}`,
		},
		{
			name: "timeouts only",
			line: " 3  *  *",
			want: `{"ttl":3,"probes":[{"timeout":true},{"timeout":true}]}`,
		},
		{
			name: "two addresses",
			line: " 4  203.0.113.7  8.1 ms  203.0.113.9  8.0 ms",
			want: `{"ttl":4,"probes":[{"address":"203.0.113.7","rttMs":8.1},{"address":"203.0.113.9","rttMs":8}]}`,
		},
		{
			name: "timeout then address",
			line: " 5  *  162.158.84.8  14.993 ms",
			want: `{"ttl":5,"probes":[{"timeout":true},{"address":"162.158.84.8","rttMs":14.993}]}`,
		},
		{
			name: "zero rtt stays in the json",
			line: " 6  10.0.0.1  0 ms",
			want: `{"ttl":6,"probes":[{"address":"10.0.0.1","rttMs":0}]}`,
		},
		{
			name: "error markers are ignored",
			line: " 7  10.0.0.1  1.5 ms !H  2.5 ms !N",
			want: `{"ttl":7,"probes":[{"address":"10.0.0.1","rttMs":1.5},{"address":"10.0.0.1","rttMs":2.5}]}`,
		},
		{
			name: "header line",
			line: "traceroute to slow.test (203.0.113.7), 30 hops max, 38 byte packets",
		},
		{
			name: "empty line",
			line: "",
		},
		{
			name: "spaces only",
			line: "   ",
		},
		{
			name: "rtt without an address",
			line: " 8  1.5 ms",
		},
		{
			name: "address without a probe",
			line: " 9  10.0.0.1",
		},
		{
			name: "ttl overflow",
			line: "99999999999999999999  10.0.0.1  1 ms",
		},
		{
			name: "ttl with a letter",
			line: "1a  10.0.0.1  1 ms",
		},
		{
			name: "negative ttl",
			line: "-1  10.0.0.1  1 ms",
		},
		{
			name: "non-numeric rtt",
			line: " 10  10.0.0.1  abc ms",
		},
		{
			name: "number without the ms unit",
			line: " 11  10.0.0.1  1.5",
		},
		{
			name: "nan rtt",
			line: " 12  10.0.0.1  NaN ms",
		},
		{
			name: "exponent rtt",
			line: " 13  10.0.0.1  1e3 ms",
		},
		{
			name: "address with three groups",
			line: " 14  1.2.3  1.5 ms",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			hop, ok := ParseLine(test.line)

			if !ok {
				if test.want != "" {
					t.Fatalf("ParseLine(%q) gave no probes, want %s", test.line, test.want)
				}

				return
			}

			if test.want == "" {
				t.Fatalf("ParseLine(%q) = %+v, want no probes", test.line, hop)
			}

			marshaled, err := json.Marshal(hop)
			if err != nil {
				t.Fatalf("marshal hop: %v", err)
			}

			if string(marshaled) != test.want {
				t.Fatalf("ParseLine(%q) = %s, want %s", test.line, marshaled, test.want)
			}
		})
	}
}
