package main

import (
	"context"
	"net/http"
	"time"

	"mndwd/internal/clientlinks"
)

// clientLinksAssembly is the connection memory: its file, its HTTP route and the poller that keeps it current.
type clientLinksAssembly struct {
	poller *clientlinks.Poller
	done   chan struct{}
	cancel context.CancelFunc
}

// assembleClientLinks opens the memory and mounts its route on the access mux. The route answers without a session
// service (state `off`, and DELETE still forgets); the poller exists only with one.
func assembleClientLinks(core daemonCore, accessMux *http.ServeMux, session rciSessionAssembly) *clientLinksAssembly {
	store := clientlinks.OpenStore(core.cfg.ClientLinksFile(), time.Now(), core.logger)
	active := func() bool { return false }

	if session.service != nil {
		active = session.service.SessionPresent
	}

	clientlinks.NewHandler(store, active, core.logger).Register(accessMux)

	if session.service == nil {
		return &clientLinksAssembly{}
	}

	ticker := time.NewTicker(clientlinks.ReadInterval)
	wake := make(chan struct{}, 1)
	unsubscribe := session.service.SubscribeMutations(func() {
		select {
		case wake <- struct{}{}:
		default:
		}
	})

	return &clientLinksAssembly{
		poller: clientlinks.NewPoller(clientlinks.PollerConfig{
			Store:      store,
			Do:         session.service.Do,
			Active:     active,
			Ticker:     ticker.C,
			StopTicker: func() { ticker.Stop(); unsubscribe() },
			Wake:       wake,
			Logger:     core.logger,
		}),
	}
}

// start runs the poller until ctx ends. It does nothing without a poller and on a second call.
func (a *clientLinksAssembly) start(ctx context.Context) {
	if a == nil || a.poller == nil || a.done != nil {
		return
	}

	runCtx, cancel := context.WithCancel(ctx)

	a.cancel = cancel
	a.done = make(chan struct{})

	go func() {
		defer close(a.done)

		a.poller.Run(runCtx)
	}()
}

// close stops the poller and waits, within ctx, for its final write.
func (a *clientLinksAssembly) close(ctx context.Context) error {
	if a == nil || a.done == nil {
		return nil
	}

	a.cancel()

	select {
	case <-a.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
