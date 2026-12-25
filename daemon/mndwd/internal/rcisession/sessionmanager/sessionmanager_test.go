package sessionmanager

import (
	"errors"
	"net/http"
	"net/http/cookiejar"
	"testing"
	"time"

	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/heartbeat"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/rcisession/status"
)

func TestManagerClassifiesEligibilityAndResolveStates(t *testing.T) {
	manager := New(Options{Now: func() time.Time { return time.Unix(100, 0) }})

	manager.ApplyEnumeration([]enumeration.Member{
		{Identity: "eligible", Name: "Eligible", IP: "192.0.2.1", FQDN: "Eligible.Keenetic.IO.", FQDNCertificateValid: true, AuthTokenCapable: true},
		{Identity: "unsupported", Name: "Unsupported", IP: "192.0.2.2", FQDN: "unsupported.keenetic.io", FQDNCertificateValid: false, AuthTokenCapable: true},
		{Identity: "offline", Name: "Offline", FQDN: "offline.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true},
	})

	if _, err := manager.Resolve("unsupported"); !errors.Is(err, proxy.ErrUnsupported) {
		t.Fatalf("unsupported Resolve() error = %v", err)
	}

	if _, err := manager.Resolve("eligible"); !errors.Is(err, proxy.ErrNoSession) {
		t.Fatalf("pending Resolve() error = %v", err)
	}

	if _, err := manager.Resolve("offline"); !errors.Is(err, proxy.ErrNoSession) {
		t.Fatalf("offline Resolve() error = %v", err)
	}

	snapshot := manager.Snapshot()

	if len(snapshot.Members) != 3 {
		t.Fatalf("snapshot members = %#v", snapshot.Members)
	}

	eligible := snapshot.Member("eligible")
	wantStatus := MemberStatus{
		Identity:         "eligible",
		Name:             "Eligible",
		Eligible:         true,
		Online:           true,
		FQDN:             "eligible.keenetic.io",
		CertValid:        true,
		AuthTokenCapable: true,
	}

	if eligible.MemberStatus != wantStatus {
		t.Fatalf("eligible member status = %#v, want %#v", eligible.MemberStatus, wantStatus)
	}

	if snapshot.Member("missing").Identity != "missing" {
		t.Fatalf("missing member identity = %q, want %q", snapshot.Member("missing").Identity, "missing")
	}

	if snapshot.Member("unsupported").Reason != "certificate-invalid" {
		t.Fatalf("unsupported reason = %q", snapshot.Member("unsupported").Reason)
	}

	if snapshot.Member("unsupported").State != "" {
		t.Fatalf("ineligible state = %q, want omitted", snapshot.Member("unsupported").State)
	}

	if snapshot.Member("offline").State != StateOffline {
		t.Fatalf("offline state = %q", snapshot.Member("offline").State)
	}

	if snapshot.Member("eligible").State != StateEstablishing {
		t.Fatalf("eligible state = %q", snapshot.Member("eligible").State)
	}
}

func TestManagerEpochAndGenerationFenceStaleResults(t *testing.T) {
	manager := New(Options{})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	ctx, generation, ok := manager.BeginEstablishment("node", manager.Epoch())

	if !ok {
		t.Fatal("BeginEstablishment() did not start")
	}

	manager.DiscardAll()

	select {
	case <-ctx.Done():
	default:
		t.Fatal("DiscardAll() did not cancel establishment")
	}

	if manager.CommitEstablishment("node", generation, Candidate{BaseURL: "https://node.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}) {
		t.Fatal("stale establishment committed")
	}

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	_, generation, ok = manager.BeginEstablishment("node", manager.Epoch())

	if !ok {
		t.Fatal("second BeginEstablishment() did not start")
	}

	if !manager.CommitEstablishment("node", generation, Candidate{BaseURL: "https://node.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}) {
		t.Fatal("live establishment did not commit")
	}

	targets := manager.LiveHeartbeatTargets()

	if len(targets) != 1 {
		t.Fatalf("heartbeat targets = %#v", targets)
	}

	if targets[0].BaseURL != "https://node.keenetic.io" {
		t.Fatalf("heartbeat target base URL = %q, want %q", targets[0].BaseURL, "https://node.keenetic.io")
	}

	manager.Discard("node")
	manager.CommitHeartbeat("node", targets[0].Generation, heartbeat.Result{Status: http.StatusOK})

	if _, err := manager.Resolve("node"); !errors.Is(err, proxy.ErrNoSession) {
		t.Fatalf("stale heartbeat changed discarded session: %v", err)
	}
}

func TestManagerCommitEstablishmentSurvivesAnotherMemberDiscard(t *testing.T) {
	manager := New(Options{})

	manager.ApplyEnumeration([]enumeration.Member{
		{Identity: "x", IP: "192.0.2.1", FQDN: "x.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true},
		{Identity: "y", IP: "192.0.2.2", FQDN: "y.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true},
	})

	tickEpoch := manager.Epoch()

	manager.BeginEstablishment("x", tickEpoch)

	_, generation, ok := manager.BeginEstablishment("y", tickEpoch)

	if !ok {
		t.Fatal("BeginEstablishment(y) did not start")
	}

	manager.Discard("x")

	if !manager.CommitEstablishment("y", generation, Candidate{BaseURL: "https://y.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}) {
		t.Fatal("CommitEstablishment(y) rejected result after another member was discarded")
	}

	if got := manager.Snapshot().Member("y").State; got != StateLive {
		t.Fatalf("member y state = %q, want %q", got, StateLive)
	}
}

func TestManagerFailEstablishmentSurvivesAnotherMemberDiscard(t *testing.T) {
	manager := New(Options{})

	manager.ApplyEnumeration([]enumeration.Member{
		{Identity: "x", IP: "192.0.2.1", FQDN: "x.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true},
		{Identity: "y", IP: "192.0.2.2", FQDN: "y.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true},
	})

	tickEpoch := manager.Epoch()

	manager.BeginEstablishment("x", tickEpoch)

	_, generation, ok := manager.BeginEstablishment("y", tickEpoch)

	if !ok {
		t.Fatal("BeginEstablishment(y) did not start")
	}

	manager.Discard("x")
	manager.FailEstablishment("y", generation, status.Transient, true)

	if got := manager.Snapshot().Member("y").State; got != StateDead {
		t.Fatalf("member y state after failure = %q, want %q", got, StateDead)
	}

	if _, _, ok := manager.BeginEstablishment("y", manager.Epoch()); !ok {
		t.Fatal("BeginEstablishment(y) could not retry after failure")
	}
}

func TestManagerDropsEstablishmentResultAfterMemberIsRecreated(t *testing.T) {
	manager := New(Options{})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "y", IP: "192.0.2.2", FQDN: "y.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	_, oldGeneration, ok := manager.BeginEstablishment("y", manager.Epoch())

	if !ok {
		t.Fatal("first BeginEstablishment(y) did not start")
	}

	manager.Discard("y")

	_, currentGeneration, ok := manager.BeginEstablishment("y", manager.Epoch())

	if !ok {
		t.Fatal("second BeginEstablishment(y) did not start")
	}

	if oldGeneration == currentGeneration {
		t.Fatalf("recreated generation = %d, want a new generation", currentGeneration)
	}

	if manager.CommitEstablishment("y", oldGeneration, Candidate{BaseURL: "https://y.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}) {
		t.Fatal("stale establishment committed after member was recreated")
	}

	manager.FailEstablishment("y", oldGeneration, status.Transient, true)

	if got := manager.Snapshot().Member("y").State; got != StateEstablishing {
		t.Fatalf("member y state after stale failure = %q, want %q", got, StateEstablishing)
	}

	if !manager.CommitEstablishment("y", currentGeneration, Candidate{BaseURL: "https://y.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}) {
		t.Fatal("current establishment did not commit")
	}
}

func mustJar(t *testing.T) http.CookieJar {
	t.Helper()

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}

	return jar
}
