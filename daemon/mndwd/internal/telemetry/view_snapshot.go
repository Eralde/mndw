package telemetry

import (
	"math"
	"time"

	"mndwd/internal/telemetry/ring"
	"mndwd/internal/telemetry/system"
)

const ringDelay = 10 * time.Second

const (
	ringFineSlots   = 480
	ringCoarseSlots = 14_400
)

func buildViewSnapshot(view system.View, supported map[uint16]bool) *Snapshot {
	snapshot := emptySnapshot(true)
	stepMs := int64(ring.SystemSchema(ring.KindHistory).StepMs)
	cutoffMs := view.NowMs - ringDelay.Milliseconds()
	fineEndMs := floorToStep(cutoffMs, stepMs)
	coarseEndMs := floorToStep(cutoffMs, time.Hour.Milliseconds())
	fineStartSlot := fineEndMs/stepMs - ringFineSlots
	coarseStartSlot := coarseEndMs/stepMs - ringCoarseSlots

	fineRows := viewRows(view.Window, fineStartSlot, ringFineSlots, stepMs)
	coarseRows := viewRows(view.Window, coarseStartSlot, ringCoarseSlots, stepMs)

	for _, item := range []struct {
		key   string
		value int
		step  time.Duration
		scale float64
		label string
		unit  string
	}{
		{key: "cpu", value: 0, step: 3 * time.Minute, scale: 1, label: "CPU", unit: "percent"},
		{key: "ram", value: 1, step: 3 * time.Minute, scale: 1, label: "RAM", unit: "percent"},
		{key: "temp", value: 2, step: 3 * time.Minute, scale: 1000, label: "cpu-thermal", unit: "celsius"},
		{key: "temp_wifi24", value: 3, step: 3 * time.Minute, scale: 1000, label: "wifi-2.4ghz", unit: "celsius"},
		{key: "temp_wifi5", value: 4, step: 3 * time.Minute, scale: 1000, label: "wifi-5ghz", unit: "celsius"},
	} {
		series := snapshot.Keys[item.key]
		series.Label = item.label
		series.Unit = item.unit
		series.Tiers["fine"] = fineTierSnapshot(fineRows, item.value, item.step, item.scale)
		series.Tiers["coarse"] = coarseTierSnapshot(coarseRows, item.value, item.step, item.scale)

		if (item.key == "temp_wifi24" || item.key == "temp_wifi5") &&
			(rowsHaveKnownValue(fineRows, item.value) || rowsHaveKnownValue(coarseRows, item.value)) {
			series.Supported = true
		}

		snapshot.Keys[item.key] = series
	}

	end := snapshotHistoryEnd(snapshot)
	current := end != nil && view.Anchored && !view.ReplayPending
	snapshot.Clock = clockMetadata(view.Anchored, end, current, view.ReplayPending)

	applySupportedSeries(snapshot, supported)

	return snapshot
}

func rowsHaveKnownValue(rows []Row, valueIndex int) bool {
	for _, row := range rows {
		if valueIndex < len(row.Values) && row.Values[valueIndex].Known &&
			!math.IsNaN(row.Values[valueIndex].V) && !math.IsInf(row.Values[valueIndex].V, 0) {
			return true
		}
	}

	return false
}

func floorToStep(value, step int64) int64 {
	if step <= 0 {
		return value
	}

	remainder := value % step

	if remainder < 0 {
		remainder += step
	}

	return value - remainder
}

func viewRows(window func(startSlot int64, count int) [][]float32, startSlot int64, count int, stepMs int64) []Row {
	rows := make([]Row, count)
	valueCount := len(ring.SystemSchema(ring.KindHistory).Values)
	var values [][]float32

	if window != nil {
		values = window(startSlot, count)
	}

	for index := range rows {
		row := Row{
			Slot:   time.UnixMilli((startSlot + int64(index)) * stepMs).UTC(),
			Values: make([]Value, valueCount),
		}

		if index < len(values) {
			for valueIndex, value := range values[index] {
				if valueIndex >= len(row.Values) || math.IsNaN(float64(value)) || math.IsInf(float64(value), 0) {
					continue
				}

				row.Values[valueIndex] = Value{V: ring.ToFloat64(value), Known: true}
			}
		}

		rows[index] = row
	}

	return rows
}
