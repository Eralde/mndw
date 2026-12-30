package main

import (
	"context"
	"testing"
	"time"
)

func TestBackendShutdownContextKeepsTheHistoryReserve(t *testing.T) {
	own := 20 * time.Second

	for _, test := range []struct {
		name   string
		shared time.Duration // 0: no deadline
		want   time.Duration
	}{
		{name: "no shared deadline: the stage's own timeout", want: own},
		{name: "far deadline: the stage's own timeout", shared: 60 * time.Second, want: own},
		{name: "near deadline: the history keeps its reserve", shared: 12 * time.Second, want: 12*time.Second - historyShutdownReserve},
	} {
		t.Run(test.name, func(t *testing.T) {
			parent := context.Background()

			if test.shared > 0 {
				var cancel context.CancelFunc

				parent, cancel = context.WithTimeout(parent, test.shared)

				defer cancel()
			}

			ctx, cancel := backendShutdownContext(parent, own)

			defer cancel()

			deadline, ok := ctx.Deadline()

			if !ok {
				t.Fatal("backend stage has no deadline")
			}

			if got := time.Until(deadline); got > test.want || got < test.want-time.Second {
				t.Fatalf("backend stage ends in %s, want about %s", got, test.want)
			}
		})
	}
}
