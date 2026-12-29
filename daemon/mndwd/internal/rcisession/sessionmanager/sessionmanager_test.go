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

func TestManagerCommitEstablishmentEmitsOneTransition(t *testing.T) {
	now := time.Unix(500, 0)
	manager := New(Options{Now: func() time.Time { return now }})

	manager.ApplyEnumeration([]enumeration.Member{{
		Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", IP: "192.0.2.1", FQDN: "node.keenetic.io",
		FQDNCertificateValid: true, AuthTokenCapable: true,
	}})

	_, generation, ok := manager.BeginEstablishment("node", manager.Epoch())

	if !ok {
		t.Fatal("BeginEstablishment() did not start")
	}

	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	candidate := Candidate{BaseURL: "https://node.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}

	if !manager.CommitEstablishment("node", generation, candidate) {
		t.Fatal("CommitEstablishment() did not commit")
	}

	if manager.CommitEstablishment("node", generation, candidate) {
		t.Fatal("CommitEstablishment() committed the same generation twice")
	}

	want := Transition{
		CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateEstablishing, To: StateLive, At: now,
	}

	assertOneTransition(t, transitions, want)
}

func TestManagerTransitionQueuePreservesOrder(t *testing.T) {
	for _, test := range []struct {
		name   string
		nested bool
	}{
		{name: "nested transition", nested: true},
		{name: "concurrent transition"},
	} {
		t.Run(test.name, func(t *testing.T) {
			manager := New(Options{})

			manager.ApplyEnumeration([]enumeration.Member{
				{
					Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", IP: "192.0.2.1", FQDN: "node.keenetic.io",
					FQDNCertificateValid: true, AuthTokenCapable: true,
				},
				{
					Identity: "peer", MAC: "aa:bb:cc:dd:ee:02", Name: "Peer Node", IP: "192.0.2.2", FQDN: "peer.keenetic.io",
					FQDNCertificateValid: true, AuthTokenCapable: true,
				},
			})

			_, generation, ok := manager.BeginEstablishment("node", manager.Epoch())

			if !ok {
				t.Fatal("BeginEstablishment() did not start")
			}

			_, peerGeneration, ok := manager.BeginEstablishment("peer", manager.Epoch())

			if !ok {
				t.Fatal("BeginEstablishment(peer) did not start")
			}

			peerCandidate := Candidate{BaseURL: "https://peer.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}

			observerEntered := make(chan struct{})
			releaseObserver := make(chan struct{})
			transitions := make(chan Transition, 3)

			manager.SubscribeTransitions(func(transition Transition) {
				if transition.CID != "node" || transition.To != StateLive {
					return
				}

				if test.nested {
					manager.Unauthorized("node", generation)
					manager.CommitEstablishment("peer", peerGeneration, peerCandidate)

					return
				}

				close(observerEntered)
				<-releaseObserver
			})
			manager.SubscribeTransitions(func(transition Transition) { transitions <- transition })

			candidate := Candidate{BaseURL: "https://node.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}
			committed := make(chan bool, 1)

			go func() {
				committed <- manager.CommitEstablishment("node", generation, candidate)
			}()

			if test.nested {
				select {
				case ok := <-committed:
					if !ok {
						t.Fatal("CommitEstablishment() did not commit")
					}
				case <-time.After(time.Second):
					t.Fatal("nested transition did not finish")
				}
			} else {
				select {
				case <-observerEntered:
				case <-time.After(time.Second):
					t.Fatal("first observer did not start")
				}

				if !manager.Unauthorized("node", generation) {
					t.Fatal("concurrent Unauthorized() did not retire the live generation")
				}

				if !manager.CommitEstablishment("peer", peerGeneration, peerCandidate) {
					t.Fatal("concurrent CommitEstablishment(peer) did not commit")
				}

				close(releaseObserver)

				select {
				case ok := <-committed:
					if !ok {
						t.Fatal("CommitEstablishment() did not commit")
					}
				case <-time.After(time.Second):
					t.Fatal("concurrent transition did not finish")
				}
			}

			got := make([]string, 0, 3)

			for range 3 {
				select {
				case transition := <-transitions:
					got = append(got, transition.CID+"/"+string(transition.To))
				case <-time.After(time.Second):
					t.Fatalf("observer transition order = %v, want [node/live node/dead peer/live]", got)
				}
			}

			if len(got) != 3 || got[0] != "node/live" || got[1] != "node/dead" || got[2] != "peer/live" {
				t.Fatalf("observer transition order = %v, want [node/live node/dead peer/live]", got)
			}
		})
	}
}

func TestManagerHeartbeatLossEmitsOneUnreachableTransition(t *testing.T) {
	now := time.Unix(510, 0)
	manager, generation := liveTransitionTestMember(t, now)
	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	manager.CommitHeartbeat("node", generation, heartbeat.Result{Transient: true, Err: errors.New("unavailable")})

	if len(transitions) != 0 {
		t.Fatalf("transition after first heartbeat failure = %#v, want none", transitions)
	}

	manager.CommitHeartbeat("node", generation, heartbeat.Result{Transient: true, Err: errors.New("unavailable")})

	want := Transition{
		CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
		Reason: TransitionReasonUnreachable, At: now,
	}

	assertOneTransition(t, transitions, want)
}

func TestManagerHeartbeatUnauthorizedEmitsOneAuthTransition(t *testing.T) {
	now := time.Unix(520, 0)
	manager, generation := liveTransitionTestMember(t, now)
	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	manager.CommitHeartbeat("node", generation, heartbeat.Result{Unauthorized: true})
	manager.CommitHeartbeat("node", generation, heartbeat.Result{Unauthorized: true})

	want := Transition{
		CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
		Reason: TransitionReasonAuth, At: now,
	}

	assertOneTransition(t, transitions, want)
}

func TestManagerUnauthorizedEmitsOneAuthTransition(t *testing.T) {
	now := time.Unix(525, 0)
	manager, generation := liveTransitionTestMember(t, now)
	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	if !manager.Unauthorized("node", generation) {
		t.Fatal("Unauthorized() did not retire the live generation")
	}

	if manager.Unauthorized("node", generation) {
		t.Fatal("Unauthorized() retired the same generation twice")
	}

	want := Transition{
		CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
		Reason: TransitionReasonAuth, At: now,
	}

	assertOneTransition(t, transitions, want)
}

func TestManagerExpectRestartEmitsOneRestartTransition(t *testing.T) {
	now := time.Unix(530, 0)
	manager, generation := liveTransitionTestMember(t, now)
	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	if !manager.ExpectRestart("node", generation) {
		t.Fatal("ExpectRestart() did not retire the live generation")
	}

	if manager.ExpectRestart("node", generation) {
		t.Fatal("ExpectRestart() retired the same generation twice")
	}

	want := Transition{
		CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
		Reason: TransitionReasonRestart, At: now,
	}

	assertOneTransition(t, transitions, want)
}

func TestManagerDiscardEmitsOneDisabledTransition(t *testing.T) {
	now := time.Unix(540, 0)
	manager, _ := liveTransitionTestMember(t, now)
	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	manager.Discard("node")
	manager.Discard("node")

	want := Transition{
		CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
		Reason: TransitionReasonDisabled, At: now,
	}

	assertOneTransition(t, transitions, want)
}

func TestManagerDiscardAllEmitsOneDisabledTransitionPerLiveSession(t *testing.T) {
	now := time.Unix(550, 0)
	manager, _ := liveTransitionTestMember(t, now)

	manager.ApplyEnumeration([]enumeration.Member{
		{
			Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", IP: "192.0.2.1", FQDN: "node.keenetic.io",
			FQDNCertificateValid: true, AuthTokenCapable: true,
		},
		{
			Identity: "peer", MAC: "aa:bb:cc:dd:ee:02", Name: "Peer Node", IP: "192.0.2.2", FQDN: "peer.keenetic.io",
			FQDNCertificateValid: true, AuthTokenCapable: true,
		},
	})

	_, generation, ok := manager.BeginEstablishment("peer", manager.Epoch())

	if !ok {
		t.Fatal("BeginEstablishment(peer) did not start")
	}

	if !manager.CommitEstablishment("peer", generation, Candidate{BaseURL: "https://peer.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}) {
		t.Fatal("CommitEstablishment(peer) did not commit")
	}

	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	manager.DiscardAll()
	manager.DiscardAll()

	wantNode := Transition{
		CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
		Reason: TransitionReasonDisabled, At: now,
	}
	wantPeer := Transition{
		CID: "peer", MAC: "aa:bb:cc:dd:ee:02", Name: "Peer Node", From: StateLive, To: StateDead,
		Reason: TransitionReasonDisabled, At: now,
	}

	if len(transitions) != 2 || transitions[0] != wantNode || transitions[1] != wantPeer {
		t.Fatalf("transitions = %#v, want %#v and %#v", transitions, wantNode, wantPeer)
	}
}

func TestManagerStaleGenerationEmitsNoTransition(t *testing.T) {
	manager, generation := liveTransitionTestMember(t, time.Unix(560, 0))
	var transitions []Transition

	manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

	manager.CommitHeartbeat("node", generation+1, heartbeat.Result{Unauthorized: true})

	if manager.Unauthorized("node", generation+1) {
		t.Fatal("Unauthorized() retired a stale generation")
	}

	if manager.ExpectRestart("node", generation+1) {
		t.Fatal("ExpectRestart() retired a stale generation")
	}

	if len(transitions) != 0 {
		t.Fatalf("stale generation transitions = %#v, want none", transitions)
	}
}

func TestManagerApplyEnumerationReportsDroppedLiveSession(t *testing.T) {
	now := time.Unix(570, 0)
	tests := []struct {
		name   string
		member *enumeration.Member
		reason string
	}{
		{name: "offline", member: &enumeration.Member{
			Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", FQDN: "node.keenetic.io",
			FQDNCertificateValid: true, AuthTokenCapable: true,
		}, reason: TransitionReasonUnreachable},
		{name: "removed", reason: TransitionReasonUnreachable},
		{name: "certificate changed", member: &enumeration.Member{
			Identity: "node", MAC: "aa:bb:cc:dd:ee:02", Name: "Renamed Node", IP: "192.0.2.2", FQDN: "node.keenetic.io",
			FQDNCertificateValid: false, AuthTokenCapable: true,
		}, reason: TransitionReasonAuth},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			manager, _ := liveTransitionTestMember(t, now)
			var transitions []Transition

			manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

			var members []enumeration.Member

			if test.member != nil {
				members = []enumeration.Member{*test.member}
			}

			manager.ApplyEnumeration(members)

			want := Transition{
				CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
				Reason: test.reason, At: now,
			}

			assertOneTransition(t, transitions, want)
		})
	}
}

func TestManagerApplyEnumerationOnlyReportsLiveSessionDrops(t *testing.T) {
	now := time.Unix(580, 0)
	tests := []struct {
		name           string
		members        []enumeration.Member
		establishing   bool
		wantTransition bool
	}{
		{
			name: "dead session goes offline",
			members: []enumeration.Member{{
				Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", FQDN: "node.keenetic.io",
				FQDNCertificateValid: true, AuthTokenCapable: true,
			}},
			wantTransition: true,
		},
		{name: "establishing session is removed", establishing: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			manager := New(Options{Now: func() time.Time { return now }})

			manager.ApplyEnumeration([]enumeration.Member{{
				Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", IP: "192.0.2.1", FQDN: "node.keenetic.io",
				FQDNCertificateValid: true, AuthTokenCapable: true,
			}})

			var generation uint64

			if test.establishing {
				_, generation, _ = manager.BeginEstablishment("node", manager.Epoch())

				if generation == 0 {
					t.Fatal("BeginEstablishment() did not start")
				}
			} else {
				generation = establishTestMember(t, manager)
			}

			var transitions []Transition

			manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

			if !test.establishing {
				manager.CommitHeartbeat("node", generation, heartbeat.Result{Transient: true, Err: errors.New("unavailable")})
				manager.CommitHeartbeat("node", generation, heartbeat.Result{Transient: true, Err: errors.New("unavailable")})
			}

			manager.ApplyEnumeration(test.members)

			if !test.wantTransition {
				if len(transitions) != 0 {
					t.Fatalf("establishing session transitions = %#v, want none", transitions)
				}

				return
			}

			want := Transition{
				CID: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", From: StateLive, To: StateDead,
				Reason: TransitionReasonUnreachable, At: now,
			}

			assertOneTransition(t, transitions, want)
		})
	}
}

func TestManagerDoesNotTransitionUncommittedSession(t *testing.T) {
	for _, test := range []struct {
		name    string
		discard string
	}{
		{name: "failed establishment"},
		{name: "discard", discard: "one"},
		{name: "discard all", discard: "all"},
	} {
		t.Run(test.name, func(t *testing.T) {
			manager := New(Options{})

			manager.ApplyEnumeration([]enumeration.Member{{
				Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", IP: "192.0.2.1", FQDN: "node.keenetic.io",
				FQDNCertificateValid: true, AuthTokenCapable: true,
			}})

			_, generation, ok := manager.BeginEstablishment("node", manager.Epoch())

			if !ok {
				t.Fatal("BeginEstablishment() did not start")
			}

			var transitions []Transition

			manager.SubscribeTransitions(func(transition Transition) { transitions = append(transitions, transition) })

			switch test.discard {
			case "one":
				manager.Discard("node")
			case "all":
				manager.DiscardAll()
			default:
				manager.FailEstablishment("node", generation, status.Transient, true)
			}

			if len(transitions) != 0 {
				t.Fatalf("uncommitted session transitions = %#v, want none", transitions)
			}
		})
	}
}

func liveTransitionTestMember(t *testing.T, now time.Time) (*Manager, uint64) {
	t.Helper()

	manager := New(Options{Now: func() time.Time { return now }})

	manager.ApplyEnumeration([]enumeration.Member{{
		Identity: "node", MAC: "aa:bb:cc:dd:ee:01", Name: "Mesh Node", IP: "192.0.2.1", FQDN: "node.keenetic.io",
		FQDNCertificateValid: true, AuthTokenCapable: true,
	}})

	return manager, establishTestMember(t, manager)
}

func assertOneTransition(t *testing.T, transitions []Transition, want Transition) {
	t.Helper()

	if len(transitions) != 1 || transitions[0] != want {
		t.Fatalf("transitions = %#v, want one transition %#v", transitions, want)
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

func TestManagerUnauthorizedReportsOnlyCurrentLiveGeneration(t *testing.T) {
	manager := New(Options{})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	generation := establishTestMember(t, manager)

	if manager.Unauthorized("node", generation+1) {
		t.Fatal("Unauthorized() retired a stale generation")
	}

	if got := manager.Snapshot().Member("node").State; got != StateLive {
		t.Fatalf("state after stale unauthorized = %q, want %q", got, StateLive)
	}

	if !manager.Unauthorized("node", generation) {
		t.Fatal("Unauthorized() did not report retiring the live generation")
	}

	if manager.Unauthorized("node", generation) {
		t.Fatal("Unauthorized() reported retiring an already dead generation")
	}
}

func TestManagerReconnectWindowTracksSessionLossAndClears(t *testing.T) {
	now := time.Unix(100, 0)
	manager := New(Options{Now: func() time.Time { return now }})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})
	establishTestMember(t, manager)
	manager.Discard("node")

	const window = 5 * time.Minute

	if !manager.ReconnectDue(window) {
		t.Fatal("live session discard did not open reconnect window")
	}

	now = now.Add(window)

	if manager.ReconnectDue(window) {
		t.Fatal("reconnect remained due at the window boundary")
	}

	establishTestMember(t, manager)

	if manager.ReconnectDue(window) {
		t.Fatal("successful establishment did not clear reconnect window")
	}

	generation, err := manager.Resolve("node")
	if err != nil {
		t.Fatal(err)
	}

	if !manager.Unauthorized("node", generation.Generation) {
		t.Fatal("Unauthorized() did not retire the live generation")
	}

	if !manager.ReconnectDue(window) {
		t.Fatal("retired live generation did not open reconnect window")
	}

	manager.DiscardAll()

	if manager.ReconnectDue(window) {
		t.Fatal("DiscardAll() did not clear reconnect window")
	}
}

func TestManagerExpectRestartHoldsOnlineMemberThenOpensWindow(t *testing.T) {
	now := time.Unix(200, 0)
	manager := New(Options{Now: func() time.Time { return now }})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	generation := establishTestMember(t, manager)

	if manager.ExpectRestart("node", generation+1) {
		t.Fatal("ExpectRestart() retired a stale generation")
	}

	if !manager.ExpectRestart("node", generation) {
		t.Fatal("ExpectRestart() did not retire the live generation")
	}

	if got := manager.Snapshot().Member("node"); got.State != StateDead || got.LastError != "" {
		t.Fatalf("state after expected restart = %#v, want dead without an error", got)
	}

	if manager.ReconnectDue(5 * time.Minute) {
		t.Fatal("expected restart opened reconnect window before the hold ended")
	}

	if _, _, ok := manager.BeginEstablishment("node", manager.Epoch()); ok {
		t.Fatal("online member began establishment during restart hold")
	}

	now = now.Add(29 * time.Second)

	if _, _, ok := manager.BeginEstablishment("node", manager.Epoch()); ok {
		t.Fatal("online member began establishment before 30 s hold ended")
	}

	now = now.Add(time.Second)

	if !manager.ReconnectDue(5 * time.Minute) {
		t.Fatal("restart hold expiry did not open reconnect window")
	}

	if _, _, ok := manager.BeginEstablishment("node", manager.Epoch()); !ok {
		t.Fatal("member could not begin establishment after restart hold")
	}

	now = now.Add(5 * time.Minute)

	if manager.ReconnectDue(5 * time.Minute) {
		t.Fatal("reconnect window did not expire five minutes after the hold")
	}
}

func TestManagerOfflineEnumerationEndsRestartHold(t *testing.T) {
	now := time.Unix(300, 0)
	manager := New(Options{Now: func() time.Time { return now }})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	generation := establishTestMember(t, manager)

	if !manager.ExpectRestart("node", generation) {
		t.Fatal("ExpectRestart() did not retire the live generation")
	}

	now = now.Add(10 * time.Second)

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	if !manager.ReconnectDue(5 * time.Minute) {
		t.Fatal("offline enumeration did not start reconnect window")
	}

	if _, _, ok := manager.BeginEstablishment("node", manager.Epoch()); ok {
		t.Fatal("offline member began establishment")
	}

	now = now.Add(time.Second)

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.2", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	if _, _, ok := manager.BeginEstablishment("node", manager.Epoch()); !ok {
		t.Fatal("member did not become establishable after it returned online")
	}
}

func TestManagerDiscardAllClearsRestartHold(t *testing.T) {
	manager := New(Options{})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	generation := establishTestMember(t, manager)

	if !manager.ExpectRestart("node", generation) {
		t.Fatal("ExpectRestart() did not retire the live generation")
	}

	manager.DiscardAll()
	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	if _, _, ok := manager.BeginEstablishment("node", manager.Epoch()); !ok {
		t.Fatal("DiscardAll() did not clear restart hold")
	}
}

func TestManagerReconnectDuePrunesExpiredRestartWindow(t *testing.T) {
	origin := time.Unix(400, 0)
	now := origin
	manager := New(Options{Now: func() time.Time { return now }})

	manager.ApplyEnumeration([]enumeration.Member{{Identity: "node", IP: "192.0.2.1", FQDN: "node.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true}})

	generation := establishTestMember(t, manager)

	manager.ExpectRestart("node", generation)

	now = origin.Add(30 * time.Second)

	if !manager.ReconnectDue(5 * time.Minute) {
		t.Fatal("restart hold expiry did not open reconnect window")
	}

	now = now.Add(5 * time.Minute)

	if manager.ReconnectDue(5 * time.Minute) {
		t.Fatal("expired restart window remained due")
	}

	now = origin.Add(time.Minute)

	if _, _, ok := manager.BeginEstablishment("node", manager.Epoch()); !ok {
		t.Fatal("expired restart markers still blocked establishment")
	}
}

func establishTestMember(t *testing.T, manager *Manager) uint64 {
	t.Helper()

	identity := "node"

	_, generation, ok := manager.BeginEstablishment(identity, manager.Epoch())

	if !ok {
		t.Fatalf("BeginEstablishment(%q) did not start", identity)
	}

	if !manager.CommitEstablishment(identity, generation, Candidate{BaseURL: "https://node.keenetic.io", Jar: mustJar(t), Client: &http.Client{}}) {
		t.Fatalf("CommitEstablishment(%q) did not commit", identity)
	}

	return generation
}

func mustJar(t *testing.T) http.CookieJar {
	t.Helper()

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}

	return jar
}
