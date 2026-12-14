package telemetry

import (
	"testing"
	"time"
)

func TestCollectorStoresPersistentTelemetryByIdentity(t *testing.T) {
	collector := NewCollector()
	when := time.Unix(100, 0).UTC()
	sample := PersistentTelemetry{
		SampledAt: when,
		System:    System{CPULoad: 27},
		WifiUtilMinute: []WifiUtilSeries{{
			Interface: "WifiMaster0",
			T:         []float64{60},
			Load:      []float64{28},
		}},
	}

	collector.StorePersistent("cid-1", sample)

	got, ok := collector.Persistent("cid-1", when.Add(time.Minute))

	if !ok {
		t.Fatal("persistent telemetry missing")
	}

	if got.System.CPULoad != 27 || !got.SampledAt.Equal(when) {
		t.Fatalf("persistent telemetry = %#v", got)
	}

	got.WifiUtilMinute[0].T[0] = 999
	got.WifiUtilMinute[0].Load[0] = 99
	again, ok := collector.Persistent("cid-1", when.Add(time.Minute))

	if !ok || again.WifiUtilMinute[0].T[0] != 60 || again.WifiUtilMinute[0].Load[0] != 28 {
		t.Fatalf("stored minute Wi-Fi utilization changed after mutating a read: %#v", again.WifiUtilMinute)
	}
}

func TestCollectorDropsStalePersistentTelemetry(t *testing.T) {
	collector := NewCollector()
	when := time.Unix(100, 0).UTC()

	collector.StorePersistent("cid-1", PersistentTelemetry{SampledAt: when})

	if _, ok := collector.Persistent("cid-1", when.Add(4*time.Minute)); ok {
		t.Fatal("stale persistent telemetry returned")
	}
}
