package enumeration

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestParseMembersSkipsInvalidIPAndAllowsOfflineMembers(t *testing.T) {
	members, err := ParseMembers([]byte(`[{"cid":"node-1","mac":"AA-BB-CC-DD-EE-FF","ip":"192.168.1.2","known-host":"A","fw":"4.2.1","fqdn":"node-1.keenetic.io"}]`), enumerationTestLogger())
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 1 || members[0] != (Member{Identity: "node-1", Name: "A", Firmware: "4.2.1", IP: "192.168.1.2", MAC: "aa:bb:cc:dd:ee:ff", FQDN: "node-1.keenetic.io"}) {
		t.Fatalf("members = %#v", members)
	}

	invalidIP, err := ParseMembers([]byte(`[{"cid":"node-1","mac":"aa:bb:cc:dd:ee:ff","ip":"not-an-ip"}]`), enumerationTestLogger())
	if err != nil || len(invalidIP) != 0 {
		t.Fatalf("ParseMembers(invalid IP) = %#v, %v; want no members and no error", invalidIP, err)
	}

	offline, err := ParseMembers([]byte(`[{"cid":"node-2","mac":"AA-BB-CC-DD-EE-11","ip":"","fqdn":"offline.keenetic.io"}]`), enumerationTestLogger())
	if err != nil {
		t.Fatal(err)
	}

	if len(offline) != 1 || offline[0].Identity != "node-2" || offline[0].IP != "" || offline[0].FQDN != "offline.keenetic.io" {
		t.Fatalf("offline members = %#v", offline)
	}
}

func TestParseMembersMapsEligibilityFields(t *testing.T) {
	members, err := ParseMembers([]byte(`[{"cid":"node-1","mac":"aa:bb:cc:dd:ee:ff","ip":"192.0.2.1","fqdn":"node-1.keenetic.io","fqdn-certificate-valid":true,"capabilities":{"auth-token":true,"security-level":{"level":"admin"}}}]`), enumerationTestLogger())
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 1 || !members[0].FQDNCertificateValid || !members[0].AuthTokenCapable {
		t.Fatalf("members = %#v", members)
	}
}

func TestParseMembersMapsParentLinkAndSystemUptime(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "mwsmembers", "testdata", "member-fields.json"))
	if err != nil {
		t.Fatal(err)
	}

	members, err := ParseMembers(data, enumerationTestLogger())
	if err != nil {
		t.Fatal(err)
	}

	wifi := members[0]

	if wifi.Parent != "02:7d:4a:91:c3:10" || wifi.LinkType != "wifi" || !wifi.HasBackhaul || !wifi.HasSystemUptime || wifi.SystemUptime != 30530 {
		t.Fatalf("Wi-Fi member = %#v", wifi)
	}

	wired := members[1]

	if wired.Parent != "02:7d:4a:91:c3:21" || wired.LinkType != "wired" || !wired.HasBackhaul || !wired.HasSystemUptime || wired.SystemUptime != 1000 {
		t.Fatalf("wired member = %#v", wired)
	}
}

func TestParseMembersKeepsUnknownBackhaulPresence(t *testing.T) {
	members, err := ParseMembers([]byte(`[{"cid":"node-1","mac":"02:00:00:00:00:01","ip":"192.0.2.1","backhaul":{"uplink":"","cost":0},"system":{"uptime":""}}]`), enumerationTestLogger())
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 1 || !members[0].HasBackhaul || members[0].LinkType != "" || members[0].HasSystemUptime {
		t.Fatalf("members = %#v; want listed with unknown backhaul and uptime", members)
	}
}

func TestParseMembersMapsSharedIncompleteFixture(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "mwsmembers", "fixtures", "incomplete.json"))
	if err != nil {
		t.Fatal(err)
	}

	var value any

	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatal(err)
	}

	data = append([]byte{'['}, append(data, ']')...)
	members, err := ParseMembers(data, enumerationTestLogger())
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 1 || members[0].IP != "" || members[0].FQDNCertificateValid || members[0].AuthTokenCapable {
		t.Fatalf("incomplete member = %#v", members)
	}
}

func TestParseMembersRejectsDuplicateIdentity(t *testing.T) {
	data := []byte(`[{"cid":"node-1","mac":"aa:bb:cc:dd:ee:01","ip":"192.168.1.2"},{"cid":"node-1","mac":"aa:bb:cc:dd:ee:02","ip":"192.168.1.3"}]`)

	if _, err := ParseMembers(data, enumerationTestLogger()); err == nil {
		t.Fatal("ParseMembers accepted duplicate identity")
	}
}

func TestParseMembersSkipsInvalidMembersAndLogsEachOnce(t *testing.T) {
	var output bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&output, nil))

	members, err := ParseMembers([]byte(`[
		{"cid":"node-1","mac":"AA-BB-CC-DD-EE-FF","ip":"192.0.2.1"},
		{"cid":"node-2","mac":"not-a-mac","ip":"192.0.2.2"},
		{"mac":"","ip":"192.0.2.3"},
		{"cid":"node-4","mac":"aa:bb:cc:dd:ee:44","ip":"192.0.2.4"}
	]`), logger)

	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 2 {
		t.Fatalf("members = %#v, want two kept members", members)
	}

	logs := output.String()

	if got := strings.Count(logs, "controller member skipped"); got != 2 {
		t.Fatalf("skip log lines = %d, want 2\n%s", got, logs)
	}

	for _, fragment := range []string{"member=1", "identity=node-2", "member=2", "member has no valid MAC", "member has no CID and no valid MAC"} {
		if !strings.Contains(logs, fragment) {
			t.Fatalf("skip log misses %q:\n%s", fragment, logs)
		}
	}
}

func TestParseMembersWithSkippedMarksIncompleteMemberList(t *testing.T) {
	members, skipped, err := ParseMembersWithSkipped([]byte(`[
		{"cid":"node-1","mac":"aa:bb:cc:dd:ee:01","ip":"192.0.2.1"},
		{"cid":"node-2","mac":"not-a-mac","ip":"192.0.2.2"}
	]`), enumerationTestLogger())
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 1 || members[0].Identity != "node-1" || skipped != 1 {
		t.Fatalf("members=%#v skipped=%d, want one kept member and one skipped", members, skipped)
	}
}

func TestCacheListWithDetailsMarksOnlyDeviceReadsFresh(t *testing.T) {
	clock := time.Unix(100, 0)
	source := &fakeSource{members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:01"}}}
	cache := NewCache(source, time.Hour, func() time.Time { return clock })

	first, err := cache.ListWithDetails(context.Background())
	if err != nil || !first.Fresh || len(first.Members) != 1 {
		t.Fatalf("first ListWithDetails() = %#v, %v; want fresh member list", first, err)
	}

	second, err := cache.ListWithDetails(context.Background())
	if err != nil || second.Fresh || len(second.Members) != 1 {
		t.Fatalf("cached ListWithDetails() = %#v, %v; want cached member list", second, err)
	}
}

func TestCacheWaitsForRefreshAndRechecksMembers(t *testing.T) {
	base := time.Unix(100, 0)
	var now atomic.Int64

	now.Store(base.UnixNano())

	source := &blockingCacheSource{
		members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:01"}},
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	cache := NewCache(source, time.Minute, func() time.Time { return time.Unix(0, now.Load()) })
	first, err := cache.ListWithDetails(context.Background())
	if err != nil || len(first.Members) != 1 || first.Members[0].Identity != "node-1" {
		t.Fatalf("initial list = %#v, %v; want node-1", first, err)
	}

	source.members = []Member{{Identity: "node-2", MAC: "aa:bb:cc:dd:ee:02"}}

	now.Store(base.Add(time.Minute).UnixNano())

	refreshDone := make(chan struct{})

	go func() {
		defer close(refreshDone)

		_, _ = cache.ListWithDetails(context.Background())
	}()

	defer func() {
		closeCacheRelease(source.release)
		<-refreshDone
	}()

	select {
	case <-source.started:
	case <-time.After(100 * time.Millisecond):
		t.Fatal("refresh did not reach the source")
	}

	result := make(chan ListResult, 1)
	resultErr := make(chan error, 1)

	go func() {
		cached, listErr := cache.ListWithDetails(context.Background())

		if listErr != nil {
			resultErr <- listErr

			return
		}

		result <- cached
	}()

	select {
	case cached := <-result:
		t.Fatalf("concurrent list returned during refresh: %#v", cached)
	case err := <-resultErr:
		t.Fatalf("concurrent list failed during refresh: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	closeCacheRelease(source.release)
	<-refreshDone

	select {
	case cached := <-result:
		if cached.Fresh || len(cached.Members) != 1 || cached.Members[0].Identity != "node-2" {
			t.Fatalf("concurrent list = %#v; want refreshed node-2", cached)
		}
	case err := <-resultErr:
		t.Fatalf("concurrent list failed after refresh: %v", err)
	case <-time.After(time.Second):
		t.Fatal("concurrent list did not finish after refresh")
	}
}

func TestCacheWaiterCanCancelWhileRefreshIsRunning(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		base := time.Unix(100, 0)
		var now atomic.Int64

		now.Store(base.UnixNano())

		source := &blockingCacheSource{
			members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:01"}},
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		cache := NewCache(source, time.Minute, func() time.Time { return time.Unix(0, now.Load()) })

		if _, err := cache.ListWithDetails(context.Background()); err != nil {
			t.Fatal(err)
		}

		source.members = []Member{{Identity: "node-2", MAC: "aa:bb:cc:dd:ee:02"}}

		now.Store(base.Add(time.Minute).UnixNano())

		refreshDone := make(chan struct{})

		go func() {
			defer close(refreshDone)

			_, _ = cache.ListWithDetails(context.Background())
		}()

		select {
		case <-source.started:
		case <-time.After(time.Second):
			t.Fatal("refresh did not reach the source")
		}

		defer func() {
			closeCacheRelease(source.release)
			synctest.Wait()
			<-refreshDone
		}()

		ctx, cancel := context.WithCancel(context.Background())

		defer cancel()

		waiterDone := make(chan error, 1)

		go func() {
			_, err := cache.ListWithDetails(ctx)
			waiterDone <- err
		}()

		// Wait until the waiter is selectable on both the full refresh slot and its context.
		synctest.Wait()

		cancel()

		synctest.Wait()

		select {
		case err := <-waiterDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("canceled waiter error = %v; want context.Canceled", err)
			}
		default:
			t.Fatal("waiter did not honor cancellation while refresh was still running")
		}
	})
}

func TestCacheColdWaiterRechecksAfterRequest(t *testing.T) {
	for _, failFirst := range []bool{false, true} {
		t.Run(map[bool]string{false: "success", true: "failure"}[failFirst], func(t *testing.T) {
			source := &firstBlockingCacheSource{
				members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:01"}},
				started: make(chan struct{}),
				release: make(chan struct{}),
			}

			defer closeCacheRelease(source.release)

			if failFirst {
				source.firstErr = errors.New("temporary source failure")
			}

			cache := NewCache(source, time.Minute, func() time.Time { return time.Unix(100, 0) })

			type outcome struct {
				result ListResult
				err    error
			}

			firstDone := make(chan outcome, 1)

			go func() {
				result, err := cache.ListWithDetails(context.Background())
				firstDone <- outcome{result: result, err: err}
			}()

			select {
			case <-source.started:
			case <-time.After(time.Second):
				t.Fatal("first request did not reach the source")
			}

			secondDone := make(chan outcome, 1)

			go func() {
				result, err := cache.ListWithDetails(context.Background())
				secondDone <- outcome{result: result, err: err}
			}()

			select {
			case second := <-secondDone:
				t.Fatalf("second cold request returned during first request: %#v", second)
			case <-time.After(25 * time.Millisecond):
			}

			closeCacheRelease(source.release)

			first := <-firstDone
			second := <-secondDone

			if failFirst {
				if first.err == nil {
					t.Fatal("first source failure was lost")
				}
			} else if first.err != nil || len(first.result.Members) != 1 || first.result.Members[0].Identity != "node-1" {
				t.Fatalf("first cold result = %#v, %v; want node-1", first.result, first.err)
			}

			if second.err != nil || second.result.Fresh != failFirst || len(second.result.Members) != 1 || second.result.Members[0].Identity != "node-1" {
				t.Fatalf("second cold result = %#v, %v; want node-1 with Fresh=%t", second.result, second.err, failFirst)
			}

			wantCalls := int32(1)

			if failFirst {
				wantCalls = 2
			}

			if got := source.calls.Load(); got != wantCalls {
				t.Fatalf("source calls = %d; want %d", got, wantCalls)
			}
		})
	}
}

func TestCacheInvalidationDuringRefreshRejectsOldResult(t *testing.T) {
	base := time.Unix(100, 0)
	var now atomic.Int64

	now.Store(base.UnixNano())

	source := &blockingCacheSource{
		members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:01"}},
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	cache := NewCache(source, time.Minute, func() time.Time { return time.Unix(0, now.Load()) })

	if _, err := cache.ListWithDetails(context.Background()); err != nil {
		t.Fatal(err)
	}

	source.members = []Member{{Identity: "node-2", MAC: "aa:bb:cc:dd:ee:02"}}

	now.Store(base.Add(time.Minute).UnixNano())

	oldDone := make(chan struct{})

	go func() {
		defer close(oldDone)

		_, _ = cache.ListWithDetails(context.Background())
	}()

	defer func() {
		closeCacheRelease(source.release)
		<-oldDone
	}()

	select {
	case <-source.started:
	case <-time.After(time.Second):
		t.Fatal("refresh did not reach the source")
	}

	cache.Invalidate()

	source.members = []Member{{Identity: "node-3", MAC: "aa:bb:cc:dd:ee:03"}}
	waiterDone := make(chan ListResult, 1)
	waiterErr := make(chan error, 1)
	waiterStarted := make(chan struct{})

	go func() {
		close(waiterStarted)

		result, err := cache.ListWithDetails(context.Background())
		if err != nil {
			waiterErr <- err

			return
		}

		waiterDone <- result
	}()

	<-waiterStarted

	select {
	case result := <-waiterDone:
		t.Fatalf("waiter returned before old refresh completed: %#v", result)
	case err := <-waiterErr:
		t.Fatalf("waiter failed before old refresh completed: %v", err)
	case <-time.After(25 * time.Millisecond):
	}

	closeCacheRelease(source.release)
	<-oldDone

	select {
	case result := <-waiterDone:
		if !result.Fresh || len(result.Members) != 1 || result.Members[0].Identity != "node-3" {
			t.Fatalf("waiter result = %#v; want refreshed node-3", result)
		}
	case err := <-waiterErr:
		t.Fatalf("waiter failed after invalidation: %v", err)
	case <-time.After(time.Second):
		t.Fatal("waiter did not refresh after the invalidated request")
	}

	result, err := cache.ListWithDetails(context.Background())
	if err != nil || result.Fresh || len(result.Members) != 1 || result.Members[0].Identity != "node-3" {
		t.Fatalf("post-invalidation cache = %#v, %v; want cached node-3", result, err)
	}
}

func TestCacheUsesFreshMembersAndFailsClosedWhenStale(t *testing.T) {
	clock := time.Unix(100, 0)
	source := &fakeSource{members: []Member{{Identity: "node-1", Name: "A", IP: "192.168.1.2", MAC: "aa:bb:cc:dd:ee:ff"}}}
	cache := NewCache(source, DefaultCacheTTL, func() time.Time { return clock })

	first, err := cache.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	first[0].IP = "192.168.1.99"
	clock = clock.Add(29 * time.Second)
	second, err := cache.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if second[0].IP != "192.168.1.2" || source.calls != 1 {
		t.Fatalf("fresh cache result = %#v, calls = %d", second, source.calls)
	}

	clock = clock.Add(1 * time.Second)
	source.err = errors.New("controller down")

	if _, err := cache.List(context.Background()); !errors.Is(err, ErrTargetUnreachable) {
		t.Fatalf("stale cache error = %v, want ErrTargetUnreachable", err)
	}
}

func TestCacheUsesDefaultTTLWhenZero(t *testing.T) {
	clock := time.Unix(100, 0)
	source := &fakeSource{members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:ff"}}}
	cache := NewCache(source, 0, func() time.Time { return clock })

	if _, err := cache.List(context.Background()); err != nil {
		t.Fatal(err)
	}

	clock = clock.Add(DefaultCacheTTL - time.Second)

	if _, err := cache.List(context.Background()); err != nil {
		t.Fatal(err)
	}

	if source.calls != 1 {
		t.Fatalf("enumeration calls = %d, want 1 within default TTL", source.calls)
	}
}

func TestCacheInvalidationForcesEnumeration(t *testing.T) {
	clock := time.Unix(100, 0)
	source := &fakeSource{members: []Member{{Identity: "node-1", Name: "A", IP: "192.168.1.2", MAC: "aa:bb:cc:dd:ee:ff"}}}
	cache := NewCache(source, time.Minute, func() time.Time { return clock })

	if _, err := cache.List(context.Background()); err != nil {
		t.Fatal(err)
	}

	cache.Invalidate()

	source.members[0].IP = "192.168.1.3"
	members, err := cache.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if members[0].IP != "192.168.1.3" || source.calls != 2 {
		t.Fatalf("members = %#v, calls = %d", members, source.calls)
	}
}

func TestCacheRetainsLastGoodMembersAndReportsSafeStaleStatus(t *testing.T) {
	clock := time.Unix(100, 0)
	source := &fakeSource{members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:ff"}}}
	cache := NewCache(source, 0, func() time.Time { return clock })

	if _, err := cache.List(context.Background()); err != nil {
		t.Fatal(err)
	}

	clock = clock.Add(DefaultCacheTTL)
	source.err = errors.New("controller token secret and URL must not escape")

	if _, err := cache.List(context.Background()); err == nil {
		t.Fatal("List() error = nil")
	}

	status := cache.Status()

	if !status.Stale || status.LastError == "" || len(status.LastGoodMembers) != 1 {
		t.Fatalf("status = %#v", status)
	}

	status.LastGoodMembers[0].Identity = "changed"

	if cache.Status().LastGoodMembers[0].Identity != "node-1" {
		t.Fatal("Status() returned mutable members")
	}
}

func TestCacheSuccessClearsStaleMetadata(t *testing.T) {
	clock := time.Now()
	source := &fakeSource{members: []Member{{Identity: "node-1", MAC: "aa:bb:cc:dd:ee:ff"}}}
	cache := NewCache(source, 0, func() time.Time { return clock })

	if _, err := cache.List(context.Background()); err != nil {
		t.Fatal(err)
	}

	clock = clock.Add(DefaultCacheTTL)
	source.err = errors.New("down")
	_, _ = cache.List(context.Background())
	source.err = nil

	if _, err := cache.List(context.Background()); err != nil {
		t.Fatal(err)
	}

	if status := cache.Status(); status.Stale || status.LastError != "" {
		t.Fatalf("status after success = %#v", status)
	}
}

func TestHTTPSourceUsesConfiguredControllerURL(t *testing.T) {
	transport := &enumerationRoundTripper{response: &http.Response{
		StatusCode: http.StatusOK,
		Body: io.NopCloser(strings.NewReader(`[ {"show":{"mws":{"member":[` +
			`{"cid":"node-1","mac":"aa:bb:cc:dd:ee:ff","ip":"192.168.1.2","fqdn":"node-1.keenetic.io"},` +
			`{"cid":"node-2","mac":"aa:bb:cc:dd:ee:11","ip":""}` +
			`]}}} ]`)),
		Header: make(http.Header),
	}}
	source := HTTPSource{
		Client: &http.Client{Transport: transport},
		CaptureController: func() ControllerSnapshot {
			return ControllerSnapshot{BaseURL: "http://192.168.1.1:80", Token: "controller-token", Active: true}
		},
	}

	members, err := source.Enumerate(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 2 || members[0].Identity != "node-1" || members[0].FQDN != "node-1.keenetic.io" || members[1].Identity != "node-2" || members[1].IP != "" {
		t.Fatalf("members = %#v", members)
	}

	if transport.request.URL.String() != "http://192.168.1.1:80/rci/" || transport.request.Method != http.MethodPost {
		t.Fatalf("request URL = %s", transport.request.URL)
	}

	if string(transport.requestBody) != `[{"show":{"mws":{"member":{}}}}]` {
		t.Fatalf("request body = %s", transport.requestBody)
	}
}

func TestHTTPSourceEnumerateAcceptsRawMemberArray(t *testing.T) {
	transport := &enumerationRoundTripper{response: &http.Response{
		StatusCode: http.StatusOK,
		Body: io.NopCloser(strings.NewReader(`[{
			"cid":"node-1","mac":"aa:bb:cc:dd:ee:ff","ip":"192.168.1.2"
		},{
			"cid":"node-2","mac":"aa:bb:cc:dd:ee:11","ip":"192.168.1.3"
		}]`)),
		Header: make(http.Header),
	}}
	source := HTTPSource{
		Client: &http.Client{Transport: transport},
		CaptureController: func() ControllerSnapshot {
			return ControllerSnapshot{BaseURL: "http://192.168.1.1:80", Token: "controller-token", Active: true}
		},
	}

	members, err := source.Enumerate(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 2 || members[0].Identity != "node-1" || members[1].Identity != "node-2" {
		t.Fatalf("members = %#v, want two raw-array members", members)
	}

	if transport.request.URL.String() != "http://192.168.1.1:80/rci/" || transport.request.Method != http.MethodPost {
		t.Fatalf("request URL = %s, method = %s", transport.request.URL, transport.request.Method)
	}

	if got := transport.request.Header.Get("X-Ndma-Tkn"); got != "controller-token" {
		t.Fatalf("X-Ndma-Tkn = %q, want controller-token", got)
	}

	if string(transport.requestBody) != `[{"show":{"mws":{"member":{}}}}]` {
		t.Fatalf("request body = %s", transport.requestBody)
	}
}

func TestHTTPSourceReturnsCapturedControllerEpochOnUnauthorized(t *testing.T) {
	source := HTTPSource{
		Client: &http.Client{Transport: &enumerationRoundTripper{response: &http.Response{StatusCode: http.StatusUnauthorized, Body: io.NopCloser(strings.NewReader("{}")), Header: make(http.Header)}}},
		CaptureController: func() ControllerSnapshot {
			return ControllerSnapshot{Active: true, BaseURL: "http://192.0.2.1", Token: "controller", Epoch: 7}
		},
	}
	_, err := source.Enumerate(context.Background())
	var controllerError ControllerHTTPError

	if !errors.As(err, &controllerError) || controllerError.Status != http.StatusUnauthorized || controllerError.Epoch != 7 {
		t.Fatalf("error = %v, controller error = %#v", err, controllerError)
	}
}

func TestHTTPSourceDropsSuccessfulResponseFromStaleEpoch(t *testing.T) {
	transport := &enumerationRoundTripper{response: &http.Response{
		StatusCode: http.StatusOK,
		Body:       io.NopCloser(strings.NewReader(`[{"cid":"node-1","mac":"aa:bb:cc:dd:ee:ff"}]`)),
		Header:     make(http.Header),
	}}
	source := HTTPSource{
		Client: &http.Client{Transport: transport},
		CaptureController: func() ControllerSnapshot {
			return ControllerSnapshot{Active: true, BaseURL: "http://192.0.2.1", Token: "controller", Epoch: 7}
		},
		CurrentEpoch: func() uint64 { return 8 },
	}
	_, err := source.Enumerate(context.Background())
	if !errors.Is(err, ErrStaleResult) {
		t.Fatalf("error = %v, want stale result", err)
	}
}

func TestHTTPSourceTokenlessActiveSnapshot(t *testing.T) {
	transport := &enumerationRoundTripper{response: &http.Response{
		StatusCode: http.StatusOK,
		Body:       io.NopCloser(strings.NewReader(`[{"cid":"node-1","mac":"aa:bb:cc:dd:ee:ff"}]`)),
		Header:     make(http.Header),
	}}
	source := HTTPSource{
		Client: &http.Client{Transport: transport},
		CaptureController: func() ControllerSnapshot {
			return ControllerSnapshot{Active: true, BaseURL: "http://192.0.2.1"}
		},
	}

	if _, err := source.Enumerate(context.Background()); err != nil {
		t.Fatal(err)
	}

	if got := transport.request.Header.Get("X-Ndma-Tkn"); got != "" {
		t.Fatalf("tokenless enumeration sent token header %q", got)
	}

	source.CaptureController = func() ControllerSnapshot {
		return ControllerSnapshot{BaseURL: "http://192.0.2.1"}
	}

	if _, err := source.Enumerate(context.Background()); err == nil || err.Error() != "controller session unavailable" {
		t.Fatalf("inactive snapshot error = %v", err)
	}
}

type fakeSource struct {
	members []Member
	err     error
	calls   int
}

type blockingCacheSource struct {
	calls   atomic.Int32
	members []Member
	started chan struct{}
	release chan struct{}
}

func (s *blockingCacheSource) Enumerate(ctx context.Context) ([]Member, error) {
	members := append([]Member(nil), s.members...)

	if s.calls.Add(1) == 2 {
		close(s.started)

		select {
		case <-s.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	return members, nil
}

type firstBlockingCacheSource struct {
	calls    atomic.Int32
	members  []Member
	firstErr error
	started  chan struct{}
	release  chan struct{}
}

func (s *firstBlockingCacheSource) Enumerate(ctx context.Context) ([]Member, error) {
	call := s.calls.Add(1)

	if call == 1 {
		close(s.started)

		select {
		case <-s.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}

		if s.firstErr != nil {
			return nil, s.firstErr
		}
	}

	return append([]Member(nil), s.members...), nil
}

func closeCacheRelease(release chan struct{}) {
	select {
	case <-release:
	default:
		close(release)
	}
}

func (f *fakeSource) Enumerate(context.Context) ([]Member, error) {
	f.calls++

	if f.err != nil {
		return nil, f.err
	}

	return append([]Member(nil), f.members...), nil
}

type enumerationRoundTripper struct {
	request     *http.Request
	requestBody []byte
	response    *http.Response
}

func (r *enumerationRoundTripper) RoundTrip(request *http.Request) (*http.Response, error) {
	r.request = request
	r.requestBody, _ = io.ReadAll(request.Body)

	return r.response, nil
}

func enumerationTestLogger() *slog.Logger {
	return slog.New(slog.DiscardHandler)
}
