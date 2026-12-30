package luabind

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	lua "github.com/yuin/gopher-lua"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/services"
)

const (
	eventsResync = "resync"
	eventsClosed = "closed"

	// skippedLogEvery bounds the log lines about items that are neither an event nor a resync.
	skippedLogEvery = time.Minute
)

// luaSubscription is the one event subscription a Lua plugin holds. The host pulls from the service only while a
// task waits in next: nothing is read ahead, so a plugin that does not call next holds the bus back and collects
// nothing in its memory.
type luaSubscription struct {
	source  services.EventsSubscription
	cancel  context.CancelFunc
	topics  *lua.LTable
	dropped *lua.LTable
	log     func(string)

	// owner and waiter belong to the event loop. The owner task keeps the subscription until it ends or the
	// subscription is closed; the waiter is the call of the task that waits in next now.
	owner  *task
	waiter core.Handle

	// slot lets one pull at a time reach the service, so events keep their order when two tasks call next. A pull that
	// waits for the slot gives up when its own call is canceled.
	slot chan struct{}

	once sync.Once

	mu         sync.Mutex
	closed     bool
	release    func()
	skippedLog time.Time
	// held is an event the service handed out and no next call has taken yet: the call that pulled it was canceled
	// before it could deliver. The next call takes it first, so a canceled wait loses nothing.
	held []byte
}

type eventsItem struct {
	resync string
	event  map[string]any
}

func (binding *Binding) installEvents(mndw *lua.LTable) error {
	if !binding.eventsOffered() {
		return nil
	}

	binding.eventsMetatable = binding.state.NewTypeMetatable("mndw.events.subscription")

	methods := binding.state.NewTable()

	next, err := binding.wrapBlocking(binding.state.NewFunction(binding.eventsNext))
	if err != nil {
		return err
	}

	methods.RawSetString("next", next)
	methods.RawSetString("close", binding.state.NewFunction(binding.eventsClose))
	binding.state.SetField(binding.eventsMetatable, "__index", binding.state.NewFunction(func(state *lua.LState) int {
		return binding.eventsIndex(state, methods)
	}))
	binding.state.SetField(binding.eventsMetatable, "__metatable", lua.LString("mndw.events.subscription"))

	module := binding.state.NewTable()

	module.RawSetString("subscribe", binding.state.NewFunction(binding.eventsSubscribe))

	publish, err := binding.wrapBlocking(binding.state.NewFunction(binding.eventsPublish))
	if err != nil {
		return err
	}

	module.RawSetString("publish", publish)
	mndw.RawSetString("events", module)

	return nil
}

// eventsOffered says whether this plugin has the events service: the manifest declares it and this host serves it.
// Without a manifest gate (a unit test of the binding) the service itself decides.
func (binding *Binding) eventsOffered() bool {
	if binding.config.GateService != nil {
		return binding.config.GateService(services.ServiceEvents) == nil
	}

	return binding.config.Events != nil
}

func (binding *Binding) eventsSubscribe(state *lua.LState) int {
	current := binding.assertHostCall(state)

	if binding.config.Events == nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeNotPermitted, Message: "events service is unavailable"})
	}

	requested, err := historyStringList(state.CheckTable(1))
	if err != nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeBadRequest, Message: "topics " + err.Error()})
	}

	after, err := eventsOptions(state.OptTable(2, nil))
	if err != nil {
		return binding.pushHostError(state, err)
	}

	scope := binding.config.PluginScope
	parent := binding.config.Context

	if current != nil && current.scope != nil {
		scope = current.scope
	}

	if scope != nil {
		parent = scope.Context()
	}

	ctx, cancel := context.WithCancel(parent)
	source, topics, dropped, subscribeErr := binding.config.Events.Subscribe(ctx, requested, after)

	if subscribeErr != nil {
		cancel()

		return binding.pushHostError(state, subscribeErr)
	}

	subscription := &luaSubscription{
		source:  source,
		cancel:  cancel,
		release: func() {},
		slot:    make(chan struct{}, 1),
		topics:  binding.stringArray(topics),
		log:     binding.log,
		owner:   current,
	}

	binding.codec.markArray(subscription.topics)

	if len(dropped) > 0 {
		subscription.dropped = binding.stringArray(dropped)

		binding.codec.markArray(subscription.dropped)
	}

	if scope != nil {
		release, accepted := scope.Add(subscription.shutdown)

		if !accepted {
			subscription.shutdown()

			return binding.pushHostError(state, &services.Error{Code: services.CodeClosed, Message: "resource scope is closing"})
		}

		subscription.mu.Lock()

		subscription.release = release
		ended := subscription.closed

		subscription.mu.Unlock()

		// The scope may have ended between the two calls, before the release function was known.
		if ended {
			release()
		}
	}

	if current != nil {
		if current.subscriptions == nil {
			current.subscriptions = make(map[*luaSubscription]struct{})
		}

		current.subscriptions[subscription] = struct{}{}
	}

	value := state.NewUserData()
	value.Value = subscription

	state.SetMetatable(value, binding.eventsMetatable)
	state.Push(value)

	return 1
}

// eventsPublish sends one notice. It waits like any host call, in its own call, so the other tasks go on. The table
// goes to mndwd as it is: the rules for key, level, text and texts are mndwd's, and its answer comes back as the
// error. A result of true means mndwd accepted the notice.
func (binding *Binding) eventsPublish(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.events.publish")

	if binding.config.Events == nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeNotPermitted, Message: "events service is unavailable"})
	}

	notice, err := binding.codec.encode(state.CheckTable(1))
	if err != nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeBadRequest, Message: err.Error()})
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		return nil, binding.config.Events.Publish(ctx, notice)
	}, func(_ any, callErr error) []lua.LValue {
		if callErr != nil {
			return binding.hostErrorValues(callErr)
		}

		return []lua.LValue{lua.LTrue}
	}) {
		return 3
	}

	return state.Yield()
}

// eventsOptions reads opts.after. An empty id counts as no id, as on the wire.
func eventsOptions(options *lua.LTable) (string, error) {
	after := ""

	if options == nil {
		return after, nil
	}

	var optionErr error

	options.ForEach(func(key, value lua.LValue) {
		if optionErr != nil {
			return
		}

		name, ok := key.(lua.LString)

		switch {
		case !ok:
			optionErr = &services.Error{Code: services.CodeBadRequest, Message: "events options must use string keys"}
		case name != "after":
			optionErr = &services.Error{Code: services.CodeBadRequest, Message: fmt.Sprintf("unknown events option %q", string(name))}
		default:
			text, isText := value.(lua.LString)

			if !isText {
				optionErr = &services.Error{Code: services.CodeBadRequest, Message: "events option after must be a string"}

				return
			}

			after = string(text)
		}
	})

	return after, optionErr
}

func (binding *Binding) eventsIndex(state *lua.LState, methods *lua.LTable) int {
	subscription := binding.checkSubscription(state)

	switch key := state.Get(2).(type) {
	case lua.LString:
		switch key {
		case "topics":
			state.Push(subscription.topics)

			return 1
		case "dropped":
			if subscription.dropped == nil {
				state.Push(lua.LNil)
			} else {
				state.Push(subscription.dropped)
			}

			return 1
		}

		state.Push(methods.RawGetString(string(key)))

		return 1
	default:
		state.Push(lua.LNil)

		return 1
	}
}

func (binding *Binding) checkSubscription(state *lua.LState) *luaSubscription {
	value := state.CheckUserData(1)
	subscription, ok := value.Value.(*luaSubscription)

	if !ok || value.Metatable != binding.eventsMetatable {
		state.ArgError(1, "expected an event subscription")
	}

	return subscription
}

func (binding *Binding) eventsNext(state *lua.LState) int {
	current := binding.checkBlocking(state, "sub:next")
	subscription := binding.checkSubscription(state)

	if subscription.isClosed() {
		state.Push(lua.LNil)
		state.Push(lua.LString(eventsClosed))

		return 2
	}

	// A second reader would race the first for the held event and could get it twice, so it is refused. A wait
	// that ended with its scope has no call any more, and does not count.
	if subscription.waiter != 0 && binding.asyncCalls[subscription.waiter] != nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeBusy, Message: "another task is already waiting for an event"})
	}

	handle, started := binding.startAsyncCallHandle(state, current, func(ctx context.Context) (any, error) {
		return subscription.pull(ctx)
	}, func(value any, err error) []lua.LValue {
		return binding.eventsAnswer(subscription, value, err)
	})

	if !started {
		return 3
	}

	subscription.waiter = handle

	return state.Yield()
}

// eventsAnswer turns what one pull ended with into the values next returns. Every failure of the stream is
// "closed": the host gave up for good, or the plugin closed the subscription.
func (binding *Binding) eventsAnswer(subscription *luaSubscription, value any, err error) []lua.LValue {
	if err != nil || subscription.isClosed() {
		binding.closeSubscription(subscription)

		return []lua.LValue{lua.LNil, lua.LString(eventsClosed)}
	}

	item, _ := value.(eventsItem)

	subscription.take()

	if item.event == nil {
		return []lua.LValue{lua.LNil, lua.LString(eventsResync), lua.LString(item.resync)}
	}

	return []lua.LValue{binding.codec.fromJSON(item.event)}
}

// pull waits for the next item of the stream. It runs in its own goroutine, one at a time per subscription.
func (subscription *luaSubscription) pull(ctx context.Context) (any, error) {
	select {
	case subscription.slot <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	defer func() { <-subscription.slot }()

	for {
		payload, err := subscription.payload(ctx)
		if err != nil {
			return nil, err
		}

		item, ok := decodeEventsItem(payload)

		if !ok {
			subscription.take()
			subscription.logSkipped()

			continue
		}

		return item, nil
	}
}

func (subscription *luaSubscription) payload(ctx context.Context) ([]byte, error) {
	subscription.mu.Lock()

	held := subscription.held

	subscription.mu.Unlock()

	if held != nil {
		return held, nil
	}

	payload, err := subscription.source.Next(ctx)
	if err != nil {
		return nil, err
	}

	subscription.mu.Lock()

	subscription.held = payload

	subscription.mu.Unlock()

	return payload, nil
}

// logSkipped writes one line, at most one a minute, about an item the host could not use. mndwd sends no such item,
// so a line is a sign that the host and the daemon do not fit.
func (subscription *luaSubscription) logSkipped() {
	subscription.mu.Lock()

	due := time.Since(subscription.skippedLog) >= skippedLogEvery

	if due {
		subscription.skippedLog = time.Now()
	}

	subscription.mu.Unlock()

	if due && subscription.log != nil {
		subscription.log("events: skipped an item that is neither an event nor a resync")
	}
}

// take drops the held item: it was given to Lua, or it is of a kind this host does not know.
func (subscription *luaSubscription) take() {
	subscription.mu.Lock()

	subscription.held = nil

	subscription.mu.Unlock()
}

func (subscription *luaSubscription) isClosed() bool {
	subscription.mu.Lock()

	defer subscription.mu.Unlock()

	return subscription.closed
}

// shutdown ends the subscription for good: it wakes a waiting next, frees the one slot the service allows, and
// gives the resource back to its scope. It is safe to call twice and from any goroutine.
func (subscription *luaSubscription) shutdown() {
	subscription.once.Do(func() {
		subscription.mu.Lock()

		subscription.closed = true
		release := subscription.release

		subscription.mu.Unlock()

		subscription.cancel()

		_ = subscription.source.Close()

		release()
	})
}

func (binding *Binding) eventsClose(state *lua.LState) int {
	binding.assertHostCall(state)
	binding.closeSubscription(binding.checkSubscription(state))

	return 0
}

// closeSubscription ends a subscription from the event loop and lets its task forget it.
func (binding *Binding) closeSubscription(subscription *luaSubscription) {
	subscription.shutdown()

	if subscription.owner != nil {
		delete(subscription.owner.subscriptions, subscription)
	}
}

func decodeEventsItem(payload []byte) (eventsItem, bool) {
	var envelope struct {
		Type   string         `json:"type"`
		Reason string         `json:"reason"`
		Event  map[string]any `json:"event"`
	}

	if err := json.Unmarshal(payload, &envelope); err != nil {
		return eventsItem{}, false
	}

	switch envelope.Type {
	case "resync":
		return eventsItem{resync: envelope.Reason}, true
	case "event":
		if envelope.Event != nil {
			return eventsItem{event: envelope.Event}, true
		}
	}

	return eventsItem{}, false
}
