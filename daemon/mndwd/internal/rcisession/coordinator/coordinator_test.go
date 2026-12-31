package coordinator

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/manifest"
	"mndwd/internal/mgmt"
	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/establisher"
	"mndwd/internal/rcisession/heartbeat"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/rcisession/sessionmanager"
	"mndwd/internal/rcisession/socket"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

var _ mgmt.PersistentRCISocketStartFailure = persistentRCISocketStartError{}

func TestControllerCapabilityAvailableUsesControllerSupport(t *testing.T) {
	tests := []struct {
		name       string
		controller *model.TokenRecord
		want       bool
	}{
		{name: "missing", want: false},
		{name: "supported without token", controller: &model.TokenRecord{Support: model.SupportSupported}, want: true},
		{name: "supported with token", controller: &model.TokenRecord{Token: "token", Support: model.SupportSupported}, want: true},
		{name: "unsupported", controller: &model.TokenRecord{Token: "token", Support: model.SupportUnsupported}, want: false},
		{name: "invalid", controller: &model.TokenRecord{Token: "token", Support: model.SupportInvalid}, want: false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			service := newCoordinatorService(t, rcisession.ServiceConfig{Store: &assemblySessionStore{document: model.Document{Controller: test.controller}}})
			assembly := &Coordinator{service: service}

			if got := assembly.ControllerCapabilityAvailable(); got != test.want {
				t.Fatalf("ControllerCapabilityAvailable() = %v, want %v", got, test.want)
			}
		})
	}
}

func TestControllerCapabilityAvailableTokenless(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		service := newCoordinatorService(t, rcisession.ServiceConfig{
			Store:          &assemblySessionStore{},
			AuthModeSource: &coordinatorAuthModeSource{mode: rcisession.AuthModeNone},
			EnabledStore:   &coordinatorEnabledStore{enabled: enabled, set: true},
		})
		assembly := &Coordinator{service: service}

		if got := assembly.ControllerCapabilityAvailable(); got != enabled {
			t.Fatalf("ControllerCapabilityAvailable() with enabled=%t = %t", enabled, got)
		}
	}
}

func TestReconcileSocketsOpensForTokenlessEnabled(t *testing.T) {
	assembly, _ := newSocketAssemblyWithServiceConfig(t, rcisession.ServiceConfig{
		AuthModeSource: &coordinatorAuthModeSource{mode: rcisession.AuthModeNone},
		EnabledStore:   &coordinatorEnabledStore{enabled: true, set: true},
	})

	assembly.ReconcileSockets()

	paths, err := backend.NewRuntimePaths(assembly.runtimeRoot, "demo")
	if err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(paths.RCISessionSocket); err != nil {
		t.Fatalf("tokenless socket was not opened: %v", err)
	}

	if blockers := assembly.ActivationBlockers("demo", manifest.PersistentRCISessionReadCapability); len(blockers) != 0 {
		t.Fatalf("tokenless activation blockers = %#v", blockers)
	}
}

func TestReconcileSocketsClosesWhenTokenlessDisabled(t *testing.T) {
	manager := sessionmanager.New(sessionmanager.Options{})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	ctx, generation, ok := manager.BeginEstablishment("node", manager.Epoch())

	if !ok {
		t.Fatal("BeginEstablishment() did not start")
	}

	_ = ctx
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}

	if !manager.CommitEstablishment("node", generation, sessionmanager.Candidate{BaseURL: "https://node.keenetic.io", Jar: jar, Client: &http.Client{}}) {
		t.Fatal("CommitEstablishment() did not commit")
	}

	assembly, _ := newSocketAssemblyWithServiceConfig(t, rcisession.ServiceConfig{
		Manager:        manager,
		AuthModeSource: &coordinatorAuthModeSource{mode: rcisession.AuthModeNone},
		EnabledStore:   &coordinatorEnabledStore{enabled: true, set: true},
	})

	assembly.ReconcileSockets()

	paths, err := backend.NewRuntimePaths(assembly.runtimeRoot, "demo")
	if err != nil {
		t.Fatal(err)
	}

	if _, statErr := os.Stat(paths.RCISessionSocket); statErr != nil {
		t.Fatalf("tokenless socket was not opened: %v", statErr)
	}

	_, err = assembly.service.SetTokenlessEnabled(context.Background(), nil, false)
	if err != nil {
		t.Fatalf("SetTokenlessEnabled(false): %v", err)
	}

	if _, err := os.Stat(paths.RCISessionSocket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket after disabling tokenless session = %v, want absent", err)
	}

	if targets := manager.LiveHeartbeatTargets(); len(targets) != 0 {
		t.Fatalf("heartbeat targets after disabling = %#v, want none", targets)
	}
}

func TestReconcileSocketsRetainsOnlyAnInFlightRemoval(t *testing.T) {
	newAssembly := func(t *testing.T) (*Coordinator, *backend.RuntimePaths) {
		t.Helper()

		assembly, _ := newSocketAssemblyWithServiceConfig(t, rcisession.ServiceConfig{
			AuthModeSource: &coordinatorAuthModeSource{mode: rcisession.AuthModeNone},
			EnabledStore:   &coordinatorEnabledStore{enabled: true, set: true},
		})
		paths, err := backend.NewRuntimePaths(assembly.runtimeRoot, "demo")
		if err != nil {
			t.Fatal(err)
		}

		if _, err := os.Stat(paths.RCISessionSocket); err != nil {
			t.Fatalf("initial RCI socket is absent: %v", err)
		}

		return assembly, &paths
	}

	t.Run("ordinary disabled plugin closes immediately", func(t *testing.T) {
		assembly, paths := newAssembly(t)

		if err := assembly.store.Mutate(func(st *state.State) error {
			st.Plugins["demo"].Enabled = false

			return nil
		}); err != nil {
			t.Fatal(err)
		}

		assembly.ReconcileSockets()

		if _, err := os.Stat(paths.RCISessionSocket); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("ordinary disabled plugin socket = %v, want absent", err)
		}
	})

	t.Run("delete retains socket and original grants until completion", func(t *testing.T) {
		assembly, paths := newAssembly(t)

		assembly.registry.BeginRemoval("demo")

		if err := assembly.store.Mutate(func(st *state.State) error {
			st.Plugins["demo"].Enabled = false
			st.Plugins["demo"].RemovalPending = true

			return nil
		}); err != nil {
			t.Fatal(err)
		}

		assembly.ReconcileSockets()

		if _, err := os.Stat(paths.RCISessionSocket); err != nil {
			t.Fatalf("removal-pending plugin socket closed during cleanup: %v", err)
		}

		if !assembly.store.HasCapabilityGrant("demo", manifest.PersistentRCISessionWriteCapability) {
			t.Fatal("write grant disappeared before delete cleanup completed")
		}

		if err := assembly.store.Mutate(func(st *state.State) error {
			delete(st.Plugins, "demo")
			delete(st.CapabilityGrants, "demo")

			return nil
		}); err != nil {
			t.Fatal(err)
		}

		assembly.ReconcileSockets()

		if _, err := os.Stat(paths.RCISessionSocket); err != nil {
			t.Fatalf("socket closed before delete completion: %v", err)
		}

		retained, ok := assembly.registry.PersistentRCIGrantsForRemoval("demo")

		if !ok || !retained.CanRead || !retained.CanWrite {
			t.Fatalf("retained grants = %#v, %t, want read/write", retained, ok)
		}

		assembly.registry.EndRemoval("demo")
		assembly.ReconcileSockets()

		if _, err := os.Stat(paths.RCISessionSocket); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("socket after delete completion = %v, want absent", err)
		}
	})
}

func TestTickDetectsUnknownAuthModeOutsideLock(t *testing.T) {
	source := &coordinatorAuthModeSource{mode: rcisession.AuthModeUnknown}
	manager := sessionmanager.New(sessionmanager.Options{})
	serviceConfig := rcisession.ServiceConfig{
		Manager:        manager,
		Enumerator:     enumeration.NewCache(coordinatorEnumerationSource{}, time.Minute, time.Now),
		EnabledStore:   &coordinatorEnabledStore{enabled: true, set: true},
		AuthModeSource: source,
	}
	assembly, _ := newSocketAssemblyWithServiceConfig(t, serviceConfig)
	assembly.lifetime = context.Background()
	source.detect = func(context.Context) rcisession.AuthMode {
		if !assembly.mu.TryLock() {
			t.Fatal("auth mode detection ran while coordinator mutex was held")
		}

		assembly.mu.Unlock()

		source.mode = rcisession.AuthModeNone

		return source.mode
	}

	assembly.tick()

	paths, err := backend.NewRuntimePaths(assembly.runtimeRoot, "demo")
	if err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(paths.RCISessionSocket); err != nil {
		t.Fatalf("socket after unknown mode detection = %v", err)
	}
}

func TestExtenderUnauthorizedPokesImmediateReestablishment(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method == http.MethodPost {
			writer.WriteHeader(http.StatusOK)

			_, _ = io.WriteString(writer, "[]")

			return
		}

		writer.WriteHeader(http.StatusUnauthorized)
	}))

	defer server.Close()

	enumerator := &reconnectTestEnumerator{members: []enumeration.Member{reconnectTestMember("node", "192.0.2.1")}}
	establisher := &reconnectTestEstablisher{baseURL: server.URL, client: server.Client()}
	_, service := newReconnectCoordinator(t, time.Hour, enumerator, establisher)

	waitForReconnectState(t, service, sessionmanager.StateLive, "initial session did not become live")

	initialCalls := establisher.calls.Load()
	initialInvalidations := enumerator.invalidations.Load()
	destination, err := service.Resolve(context.Background(), "node")

	if err != nil {
		t.Fatal(err)
	}

	service.Unauthorized("node", destination.Generation+1)

	if got := enumerator.invalidations.Load(); got != initialInvalidations {
		t.Fatalf("stale unauthorized invalidations = %d, want unchanged at %d", got, initialInvalidations)
	}

	_, err = service.Do(context.Background(), proxy.Request{Target: "node", Method: http.MethodGet, Path: "rci/show/version"})

	if !errors.Is(err, proxy.ErrSessionInvalid) {
		t.Fatalf("extender 401 error = %v, want ErrSessionInvalid", err)
	}

	waitForReconnectState(t, service, sessionmanager.StateLive, "session did not recover after extender 401")

	if got := establisher.calls.Load(); got < initialCalls+1 {
		t.Fatalf("establishment calls after extender 401 = %d, want at least %d", got, initialCalls+1)
	}

}

func TestRequestEnumerationReadsWithoutHeartbeatOrCanceling(t *testing.T) {
	member := reconnectTestMember("node", "192.0.2.1")
	member.MAC = "aa:bb:cc:dd:ee:01"
	member.Name = "Mesh Node"
	source := newCoordinatorLoopSource(member)
	enumerator := enumeration.NewCache(source, time.Hour, time.Now)
	manager := sessionmanager.New(sessionmanager.Options{})

	manager.ApplyEnumeration([]enumeration.Member{member})

	_, generation, ok := manager.BeginEstablishment("node", manager.Epoch())

	if !ok {
		t.Fatal("BeginEstablishment() did not start")
	}

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}

	var heartbeatRequests atomic.Int32
	readObserved := make(chan struct{}, 8)
	client := &http.Client{Transport: testCoordinatorRoundTripper(func(*http.Request) (*http.Response, error) {
		heartbeatRequests.Add(1)

		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("[]"))}, nil
	})}

	if !manager.CommitEstablishment("node", generation, sessionmanager.Candidate{BaseURL: "https://node.keenetic.io", Jar: jar, Client: client}) {
		t.Fatal("CommitEstablishment() did not commit")
	}

	service := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Manager:    manager,
		Enumerator: enumerator,
	})
	base := time.Unix(100, 0)
	var clock atomic.Int64

	clock.Store(base.UnixNano())

	assembly := New(Config{
		Service: service, Heartbeat: heartbeat.Probe{Timeout: time.Second}, ReconnectInterval: time.Hour,
		Now: func() time.Time { return time.Unix(0, clock.Load()) },
	})

	assembly.SetEnumerationObserver(func(EnumerationResult) { readObserved <- struct{}{} })

	assembly.Start()

	defer assembly.Close()

	first := waitForCoordinatorRead(t, source)

	assembly.RequestEnumeration()

	if err := first.ctx.Err(); err != nil {
		t.Fatalf("RequestEnumeration() canceled read 1: %v", err)
	}

	close(source.releaseFirst)

	select {
	case <-readObserved:
	case <-time.After(time.Second):
		t.Fatal("first member list did not finish")
	}

	clock.Store(base.Add(10 * time.Second).UnixNano())
	assembly.RequestEnumeration()

	second := waitForCoordinatorRead(t, source)

	if second.number != 2 {
		t.Fatalf("request read number = %d, want 2", second.number)
	}

	if got := heartbeatRequests.Load(); got != 1 {
		t.Fatalf("heartbeats before request read 2 = %d, want 1 from initial tick", got)
	}

	clock.Store(base.Add(20 * time.Second).UnixNano())

	assembly.RequestEnumeration()

	if err := second.ctx.Err(); err != nil {
		t.Fatalf("RequestEnumeration() canceled read 2: %v", err)
	}

	close(source.releaseSecond)

	select {
	case <-readObserved:
	case <-time.After(time.Second):
		t.Fatal("second member list did not finish")
	}

	clock.Store(base.Add(30 * time.Second).UnixNano())
	assembly.RequestEnumeration()

	third := waitForCoordinatorRead(t, source)

	if third.number != 3 {
		t.Fatalf("request read number = %d, want 3", third.number)
	}

	if got := heartbeatRequests.Load(); got != 1 {
		t.Fatalf("heartbeats after member-only request = %d, want 1", got)
	}

	if got := source.maxActive.Load(); got != 1 {
		t.Fatalf("overlapping member reads = %d, want 1", got)
	}
}

func TestReconcileMembersReportsFreshListAfterApplyBeforeEstablishments(t *testing.T) {
	member := reconnectTestMember("node", "192.0.2.1")
	enumerator := &detailedHookEnumerator{result: enumeration.ListResult{Members: []enumeration.Member{member}, Skipped: 1, Fresh: true}}
	service := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: enumerator,
	})
	establisher := &reconnectTestEstablisher{baseURL: "https://node.keenetic.io", client: &http.Client{}}
	observed := make(chan EnumerationResult, 1)
	assembly := New(Config{Service: service})

	assembly.SetEnumerationObserver(func(result EnumerationResult) {
		if got := service.SessionManager().Snapshot().Member("node").Identity; got != "node" {
			t.Errorf("member was not applied before callback: identity=%q", got)
		}

		if got := establisher.calls.Load(); got != 0 {
			t.Errorf("establishments started before list callback: calls=%d", got)
		}

		observed <- result
	})

	assembly.establisher = establisher

	assembly.reconcileMembers(context.Background())

	select {
	case result := <-observed:
		if result.Skipped != 1 || len(result.Members) != 1 || result.Members[0].Identity != "node" || result.Err != nil {
			t.Fatalf("enumeration callback = %#v, want fresh partial list with skipped count", result)
		}
	case <-time.After(time.Second):
		t.Fatal("fresh member list did not reach its callback")
	}

	assembly.Close()
}

func TestReconcileMembersDoesNotReportCachedListAsFresh(t *testing.T) {
	enumerator := &detailedHookEnumerator{result: enumeration.ListResult{Fresh: false}}
	service := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: enumerator,
	})
	assembly := New(Config{Service: service})

	defer assembly.Close()

	reported := false

	assembly.SetEnumerationObserver(func(EnumerationResult) { reported = true })
	assembly.reconcileMembers(context.Background())

	if reported {
		t.Fatal("cached member list was reported as fresh")
	}
}

func TestPokeDoesNotCancelAnInProgressEnumeration(t *testing.T) {
	source := &cancelableEnumerationSource{
		firstReadStarted:  make(chan context.Context, 1),
		secondReadStarted: make(chan struct{}, 1),
		thirdReadStarted:  make(chan struct{}, 1),
		firstReadRelease:  make(chan struct{}),
	}
	enumerator := enumeration.NewCache(source, time.Hour, time.Now)
	service := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: enumerator,
	})
	readFinished := make(chan struct{}, 1)
	assembly := New(Config{Service: service, ReconnectInterval: time.Hour})

	assembly.SetEnumerationObserver(func(EnumerationResult) { readFinished <- struct{}{} })

	assembly.Start()

	defer assembly.Close()

	readContext := waitForContext(t, source.firstReadStarted)
	poked := make(chan struct{})

	go func() {
		assembly.Poke()
		close(poked)
	}()

	select {
	case <-poked:
	case <-time.After(time.Second):
		t.Fatal("Poke() waited for the in-progress member read")
	}

	if err := readContext.Err(); err != nil {
		t.Fatalf("in-progress member read error = %v, want it to remain active", err)
	}

	close(source.firstReadRelease)

	select {
	case <-readFinished:
	case <-time.After(time.Second):
		t.Fatal("initial member read did not finish")
	}
}

func TestRateLimitedMemberRequestRunsWhenBudgetExpiresAndEpochClearsCache(t *testing.T) {
	base := time.Unix(100, 0)
	var now atomic.Int64

	now.Store(base.UnixNano())

	enumerator := &reconnectTestEnumerator{members: []enumeration.Member{reconnectTestMember("node", "192.0.2.1")}}
	service := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: enumerator,
	})
	assembly := New(Config{Service: service, ReconnectInterval: time.Hour, Now: func() time.Time { return time.Unix(0, now.Load()) }})

	defer assembly.Close()

	assembly.reconcileMembers(context.Background())

	epoch := service.ControllerEpoch()

	if got := len(assembly.SnapshotMembers(epoch)); got != 1 {
		t.Fatalf("cached members = %d, want 1", got)
	}

	now.Store(base.Add(5 * time.Second).UnixNano())
	assembly.reconcileFreshMembers(context.Background())

	if got := enumerator.lists.Load(); got != 1 {
		t.Fatalf("member lists before 10 s budget = %d, want 1", got)
	}

	now.Store(base.Add(10 * time.Second).UnixNano())
	assembly.reconnectTick()

	if got := enumerator.lists.Load(); got != 2 {
		t.Fatalf("deferred member lists at 10 s = %d, want 2", got)
	}

	if got := len(assembly.SnapshotMembers(epoch)); got != 1 {
		t.Fatalf("same-epoch cached members = %d, want 1", got)
	}

	service.InvalidateController(epoch)

	if got := assembly.SnapshotMembers(service.ControllerEpoch()); len(got) != 0 {
		t.Fatalf("new-epoch cached members = %#v, want none", got)
	}

	if _, err := service.SaveController(context.Background(), coordinatorValidControllerTester{}, "replacement"); err != nil {
		t.Fatal(err)
	}

	assembly.reconcileMembers(context.Background())

	if got := enumerator.lists.Load(); got != 3 {
		t.Fatalf("new-epoch member lists = %d, want a fresh read after invalidation", got)
	}
}

func TestPendingMemberRequestDoesNotSpinWhenFeaturesAreOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service := newCoordinatorService(t, rcisession.ServiceConfig{
			Store:          &assemblySessionStore{},
			Enumerator:     &reconnectTestEnumerator{members: []enumeration.Member{reconnectTestMember("node", "192.0.2.1")}},
			Manager:        sessionmanager.New(sessionmanager.Options{}),
			EnabledStore:   &coordinatorEnabledStore{enabled: true, set: true},
			AuthModeSource: &coordinatorAuthModeSource{mode: rcisession.AuthModeNone},
		})
		assembly := New(Config{Service: service, HeartbeatInterval: time.Hour, ReconnectInterval: time.Second})

		defer assembly.Close()

		epoch := service.ControllerEpoch()

		assembly.memberMu.Lock()

		assembly.pendingMemberRead = true
		assembly.pendingMemberEpoch = epoch
		assembly.lastMemberRead = time.Now().Add(-memberListBudget)

		assembly.memberMu.Unlock()

		if _, err := service.SetTokenlessEnabled(context.Background(), nil, false); err != nil {
			t.Fatalf("SetTokenlessEnabled(false): %v", err)
		}

		assembly.Start()
		time.Sleep(2 * time.Second)
		synctest.Wait()

		assembly.memberMu.Lock()

		pending := assembly.pendingMemberRead

		assembly.memberMu.Unlock()

		if pending {
			t.Fatal("inactive controller kept its old pending member request")
		}

		if turns := assembly.loopTurns.Load(); turns > 5 {
			t.Fatalf("coordinator loop turns in 2 virtual seconds = %d; want at most 5", turns)
		} else {
			t.Logf("coordinator loop turns in 2 virtual seconds = %d", turns)
		}
	})
}

type coordinatorValidControllerTester struct{}

func (coordinatorValidControllerTester) Test(context.Context, string) (rcisession.ControllerVerdict, error) {
	return rcisession.ControllerValid, nil
}

func TestEnumerationObserverIgnoresOldEpochAndReceivesFreshFailure(t *testing.T) {
	member := reconnectTestMember("node", "192.0.2.1")
	var service *rcisession.Service
	oldEpochCalls := 0
	oldEpochEnumerator := &detailedHookEnumerator{
		result: enumeration.ListResult{Members: []enumeration.Member{member}, Fresh: true},
		onList: func() { service.InvalidateController(service.ControllerEpoch()) },
	}
	service = newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: oldEpochEnumerator,
	})

	assembly := New(Config{Service: service})

	assembly.SetEnumerationObserver(func(EnumerationResult) { oldEpochCalls++ })
	assembly.reconcileMembers(context.Background())
	assembly.Close()

	if oldEpochCalls != 0 || len(service.SessionManager().Snapshot().Members) != 0 {
		t.Fatalf("old-epoch list callbacks=%d manager=%#v, want no apply or callback", oldEpochCalls, service.SessionManager().Snapshot())
	}

	failure := errors.New("member list unavailable")
	failedService := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: &detailedHookEnumerator{result: enumeration.ListResult{Fresh: true}, err: failure},
	})
	observed := make(chan EnumerationResult, 1)
	failedAssembly := New(Config{Service: failedService})

	failedAssembly.SetEnumerationObserver(func(result EnumerationResult) { observed <- result })
	failedAssembly.reconcileMembers(context.Background())
	failedAssembly.Close()

	select {
	case result := <-observed:
		if !errors.Is(result.Err, failure) {
			t.Fatalf("fresh failure result error = %v, want %v", result.Err, failure)
		}
	case <-time.After(time.Second):
		t.Fatal("fresh failed member list did not reach observer")
	}
}

func TestFreshEnumerationBudgetLimitsPokeAndReconnectTriggersTogether(t *testing.T) {
	base := time.Unix(100, 0)
	var clock atomic.Int64

	clock.Store(base.UnixNano())

	enumerator := &reconnectTestEnumerator{}
	service := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: enumerator,
	})
	assembly := New(Config{Service: service, Now: func() time.Time { return time.Unix(0, clock.Load()) }})

	defer assembly.Close()

	assembly.reconcileFreshMembers(context.Background())

	if got := enumerator.lists.Load(); got != 1 {
		t.Fatalf("initial member-list requests = %d, want 1", got)
	}

	clock.Store(base.Add(9 * time.Second).UnixNano())
	assembly.reconcileFreshMembers(context.Background())

	if got := enumerator.lists.Load(); got != 1 {
		t.Fatalf("member-list requests before 10 s = %d, want 1", got)
	}

	clock.Store(base.Add(10 * time.Second).UnixNano())
	assembly.reconcileFreshMembers(context.Background())

	if got := enumerator.lists.Load(); got != 2 {
		t.Fatalf("member-list requests at 10 s = %d, want 2", got)
	}
}

func TestReconnectPassSeesOfflineMemberReturnWithoutHeartbeats(t *testing.T) {
	var heartbeatRequests atomic.Int32
	client := &http.Client{Transport: testCoordinatorRoundTripper(func(*http.Request) (*http.Response, error) {
		heartbeatRequests.Add(1)

		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("[]"))}, nil
	})}
	enumerator := &reconnectTestEnumerator{members: []enumeration.Member{
		reconnectTestMember("node", "192.0.2.1"),
		reconnectTestMember("peer", "192.0.2.2"),
	}}
	establisher := &reconnectTestEstablisher{baseURL: "https://node.keenetic.io", client: client}
	base := time.Unix(100, 0)
	var clock atomic.Int64

	clock.Store(base.UnixNano())

	assembly, service := newReconnectCoordinator(t, time.Hour, enumerator, establisher, func() time.Time {
		return time.Unix(0, clock.Load())
	})

	waitForMemberState(t, service, "node", sessionmanager.StateLive, "initial node session did not become live")
	waitForMemberState(t, service, "peer", sessionmanager.StateLive, "peer session did not become live")

	heartbeatBaseline := heartbeatRequests.Load()

	enumerator.SetMembers([]enumeration.Member{
		reconnectTestMember("node", ""),
		reconnectTestMember("peer", "192.0.2.2"),
	})
	clock.Store(base.Add(10 * time.Second).UnixNano())
	assembly.Poke()
	waitForMemberState(t, service, "node", sessionmanager.StateOffline, "offline enumeration did not retire the live session")
	waitForHeartbeatCount(t, &heartbeatRequests, heartbeatBaseline+1)

	heartbeatBaseline = heartbeatRequests.Load()
	listCount := enumerator.lists.Load()
	establishmentBaseline := establisher.calls.Load()

	for index := 1; index <= 3; index++ {
		clock.Store(base.Add(time.Duration(10*(index+1)) * time.Second).UnixNano())
		assembly.RequestEnumeration()
		waitForListCount(t, enumerator, listCount+int32(index))
	}

	waitForMemberState(t, service, "peer", sessionmanager.StateLive, "peer session did not stay live through reconnect passes")

	if got := heartbeatRequests.Load(); got != heartbeatBaseline {
		t.Fatalf("heartbeat requests during reconnect passes = %d, want unchanged at %d", got, heartbeatBaseline)
	}

	if got := establisher.calls.Load(); got != establishmentBaseline {
		t.Fatalf("establishment calls while node was offline = %d, want unchanged at %d", got, establishmentBaseline)
	}

	enumerator.SetMembers([]enumeration.Member{
		reconnectTestMember("node", "192.0.2.3"),
		reconnectTestMember("peer", "192.0.2.2"),
	})
	clock.Store(base.Add(50 * time.Second).UnixNano())
	assembly.RequestEnumeration()
	waitForMemberState(t, service, "node", sessionmanager.StateLive, "reconnect pass did not establish the returned member")
	waitForMemberState(t, service, "peer", sessionmanager.StateLive, "peer session was not retained")

	if got := establisher.calls.Load(); got < establishmentBaseline+1 {
		t.Fatalf("establishment calls after member returned = %d, want at least %d", got, establishmentBaseline+1)
	}
}

func TestCanceledTickHeartbeatDoesNotCountStrike(t *testing.T) {
	started := make(chan struct{})
	client := &http.Client{Transport: testCoordinatorRoundTripper(func(request *http.Request) (*http.Response, error) {
		close(started)
		<-request.Context().Done()

		return nil, request.Context().Err()
	})}
	manager := sessionmanager.New(sessionmanager.Options{})

	manager.ApplyEnumeration([]enumeration.Member{reconnectTestMember("node", "192.0.2.1")})

	jar, err := cookiejar.New(nil)

	if err != nil {
		t.Fatal(err)
	}

	_, generation, ok := manager.BeginEstablishment("node", manager.Epoch())

	if !ok {
		t.Fatal("BeginEstablishment() did not start")
	}

	if !manager.CommitEstablishment("node", generation, sessionmanager.Candidate{BaseURL: "https://node.keenetic.io", Jar: jar, Client: client}) {
		t.Fatal("CommitEstablishment() did not commit")
	}

	tickContext, cancel := context.WithCancel(context.Background())

	assembly := &Coordinator{manager: manager}
	assembly.heartbeat = heartbeat.Probe{Timeout: time.Second}
	done := make(chan struct{})

	go func() {
		assembly.heartbeatSessions(tickContext)
		close(done)
	}()

	select {
	case <-started:
	case <-time.After(time.Second):
		cancel()
		t.Fatal("heartbeat request did not start")
	}

	cancel()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("heartbeat pass did not stop after tick cancellation")
	}

	if targets := manager.LiveHeartbeatTargets(); len(targets) != 1 {
		t.Fatalf("heartbeat targets after canceled tick = %d, want reservation released", len(targets))
	}

	manager.CommitHeartbeat("node", generation, heartbeat.Result{Err: errors.New("probe failed"), Transient: true})

	if got := manager.Snapshot().Member("node").State; got != sessionmanager.StateLive {
		t.Fatalf("state after one real transient heartbeat = %q, want %q", got, sessionmanager.StateLive)
	}
}

func TestCanceledTickReleasesUnclaimedHeartbeatReservations(t *testing.T) {
	started := make(chan struct{}, heartbeatWorkers)
	canceled := make(chan struct{}, heartbeatWorkers)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseWorkers := func() {
		releaseOnce.Do(func() {
			close(release)
		})
	}

	defer releaseWorkers()

	client := &http.Client{Transport: testCoordinatorRoundTripper(func(request *http.Request) (*http.Response, error) {
		started <- struct{}{}

		<-request.Context().Done()

		canceled <- struct{}{}

		<-release

		return nil, request.Context().Err()
	})}
	manager := sessionmanager.New(sessionmanager.Options{})
	members := make([]enumeration.Member, heartbeatWorkers+1)

	for index := range members {
		identity := fmt.Sprintf("node-%02d", index)
		members[index] = reconnectTestMember(identity, fmt.Sprintf("192.0.2.%d", index+1))
	}

	manager.ApplyEnumeration(members)

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}

	for _, member := range members {
		_, generation, ok := manager.BeginEstablishment(member.Identity, manager.Epoch())

		if !ok {
			t.Fatalf("BeginEstablishment(%q) did not start", member.Identity)
		}

		if !manager.CommitEstablishment(member.Identity, generation, sessionmanager.Candidate{
			BaseURL: "https://node.keenetic.io",
			Jar:     jar,
			Client:  client,
		}) {
			t.Fatalf("CommitEstablishment(%q) did not commit", member.Identity)
		}
	}

	tickContext, cancel := context.WithCancel(context.Background())

	defer cancel()

	assembly := &Coordinator{manager: manager, heartbeat: heartbeat.Probe{Timeout: time.Second}}
	done := make(chan struct{})

	go func() {
		assembly.heartbeatSessions(tickContext)
		close(done)
	}()

	for index := 0; index < heartbeatWorkers; index++ {
		select {
		case <-started:
		case <-time.After(time.Second):
			cancel()
			t.Fatal("heartbeat workers did not reach blocked probes")
		}
	}

	cancel()

	for index := 0; index < heartbeatWorkers; index++ {
		select {
		case <-canceled:
		case <-time.After(time.Second):
			t.Fatal("blocked heartbeat probes did not observe tick cancellation")
		}
	}

	releaseWorkers()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("heartbeat pass did not stop after tick cancellation")
	}

	if targets := manager.LiveHeartbeatTargets(); len(targets) != len(members) {
		t.Fatalf("heartbeat targets after canceled tick = %d, want all %d reservations released", len(targets), len(members))
	}
}

func newReconnectCoordinator(t *testing.T, reconnectInterval time.Duration, enumerator *reconnectTestEnumerator, fakeEstablisher *reconnectTestEstablisher, now ...func() time.Time) (*Coordinator, *rcisession.Service) {
	t.Helper()

	service := newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller", Support: model.SupportSupported}}},
		Enumerator: enumerator,
	})
	config := Config{
		Service:           service,
		HeartbeatInterval: time.Hour,
		ReconnectInterval: reconnectInterval,
		ReconnectWindow:   time.Second,
		Logger:            coordinatorTestLogger(),
	}

	if len(now) > 0 {
		config.Now = now[0]
	}

	assembly := New(config)
	assembly.establisher = fakeEstablisher

	assembly.Start()
	t.Cleanup(assembly.Close)

	return assembly, service
}

func waitForReconnectState(t *testing.T, service *rcisession.Service, want sessionmanager.State, failure string) {
	waitForMemberState(t, service, "node", want, failure)
}

func waitForMemberState(t *testing.T, service *rcisession.Service, identity string, want sessionmanager.State, failure string) {
	t.Helper()

	deadline := time.NewTimer(time.Second)
	ticker := time.NewTicker(time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		if got := service.SessionManager().Snapshot().Member(identity).State; got == want {
			return
		}

		select {
		case <-deadline.C:
			t.Fatal(failure)
		case <-ticker.C:
		}
	}
}

func waitForHeartbeatCount(t *testing.T, count *atomic.Int32, want int32) {
	t.Helper()

	deadline := time.NewTimer(time.Second)
	ticker := time.NewTicker(time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for count.Load() < want {
		select {
		case <-deadline.C:
			t.Fatalf("heartbeat count = %d, want at least %d", count.Load(), want)
		case <-ticker.C:
		}
	}
}

func waitForListCount(t *testing.T, enumerator *reconnectTestEnumerator, want int32) {
	t.Helper()

	deadline := time.NewTimer(time.Second)
	ticker := time.NewTicker(time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for enumerator.lists.Load() < want {
		select {
		case <-deadline.C:
			t.Fatalf("enumeration list count = %d, want at least %d", enumerator.lists.Load(), want)
		case <-ticker.C:
		}
	}
}

type reconnectTestEnumerator struct {
	mu            sync.RWMutex
	members       []enumeration.Member
	lists         atomic.Int32
	invalidations atomic.Int32
}

type coordinatorLoopRead struct {
	number int32
	ctx    context.Context
}

type coordinatorLoopSource struct {
	members       []enumeration.Member
	started       chan coordinatorLoopRead
	releaseFirst  chan struct{}
	releaseSecond chan struct{}
	lists         atomic.Int32
	active        atomic.Int32
	maxActive     atomic.Int32
}

func newCoordinatorLoopSource(member enumeration.Member) *coordinatorLoopSource {
	return &coordinatorLoopSource{
		members:       []enumeration.Member{member},
		started:       make(chan coordinatorLoopRead, 4),
		releaseFirst:  make(chan struct{}),
		releaseSecond: make(chan struct{}),
	}
}

func (e *coordinatorLoopSource) Enumerate(ctx context.Context) ([]enumeration.Member, error) {
	number := e.lists.Add(1)
	active := e.active.Add(1)

	defer e.active.Add(-1)

	for maximum := e.maxActive.Load(); active > maximum; maximum = e.maxActive.Load() {
		if e.maxActive.CompareAndSwap(maximum, active) {
			break
		}
	}

	e.started <- coordinatorLoopRead{number: number, ctx: ctx}

	var release <-chan struct{}

	switch number {
	case 1:
		release = e.releaseFirst
	case 2:
		release = e.releaseSecond
	}

	if release != nil {
		select {
		case <-release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}

	return append([]enumeration.Member(nil), e.members...), nil
}

type cancelableEnumerationSource struct {
	calls             atomic.Int32
	firstReadStarted  chan context.Context
	firstReadRelease  chan struct{}
	secondReadStarted chan struct{}
	thirdReadStarted  chan struct{}
}

func (s *cancelableEnumerationSource) Enumerate(ctx context.Context) ([]enumeration.Member, error) {
	if s.calls.Add(1) == 1 {
		s.firstReadStarted <- ctx

		select {
		case <-s.firstReadRelease:
			return []enumeration.Member{}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	if s.calls.Load() == 2 {
		s.secondReadStarted <- struct{}{}
	} else {
		s.thirdReadStarted <- struct{}{}
	}

	return []enumeration.Member{}, nil
}

func waitForCoordinatorRead(t *testing.T, source *coordinatorLoopSource) coordinatorLoopRead {
	t.Helper()

	select {
	case read := <-source.started:
		return read
	case <-time.After(time.Second):
		t.Fatal("coordinator did not start member read")

		return coordinatorLoopRead{}
	}
}

func waitForContext(t *testing.T, contexts <-chan context.Context) context.Context {
	t.Helper()

	select {
	case ctx := <-contexts:
		return ctx
	case <-time.After(time.Second):
		t.Fatal("enumeration source did not receive a context")

		return nil
	}
}

type detailedHookEnumerator struct {
	result enumeration.ListResult
	err    error
	onList func()
}

func (e *detailedHookEnumerator) List(context.Context) ([]enumeration.Member, error) {
	return append([]enumeration.Member(nil), e.result.Members...), e.err
}

func (e *detailedHookEnumerator) ListWithDetails(context.Context) (enumeration.ListResult, error) {
	if e.onList != nil {
		e.onList()
	}

	return e.result, e.err
}

func (*detailedHookEnumerator) Invalidate() {}

func (*detailedHookEnumerator) Status() enumeration.CacheStatus { return enumeration.CacheStatus{} }

func (e *reconnectTestEnumerator) List(ctx context.Context) ([]enumeration.Member, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	e.lists.Add(1)
	e.mu.RLock()

	defer e.mu.RUnlock()

	return append([]enumeration.Member(nil), e.members...), nil
}

func (e *reconnectTestEnumerator) Invalidate() { e.invalidations.Add(1) }

func (e *reconnectTestEnumerator) Status() enumeration.CacheStatus { return enumeration.CacheStatus{} }

func (e *reconnectTestEnumerator) SetMembers(members []enumeration.Member) {
	e.mu.Lock()

	e.members = append([]enumeration.Member(nil), members...)

	e.mu.Unlock()
}

type reconnectTestEstablisher struct {
	baseURL string
	client  *http.Client
	calls   atomic.Int32
}

func (e *reconnectTestEstablisher) Establish(ctx context.Context, _ enumeration.Member) (establisher.EstablishResult, error) {
	if err := ctx.Err(); err != nil {
		return establisher.EstablishResult{}, err
	}

	e.calls.Add(1)

	jar, err := cookiejar.New(nil)

	if err != nil {
		return establisher.EstablishResult{}, err
	}

	return establisher.EstablishResult{BaseURL: e.baseURL, Jar: jar, Client: e.client}, nil
}

func reconnectTestMember(identity string, ip string) enumeration.Member {
	return enumeration.Member{Identity: identity, IP: ip, FQDN: identity + ".keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}
}

type testCoordinatorRoundTripper func(*http.Request) (*http.Response, error)

func (f testCoordinatorRoundTripper) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

type coordinatorAuthModeSource struct {
	mode   rcisession.AuthMode
	detect func(context.Context) rcisession.AuthMode
}

type coordinatorEnumerationSource struct{}

func (coordinatorEnumerationSource) Enumerate(context.Context) ([]enumeration.Member, error) {
	return nil, nil
}

func (s *coordinatorAuthModeSource) Mode() rcisession.AuthMode { return s.mode }

func (s *coordinatorAuthModeSource) Detect(ctx context.Context) rcisession.AuthMode {
	if s.detect != nil {
		return s.detect(ctx)
	}

	return s.mode
}

type coordinatorEnabledStore struct {
	enabled bool
	set     bool
}

func (s *coordinatorEnabledStore) PersistentRCIEnabled() (bool, bool) { return s.enabled, s.set }

func (s *coordinatorEnabledStore) SetPersistentRCIEnabled(enabled bool) error {
	s.enabled = enabled
	s.set = true

	return nil
}

func TestCapabilityChangedReportsOnlyFocusedStartFailure(t *testing.T) {
	root := t.TempDir()

	if _, err := manifest.Validate(serviceCapabilityManifest("good")); err != nil {
		t.Fatalf("service manifest: %v", err)
	}

	store, err := state.Open(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	runtimeRoot := shortTempDir(t)

	if err := os.WriteFile(filepath.Join(runtimeRoot, "bad"), []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("blocked runtime path: %v", err)
	}

	skipUnixSocketUnavailable(t, runtimeRoot)

	if err := store.Mutate(func(st *state.State) error {
		for _, name := range []string{"bad", "good"} {
			st.Plugins[name] = &state.Plugin{
				Name:     name,
				Source:   state.SourceUpload,
				Approval: state.ApprovalApproved,
				Enabled:  true,
				Manifest: serviceCapabilityManifest(name),
			}
		}

		st.CapabilityGrants = map[string]map[string]bool{
			"bad":  {manifest.PersistentRCISessionWriteCapability: true},
			"good": {manifest.PersistentRCISessionWriteCapability: true},
		}

		return nil
	}); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	sessionStore := &assemblySessionStore{document: model.Document{
		Controller: &model.TokenRecord{Token: "controller-token", Support: model.SupportSupported},
	}}
	service := newCoordinatorService(t, rcisession.ServiceConfig{Store: sessionStore})
	reconciler := socket.NewReconciler(socket.Config{DrainTimeout: 100 * time.Millisecond, Logger: coordinatorTestLogger()}, service)
	pluginRegistry := registry.NewWithLogger(store, filepath.Join(root, "plugins"), filepath.Join(root, "builtins"), coordinatorTestLogger())

	if plugins := pluginRegistry.AllBackendPlugins(); len(plugins) != 2 {
		t.Fatalf("backend plugins = %d, want 2", len(plugins))
	}

	if !store.HasCapabilityGrant("good", manifest.PersistentRCISessionWriteCapability) || !store.HasCapabilityGrant("bad", manifest.PersistentRCISessionWriteCapability) {
		t.Fatalf("seeded grants = %#v", store.Snapshot().CapabilityGrants)
	}

	assembly := &Coordinator{
		registry:    pluginRegistry,
		store:       store,
		runtimeRoot: runtimeRoot,
		service:     service,
		reconciler:  reconciler,
		logger:      coordinatorTestLogger(),
	}

	defer assembly.Close()

	err = assembly.CapabilityChanged("bad")
	var socketStartFailure mgmt.PersistentRCISocketStartFailure

	if !errors.As(err, &socketStartFailure) || !socketStartFailure.PersistentRCISocketStartFailed() {
		t.Fatalf("bad capability change error = %v, want recognized socket-start failure", err)
	}

	if errors.Unwrap(err) == nil {
		t.Fatalf("bad capability change error = %v, want wrapped socket-start cause", err)
	}

	goodPath, err := backend.NewRuntimePaths(runtimeRoot, "good")
	if err != nil {
		t.Fatalf("good runtime paths: %v", err)
	}

	if _, err := os.Stat(goodPath.RCISessionSocket); err != nil {
		t.Fatalf("good socket missing after unrelated failure: %v", err)
	}

	if err := assembly.CapabilityChanged("good"); err != nil {
		t.Fatalf("good capability change leaked bad failure: %v", err)
	}

	sessionStore.document.Controller = nil

	assembly.ReconcileSockets()

	if _, err := os.Stat(goodPath.RCISessionSocket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("good socket after session removal = %v", err)
	}
}

func skipUnixSocketUnavailable(t *testing.T, root string) {
	t.Helper()

	listener, err := net.Listen("unix", filepath.Join(root, "socket-probe"))
	if err == nil {
		_ = listener.Close()

		return
	}

	if strings.Contains(err.Error(), "operation not permitted") {
		t.Skipf("Unix listener unavailable in test environment: %v", err)
	}

	t.Fatalf("probe Unix listener: %v", err)
}

// shortTempDir returns a directory under the system temp dir. macOS caps Unix
// socket paths at 104 bytes, and t.TempDir() paths are longer than that. The
// agent sandbox only permits socket binds inside $TMPDIR, not /tmp.
func shortTempDir(t *testing.T) string {
	t.Helper()

	dir, err := os.MkdirTemp("", "mndw-coord-")
	if err != nil {
		t.Fatalf("short temp dir: %v", err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	return dir
}

func TestActivationEvaluateReportsBothBlockersBeforeFirstPublish(t *testing.T) {
	assembly := &Coordinator{}

	got := assembly.ActivationBlockers("demo", manifest.PersistentRCISessionWriteCapability)
	want := []backend.ActivationBlocker{
		{Capability: manifest.PersistentRCISessionWriteCapability, Reason: backend.BlockerNotGranted},
		{Capability: manifest.PersistentRCISessionWriteCapability, Reason: backend.BlockerPrerequisiteUnavailable, Prerequisite: "controller-token"},
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ActivationBlockers() = %#v, want %#v", got, want)
	}
}

func TestActivationSnapshotUsesGrantUnionAndTokenPresence(t *testing.T) {
	tests := []struct {
		name       string
		readGrant  bool
		writeGrant bool
		controller *model.TokenRecord
		want       bool
	}{
		{name: "no controller", readGrant: true, want: false},
		{name: "empty token", writeGrant: true, controller: &model.TokenRecord{}, want: false},
		{name: "read grant", readGrant: true, controller: &model.TokenRecord{Token: "token", Support: model.SupportSupported}, want: true},
		{name: "write grant", writeGrant: true, controller: &model.TokenRecord{Token: "token", Support: model.SupportSupported}, want: true},
		{name: "both grants", readGrant: true, writeGrant: true, controller: &model.TokenRecord{Token: "token", Support: model.SupportSupported}, want: true},
		{name: "no grant", controller: &model.TokenRecord{Token: "token", Support: model.SupportSupported}, want: false},
		{name: "invalid support retains token", writeGrant: true, controller: &model.TokenRecord{Token: "token", Support: model.SupportInvalid}, want: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assembly := newActivationSnapshotAssembly(t, map[string]bool{
				manifest.PersistentRCISessionReadCapability:  test.readGrant,
				manifest.PersistentRCISessionWriteCapability: test.writeGrant,
			})

			assembly.mu.Lock()

			service := newCoordinatorService(t, rcisession.ServiceConfig{Store: &assemblySessionStore{document: model.Document{Controller: test.controller}}})
			changed := assembly.publishActivationSnapshotLocked(service.SessionPresent())

			assembly.mu.Unlock()

			got := len(assembly.ActivationBlockers("demo", manifest.PersistentRCISessionReadCapability)) == 0

			if !changed || got != test.want {
				t.Fatalf("changed=%v satisfied=%v, want changed=true satisfied=%v", changed, got, test.want)
			}
		})
	}
}

func TestActivationEvaluateAppliesReadWriteGrantSemantics(t *testing.T) {
	tests := []struct {
		name       string
		readGrant  bool
		writeGrant bool
		controller *model.TokenRecord
		capability string
		want       []backend.ActivationBlocker
	}{
		{name: "read missing grant and token", capability: manifest.PersistentRCISessionReadCapability, want: []backend.ActivationBlocker{
			{Capability: manifest.PersistentRCISessionReadCapability, Reason: backend.BlockerNotGranted},
			{Capability: manifest.PersistentRCISessionReadCapability, Reason: backend.BlockerPrerequisiteUnavailable, Prerequisite: "controller-token"},
		}},
		{name: "read grant missing token", readGrant: true, capability: manifest.PersistentRCISessionReadCapability, want: []backend.ActivationBlocker{
			{Capability: manifest.PersistentRCISessionReadCapability, Reason: backend.BlockerPrerequisiteUnavailable, Prerequisite: "controller-token"},
		}},
		{name: "read accepts write grant", writeGrant: true, controller: &model.TokenRecord{Token: "token"}, capability: manifest.PersistentRCISessionReadCapability},
		{name: "write rejects read grant", readGrant: true, controller: &model.TokenRecord{Token: "token"}, capability: manifest.PersistentRCISessionWriteCapability, want: []backend.ActivationBlocker{
			{Capability: manifest.PersistentRCISessionWriteCapability, Reason: backend.BlockerNotGranted},
		}},
		{name: "write accepts write grant", writeGrant: true, controller: &model.TokenRecord{Token: "token"}, capability: manifest.PersistentRCISessionWriteCapability},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assembly := newActivationSnapshotAssembly(t, map[string]bool{
				manifest.PersistentRCISessionReadCapability:  test.readGrant,
				manifest.PersistentRCISessionWriteCapability: test.writeGrant,
			})

			assembly.mu.Lock()

			service := newCoordinatorService(t, rcisession.ServiceConfig{Store: &assemblySessionStore{document: model.Document{Controller: test.controller}}})

			assembly.publishActivationSnapshotLocked(service.SessionPresent())
			assembly.mu.Unlock()

			got := assembly.ActivationBlockers("demo", test.capability)

			if len(got) != len(test.want) || (len(got) > 0 && !reflect.DeepEqual(got, test.want)) {
				t.Fatalf("ActivationBlockers() = %#v, want %#v", got, test.want)
			}
		})
	}
}

func TestActivationPokeRunsOnlyAfterSnapshotDeltaAndOutsideAssemblyMutex(t *testing.T) {
	assembly, sessionStore := newSocketAssembly(t)
	var calls atomic.Int32
	called := make(chan struct{})

	assembly.activationPoke = func() {
		assembly.mu.Lock()
		assembly.mu.Unlock()

		if calls.Add(1) == 1 {
			close(called)
		}
	}

	sessionStore.document.Controller = &model.TokenRecord{Token: "present", Support: model.SupportInvalid}

	assembly.ReconcileSockets()

	select {
	case <-called:
	case <-time.After(time.Second):
		t.Fatal("delta did not invoke activation poke")
	}

	assembly.ReconcileSockets()
	assembly.ReconcileSockets()

	if got := calls.Load(); got != 1 {
		t.Fatalf("unchanged snapshots invoked poke %d times, want 1", got)
	}

	assembly.service.Unauthorized("controller", assembly.service.ControllerEpoch())
	assembly.service.Unauthorized("controller", assembly.service.ControllerEpoch())

	if got := calls.Load(); got != 1 {
		t.Fatalf("retained-token Unauthorized events invoked poke %d times, want 1", got)
	}
}

func TestNewSubscribesToServiceMutations(t *testing.T) {
	var pokes atomic.Int32
	assembly, service := newStartedCoordinator(t, func() { pokes.Add(1) })

	if err := service.DeleteController(); err != nil {
		t.Fatal(err)
	}

	if got := pokes.Load(); got != 1 {
		t.Fatalf("controller deletion pokes = %d, want 1 before return", got)
	}

	blockers := assembly.ActivationBlockers("demo", manifest.PersistentRCISessionWriteCapability)

	if len(blockers) != 1 || blockers[0].Prerequisite != "controller-token" {
		t.Fatalf("activation blockers after deletion = %#v, want controller-token blocker", blockers)
	}
}

func TestStartPublishesInitialSnapshotWithoutPoke(t *testing.T) {
	var pokes atomic.Int32
	assembly, _ := newStartedCoordinator(t, func() { pokes.Add(1) })

	if blockers := assembly.ActivationBlockers("demo", manifest.PersistentRCISessionWriteCapability); len(blockers) != 0 {
		t.Fatalf("initial activation blockers = %#v, want none", blockers)
	}

	if got := pokes.Load(); got != 0 {
		t.Fatalf("initial snapshot pokes = %d, want 0", got)
	}
}

func TestCloseCancelsOwnContextNotParent(t *testing.T) {
	parent := context.Background()
	assembly := New(Config{Parent: parent, Logger: coordinatorTestLogger()})

	assembly.Start()
	assembly.Close()

	if err := parent.Err(); err != nil {
		t.Fatalf("parent context after Close = %v, want nil", err)
	}
}

func TestParentCancelStopsLoop(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	assembly := New(Config{Parent: parent, Logger: coordinatorTestLogger()})

	assembly.Start()
	cancel()

	done := make(chan struct{})

	go func() {
		assembly.Close()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Close after parent cancellation blocked")
	}
}

func newStartedCoordinator(t *testing.T, poke func()) (*Coordinator, *rcisession.Service) {
	t.Helper()

	root := shortTempDir(t)

	skipUnixSocketUnavailable(t, root)

	store, err := state.Open(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"] = &state.Plugin{
			Name: "demo", Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true,
			Manifest: serviceCapabilityManifest("demo"),
		}
		st.CapabilityGrants = map[string]map[string]bool{
			"demo": {manifest.PersistentRCISessionWriteCapability: true},
		}

		return nil
	}); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	sessionStore := &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller-token", Support: model.SupportSupported}}}
	service := newCoordinatorService(t, rcisession.ServiceConfig{Store: sessionStore, Enumerator: &activationEnumerator{}})
	reconciler := socket.NewReconciler(socket.Config{DrainTimeout: 100 * time.Millisecond, Logger: coordinatorTestLogger()}, service)
	assembly := New(Config{
		Registry:       registry.NewWithLogger(store, filepath.Join(root, "plugins"), filepath.Join(root, "builtins"), coordinatorTestLogger()),
		Store:          store,
		RuntimeRoot:    filepath.Join(root, "runtime"),
		Service:        service,
		Reconciler:     reconciler,
		ActivationPoke: poke,
		Logger:         coordinatorTestLogger(),
	})

	assembly.Start()
	t.Cleanup(assembly.Close)

	return assembly, service
}

func newActivationSnapshotAssembly(t *testing.T, grants map[string]bool) *Coordinator {
	t.Helper()

	root := t.TempDir()
	store, err := state.Open(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"] = &state.Plugin{
			Name:     "demo",
			Source:   state.SourceUpload,
			Approval: state.ApprovalApproved,
			Enabled:  true,
			Manifest: serviceCapabilityManifest("demo"),
		}
		st.CapabilityGrants = map[string]map[string]bool{"demo": grants}

		return nil
	}); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	pluginRegistry := registry.NewWithLogger(store, filepath.Join(root, "plugins"), filepath.Join(root, "builtins"), coordinatorTestLogger())
	service := newCoordinatorService(t, rcisession.ServiceConfig{Store: &assemblySessionStore{}, Enumerator: &activationEnumerator{}})

	return &Coordinator{registry: pluginRegistry, store: store, service: service}
}

func newCoordinatorService(t *testing.T, cfg rcisession.ServiceConfig) *rcisession.Service {
	t.Helper()

	if cfg.Logger == nil {
		cfg.Logger = coordinatorTestLogger()
	}

	service, err := rcisession.NewService(cfg)
	if err != nil {
		t.Fatal(err)
	}

	return service
}

func newSocketAssembly(t *testing.T) (*Coordinator, *assemblySessionStore) {
	return newSocketAssemblyWithServiceConfig(t, rcisession.ServiceConfig{})
}

func newSocketAssemblyWithServiceConfig(t *testing.T, serviceConfig rcisession.ServiceConfig) (*Coordinator, *assemblySessionStore) {
	t.Helper()

	root := shortTempDir(t)

	skipUnixSocketUnavailable(t, root)

	store, err := state.Open(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"] = &state.Plugin{
			Name:     "demo",
			Source:   state.SourceUpload,
			Approval: state.ApprovalApproved,
			Enabled:  true,
			Manifest: serviceCapabilityManifest("demo"),
		}
		st.CapabilityGrants = map[string]map[string]bool{
			"demo": {manifest.PersistentRCISessionWriteCapability: true},
		}

		return nil
	}); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	sessionStore := &assemblySessionStore{}
	serviceConfig.Store = sessionStore

	if serviceConfig.Enumerator == nil {
		serviceConfig.Enumerator = &activationEnumerator{}
	}

	service := newCoordinatorService(t, serviceConfig)
	reconciler := socket.NewReconciler(socket.Config{DrainTimeout: 100 * time.Millisecond, Logger: coordinatorTestLogger()}, service)
	assembly := &Coordinator{
		registry:    registry.NewWithLogger(store, filepath.Join(root, "plugins"), filepath.Join(root, "builtins"), coordinatorTestLogger()),
		store:       store,
		runtimeRoot: filepath.Join(root, "runtime"),
		service:     service,
		manager:     service.SessionManager(),
		enumerator:  service.Enumerator(),
		reconciler:  reconciler,
		logger:      coordinatorTestLogger(),
	}

	service.SubscribeMutations(assembly.ReconcileSockets)
	assembly.ReconcileSockets()
	t.Cleanup(assembly.Close)

	return assembly, sessionStore
}

type activationEnumerator struct{}

func (e *activationEnumerator) List(context.Context) ([]enumeration.Member, error) {
	return nil, nil
}

func (e *activationEnumerator) Invalidate() {}

func (e *activationEnumerator) Status() enumeration.CacheStatus { return enumeration.CacheStatus{} }

func serviceCapabilityManifest(name string) []byte {
	return []byte(`{"manifestVersion":1,"name":"` + name + `","version":"1.0.0","type":"page","label":"` + name + `","entry":"index.js","route":"/` + name + `","capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`)
}

type assemblySessionStore struct {
	document model.Document
}

func (s *assemblySessionStore) State() model.StoreState { return model.StateOK }

func (s *assemblySessionStore) Snapshot() (model.Document, error) {
	if s.document.Controller != nil {
		controller := *s.document.Controller

		return model.Document{Controller: &controller}, nil
	}

	return model.Document{}, nil
}

func (s *assemblySessionStore) ReplaceController(record model.TokenRecord) error {
	s.document.Controller = &record

	return nil
}

func (s *assemblySessionStore) DeleteController() error {
	s.document.Controller = nil

	return nil
}

func TestCloseWithoutStartReturns(t *testing.T) {
	parent := context.Background()
	coordinator := New(Config{Parent: parent, Logger: coordinatorTestLogger()})

	done := make(chan struct{})

	go func() {
		coordinator.Close()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Close without Start blocked")
	}
}

func TestNewDefaultsHeartbeatInterval(t *testing.T) {
	coordinator := New(Config{})

	if coordinator.logger == nil {
		t.Fatal("New(Config{}).logger = nil, want discard logger")
	}

	if got := coordinator.heartbeatEvery; got != DefaultHeartbeatInterval {
		t.Fatalf("heartbeatEvery = %s, want %s", got, DefaultHeartbeatInterval)
	}

	if got := coordinator.reconnectEvery; got != DefaultReconnectInterval {
		t.Fatalf("reconnectEvery = %s, want %s", got, DefaultReconnectInterval)
	}

	if got := coordinator.reconnectWindow; got != DefaultReconnectWindow {
		t.Fatalf("reconnectWindow = %s, want %s", got, DefaultReconnectWindow)
	}

	coordinator.Close()
}

// TestStartThenCloseWithOmittedLifetimeReturns runs the real loop (Enumerator
// set, so Start's Poke triggers a tick) with no caller-supplied lifetime, and
// requires Close to cancel the context New created for itself.
func TestStartThenCloseWithOmittedLifetimeReturns(t *testing.T) {
	coordinator := New(Config{
		Service: newCoordinatorService(t, rcisession.ServiceConfig{
			Store:      &assemblySessionStore{},
			Enumerator: enumeration.NewCache(enumeration.HTTPSource{}, time.Minute, time.Now),
		}),
		Logger: coordinatorTestLogger(),
	})

	coordinator.Start()

	done := make(chan struct{})

	go func() {
		coordinator.Close()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Close after Start blocked: the reconcile loop was never cancelled")
	}
}
