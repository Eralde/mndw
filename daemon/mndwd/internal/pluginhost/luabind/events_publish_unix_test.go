//go:build unix

package luabind

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
)

func (service *fakeEvents) sent() []string {
	service.mu.Lock()

	defer service.mu.Unlock()

	return append([]string(nil), service.notices...)
}

func TestLuaEventsPublishWorksFromATask(t *testing.T) {
	service := &fakeEvents{}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
mndw.http('GET', '/route', function()
  assert(mndw.events.publish({key = 'k', level = 'info', text = 'from a route'}))
  return {body = 'ok'}
end)
`, service)

	expectAnswer(t, harness, http.MethodGet, "/route", "", http.StatusOK, "ok")

	if got := service.sent(); len(got) != 1 || !strings.Contains(got[0], `"text":"from a route"`) {
		t.Fatalf("notices = %v", got)
	}
}

func TestLuaEventsPublishWorksInAShutdownHook(t *testing.T) {
	pluginScope := core.NewScope()
	service := &fakeEvents{}
	began := false
	harness := startRuntimeWith(t, `
local mndw = require('mndw')
mndw.on_shutdown(function(reason)
  assert(mndw.events.publish({key = 'stopped', level = 'info', text = reason}))
end)
mndw.http('GET', '/ready', function() return {body = 'ready'} end)
`, nil, nil, func(binding *Binding) {
		binding.config.Events = service
		binding.config.PluginScope = pluginScope
		binding.resumeObserver = func(int, int, bool, bool) {
			if !began {
				began = true

				binding.BeginShutdown(core.ShutdownReasonUpgrade)
			}
		}
	}, func(config *core.Config) { config.PluginScope = pluginScope })

	expectAnswer(t, harness, http.MethodGet, "/ready", "", http.StatusOK, "ready")

	select {
	case <-harness.binding.ShutdownDone():
	case <-time.After(2 * time.Second):
		t.Fatalf("the shutdown hook did not finish: %s", harness.logText())
	}

	if got := service.sent(); len(got) != 1 || !strings.Contains(got[0], `"text":"upgrade"`) {
		t.Fatalf("notices from the shutdown hook = %v", got)
	}
}

func TestLuaEventsPublishReturnsTrueOrTheCodeAndMessage(t *testing.T) {
	service := &fakeEvents{}
	service.publish = func(_ context.Context, notice []byte) error {
		switch {
		case strings.Contains(string(notice), `"limit"`):
			return &services.Error{Code: services.CodeLimit, Message: "plugin notice rate limit exceeded"}
		case strings.Contains(string(notice), `"refused"`):
			return &services.Error{Code: services.CodeBadRequest, Message: "invalid publish message"}
		case strings.Contains(string(notice), `"lost"`):
			return &services.Error{Code: services.CodeTimeout, Message: "no answer; it may have been published"}
		}

		return nil
	}
	harness := startEventsRuntime(t, `
local mndw = require('mndw')
local publish = mndw.events.publish
local function try(text, extra)
  local notice = {key = 'k', level = 'info', text = text}
  for name, value in pairs(extra or {}) do notice[name] = value end
  local ok, code, message = publish(notice)
  return tostring(ok) .. ':' .. tostring(code) .. ':' .. tostring(message)
end
mndw.http('GET', '/codes', function()
  local out = {
    try('fine', {texts = {ru = 'Хорошо'}}),
    try('limit'),
    try('refused'),
    try('lost'),
  }
  local _, list, listMessage = publish({'a list is not a notice'})
  local cycle = {key = 'k'}
  cycle.self = cycle
  local _, cyclic = publish(cycle)
  out[#out + 1] = tostring(list) .. ':' .. tostring(listMessage)
  out[#out + 1] = tostring(cyclic)
  return {body = table.concat(out, '|')}
end)
`, service)
	_, _, body := send(t, harness, http.MethodGet, "/codes", "")
	want := []string{
		"true:nil:nil",
		"nil:limit:limit: plugin notice rate limit exceeded",
		"nil:bad_request:bad_request: invalid publish message",
		"nil:timeout:timeout: no answer; it may have been published",
		// A list is not a notice object; the service refuses it before it sends anything.
		"bad_request:bad_request: a notice must be an object with key, level and text",
		"bad_request",
	}

	if got := strings.Split(body, "|"); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("answers = %q, want %q; logs: %s", got, want, harness.logText())
	}

	if sent := service.sent(); len(sent) != 4 || sent[0] != `{"key":"k","level":"info","text":"fine","texts":{"ru":"Хорошо"}}` {
		t.Fatalf("notices the service got = %q", sent)
	}
}

func checkNoticeExample(t *testing.T, example docExample) {
	service := &fakeEvents{}
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("POST", "test-notice")}, nil, func(binding *Binding) {
		binding.config.Events = service
	})

	expectAnswer(t, harness, http.MethodPost, "/test-notice", "", http.StatusOK, `{"sent":true}`)

	if got := service.sent(); len(got) != 1 || !strings.Contains(got[0], `"texts":{"ru":"Проверочное сообщение от плагина"}`) {
		t.Fatalf("notices = %v, want one with its Russian text", got)
	}

	service.mu.Lock()

	service.publish = func(context.Context, []byte) error {
		return &services.Error{Code: services.CodeLimit, Message: "plugin notice rate limit exceeded"}
	}

	service.mu.Unlock()

	expectAnswer(t, harness, http.MethodPost, "/test-notice", "", http.StatusBadGateway,
		`{"error":"limit","message":"limit: plugin notice rate limit exceeded"}`)
}

// The guide's backup example sends one line without control characters when the program fails, with no half letter
// and no empty text, nothing when it succeeds, and logs what mndw answered when it refuses.
func TestLuaGuideNoticeExampleRuns(t *testing.T) {
	service := &fakeEvents{}
	clock := testhost.NewClock()
	script := `echo "disk not found
second line" >&2
printf 'tab\there' >&2
exit 1
`
	harness := startRuntimeWith(t, guideExample(t, "notice"), nil, nil, func(binding *Binding) {
		binding.config.Events = service
	}, withClock(clock), withPrograms(t, map[string]string{"backup-copy": script}))

	harness.waitReady()

	if err := clock.Step(24 * time.Hour); err != nil {
		t.Fatal(err)
	}

	eventually(t, "the notice about the failed backup", func() bool { return len(service.sent()) == 1 })

	if got := service.sent()[0]; got != `{"key":"backup.failed","level":"error","text":"Backup failed: disk not found"}` {
		t.Fatalf("notice = %s", got)
	}

	service.mu.Lock()

	service.publish = func(context.Context, []byte) error {
		return &services.Error{Code: services.CodeLimit, Message: "plugin notice rate limit exceeded"}
	}

	service.mu.Unlock()

	if err := clock.Step(24 * time.Hour); err != nil {
		t.Fatal(err)
	}

	if !harness.waitForLog("could not send the notice: limit: limit: plugin notice rate limit exceeded") {
		t.Fatalf("the refusal was not logged: %s", harness.logText())
	}
}

// The line is cut at a whole letter whichever side of the cut a two-byte letter falls on, and a line of spaces gives
// the exit code instead of an empty text.
func TestLuaGuideNoticeExampleCutsAtWholeLettersAndNeverSendsAnEmptyText(t *testing.T) {
	for _, test := range []struct {
		name   string
		script string
		text   string
	}{
		{"cut inside a letter", `printf 'x' >&2; i=0; while [ $i -lt 100 ]; do printf '\321\217' >&2; i=$((i+1)); done; exit 1`,
			"Backup failed: x" + strings.Repeat("я", 74)},
		{"cut between letters", `i=0; while [ $i -lt 100 ]; do printf '\321\217' >&2; i=$((i+1)); done; exit 1`,
			"Backup failed: " + strings.Repeat("я", 75)},
		{"only spaces", `printf '   ' >&2; exit 3`, "Backup failed: exit code 3"},
	} {
		t.Run(test.name, func(t *testing.T) {
			service := &fakeEvents{}
			clock := testhost.NewClock()
			harness := startRuntimeWith(t, guideExample(t, "notice"), nil, nil, func(binding *Binding) {
				binding.config.Events = service
			}, withClock(clock), withPrograms(t, map[string]string{"backup-copy": test.script}))

			harness.waitReady()

			if err := clock.Step(24 * time.Hour); err != nil {
				t.Fatal(err)
			}

			eventually(t, "the notice about the failed backup", func() bool { return len(service.sent()) == 1 })

			if got, want := service.sent()[0], `{"key":"backup.failed","level":"error","text":"`+test.text+`"}`; got != want {
				t.Fatalf("notice = %s, want %s", got, want)
			}
		})
	}
}
