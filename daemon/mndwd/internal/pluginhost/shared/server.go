// Package shared is the control server of the shared host: everything the
// shared host does with its control connection and its tenants, behind the
// Tenant interface, so it is tested with fake tenants and needs no guest.
//
// The package never touches the process: the environment, the signals, the
// exit status and standard error belong to the run package, which builds the
// tenants and calls Serve and Stop.
//
// Nothing shared waits for one tenant. The read loop calls into a running
// tenant only through Kill and a context cancel, both of which return at once;
// every Run has its own goroutine, and a tenant that hangs holds only that
// goroutine and its own entry.
package shared

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"

	"mndwd/internal/pluginhost/control"
)

// Tenant is one plugin's host inside the shared host.
type Tenant interface {
	// Run loads the guest, serves the plugin until ctx ends or the guest dies, and returns after the guest
	// and every child it started are reaped. It calls loaded once, with the guest's pid, after the guest
	// said ready; a Run that returns without calling it is a refused load.
	Run(ctx context.Context, loaded func(pid int)) error
	// Kill ends the guest and its children at once; Run then returns. Kill may come at any time: before Run has
	// started, more than once, or after Run returned. It never blocks, and a Kill that comes before the guest
	// started makes Run return without starting it.
	Kill()
	// Exit is the guest's wait status in control.Exited's form, valid after Run returned past loaded.
	Exit() (code int, signal string)
}

// TenantLogs are the two writers a tenant gets: its host's own lines and its guest's stdout and stderr.
type TenantLogs struct{ Host, Guest io.Writer }

// Config is what a Server needs.
type Config struct {
	// Conn is the control connection, the shared host's end.
	Conn *control.Conn
	// NewTenant builds one tenant from a load. It runs on the read loop and must be fast: no guest is
	// started here.
	NewTenant func(control.Load, TenantLogs) (Tenant, error)
	// DescriptorLimit is the current soft descriptor limit.
	DescriptorLimit uint64
	// TenantDescriptors is the descriptor cap of one tenant: what its host's limiter allows. The budget counts
	// every load for this many.
	TenantDescriptors uint64
	// Logf receives the shared host's own lines (its standard error). It may be nil.
	Logf func(string)
}

// Server serves one control connection.
type Server struct {
	config Config

	mu       sync.Mutex
	entries  map[string]*entry
	stopping bool

	running sync.WaitGroup
	gone    atomic.Bool // the connection ended: a failed send is no news
}

// entry is one tenant, from its load to its last message.
type entry struct {
	plugin   string
	tenant   Tenant
	cancel   context.CancelFunc
	hostLog  *relay
	guestLog *relay
	loaded   atomic.Bool
	lastSent chan struct{} // closed after the entry's last message
}

// New returns a server for the configured connection.
func New(config Config) *Server {
	return &Server{config: config, entries: map[string]*entry{}}
}

// read is one result of the receiving goroutine.
type read struct {
	message   control.Message
	err       error
	handshake bool
}

// Serve sends the hello, reads the daemon's, and then serves loads and orders
// until the connection ends. It returns nil on EOF and an error on a failed
// handshake, a protocol error or the end of ctx. It kills every tenant first
// and returns after their Runs did. ctx is the parent of every tenant's
// context.
func (s *Server) Serve(ctx context.Context) error {
	if err := s.config.Conn.Send(control.Hello{Version: control.Version}); err != nil {
		return fmt.Errorf("send hello: %w", err)
	}

	reads := make(chan read)
	finished := make(chan struct{})

	defer close(finished)

	go s.receive(reads, finished)

	for {
		var next read

		select {
		case <-ctx.Done():
			s.endOfService()

			return ctx.Err()
		case next = <-reads:
		}

		if next.err != nil {
			s.endOfService()

			switch {
			case next.handshake:
				return fmt.Errorf("control handshake: %w", next.err)
			case errors.Is(next.err, io.EOF):
				return nil
			default:
				return fmt.Errorf("receive control message: %w", next.err)
			}
		}

		switch message := next.message.(type) {
		case control.Load:
			s.load(ctx, message)
		case control.Unload:
			s.order(message.Plugin, false)
		case control.Kill:
			s.order(message.Plugin, true)
		default:
			s.endOfService()

			return fmt.Errorf("unexpected control message %T from the daemon", message)
		}
	}
}

// receive reads the daemon's hello and then its messages. Receive cannot be
// interrupted, so this goroutine ends with the connection.
func (s *Server) receive(reads chan<- read, finished <-chan struct{}) {
	deliver := func(next read) bool {
		select {
		case reads <- next:
			return next.err == nil
		case <-finished:
			return false
		}
	}

	if err := s.config.Conn.ExpectHello(); err != nil {
		deliver(read{err: err, handshake: true})

		return
	}

	for {
		message, err := s.config.Conn.Receive()

		if !deliver(read{message: message, err: err}) {
			return
		}
	}
}

// endOfService kills every tenant and waits for their Runs.
func (s *Server) endOfService() {
	s.gone.Store(true)

	s.mu.Lock()

	s.stopping = true

	entries := make([]*entry, 0, len(s.entries))

	for _, e := range s.entries {
		entries = append(entries, e)
	}

	s.mu.Unlock()

	for _, e := range entries {
		e.tenant.Kill()
		e.cancel()
	}

	s.running.Wait()
}

// Stop unloads every tenant, which is the graceful end of each, and returns
// when each has sent its last message; with no tenant it returns at once.
// Loads that come meanwhile are refused. A ctx that ends first ends the wait.
func (s *Server) Stop(ctx context.Context) error {
	s.mu.Lock()

	s.stopping = true

	entries := make([]*entry, 0, len(s.entries))

	for _, e := range s.entries {
		entries = append(entries, e)
	}

	s.mu.Unlock()

	for _, e := range entries {
		e.cancel()
	}

	for _, e := range entries {
		select {
		case <-e.lastSent:
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	return nil
}

func (s *Server) logf(format string, args ...any) {
	if s.config.Logf != nil {
		s.config.Logf(fmt.Sprintf(format, args...))
	}
}

func (s *Server) sendLog(message control.Log) error {
	return s.config.Conn.Send(message)
}

// sendOrLog sends a message the shared host cannot do without, and says so
// when it fails while the connection is still believed to be up.
func (s *Server) sendOrLog(message control.Message, what string) {
	if err := s.config.Conn.Send(message); err != nil && !s.gone.Load() {
		s.logf("send %s: %v", what, err)
	}
}

func oneLine(text string) string {
	return strings.Join(strings.Fields(text), " ")
}

// refuse answers a load with a reason. The daemon waits for this message, so
// the reason is never blank: control would not encode it.
func (s *Server) refuse(plugin, reason string) {
	reason = oneLine(reason)

	if reason == "" {
		reason = "load refused"
	}

	s.sendOrLog(control.Loaded{Plugin: plugin, Reason: reason}, "refusal of "+plugin)
}

// load handles one load on the read loop. The read loop is the only writer of
// the entry table besides a finished tenant's removal, so a check made here
// holds until the registration below.
func (s *Server) load(parent context.Context, message control.Load) {
	s.mu.Lock()

	reason := ""

	switch {
	case s.stopping:
		reason = "shared host is stopping"
	case s.entries[message.Plugin] != nil:
		reason = "plugin is already loaded"
	default:
		reason = budgetRefusal(len(s.entries), s.config.TenantDescriptors, s.config.DescriptorLimit)
	}

	s.mu.Unlock()

	if reason != "" {
		s.refuse(message.Plugin, reason)

		return
	}

	hostLog := newRelay(message.Plugin, s.sendLog)
	guestLog := newRelay(message.Plugin, s.sendLog)

	tenant, err := s.config.NewTenant(message, TenantLogs{Host: hostLog, Guest: guestLog})
	if err != nil {
		hostLog.Close()
		guestLog.Close()
		s.refuse(message.Plugin, err.Error())

		return
	}

	ctx, cancel := context.WithCancel(parent)

	e := &entry{
		plugin:   message.Plugin,
		tenant:   tenant,
		cancel:   cancel,
		hostLog:  hostLog,
		guestLog: guestLog,
		lastSent: make(chan struct{}),
	}

	s.mu.Lock()

	if s.stopping {
		s.mu.Unlock()
		cancel()
		hostLog.Close()
		guestLog.Close()
		s.refuse(message.Plugin, "shared host is stopping")

		return
	}

	s.entries[message.Plugin] = e

	s.running.Add(1)

	s.mu.Unlock()

	go s.runTenant(ctx, e)
}

// order applies an unload or a kill to the entry of that plugin, which may
// still be loading, and ignores it when there is none: the guest may have
// exited while the order was on its way. Neither call waits for the tenant.
func (s *Server) order(plugin string, kill bool) {
	s.mu.Lock()

	e := s.entries[plugin]

	s.mu.Unlock()

	if e == nil {
		return
	}

	if kill {
		e.tenant.Kill()
	}

	e.cancel()
}

// ready is the tenant's loaded callback.
func (s *Server) ready(e *entry, pid int) {
	if e.loaded.Load() {
		return
	}

	// A guest with no pid cannot be named to the daemon. End this load: Run
	// then returns without having been loaded, which is a refusal, and the
	// guest is not left running with nobody to unload it.
	if pid <= 0 {
		s.logf("%s reported pid %d: ending the load", e.plugin, pid)

		e.tenant.Kill()
		e.cancel()

		return
	}

	// The lines the tenant wrote before it was ready, a partial one included,
	// go out before loaded.
	e.hostLog.Flush()
	e.guestLog.Flush()

	if err := s.config.Conn.Send(control.Loaded{Plugin: e.plugin, Pid: pid}); err != nil {
		if !s.gone.Load() {
			s.logf("send loaded for %s: %v", e.plugin, err)
		}

		return
	}

	e.loaded.Store(true)
}

// runTenant is one tenant's goroutine, from Run to its last message.
func (s *Server) runTenant(ctx context.Context, e *entry) {
	defer s.running.Done()

	defer close(e.lastSent)

	err := e.tenant.Run(ctx, func(pid int) { s.ready(e, pid) })

	e.cancel()

	// A failure after ready would otherwise leave only an exit status. The
	// context's own end is how an unload ends Run: not news.
	if err != nil && e.loaded.Load() && !errors.Is(err, context.Canceled) {
		_, _ = fmt.Fprintf(e.hostLog, "host: %v\n", err)
	}

	// What the tenant wrote during its shutdown comes before its last message.
	e.hostLog.Close()
	e.guestLog.Close()

	// The entry goes before the last message: the daemon may load the plugin
	// again the moment it reads exited.
	s.mu.Lock()
	delete(s.entries, e.plugin)
	s.mu.Unlock()

	if e.loaded.Load() {
		code, signal := e.tenant.Exit()

		// control accepts a signal only with code -1.
		if signal != "" {
			code = -1
		}

		s.sendOrLog(control.Exited{Plugin: e.plugin, Code: code, Signal: signal}, "exited for "+e.plugin)

		return
	}

	reason := "guest ended before ready"

	if err != nil {
		reason = err.Error()
	}

	s.refuse(e.plugin, reason)
}
