//go:build unix

package luabind

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
)

type fakeEventsRequest struct {
	topics []string
	after  string
}

// fakeEvents stands for the daemon's event service: one subscription at a time, handed out by Next one item at a
// time, never read ahead.
type fakeEvents struct {
	mu       sync.Mutex
	requests []fakeEventsRequest
	active   *fakeEventsSubscription
	granted  []string
	dropped  []string
	refuse   error
	ignore   bool
	// publish stands for the daemon's answer to a notice; nil accepts it. notices keeps what the plugin sent.
	publish func(context.Context, []byte) error
	notices []string
}

func (service *fakeEvents) Publish(ctx context.Context, notice []byte) error {
	// The real service refuses what is not one JSON object before it sends anything.
	if _, err := services.NoticeFrame(notice); err != nil {
		return err
	}

	service.mu.Lock()

	service.notices = append(service.notices, string(notice))

	publish := service.publish

	service.mu.Unlock()

	if publish == nil {
		return nil
	}

	return publish(ctx, notice)
}

func (service *fakeEvents) Subscribe(_ context.Context, requested []string, after string) (services.EventsSubscription, []string, []string, error) {
	service.mu.Lock()

	defer service.mu.Unlock()

	service.requests = append(service.requests, fakeEventsRequest{topics: requested, after: after})

	if service.refuse != nil {
		return nil, nil, nil, service.refuse
	}

	if service.active != nil {
		return nil, nil, nil, &services.Error{Code: services.CodeLimit, Message: "plugin already has an event subscription"}
	}

	subscription := &fakeEventsSubscription{
		owner:    service,
		messages: make(chan []byte),
		done:     make(chan struct{}),
		release:  make(chan struct{}),
		ignore:   service.ignore,
	}
	service.active = subscription

	topics := requested

	if service.granted != nil {
		topics = service.granted
	}

	return subscription, topics, service.dropped, nil
}

func (service *fakeEvents) subscriptions() []fakeEventsRequest {
	service.mu.Lock()

	defer service.mu.Unlock()

	return append([]fakeEventsRequest(nil), service.requests...)
}

func (service *fakeEvents) current() *fakeEventsSubscription {
	service.mu.Lock()

	defer service.mu.Unlock()

	return service.active
}

type fakeEventsSubscription struct {
	owner     *fakeEvents
	messages  chan []byte
	done      chan struct{}
	release   chan struct{}
	closeOnce sync.Once
	ignore    bool
	// afterClose counts Next calls made once the subscription was closed: a closed stream is not asked again.
	afterClose atomic.Int32
}

// Next hands out what the test sends. With ignore set it answers only when the test releases it, even when its
// context ended first: a delivery that races a canceled wait.
func (subscription *fakeEventsSubscription) Next(ctx context.Context) ([]byte, error) {
	select {
	case <-subscription.done:
		subscription.afterClose.Add(1)
	default:
	}

	if subscription.ignore {
		select {
		case payload := <-subscription.messages:
			<-subscription.release

			return payload, nil
		case <-subscription.done:
			return nil, io.EOF
		}
	}

	select {
	case payload := <-subscription.messages:
		return payload, nil
	case <-subscription.done:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (subscription *fakeEventsSubscription) Close() error {
	subscription.closeOnce.Do(func() {
		close(subscription.done)

		subscription.owner.mu.Lock()

		if subscription.owner.active == subscription {
			subscription.owner.active = nil
		}

		subscription.owner.mu.Unlock()
	})

	return nil
}

// end stands for the host giving the stream up for good.
func (subscription *fakeEventsSubscription) end() {
	_ = subscription.Close()
}

func (subscription *fakeEventsSubscription) send(t *testing.T, payload string) {
	t.Helper()

	select {
	case subscription.messages <- []byte(payload):
	case <-time.After(2 * time.Second):
		t.Errorf("the plugin did not take %s", payload)
	}
}

func startEventsRuntime(t *testing.T, source string, service *fakeEvents, configureHost ...func(*core.Config)) *runtimeHarness {
	t.Helper()

	return startEventsRuntimeIn(t, source, service, core.NewScope(), configureHost...)
}

func startEventsRuntimeIn(t *testing.T, source string, service *fakeEvents, scope *core.Scope, configureHost ...func(*core.Config)) *runtimeHarness {
	t.Helper()

	// The binding and the host share the plugin scope, as under mndwd: ending it ends the subscription.
	configureHost = append(configureHost, func(config *core.Config) { config.PluginScope = scope })

	return startRuntimeWith(t, source, nil, nil, func(binding *Binding) {
		binding.config.Events = service
		binding.config.PluginScope = scope
	}, configureHost...)
}

func stepClock(t *testing.T, clock *testhost.Clock) {
	t.Helper()

	if err := clock.Step(time.Minute); err != nil {
		t.Fatal(err)
	}
}

func eventually(t *testing.T, what string, done func() bool) {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)

	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}

		time.Sleep(2 * time.Millisecond)
	}
}

func waitForSubscription(t *testing.T, service *fakeEvents) *fakeEventsSubscription {
	t.Helper()

	var subscription *fakeEventsSubscription

	eventually(t, "the plugin to subscribe", func() bool {
		subscription = service.current()

		return subscription != nil
	})

	return subscription
}

const eventWan = `{"type":"event","event":{"id":"e1","ts":1767000000123,"topic":"wan.connected","source":"internal","payload":{"interface":"ISP","address":null},"later":{"v":2}}}`

func TestLuaEventsExistOnlyWhenTheServiceIsDeclared(t *testing.T) {
	declared := func(name string) func(*Binding) {
		return func(binding *Binding) {
			binding.config.Events = &fakeEvents{}
			binding.config.GateService = func(service string) error {
				if service == name {
					return nil
				}

				return &services.Error{Code: services.CodeNotPermitted, Message: "not declared"}
			}
		}
	}

	for name, test := range map[string]struct {
		configure func(*Binding)
		want      string
	}{
		"declared":          {configure: declared(services.ServiceEvents), want: "table"},
		"not declared":      {configure: declared(services.ServiceHistory), want: "nil"},
		"no service at all": {configure: func(*Binding) {}, want: "nil"},
	} {
		t.Run(name, func(t *testing.T) {
			harness := startRuntimeWith(t, `
local mndw = require('mndw')
mndw.http('GET', '/kind', function() return {body = type(mndw.events)} end)
`, nil, nil, test.configure)

			expectAnswer(t, harness, http.MethodGet, "/kind", "", http.StatusOK, test.want)
		})
	}
}

func TestLuaEventsSubscribeReturnsGrantedTopicsAndTheErrorCodes(t *testing.T) {
	service := &fakeEvents{granted: []string{"wan"}, dropped: []string{"net"}}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local events = mndw.events
mndw.http('GET', '/subscribe', function()
  local sub = assert(events.subscribe({'wan', 'net'}, {after = 'e7'}))
  assert(#sub.topics == 1 and sub.topics[1] == 'wan')
  assert(#sub.dropped == 1 and sub.dropped[1] == 'net')
  local second, code = events.subscribe({'wan'})
  assert(second == nil and code == 'limit', tostring(code))
  sub:close()
  local plain = assert(events.subscribe({'wan'}, {after = ''}))
  plain:close()
  local bare = assert(events.subscribe({'wan'}, {}))
  bare:close()
  local _, unknown, unknownMessage = events.subscribe({'wan'}, {afer = 'e1'})
  assert(unknown == 'bad_request' and unknownMessage:find('afer'), tostring(unknown))
  local _, number, numberMessage = events.subscribe({'wan'}, {after = 5})
  assert(number == 'bad_request' and numberMessage:find('after'), tostring(number))
  local _, list, listMessage = events.subscribe({'wan', 5})
  assert(list == 'bad_request' and listMessage:find('topics'), tostring(list))
  return {body = 'ok'}
end)
`, service)

	expectAnswer(t, harness, http.MethodGet, "/subscribe", "", http.StatusOK, "ok")

	requests := service.subscriptions()

	if len(requests) < 4 || requests[0].after != "e7" || strings.Join(requests[0].topics, ",") != "wan,net" || requests[2].after != "" || requests[3].after != "" {
		t.Fatalf("subscribe requests = %+v, want the topics as asked and an empty after twice", requests)
	}
}

func TestLuaEventsSubscribeAnswersTheServiceRefusal(t *testing.T) {
	service := &fakeEvents{refuse: &services.Error{Code: services.CodeNotPermitted, Message: "requested event topics are not granted"}}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
mndw.http('GET', '/refused', function()
  local sub, code, message = mndw.events.subscribe({'wan'})
  return {body = tostring(sub) .. ':' .. code .. ':' .. message}
end)
`, service)

	expectAnswer(t, harness, http.MethodGet, "/refused", "", http.StatusOK, "nil:not_permitted:not_permitted: requested event topics are not granted")
}

func TestLuaEventsNextReturnsEventsResyncAndClosed(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local events = mndw.events
local function read(sub)
  local event, code, reason = sub:next()
  if event then return 'event', event end
  return code, reason
end
mndw.spawn(function()
  local sub = assert(events.subscribe({'wan'}))
  assert(sub.dropped == nil and sub.topics[1] == 'wan')
  local kind, reason = read(sub)
  mndw.log('first:' .. kind .. ':' .. tostring(reason))
  local _, event = read(sub)
  assert(event.id == 'e1' and event.topic == 'wan.connected' and event.source == 'internal')
  assert(event.ts == 1767000000123 and math.floor(event.ts) == event.ts)
  assert(event.payload.interface == 'ISP' and event.payload.address == mndw.json.null)
  assert(event.payload.label == nil and event.later.v == 2)
  local resyncKind, resyncReason = read(sub)
  mndw.log('second:' .. resyncKind .. ':' .. tostring(resyncReason))
  local value, code = sub:next()
  mndw.log('third:' .. tostring(value) .. ':' .. tostring(code))
  local again, againCode
  for _ = 1, 3 do again, againCode = sub:next() end
  mndw.log('fourth:' .. tostring(again) .. ':' .. tostring(againCode))
  local fresh = assert(events.subscribe({'wan'}))
  mndw.log('fresh:' .. tostring(fresh ~= nil))
end)
`, service)

	subscription := waitForSubscription(t, service)

	subscription.send(t, `{"type":"resync","reason":"started"}`)
	subscription.send(t, `{"type":"mystery"}`)
	subscription.send(t, `not json`)
	subscription.send(t, eventWan)
	subscription.send(t, `{"type":"resync","reason":"cursor_expired"}`)
	subscription.end()

	for _, want := range []string{"first:resync:started", "second:resync:cursor_expired", "third:nil:closed", "fourth:nil:closed", "fresh:true"} {
		if !harness.waitForLog(want) {
			t.Fatalf("missing log %q: %s", want, harness.logText())
		}
	}

	// The calls after the end are answered without asking the closed stream again.
	if asked := subscription.afterClose.Load(); asked > 1 {
		t.Fatalf("the closed stream was asked %d times, want at most the one that found it closed", asked)
	}
}

func TestLuaEventsCloseEndsAWaitingNextAndFreesTheSlot(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local events = mndw.events
local sub
mndw.spawn(function()
  sub = assert(events.subscribe({'wan'}))
  local value, code = sub:next()
  mndw.log('waiter:' .. tostring(value) .. ':' .. tostring(code))
end)
mndw.http('GET', '/close', function()
  sub:close()
  sub:close()
  local value, code = sub:next()
  local fresh = assert(events.subscribe({'wan'}))
  fresh:close()
  return {body = tostring(value) .. ':' .. tostring(code)}
end)
`, service)

	waitForSubscription(t, service)
	waitForAnswer(t, harness, "/close", "nil:closed")

	if !harness.waitForLog("waiter:nil:closed") {
		t.Fatalf("the waiting next did not end with closed: %s", harness.logText())
	}
}

func TestLuaEventsNextNeedsATask(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local sub = assert(mndw.events.subscribe({'wan'}))
local _, history = pcall(mndw.history.status)
local _, outside = pcall(sub.next, sub)
local others = tostring(history):gsub('mndw.history.status', 'sub:next')
mndw.http('GET', '/inside', function()
  local _, inside = pcall(sub.next, sub)
  return {body = tostring(outside) .. '|' .. tostring(inside) .. '|' .. others}
end)
`, service)

	_, _, body := send(t, harness, http.MethodGet, "/inside", "")
	parts := strings.Split(body, "|")

	if len(parts) != 3 || !strings.HasSuffix(parts[0], "sub:next requires a host task") || !strings.HasSuffix(parts[2], "requires a host task") ||
		!strings.HasSuffix(parts[1], blockingCallError("sub:next")) {
		t.Fatalf("next outside a task and inside pcall = %q", body)
	}
}

func TestLuaEventsStoppedPluginEndsTheWait(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
mndw.spawn(function()
  local sub = assert(mndw.events.subscribe({'wan'}))
  mndw.log('waiting')
  local value, code = sub:next()
  mndw.log('woke:' .. tostring(value) .. ':' .. tostring(code))
end)
`, service)

	subscription := waitForSubscription(t, service)

	if !harness.waitForLog("waiting") {
		t.Fatalf("the plugin did not wait: %s", harness.logText())
	}

	harness.cancel()

	select {
	case err := <-harness.done:
		harness.done <- err
	case <-time.After(2 * time.Second):
		t.Fatal("the plugin did not stop while a task waited for an event")
	}

	select {
	case <-subscription.done:
	case <-time.After(2 * time.Second):
		t.Fatal("the stopped plugin left its subscription open")
	}
}

func TestLuaEventsReadNothingAheadOfTheTask(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local release = mndw.event()
mndw.spawn(function()
  local sub = assert(mndw.events.subscribe({'wan'}))
  local first = sub:next()
  mndw.log('took:' .. first.id)
  release:wait()
  local second = sub:next()
  mndw.log('took:' .. second.id)
end)
mndw.http('GET', '/go', function() release:notify() return {body = 'go'} end)
`, service)

	subscription := waitForSubscription(t, service)

	subscription.send(t, strings.Replace(eventWan, `"e1"`, `"first"`, 1))

	if !harness.waitForLog("took:first") {
		t.Fatalf("the plugin did not take the first event: %s", harness.logText())
	}

	// Nothing may be waiting on the service: the offer finds no taker within a generous bound.
	select {
	case subscription.messages <- []byte(strings.Replace(eventWan, `"e1"`, `"second"`, 1)):
		t.Fatal("the host took a second event from the service while the plugin was not waiting for one")
	case <-time.After(100 * time.Millisecond):
	}

	expectAnswer(t, harness, http.MethodGet, "/go", "", http.StatusOK, "go")
	subscription.send(t, strings.Replace(eventWan, `"e1"`, `"second"`, 1))

	if !harness.waitForLog("took:second") {
		t.Fatalf("the plugin did not take the second event: %s", harness.logText())
	}
}

func TestLuaEventsCanceledWaitLosesNoEvent(t *testing.T) {
	service := &fakeEvents{ignore: true}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local sub = assert(mndw.events.subscribe({'wan'}))
mndw.http('GET', '/wait', function()
  local event = sub:next()
  return {body = 'late:' .. tostring(event)}
end)
mndw.http('GET', '/read', function()
  local event, code = sub:next()
  return {body = tostring(event and event.id) .. ':' .. tostring(code)}
end)
`, service, func(config *core.Config) {
		config.RequestTimeout = 50 * time.Millisecond
		config.Clock = testhost.NewClock()
	})

	subscription := waitForSubscription(t, service)

	go subscription.send(t, strings.Replace(eventWan, `"e1"`, `"kept"`, 1))

	status, _, _ := send(t, harness, http.MethodGet, "/wait", "")

	if status != http.StatusGatewayTimeout {
		t.Fatalf("the waiting request ended with %d, want 504", status)
	}

	close(subscription.release)

	expectAnswer(t, harness, http.MethodGet, "/read", "", http.StatusOK, "kept:nil")
}

func TestLuaEventsSubscriptionEndsWithItsTask(t *testing.T) {
	for name, handler := range map[string]string{
		"failed task":    `mndw.spawn(function() local sub = assert(mndw.events.subscribe({'wan'})) error('boom') end, {scope = 'plugin'}) return {body = 'ok'}`,
		"finished scope": `local sub = assert(mndw.events.subscribe({'wan'})) return {body = 'ok'}`,
	} {
		t.Run(name, func(t *testing.T) {
			service := &fakeEvents{}
			harness := startEventsRuntime(t, `
local mndw = require('mndw')
mndw.http('GET', '/leave', function() `+handler+` end)
mndw.http('GET', '/again', function()
  local sub, code = mndw.events.subscribe({'wan'})
  return {body = tostring(sub ~= nil) .. ':' .. tostring(code)}
end)
`, service)

			_, _, _ = send(t, harness, http.MethodGet, "/leave", "")

			waitForAnswer(t, harness, "/again", "true:nil")
		})
	}
}

func TestLuaEventsOutliveThePluginTaskThatSubscribed(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local sub
mndw.spawn(function() sub = assert(mndw.events.subscribe({'wan'})) end, {scope = 'plugin'})
mndw.http('GET', '/read', function()
  local event = sub:next()
  return {body = event.id}
end)
`, service)

	subscription := waitForSubscription(t, service)

	go subscription.send(t, eventWan)

	expectAnswer(t, harness, http.MethodGet, "/read", "", http.StatusOK, "e1")
}

func checkEventsExample(t *testing.T, example docExample) {
	service := &fakeEvents{}
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "seen")}, nil, func(binding *Binding) {
		binding.config.Events = service
	})
	subscription := waitForSubscription(t, service)

	subscription.send(t, `{"type":"resync","reason":"started"}`)
	subscription.send(t, eventWan)
	subscription.end()

	waitForAnswer(t, harness, "/seen", `["resync started","e1 wan.connected"]`)
}

var guideExampleMarker = regexp.MustCompile(`^<!--\s*lua-guide-example:\s*([a-z0-9-]+)\s*-->$`)

// guideExample returns the Lua block that follows a `<!-- lua-guide-example: name -->` line of the Lua guide.
func guideExample(t *testing.T, name string) string {
	t.Helper()

	for _, block := range readLuaBlocks(t, luaGuidePage) {
		if match := guideExampleMarker.FindStringSubmatch(block.previous); match != nil && match[1] == name {
			return block.code
		}
	}

	t.Fatalf("%s has no lua-guide-example %q", luaGuidePage, name)

	return ""
}

// The guide's events example keeps its cursor in storage once a minute, subscribes after it, reads again after
// resync, and subscribes again a minute after the stream closed.
func TestLuaGuideEventsExampleRuns(t *testing.T) {
	service := &fakeEvents{}
	clock := testhost.NewClock()

	var binding *Binding

	harness := startRuntimeWith(t, guideExample(t, "events"), nil, nil, func(configured *Binding) {
		binding = configured
		configured.config.Events = service
		configured.config.Routes = []manifest.BackendRoute{httpRoute("GET", "lost")}

		withStorage(t, map[string]string{"cursor": "e0"})(configured)
	}, withClock(clock))
	subscription := waitForSubscription(t, service)

	if requests := service.subscriptions(); len(requests) != 1 || requests[0].after != "e0" {
		t.Fatalf("first subscribe = %+v, want the cursor kept in storage", requests)
	}

	subscription.send(t, `{"type":"resync","reason":"cursor_expired"}`)
	subscription.send(t, strings.Replace(eventWan, `"wan.connected"`, `"wan.disconnected"`, 1))
	subscription.send(t, strings.Replace(eventWan, `"e1"`, `"e2"`, 1))

	waitForAnswer(t, harness, "/lost", `{"lost":1}`)

	if !harness.waitForLog("events may be missing") {
		t.Fatalf("resync did not make the example read the state again: %s", harness.logText())
	}

	stepClock(t, clock)

	eventually(t, "the cursor in storage", func() bool {
		stored, _ := binding.config.Storage.Get("cursor")

		return string(stored) == "e2"
	})

	// An unchanged cursor is not written again: the router's flash is kept for what changed.
	if err := binding.config.Storage.Remove("cursor"); err != nil {
		t.Fatal(err)
	}

	stepClock(t, clock)
	expectAnswer(t, harness, http.MethodGet, "/lost", "", http.StatusOK, `{"lost":1}`)
	time.Sleep(50 * time.Millisecond)

	if stored, err := binding.config.Storage.Get("cursor"); err == nil {
		t.Fatalf("the cursor was written again without a change: %q", stored)
	}

	subscription.end()

	// The pause starts when the plugin has seen the end, so the clock is stepped until the second subscribe comes.
	eventually(t, "the second subscribe", func() bool {
		stepClock(t, clock)

		return len(service.subscriptions()) >= 2
	})

	if requests := service.subscriptions(); len(requests) < 2 || requests[1].after != "e2" {
		t.Fatalf("second subscribe = %+v, want it after e2 once the stream closed", requests)
	}
}

func TestLuaEventsASecondReaderIsBusyAndNoEventIsDoubled(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local sub = assert(mndw.events.subscribe({'wan'}))
local got = {}
local busy = 0
for _ = 1, 3 do
  mndw.spawn(function()
    while true do
      local event, code = sub:next()
      if event then
        got[#got + 1] = event.id
      elseif code == 'busy' then
        busy = busy + 1
        mndw.sleep(0.001)
      else
        return
      end
    end
  end)
end
mndw.http('GET', '/got', function() return {body = busy > 0 and table.concat(got, ',') or 'no busy yet'} end)
`, service)
	subscription := waitForSubscription(t, service)
	want := make([]string, 0, 300)

	for index := 0; index < 300; index++ {
		id := fmt.Sprint(index)
		want = append(want, id)

		subscription.send(t, strings.Replace(eventWan, `"e1"`, `"`+id+`"`, 1))
	}

	waitForAnswer(t, harness, "/got", strings.Join(want, ","))
}

func TestLuaEventsASecondNextAnswersBusyAtOnce(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local sub = assert(mndw.events.subscribe({'wan'}))
mndw.spawn(function()
  mndw.log('waiting')
  sub:next()
end)
mndw.http('GET', '/second', function()
  local event, code, message = sub:next()
  return {body = tostring(event) .. ':' .. code .. ':' .. message}
end)
`, service)

	if !harness.waitForLog("waiting") {
		t.Fatalf("the first reader did not wait: %s", harness.logText())
	}

	expectAnswer(t, harness, http.MethodGet, "/second", "", http.StatusOK, "nil:busy:busy: another task is already waiting for an event")
}

func TestLuaEventsCloseWinsOverAnEventThatJustArrived(t *testing.T) {
	service := &fakeEvents{ignore: true}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local sub = assert(mndw.events.subscribe({'wan'}))
mndw.spawn(function()
  local event, code = sub:next()
  mndw.log('reader:' .. tostring(event) .. ':' .. tostring(code))
end)
mndw.http('GET', '/close', function() sub:close() return {body = 'closed'} end)
`, service)
	subscription := waitForSubscription(t, service)

	// The service has handed the event over; it reaches the plugin only after the plugin closed the subscription.
	subscription.send(t, eventWan)
	expectAnswer(t, harness, http.MethodGet, "/close", "", http.StatusOK, "closed")
	close(subscription.release)

	if !harness.waitForLog("reader:nil:closed") {
		t.Fatalf("a closed subscription still delivered the event: %s", harness.logText())
	}
}

func TestLuaEventsSubscribeInAnEndingScopeIsClosedAgain(t *testing.T) {
	service := &fakeEvents{}
	scope := core.NewScope()
	harness := startEventsRuntimeIn(t, `
local mndw = require('mndw')
mndw.http('GET', '/late', function()
  mndw.spawn(function()
    local sub, code = mndw.events.subscribe({'wan'})
    mndw.log('late:' .. tostring(sub) .. ':' .. tostring(code))
  end, {scope = 'plugin'})
  return {body = 'ok'}
end)
`, service, scope)

	scope.End()
	expectAnswer(t, harness, http.MethodGet, "/late", "", http.StatusOK, "ok")

	if !harness.waitForLog("late:nil:closed") {
		t.Fatalf("a subscription in an ending scope was not refused: %s", harness.logText())
	}

	if service.current() != nil {
		t.Fatal("the refused subscription was left open at the service")
	}
}

// The loop of the guide ends when its scope ends: next says canceled, and the loop returns instead of subscribing
// and sleeping again without a pause.
func TestLuaEventsLoopEndsWhenItsScopeEnds(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
mndw.http('GET', '/watch', function()
  mndw.spawn(function()
    while true do
      local sub, code = mndw.events.subscribe({'wan'})
      if sub == nil then
        mndw.log('cannot subscribe: ' .. code)
        if not mndw.sleep(60) then return end
      else
        while true do
          local event, status = sub:next()
          if event == nil and status ~= 'resync' then
            mndw.log('ended: ' .. status)
            if status ~= 'closed' then return end
            if not mndw.sleep(60) then return end
            break
          end
        end
      end
    end
  end)
  mndw.sleep(0.01)
  return {body = 'ok'}
end)
mndw.http('GET', '/alive', function() return {body = 'alive'} end)
`, service)

	expectAnswer(t, harness, http.MethodGet, "/watch", "", http.StatusOK, "ok")

	if !harness.waitForLog("ended: canceled") {
		t.Fatalf("next did not answer canceled when its scope ended: %s", harness.logText())
	}

	expectAnswer(t, harness, http.MethodGet, "/alive", "", http.StatusOK, "alive")

	if lines := strings.Count(harness.logText(), "\n"); lines > 3 {
		t.Fatalf("the loop went on after its scope ended: %d log lines: %s", lines, harness.logText())
	}
}

// The guide's example, with events arriving all the time, must not keep the plugin from stopping.
func TestLuaGuideEventsExampleStopsUnderLoad(t *testing.T) {
	source := guideExample(t, "events")

	for round := 0; round < 15; round++ {
		service := &fakeEvents{}
		harness := startEventsRuntime(t, source, service, func(config *core.Config) {
			config.Clock = testhost.NewClock()
		})
		subscription := waitForSubscription(t, service)
		quit := make(chan struct{})

		go func() {
			for index := 0; ; index++ {
				select {
				case subscription.messages <- []byte(strings.Replace(eventWan, `"e1"`, `"`+fmt.Sprint(index)+`"`, 1)):
				case <-subscription.done:
					return
				case <-quit:
					return
				}
			}
		}()

		time.Sleep(time.Duration(round%4) * time.Millisecond)
		harness.cancel()

		select {
		case err := <-harness.done:
			harness.done <- err
		case <-time.After(3 * time.Second):
			close(quit)
			t.Fatalf("round %d: the plugin did not stop; log tail: %q", round, harness.logText())
		}

		close(quit)
	}
}

func TestLuaEventsSkippedItemsAreLoggedOncePerMinute(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
mndw.spawn(function()
  local sub = assert(mndw.events.subscribe({'wan'}))
  local event = sub:next()
  mndw.log('event:' .. event.id)
end)
`, service)
	subscription := waitForSubscription(t, service)

	subscription.send(t, `{"type":"event","event":{"n":1e999}}`)
	subscription.send(t, `not json`)
	subscription.send(t, eventWan)

	if !harness.waitForLog("event:e1") {
		t.Fatalf("the plugin did not get the event after two skipped items: %s", harness.logText())
	}

	if count := strings.Count(harness.logText(), "skipped an item"); count != 1 {
		t.Fatalf("skipped items were logged %d times, want once: %s", count, harness.logText())
	}
}
