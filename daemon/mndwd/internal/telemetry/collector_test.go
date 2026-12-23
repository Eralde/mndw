package telemetry

import (
	"context"
	"errors"
	"math"
	"reflect"
	"testing"
)

type collectorTestSampler struct {
	values    []Value
	err       error
	supported bool
	calls     *int
}

func (s collectorTestSampler) Poll(context.Context) ([]Value, error) {
	if s.calls != nil {
		*s.calls = *s.calls + 1
	}

	return s.values, s.err
}

func (s collectorTestSampler) Supported() bool { return s.supported }

func TestCollectorMapsValuesAndErrors(t *testing.T) {
	load := collectorTestSampler{values: []Value{{V: 12.5, Known: true}, {V: 40, Known: true}}, supported: true}
	temperature := collectorTestSampler{values: []Value{{V: 42000, Known: true}}, supported: true}
	radioCalls := 0
	radio := collectorTestSampler{
		values: []Value{{V: 46_000, Known: true}, {V: 51_500, Known: true}},
		calls:  &radioCalls,
	}
	values := NewCollector(load, temperature, radio)(context.Background())

	if !reflect.DeepEqual(values, []float32{12.5, 40, 42000, 46_000, 51_500}) {
		t.Fatalf("values = %v, want [12.5 40 42000 46000 51500]", values)
	}

	if radioCalls != 1 {
		t.Fatalf("radio Poll() calls = %d, want one batch", radioCalls)
	}

	radio.err = errors.New("radio read failed")
	values = NewCollector(load, temperature, radio)(context.Background())

	if values[0] != 12.5 || values[1] != 40 || values[2] != 42000 || !math.IsNaN(float64(values[3])) || !math.IsNaN(float64(values[4])) {
		t.Fatalf("values after radio error = %v, want core values preserved and both radios NaN", values)
	}

	if radioCalls != 2 {
		t.Fatalf("radio Poll() calls after second collection = %d, want two batches", radioCalls)
	}

	radio.err = nil
	values = NewCollector(load, temperature, nil)(context.Background())

	if values[0] != 12.5 || values[1] != 40 || values[2] != 42000 || !math.IsNaN(float64(values[3])) || !math.IsNaN(float64(values[4])) {
		t.Fatalf("values without radio sampler = %v, want core values preserved and both radios NaN", values)
	}

	temperature.err = errors.New("sensor read failed")
	values = NewCollector(load, temperature, nil)(context.Background())

	if values[0] != 12.5 || values[1] != 40 || !math.IsNaN(float64(values[2])) || !math.IsNaN(float64(values[3])) || !math.IsNaN(float64(values[4])) {
		t.Fatalf("values after temperature error or missing radio sampler = %v, want CPU/RAM preserved and other values NaN", values)
	}

	load.values[0].V = math.Inf(1)
	temperature.err = nil
	values = NewCollector(load, temperature, nil)(context.Background())

	if !math.IsNaN(float64(values[0])) {
		t.Fatalf("infinite source became %v, want NaN", values[0])
	}
}
