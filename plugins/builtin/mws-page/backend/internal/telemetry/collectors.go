// Package telemetry parses and caches persistent-session telemetry for mws-page: system load, CPU and memory RRD
// history, and per-radio channel utilization. The service publishes the decoded samples to the host.
package telemetry

import (
	"sync"
	"time"
)

type Collector struct {
	mu       sync.Mutex
	samples  map[string]Sample
	interval time.Duration
}

func NewCollector() *Collector {
	return &Collector{
		samples:  make(map[string]Sample),
		interval: time.Minute,
	}
}

func (c *Collector) Store(id string, sample Sample) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.samples[id] = cloneSample(sample)
}

func (c *Collector) Get(id string, now time.Time) (Sample, bool) {
	c.mu.Lock()

	defer c.mu.Unlock()

	sample, ok := c.samples[id]

	if !ok || now.Sub(sample.SampledAt) > 3*c.interval {
		return Sample{}, false
	}

	return cloneSample(sample), true
}

func cloneSample(sample Sample) Sample {
	clone := sample
	clone.System.Uptime = append([]byte(nil), sample.System.Uptime...)
	clone.CPURRD.Data = cloneRrdTicks(sample.CPURRD.Data)
	clone.MemoryRRD.Data = cloneRrdTicks(sample.MemoryRRD.Data)
	clone.WifiUtil = cloneWifiUtil(sample.WifiUtil)
	clone.WifiUtilMinute = cloneWifiUtil(sample.WifiUtilMinute)

	return clone
}

func cloneWifiUtil(series []WifiUtilSeries) []WifiUtilSeries {
	if series == nil {
		return nil
	}

	clone := make([]WifiUtilSeries, len(series))

	for index, item := range series {
		clone[index] = WifiUtilSeries{
			Interface: item.Interface,
			T:         append([]float64(nil), item.T...),
			Load:      append([]float64(nil), item.Load...),
		}
	}

	return clone
}

func cloneRrdTicks(ticks []RrdTick) []RrdTick {
	if ticks == nil {
		return nil
	}

	clone := make([]RrdTick, len(ticks))

	for index, tick := range ticks {
		clone[index] = RrdTick{T: append([]byte(nil), tick.T...), V: tick.V}
	}

	return clone
}
