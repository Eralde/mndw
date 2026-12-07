//go:build unix

package shared

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/pluginhost/control"
)

const (
	arrives     = time.Second
	doesNotCome = 200 * time.Millisecond
)

// fakeTenant is a tenant whose Run is a script.
type fakeTenant struct {
	plugin string
	logs   TenantLogs
	script script

	killed   chan struct{}
	killOnce sync.Once
	ctxEnded atomic.Bool
	runDone  atomic.Bool

	mu     sync.Mutex
	code   int
	signal string
}

type script func(ctx context.Context, loaded func(int), f *fakeTenant) error

func (f *fakeTenant) Run(ctx context.Context, loaded func(int)) error {
	defer f.runDone.Store(true)

	return f.script(ctx, loaded, f)
}

func (f *fakeTenant) Kill() {
	f.killOnce.Do(func() { close(f.killed) })
}

func (f *fakeTenant) Exit() (int, string) {
	f.mu.Lock()

	defer f.mu.Unlock()

	return f.code, f.signal
}

func (f *fakeTenant) setExit(code int, signal string) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.code, f.signal = code, signal
}

// waitEnd blocks until the context ends or the tenant is killed, and records
// which one it was.
func (f *fakeTenant) waitEnd(ctx context.Context) {
	select {
	case <-ctx.Done():
		f.ctxEnded.Store(true)
	case <-f.killed:
	}

	// A kill is followed by a cancel, so both may be ready: the kill wins.
	select {
	case <-f.killed:
		f.setExit(-1, "killed")
	default:
	}
}

// serveUntilEnded reports ready and runs until it is unloaded or killed.
func serveUntilEnded(pid int) script {
	return func(ctx context.Context, loaded func(int), f *fakeTenant) error {
		loaded(pid)
		f.waitEnd(ctx)

		return nil
	}
}

type incoming struct {
	message control.Message
	err     error
}

type harness struct {
	t         *testing.T
	daemon    *control.Conn
	daemonEnd net.Conn
	server    *Server
	served    chan error
	incoming  chan incoming

	mu       sync.Mutex
	scripts  map[string]script
	failures map[string]error
	tenants  map[string]*fakeTenant
	loads    map[string]control.Load
	built    map[string]int
	logs     []string
}

type options struct {
	limit    uint64
	scripts  map[string]script
	failures map[string]error
	// wrapHost, when set, wraps the shared host's end of the connection.
	wrapHost func(h *harness, conn net.Conn) io.ReadWriter
}

func socketPair(t *testing.T) (net.Conn, net.Conn) {
	t.Helper()

	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatalf("socketpair: %v", err)
	}

	ends := make([]net.Conn, 0, 2)

	for _, fd := range fds {
		file := os.NewFile(uintptr(fd), "control")

		conn, err := net.FileConn(file)

		_ = file.Close()

		if err != nil {
			t.Fatalf("wrap socket: %v", err)
		}

		t.Cleanup(func() { _ = conn.Close() })

		ends = append(ends, conn)
	}

	return ends[0], ends[1]
}

// newBareHarness builds the server and the daemon's end without starting
// Serve or the handshake.
func newBareHarness(t *testing.T, opts options) *harness {
	t.Helper()

	daemonEnd, hostEnd := socketPair(t)

	h := &harness{
		t:         t,
		daemon:    control.NewConn(daemonEnd),
		daemonEnd: daemonEnd,
		served:    make(chan error, 1),
		incoming:  make(chan incoming, 4096),
		scripts:   opts.scripts,
		failures:  opts.failures,
		tenants:   map[string]*fakeTenant{},
		loads:     map[string]control.Load{},
		built:     map[string]int{},
	}

	limit := opts.limit

	if limit == 0 {
		limit = 1 << 20
	}

	var hostStream io.ReadWriter = hostEnd

	if opts.wrapHost != nil {
		hostStream = opts.wrapHost(h, hostEnd)
	}

	h.server = New(Config{
		Conn:            control.NewConn(hostStream),
		NewTenant:       h.newTenant,
		DescriptorLimit: limit,
		// The cap of a tenant's limiter in run; the budget rows below count with it.
		TenantDescriptors: 128,
		Logf: func(line string) {
			h.mu.Lock()

			defer h.mu.Unlock()

			h.logs = append(h.logs, line)
		},
	})

	return h
}

func (h *harness) startServe() {
	h.t.Helper()

	go func() { h.served <- h.server.Serve(context.Background()) }()

	h.t.Cleanup(func() {
		_ = h.daemonEnd.Close()

		select {
		case err := <-h.served:
			h.served <- err
		case <-time.After(5 * time.Second):
			h.t.Error("Serve did not return after the connection closed")
		}
	})
}

func (h *harness) startReader() {
	go func() {
		for {
			message, err := h.daemon.Receive()
			h.incoming <- incoming{message: message, err: err}

			if err != nil {
				return
			}
		}
	}()
}

// newHarness starts Serve and completes the handshake as the daemon does.
func newHarness(t *testing.T, opts options) *harness {
	t.Helper()

	h := newBareHarness(t, opts)

	h.startServe()

	if err := h.daemon.ExpectHello(); err != nil {
		t.Fatalf("host's hello: %v", err)
	}

	if err := h.daemon.Send(control.Hello{Version: control.Version}); err != nil {
		t.Fatalf("daemon's hello: %v", err)
	}

	h.startReader()

	return h
}

func (h *harness) newTenant(load control.Load, logs TenantLogs) (Tenant, error) {
	h.mu.Lock()

	defer h.mu.Unlock()

	h.built[load.Plugin]++
	h.loads[load.Plugin] = load

	if err := h.failures[load.Plugin]; err != nil {
		return nil, err
	}

	run := h.scripts[load.Plugin]

	if run == nil {
		run = serveUntilEnded(4242)
	}

	f := &fakeTenant{plugin: load.Plugin, logs: logs, script: run, killed: make(chan struct{})}

	h.tenants[load.Plugin] = f

	return f, nil
}

func (h *harness) tenant(plugin string) *fakeTenant {
	h.mu.Lock()

	defer h.mu.Unlock()

	return h.tenants[plugin]
}

func (h *harness) buildCount(plugin string) int {
	h.mu.Lock()

	defer h.mu.Unlock()

	return h.built[plugin]
}

func (h *harness) load(plugin string) {
	h.t.Helper()

	err := h.daemon.Send(control.Load{
		Plugin: plugin,
		Args:   []string{"--plugin", plugin},
		Env:    map[string]string{"MNDW_PLUGIN_ID": plugin},
	})
	if err != nil {
		h.t.Fatalf("send load %s: %v", plugin, err)
	}
}

func (h *harness) send(message control.Message) {
	h.t.Helper()

	if err := h.daemon.Send(message); err != nil {
		h.t.Fatalf("send %T: %v", message, err)
	}
}

func (h *harness) expect() control.Message {
	h.t.Helper()

	select {
	case next := <-h.incoming:
		if next.err != nil {
			h.t.Fatalf("connection ended while waiting for a message: %v", next.err)
		}

		return next.message
	case <-time.After(arrives):
		h.t.Fatal("no message within 1 s")

		return nil
	}
}

func (h *harness) expectNone() {
	h.t.Helper()

	select {
	case next := <-h.incoming:
		h.t.Fatalf("unexpected message %#v (error %v)", next.message, next.err)
	case <-time.After(doesNotCome):
	}
}

func (h *harness) expectLoaded(plugin string) control.Loaded {
	h.t.Helper()

	message := h.expect()

	loaded, ok := message.(control.Loaded)

	if !ok || loaded.Plugin != plugin {
		h.t.Fatalf("got %#v, want loaded for %s", message, plugin)
	}

	return loaded
}

func (h *harness) expectRunning(plugin string, pid int) {
	h.t.Helper()

	if loaded := h.expectLoaded(plugin); loaded.Reason != "" || loaded.Pid != pid {
		h.t.Fatalf("got %#v, want loaded with pid %d", loaded, pid)
	}
}

func (h *harness) expectRefused(plugin string) string {
	h.t.Helper()

	loaded := h.expectLoaded(plugin)

	if loaded.Reason == "" {
		h.t.Fatalf("load of %s was accepted, want a refusal", plugin)
	}

	return loaded.Reason
}

func (h *harness) expectExited(plugin string) control.Exited {
	h.t.Helper()

	message := h.expect()

	exited, ok := message.(control.Exited)

	if !ok || exited.Plugin != plugin {
		h.t.Fatalf("got %#v, want exited for %s", message, plugin)
	}

	return exited
}

func (h *harness) expectLog(plugin, line string) {
	h.t.Helper()

	message := h.expect()

	log, ok := message.(control.Log)

	if !ok || log.Plugin != plugin || log.Line != line {
		h.t.Fatalf("got %#v, want log %q for %s", message, line, plugin)
	}
}

// loadRunning loads a plugin that serves until ended and waits for its loaded.
func (h *harness) loadRunning(plugin string) {
	h.t.Helper()

	h.load(plugin)
	h.expectRunning(plugin, 4242)
}

func TestHelloComesFirst(t *testing.T) {
	h := newBareHarness(t, options{})

	h.startServe()

	// The daemon has sent nothing: the host's hello does not wait for it.
	message, err := h.daemon.Receive()
	if err != nil {
		t.Fatalf("receive: %v", err)
	}

	hello, ok := message.(control.Hello)

	if !ok || hello.Version != control.Version {
		t.Fatalf("first message is %#v, want hello with version %d", message, control.Version)
	}

	h.send(control.Hello{Version: control.Version})
	h.startReader()
	h.expectNone()

	h.load("alpha")
	h.expectRunning("alpha", 4242)
}

func TestVersionMismatchEndsServe(t *testing.T) {
	h := newBareHarness(t, options{})

	h.startServe()

	if err := h.daemon.ExpectHello(); err != nil {
		t.Fatalf("host's hello: %v", err)
	}

	h.send(control.Hello{Version: control.Version + 1})

	// A load behind the wrong hello must not be served.
	h.load("alpha")

	select {
	case err := <-h.served:
		if !errors.Is(err, control.ErrVersionMismatch) {
			t.Fatalf("Serve returned %v, want a version mismatch", err)
		}

		h.served <- err
	case <-time.After(arrives):
		t.Fatal("Serve did not end on a version mismatch")
	}

	if h.buildCount("alpha") != 0 {
		t.Fatal("a tenant was built after a failed handshake")
	}
}

func TestLoadSendsLoadedWithGuestPid(t *testing.T) {
	h := newHarness(t, options{scripts: map[string]script{"alpha": serveUntilEnded(31337)}})

	want := control.Load{
		Plugin: "alpha",
		Args:   []string{"--plugin-dir", "/p/alpha", "--", "mode"},
		Env:    map[string]string{"PATH": "/bin", "MNDW_PLUGIN_ID": "alpha"},
	}

	h.send(want)
	h.expectRunning("alpha", 31337)

	h.mu.Lock()

	got := h.loads["alpha"]

	h.mu.Unlock()

	if got.Plugin != want.Plugin || strings.Join(got.Args, " ") != strings.Join(want.Args, " ") ||
		got.Env["PATH"] != "/bin" || got.Env["MNDW_PLUGIN_ID"] != "alpha" {
		t.Fatalf("tenant was built from %#v, want %#v", got, want)
	}

	h.expectNone()
}

func TestLogLinesComeBeforeLoaded(t *testing.T) {
	h := newHarness(t, options{scripts: map[string]script{
		"alpha": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			_, _ = f.logs.Host.Write([]byte("host says hi\n"))
			_, _ = f.logs.Guest.Write([]byte("guest says hi\n"))
			// Lines that have no newline yet when ready comes, one per source.
			_, _ = f.logs.Host.Write([]byte("host partial"))
			_, _ = f.logs.Guest.Write([]byte("guest partial"))

			loaded(7)
			f.waitEnd(ctx)

			return nil
		},
	}})

	h.load("alpha")
	h.expectLog("alpha", "host says hi")
	h.expectLog("alpha", "guest says hi")
	h.expectLog("alpha", "host partial")
	h.expectLog("alpha", "guest partial")
	h.expectRunning("alpha", 7)
	h.expectNone()
}

func TestExitedComesLast(t *testing.T) {
	h := newHarness(t, options{scripts: map[string]script{
		"alpha": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			loaded(7)
			f.waitEnd(ctx)

			_, _ = f.logs.Host.Write([]byte("shutting down\n"))
			_, _ = f.logs.Guest.Write([]byte("guest tail"))

			f.setExit(3, "")

			return nil
		},
	}})

	h.load("alpha")
	h.expectRunning("alpha", 7)

	h.send(control.Unload{Plugin: "alpha"})

	h.expectLog("alpha", "shutting down")
	h.expectLog("alpha", "guest tail")

	if exited := h.expectExited("alpha"); exited.Code != 3 || exited.Signal != "" {
		t.Fatalf("got %#v, want code 3", exited)
	}

	h.expectNone()
}

func TestExitedCarriesWaitStatus(t *testing.T) {
	h := newHarness(t, options{})

	h.loadRunning("alpha")
	h.send(control.Kill{Plugin: "alpha"})

	if exited := h.expectExited("alpha"); exited.Code != -1 || exited.Signal != "killed" {
		t.Fatalf("got %#v, want code -1 and signal killed", exited)
	}
}

func TestTenantThatEndsBeforeReadyIsARefusal(t *testing.T) {
	h := newHarness(t, options{scripts: map[string]script{
		"alpha": func(_ context.Context, _ func(int), f *fakeTenant) error {
			_, _ = f.logs.Guest.Write([]byte("guest cannot start\n"))

			return errors.New("guest failed to start")
		},
		"beta": func(context.Context, func(int), *fakeTenant) error { return nil },
	}})

	h.load("alpha")
	h.expectLog("alpha", "guest cannot start")

	if reason := h.expectRefused("alpha"); reason != "guest failed to start" {
		t.Fatalf("reason is %q, want the Run error", reason)
	}

	h.expectNone()

	h.load("beta")

	if reason := h.expectRefused("beta"); reason != "guest ended before ready" {
		t.Fatalf("reason is %q, want the plain one", reason)
	}

	h.expectNone()
}

func TestNewTenantFailureIsARefusal(t *testing.T) {
	h := newHarness(t, options{failures: map[string]error{"alpha": errors.New("bad\narguments")}})

	h.load("alpha")

	if reason := h.expectRefused("alpha"); reason != "bad arguments" {
		t.Fatalf("reason is %q, want the error text", reason)
	}

	h.expectNone()

	// The refusal registered nothing: the plugin can be loaded again.
	h.mu.Lock()
	delete(h.failures, "alpha")
	h.mu.Unlock()

	h.load("alpha")
	h.expectRunning("alpha", 4242)
}

func TestSecondLoadOfSamePluginIsRefused(t *testing.T) {
	release := make(chan struct{})

	h := newHarness(t, options{scripts: map[string]script{
		"slow": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			select {
			case <-release:
			case <-ctx.Done():
				return ctx.Err()
			}

			loaded(9)
			f.waitEnd(ctx)

			return nil
		},
	}})

	h.loadRunning("alpha")

	h.load("alpha")

	if reason := h.expectRefused("alpha"); reason != "plugin is already loaded" {
		t.Fatalf("reason is %q", reason)
	}

	// A plugin that is still loading counts too.
	h.load("slow")
	h.load("slow")

	if reason := h.expectRefused("slow"); reason != "plugin is already loaded" {
		t.Fatalf("reason for the loading one is %q", reason)
	}

	close(release)
	h.expectRunning("slow", 9)
	h.expectNone()

	if h.buildCount("alpha") != 1 || h.buildCount("slow") != 1 {
		t.Fatalf("tenants built: alpha %d, slow %d, want one each", h.buildCount("alpha"), h.buildCount("slow"))
	}

	if h.tenant("alpha").ctxEnded.Load() {
		t.Fatal("the refusal ended the running tenant")
	}
}

func TestLoadAfterExitedIsAccepted(t *testing.T) {
	h := newHarness(t, options{})

	for round := range 30 {
		h.load("alpha")
		h.expectRunning("alpha", 4242)

		h.send(control.Unload{Plugin: "alpha"})
		h.expectExited("alpha")

		// The next load goes out as soon as exited is read: the entry must be gone.
		if round == 29 {
			h.expectNone()
		}
	}
}

func TestLoadBeyondDescriptorBudgetFailsThatPluginOnly(t *testing.T) {
	// Two tenants fit in 2*128+64 = 320; the third needs 448.
	h := newHarness(t, options{limit: 320})

	h.loadRunning("alpha")
	h.loadRunning("beta")

	h.load("gamma")

	want := "descriptor budget: 3 tenants of 128 and a reserve of 64 exceed the limit 320"

	if reason := h.expectRefused("gamma"); reason != want {
		t.Fatalf("reason is %q, want %q", reason, want)
	}

	if h.buildCount("gamma") != 0 {
		t.Fatal("NewTenant was called for a load the budget refused")
	}

	h.expectNone()

	h.send(control.Unload{Plugin: "alpha"})
	h.expectExited("alpha")
	h.send(control.Unload{Plugin: "beta"})
	h.expectExited("beta")

	// The budget counts live entries only.
	h.load("gamma")
	h.expectRunning("gamma", 4242)
}

func TestUnloadCancelsOnlyThatTenant(t *testing.T) {
	h := newHarness(t, options{})

	h.loadRunning("alpha")
	h.loadRunning("beta")

	h.send(control.Unload{Plugin: "alpha"})
	h.expectExited("alpha")
	h.expectNone()

	if !h.tenant("alpha").ctxEnded.Load() {
		t.Fatal("alpha's context was not canceled")
	}

	if h.tenant("beta").ctxEnded.Load() {
		t.Fatal("beta's context was canceled by alpha's unload")
	}

	select {
	case <-h.tenant("alpha").killed:
		t.Fatal("an unload called Kill")
	default:
	}
}

func TestKillCallsTenantKill(t *testing.T) {
	h := newHarness(t, options{})

	h.loadRunning("alpha")
	h.loadRunning("beta")

	h.send(control.Kill{Plugin: "alpha"})

	select {
	case <-h.tenant("alpha").killed:
	case <-time.After(arrives):
		t.Fatal("Kill was not called")
	}

	h.expectExited("alpha")
	h.expectNone()

	select {
	case <-h.tenant("beta").killed:
		t.Fatal("beta was killed by alpha's kill")
	default:
	}
}

func TestOrderDuringLoadAppliesToThatLoad(t *testing.T) {
	// The tenant is still loading when the order arrives; it ends only on the order.
	loading := func(ctx context.Context, _ func(int), f *fakeTenant) error {
		select {
		case <-ctx.Done():
			f.ctxEnded.Store(true)
		case <-f.killed:
		}

		return errors.New("ended while loading")
	}

	for name, order := range map[string]control.Message{
		"unload": control.Unload{Plugin: "alpha"},
		"kill":   control.Kill{Plugin: "alpha"},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, options{scripts: map[string]script{"alpha": loading}})

			h.load("alpha")
			h.send(order)

			if reason := h.expectRefused("alpha"); reason != "ended while loading" {
				t.Fatalf("reason is %q", reason)
			}

			h.expectNone()

			// The entry is gone: the plugin loads again.
			h.load("alpha")
			h.send(order)
			h.expectRefused("alpha")
		})
	}
}

func TestOrderForUnknownPluginIsIgnored(t *testing.T) {
	h := newHarness(t, options{})

	h.send(control.Unload{Plugin: "ghost"})
	h.send(control.Kill{Plugin: "ghost"})
	h.expectNone()

	h.loadRunning("alpha")
	h.send(control.Unload{Plugin: "alpha"})
	h.expectExited("alpha")

	// The guest has exited while the order was on its way.
	h.send(control.Unload{Plugin: "alpha"})
	h.send(control.Kill{Plugin: "alpha"})
	h.expectNone()

	select {
	case <-h.tenant("alpha").killed:
		t.Fatal("a kill for an exited plugin reached its tenant")
	default:
	}

	h.loadRunning("beta")
}

func TestStuckTenantHoldsNoSharedWriter(t *testing.T) {
	never := make(chan struct{})

	h := newHarness(t, options{
		scripts: map[string]script{
			"stuck": func(_ context.Context, loaded func(int), _ *fakeTenant) error {
				loaded(5)
				<-never // ignores its context and Kill

				return nil
			},
			"beta": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
				_, _ = f.logs.Host.Write([]byte("beta is fine\n"))

				loaded(6)
				f.waitEnd(ctx)

				return nil
			},
		},
		failures: map[string]error{"gamma": errors.New("no such plugin")},
	})

	t.Cleanup(func() { close(never) })

	h.load("stuck")
	h.expectRunning("stuck", 5)

	h.send(control.Unload{Plugin: "stuck"})
	h.send(control.Kill{Plugin: "stuck"})

	h.load("beta")
	h.expectLog("beta", "beta is fine")
	h.expectRunning("beta", 6)

	h.load("gamma")

	if reason := h.expectRefused("gamma"); reason != "no such plugin" {
		t.Fatalf("reason is %q", reason)
	}

	h.send(control.Unload{Plugin: "beta"})
	h.expectExited("beta")

	h.expectNone()
}

func TestTwoTenantsLogLinesKeepTheirTags(t *testing.T) {
	const perSource = 200

	writer := func(plugin string) script {
		return func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			loaded(11)

			var wg sync.WaitGroup

			for source, out := range map[string]interface{ Write([]byte) (int, error) }{
				"host": f.logs.Host, "guest": f.logs.Guest,
			} {
				wg.Add(1)

				go func() {
					defer wg.Done()

					for n := range perSource {
						_, _ = fmt.Fprintf(out, "%s/%s/%d\n", plugin, source, n)
					}
				}()
			}

			wg.Wait()
			f.waitEnd(ctx)

			return nil
		}
	}

	h := newHarness(t, options{scripts: map[string]script{"alpha": writer("alpha"), "beta": writer("beta")}})

	h.load("alpha")
	h.load("beta")

	next := map[string]int{}
	loaded := 0

	for loaded < 2 || len(next) < 4 || sum(next) < 4*perSource {
		switch message := h.expect().(type) {
		case control.Loaded:
			loaded++
		case control.Log:
			parts := strings.Split(message.Line, "/")

			if len(parts) != 3 || parts[0] != message.Plugin {
				t.Fatalf("line %q arrived under plugin %q", message.Line, message.Plugin)
			}

			n, err := strconv.Atoi(parts[2])
			key := parts[0] + "/" + parts[1]

			if err != nil || n != next[key] {
				t.Fatalf("line %q is out of order, want number %d", message.Line, next[key])
			}

			next[key]++
		default:
			t.Fatalf("unexpected %#v", message)
		}
	}

	h.expectNone()
}

func sum(counts map[string]int) int {
	total := 0

	for _, count := range counts {
		total += count
	}

	return total
}

func TestStopUnloadsEveryTenantThenReturns(t *testing.T) {
	proceed := map[string]chan struct{}{"alpha": make(chan struct{}), "beta": make(chan struct{})}
	scripts := map[string]script{}

	for plugin, gate := range proceed {
		scripts[plugin] = func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			loaded(4242)
			f.waitEnd(ctx)
			<-gate

			return nil
		}
	}

	h := newHarness(t, options{scripts: scripts})

	h.loadRunning("alpha")
	h.loadRunning("beta")

	stopped := make(chan error, 1)

	go func() { stopped <- h.server.Stop(context.Background()) }()

	// Both tenants are unloaded, not killed.
	deadline := time.After(arrives)

	for _, plugin := range []string{"alpha", "beta"} {
		for !h.tenant(plugin).ctxEnded.Load() {
			select {
			case <-deadline:
				t.Fatalf("Stop did not unload %s", plugin)
			case <-time.After(time.Millisecond):
			}
		}
	}

	select {
	case <-stopped:
		t.Fatal("Stop returned before any tenant sent its last message")
	case <-time.After(doesNotCome):
	}

	// A load that comes while the host stops is refused.
	h.load("gamma")

	if reason := h.expectRefused("gamma"); reason == "" {
		t.Fatal("load during stop has no reason")
	}

	close(proceed["alpha"])
	h.expectExited("alpha")

	select {
	case <-stopped:
		t.Fatal("Stop returned while beta had not sent its last message")
	case <-time.After(doesNotCome):
	}

	close(proceed["beta"])
	h.expectExited("beta")

	select {
	case err := <-stopped:
		if err != nil {
			t.Fatalf("Stop: %v", err)
		}
	case <-time.After(arrives):
		t.Fatal("Stop did not return after the last message")
	}

	for _, plugin := range []string{"alpha", "beta"} {
		select {
		case <-h.tenant(plugin).killed:
			t.Fatalf("Stop killed %s", plugin)
		default:
		}
	}
}

func TestStopWithoutTenantsReturnsAtOnce(t *testing.T) {
	h := newHarness(t, options{})

	stopped := make(chan error, 1)

	go func() { stopped <- h.server.Stop(context.Background()) }()

	select {
	case err := <-stopped:
		if err != nil {
			t.Fatalf("Stop: %v", err)
		}
	case <-time.After(arrives):
		t.Fatal("Stop with no tenants did not return at once")
	}

	// A tenant that already exited does not hold Stop either.
	h2 := newHarness(t, options{})

	h2.loadRunning("alpha")
	h2.send(control.Unload{Plugin: "alpha"})
	h2.expectExited("alpha")

	go func() { stopped <- h2.server.Stop(context.Background()) }()

	select {
	case <-stopped:
	case <-time.After(arrives):
		t.Fatal("Stop after the only tenant exited did not return at once")
	}
}

func TestStopEndsWhenItsContextDoes(t *testing.T) {
	never := make(chan struct{})

	h := newHarness(t, options{scripts: map[string]script{
		"stuck": func(_ context.Context, loaded func(int), _ *fakeTenant) error {
			loaded(5)
			<-never

			return nil
		},
	}})

	t.Cleanup(func() { close(never) })

	h.load("stuck")
	h.expectRunning("stuck", 5)

	ctx, cancel := context.WithTimeout(context.Background(), doesNotCome)

	defer cancel()

	if err := h.server.Stop(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Stop returned %v, want the context's error", err)
	}
}

func TestEndOfControlKillsEveryTenant(t *testing.T) {
	h := newHarness(t, options{})

	h.loadRunning("alpha")
	h.loadRunning("beta")

	_ = h.daemonEnd.Close()

	select {
	case err := <-h.served:
		if err != nil {
			t.Fatalf("Serve returned %v on EOF, want nil", err)
		}

		h.served <- err
	case <-time.After(arrives):
		t.Fatal("Serve did not return on EOF")
	}

	for _, plugin := range []string{"alpha", "beta"} {
		tenant := h.tenant(plugin)

		select {
		case <-tenant.killed:
		default:
			t.Fatalf("%s was not killed", plugin)
		}

		if !tenant.runDone.Load() {
			t.Fatalf("Serve returned before %s's Run did", plugin)
		}
	}
}

func TestUnexpectedMessageEndsServe(t *testing.T) {
	h := newHarness(t, options{})

	h.loadRunning("alpha")

	// Only load, unload and kill come from the daemon.
	h.send(control.Exited{Plugin: "alpha"})

	select {
	case err := <-h.served:
		if err == nil {
			t.Fatal("Serve returned nil on a protocol error")
		}

		h.served <- err
	case <-time.After(arrives):
		t.Fatal("Serve did not end on an unexpected message")
	}

	if !h.tenant("alpha").runDone.Load() {
		t.Fatal("Serve returned before the tenant's Run did")
	}
}

func TestServeEndsWhenItsContextDoes(t *testing.T) {
	h := newBareHarness(t, options{})

	ctx, cancel := context.WithCancel(context.Background())

	done := make(chan error, 1)

	go func() { done <- h.server.Serve(ctx) }()

	if err := h.daemon.ExpectHello(); err != nil {
		t.Fatal(err)
	}

	h.send(control.Hello{Version: control.Version})
	h.startReader()
	h.loadRunning("alpha")

	cancel()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Serve returned %v, want the context's error", err)
		}
	case <-time.After(arrives):
		t.Fatal("Serve did not end with its context")
	}

	if !h.tenant("alpha").runDone.Load() {
		t.Fatal("Serve returned before the tenant's Run did")
	}
}

// gatedStream holds the shared host's goroutine after it wrote an exited
// frame, until the daemon's next load has reached NewTenant. The load can get
// there only if the plugin's entry is already gone.
type gatedStream struct {
	net.Conn

	afterExited func()
}

func (g gatedStream) Write(p []byte) (int, error) {
	n, err := g.Conn.Write(p)

	if bytes.Contains(p, []byte(`"t":"exited"`)) {
		g.afterExited()
	}

	return n, err
}

func TestEntryIsGoneBeforeExitedIsWritten(t *testing.T) {
	h := newHarness(t, options{wrapHost: func(h *harness, conn net.Conn) io.ReadWriter {
		return gatedStream{Conn: conn, afterExited: func() {
			deadline := time.Now().Add(arrives)

			for h.buildCount("alpha") < 2 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
		}}
	}})

	h.loadRunning("alpha")
	h.send(control.Unload{Plugin: "alpha"})
	h.expectExited("alpha")

	h.load("alpha")
	h.expectRunning("alpha", 4242)
}

func TestBlankRefusalReasonStillAnswersTheLoad(t *testing.T) {
	h := newHarness(t, options{
		failures: map[string]error{"alpha": errors.New(" \n")},
		scripts: map[string]script{
			"beta": func(context.Context, func(int), *fakeTenant) error { return errors.New("") },
		},
	})

	h.load("alpha")

	if reason := h.expectRefused("alpha"); reason != "load refused" {
		t.Fatalf("reason of a blank NewTenant error is %q", reason)
	}

	h.load("beta")

	if reason := h.expectRefused("beta"); reason != "load refused" {
		t.Fatalf("reason of a blank Run error is %q", reason)
	}

	h.expectNone()
}

func TestInvalidExitStatusStillSendsExited(t *testing.T) {
	h := newHarness(t, options{scripts: map[string]script{
		"alpha": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			loaded(7)
			f.waitEnd(ctx)

			// A signal with a code other than -1 is not a valid exited.
			f.setExit(3, "killed")

			return nil
		},
	}})

	h.load("alpha")
	h.expectRunning("alpha", 7)
	h.send(control.Unload{Plugin: "alpha"})

	if exited := h.expectExited("alpha"); exited.Code != -1 || exited.Signal != "killed" {
		t.Fatalf("got %#v, want code -1 and signal killed", exited)
	}
}

func TestLoadedWithoutPidEndsTheLoad(t *testing.T) {
	h := newHarness(t, options{scripts: map[string]script{
		"alpha": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			loaded(0)
			f.waitEnd(ctx)

			return nil
		},
	}})

	h.load("alpha")

	h.expectRefused("alpha")
	h.expectNone()

	select {
	case <-h.tenant("alpha").killed:
	default:
		t.Fatal("the tenant that reported no pid was not killed")
	}

	// The entry is gone: the plugin loads again.
	h.load("alpha")
	h.expectRefused("alpha")
}

func TestRunErrorAfterLoadedReachesThePluginLog(t *testing.T) {
	h := newHarness(t, options{scripts: map[string]script{
		"alpha": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			loaded(7)
			f.waitEnd(ctx)

			return errors.New("serve loop failed")
		},
		"beta": func(ctx context.Context, loaded func(int), f *fakeTenant) error {
			loaded(8)
			f.waitEnd(ctx)

			return ctx.Err()
		},
	}})

	h.load("alpha")
	h.expectRunning("alpha", 7)
	h.send(control.Unload{Plugin: "alpha"})
	h.expectLog("alpha", "host: serve loop failed")
	h.expectExited("alpha")

	// An unload ends Run with its context's error: that is not news.
	h.load("beta")
	h.expectRunning("beta", 8)
	h.send(control.Unload{Plugin: "beta"})
	h.expectExited("beta")
	h.expectNone()
}
