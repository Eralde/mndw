package telemetry

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	rci "mndw.local/rci"
)

func TestParsePersistentTelemetryPreservesSystemAndRrdData(t *testing.T) {
	sampledAt := time.Unix(100, 0).UTC()
	sample, err := ParsePersistentTelemetry(
		[]byte(`{"uptime":90061,"cpuload":27,"memtotal":1000,"memory":"610/1024"}`),
		[]byte(`{"data":[{"t":"1","v":27},{"t":2,"v":31}]}`),
		[]byte(`{"data":[{"t":"1","v":610}]}`),
		sampledAt,
	)
	if err != nil {
		t.Fatal(err)
	}

	if sample.System.CPULoad != 27 || sample.System.Memory != "610/1024" || sample.System.MemTotal != 1000 {
		t.Fatalf("system = %#v", sample.System)
	}

	if len(sample.CPURRD.Data) != 2 || len(sample.MemoryRRD.Data) != 1 {
		t.Fatalf("rrd data = %#v", sample)
	}

	if string(sample.CPURRD.Data[0].T) != `"1"` || sample.CPURRD.Data[1].V != 31 {
		t.Fatalf("cpu rrd = %#v", sample.CPURRD)
	}

	if !sample.SampledAt.Equal(sampledAt) {
		t.Fatalf("sampledAt = %v, want %v", sample.SampledAt, sampledAt)
	}
}

func TestParsePersistentTelemetryAllowsIndependentRrdFailures(t *testing.T) {
	sample, err := ParsePersistentTelemetry(
		[]byte(`{"uptime":"42","cpuload":1,"memtotal":100,"memory":"10/100"}`),
		nil,
		[]byte(`{"data":[{"t":1,"v":10}]}`),
		time.Unix(100, 0).UTC(),
	)
	if err != nil {
		t.Fatal(err)
	}

	if len(sample.CPURRD.Data) != 0 {
		t.Fatalf("cpu rrd = %#v, want empty", sample.CPURRD.Data)
	}

	if len(sample.MemoryRRD.Data) != 1 {
		t.Fatalf("memory rrd = %#v, want one point", sample.MemoryRRD.Data)
	}
}

func TestParsePersistentTelemetryRejectsMalformedRrdResponse(t *testing.T) {
	_, err := ParsePersistentTelemetry(
		[]byte(`{"uptime":"42","cpuload":1,"memtotal":100,"memory":"10/100"}`),
		[]byte(`{"data":{"unexpected":true}}`),
		[]byte(`{"data":[{"t":1,"v":10}]}`),
		time.Unix(100, 0).UTC(),
	)
	if err == nil {
		t.Fatal("parse error = nil, want malformed CPU RRD response error")
	}
}

func TestParseWifiUtilizationDropsPadding(t *testing.T) {
	longRunning := loadWifiUtilizationFixtureChart(t, "channel-utilization-long-running.json", 3)
	afterReboot := loadWifiUtilizationFixtureChart(t, "channel-utilization-after-reboot.json", 3)

	tests := []struct {
		name       string
		payload    []byte
		wantCount  int
		wantFirstT float64
		wantLastT  float64
		wantFirstL float64
		minTime    float64
	}{
		{name: "long-running capture keeps all real points", payload: longRunning, wantCount: 64, wantFirstT: 30308, wantLastT: 30497, wantFirstL: 12},
		{name: "after-reboot capture drops padding", payload: afterReboot, wantCount: 26, wantFirstT: 38, wantLastT: 113, wantFirstL: 15, minTime: 38},
		{name: "missing flags keeps point", payload: []byte(`{"data":[{"t":4562,"v":{"load":28}}]}`), wantCount: 1, wantFirstT: 4562, wantLastT: 4562, wantFirstL: 28},
		{name: "empty flags drops point", payload: []byte(`{"data":[{"t":4562,"v":{"load":0,"flags":""}}]}`), wantCount: 0},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			times, loads, err := ParseWifiUtilization(test.payload)
			if err != nil {
				t.Fatal(err)
			}

			if len(times) != test.wantCount || len(loads) != test.wantCount {
				t.Fatalf("points = %d/%d, want %d", len(times), len(loads), test.wantCount)
			}

			if test.wantCount == 0 {
				return
			}

			if times[0] != test.wantFirstT || times[len(times)-1] != test.wantLastT || loads[0] != test.wantFirstL {
				t.Fatalf("first/last point = (%v, %v)/(%v, %v), want (%v, %v)/(%v, any)",
					times[0], loads[0], times[len(times)-1], loads[len(loads)-1], test.wantFirstT, test.wantFirstL, test.wantLastT)
			}

			if test.minTime > 0 {
				for _, timestamp := range times {
					if timestamp < test.minTime {
						t.Fatalf("timestamp %v is before capture since %v", timestamp, test.minTime)
					}
				}
			}
		})
	}
}

func TestParseWifiUtilizationTreatsMissingRadioCaptureAsNoData(t *testing.T) {
	fixture, err := os.ReadFile(filepath.Join("testdata", "channel-utilization-missing-radio.json"))
	if err != nil {
		t.Fatal(err)
	}

	var responses []json.RawMessage

	if err := json.Unmarshal(fixture, &responses); err != nil {
		t.Fatal(err)
	}

	chart, err := rci.Extract(responses[7], "show.interface.channel-utilization.chart")
	if err != nil {
		t.Fatal(err)
	}

	times, loads, err := ParseWifiUtilization(chart)
	if err != nil {
		t.Fatal(err)
	}

	if times != nil || loads != nil {
		t.Fatalf("times/loads = %#v/%#v, want no data for missing-radio response", times, loads)
	}
}

func TestParseWifiUtilizationTreatsEmptyPayloadAsNoData(t *testing.T) {
	for _, payload := range [][]byte{nil, []byte(`{"data":[]}`)} {
		times, loads, err := ParseWifiUtilization(payload)
		if err != nil {
			t.Fatalf("payload %q: %v", payload, err)
		}

		if times != nil || loads != nil {
			t.Fatalf("payload %q times/loads = %#v/%#v, want nil", payload, times, loads)
		}
	}
}

func TestParseWifiUtilizationRejectsMalformedPayload(t *testing.T) {
	if _, _, err := ParseWifiUtilization([]byte(`{"data":"malformed"}`)); err == nil {
		t.Fatal("error = nil, want decode failure")
	}
}

func loadWifiUtilizationFixtureChart(t *testing.T, name string, index int) json.RawMessage {
	t.Helper()

	fixture, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}

	var responses []json.RawMessage

	if err := json.Unmarshal(fixture, &responses); err != nil {
		t.Fatal(err)
	}

	chart, err := rci.Extract(responses[index], "show.interface.channel-utilization.chart")
	if err != nil {
		t.Fatal(err)
	}

	if len(chart) == 0 {
		t.Fatalf("fixture %q response %d has no chart", name, index)
	}

	return chart
}
