package main

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"

	"mndwd/internal/clientlinks"
	"mndwd/internal/events"
)

// maxClientNameCodePoints bounds the name of a new client: a DHCP host name is chosen by whoever joins the network.
const maxClientNameCodePoints = 128

// clientLinksAssembly is the connection memory: its file, its HTTP route and the poller that keeps it current.
type clientLinksAssembly struct {
	store  *clientlinks.Store
	poller *clientlinks.Poller
	done   chan struct{}
	cancel context.CancelFunc
}

// assembleClientLinks opens the memory and mounts its route on the access mux. The route answers without a session
// service (state `off`, and DELETE still forgets); the poller exists only with one. A client the memory sees for the
// first time is published as `net.client_new`.
func assembleClientLinks(
	core daemonCore,
	accessMux *http.ServeMux,
	session rciSessionAssembly,
	publisher *events.InternalPublisher,
) *clientLinksAssembly {
	store := clientlinks.OpenStore(core.cfg.ClientLinksFile(), time.Now(), core.logger)

	store.OnNewClient(newClientAnnouncer(publisher, core.logger))

	active := func() bool { return false }

	if session.service != nil {
		active = session.service.SessionPresent
	}

	clientlinks.NewHandler(store, active, core.logger).Register(accessMux)

	if session.service == nil {
		return &clientLinksAssembly{store: store}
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
		store: store,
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

// newClientAnnouncer publishes each new client. A publisher that is missing (a test) or refuses an event only costs
// that one event: the memory has already recorded the client.
func newClientAnnouncer(publisher *events.InternalPublisher, logger *slog.Logger) func(clientlinks.NewClient) {
	return func(client clientlinks.NewClient) {
		if publisher == nil {
			return
		}

		if err := publisher.PublishNetClientNew(newClientPayload(client)); err != nil {
			logger.Warn("net.client_new was not published", "error", err)
		}
	}
}

// newClientPayload describes a new client by what its row of the device list had. A part the row did not have is
// absent, never an empty text; the name is cleaned the way the name of a DHCP lease is.
func newClientPayload(client clientlinks.NewClient) contractEvents.NetClientNewPayload {
	payload := contractEvents.NetClientNewPayload{MAC: client.MAC, RandomMAC: client.RandomMAC}

	if name := events.CleanName(client.Name, maxClientNameCodePoints); name != "" {
		payload.Name = &name
	}

	if client.IP != "" {
		payload.IP = &client.IP
	}

	switch client.Link.Kind {
	case clientlinks.KindWiFi:
		link := "wifi"
		payload.Link = &link

		if client.Link.Band != "" {
			band := client.Link.Band + "GHz"
			payload.Band = &band
		}
	case clientlinks.KindWired:
		link := "wired"
		payload.Link = &link
	}

	if client.Link.Node.Kind == clientlinks.NodeExtender && client.Link.Node.CID != "" {
		payload.Node = &client.Link.Node.CID
	}

	return payload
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
