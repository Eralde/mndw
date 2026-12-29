package backend

import (
	"context"
	"sync"
)

func DefaultLimits() Limits {
	return Limits{
		MaxConcurrentExecTotal:     8,
		MaxConcurrentExecPerPlugin: 4,
		MaxSupervisedServices:      8,
	}
}

func (l Limits) WithDefaults() Limits {
	defaults := DefaultLimits()

	if l.MaxConcurrentExecTotal <= 0 {
		l.MaxConcurrentExecTotal = defaults.MaxConcurrentExecTotal
	}

	if l.MaxConcurrentExecPerPlugin <= 0 {
		l.MaxConcurrentExecPerPlugin = defaults.MaxConcurrentExecPerPlugin
	}

	if l.MaxSupervisedServices <= 0 {
		l.MaxSupervisedServices = defaults.MaxSupervisedServices
	}

	return l
}

type Admission struct {
	mu                sync.Mutex
	maxConcurrentExec int
	maxExecPerPlugin  int
	totalExec         int
	pluginExec        map[string]int
	// pluginRunning counts the calls whose process has not ended. pluginExec counts the reservations, which also
	// cover writing the answer to the client; only the limits read that one.
	pluginRunning map[string]int
	idleWaiters   map[string][]chan struct{}
}

type Reservation struct {
	admission *Admission
	pluginID  string
	kind      reservationKind
	once      sync.Once
	runEnded  sync.Once
}

type reservationKind uint8

const reservationExec reservationKind = iota + 1

func NewAdmission(limits Limits) *Admission {
	return &Admission{
		maxConcurrentExec: limits.MaxConcurrentExecTotal,
		maxExecPerPlugin:  limits.MaxConcurrentExecPerPlugin,
		pluginExec:        make(map[string]int),
		pluginRunning:     make(map[string]int),
		idleWaiters:       make(map[string][]chan struct{}),
	}
}

func (a *Admission) TryAcquireExec(pluginID string) (*Reservation, bool) {
	a.mu.Lock()

	defer a.mu.Unlock()

	if a.totalExec >= a.maxConcurrentExec {
		return nil, false
	}

	if a.pluginExec[pluginID] >= a.maxExecPerPlugin {
		return nil, false
	}

	a.totalExec++
	a.pluginExec[pluginID]++
	a.pluginRunning[pluginID]++

	return &Reservation{admission: a, pluginID: pluginID, kind: reservationExec}, true
}

// Release gives the slot back: the call is over, its answer included. It also ends the run if the caller did not.
func (r *Reservation) Release() {
	if r == nil || r.admission == nil {
		return
	}

	r.EndRun()

	r.once.Do(func() {
		r.admission.mu.Lock()

		defer r.admission.mu.Unlock()

		r.admission.totalExec--
		r.admission.pluginExec[r.pluginID]--

		if r.admission.pluginExec[r.pluginID] == 0 {
			delete(r.admission.pluginExec, r.pluginID)
		}
	})
}

// EndRun says that the call's process has ended, whatever the client does with the answer. The slot stays taken until
// Release, so the limits on processes and on answers waiting for a client do not change; only a wait for the plugin to
// be idle (WaitExecIdle) stops counting the call.
func (r *Reservation) EndRun() {
	if r == nil || r.admission == nil {
		return
	}

	r.runEnded.Do(func() {
		r.admission.mu.Lock()

		defer r.admission.mu.Unlock()

		r.admission.pluginRunning[r.pluginID]--

		if r.admission.pluginRunning[r.pluginID] == 0 {
			delete(r.admission.pluginRunning, r.pluginID)

			for _, waiter := range r.admission.idleWaiters[r.pluginID] {
				close(waiter)
			}

			delete(r.admission.idleWaiters, r.pluginID)
		}
	})
}

// WaitExecIdle blocks until no exec call of pluginID has a running process and reports true, or reports false when
// ctx ends first. A call whose process has ended counts as ended even while its answer waits for a client. It does
// not stop new reservations: the caller closes the plugin's traffic gate before waiting.
func (a *Admission) WaitExecIdle(ctx context.Context, pluginID string) bool {
	a.mu.Lock()

	if a.pluginRunning[pluginID] == 0 {
		a.mu.Unlock()

		return true
	}

	waiter := make(chan struct{})
	a.idleWaiters[pluginID] = append(a.idleWaiters[pluginID], waiter)

	a.mu.Unlock()

	select {
	case <-waiter:
		return true
	case <-ctx.Done():
		return false
	}
}

func (a *Admission) Snapshot() (execTotal int, perPlugin map[string]int) {
	a.mu.Lock()

	defer a.mu.Unlock()

	perPlugin = make(map[string]int, len(a.pluginExec))

	for pluginID, count := range a.pluginExec {
		perPlugin[pluginID] = count
	}

	return a.totalExec, perPlugin
}
