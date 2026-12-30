package luabind

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"mndwd/internal/pluginhost/services"
)

type luaHistory struct {
	samples []byte
	event   []byte
	query   []byte
	events  []byte
}

func (*luaHistory) Close() error { return nil }

func (history *luaHistory) WriteSamples(_ context.Context, series string, payload []byte) error {
	if series != "wan" {
		return &services.Error{Code: services.CodeBadRequest, Message: "unexpected sample series"}
	}

	history.samples = append([]byte(nil), payload...)

	return nil
}

func (history *luaHistory) WriteEvent(_ context.Context, series string, payload []byte) error {
	if series != "outages" {
		return &services.Error{Code: services.CodeBadRequest, Message: "unexpected event series"}
	}

	history.event = append([]byte(nil), payload...)

	return nil
}

func (history *luaHistory) Query(_ context.Context, series string, query []byte) ([]byte, error) {
	if series != "traffic" {
		return nil, &services.Error{Code: services.CodeBadRequest, Message: "unexpected query series"}
	}

	history.query = append([]byte(nil), query...)

	return []byte(`{"keys":{"router":{"rx":{"avg":[null]}}}}`), nil
}

func (history *luaHistory) Events(_ context.Context, series string, query []byte) ([]byte, error) {
	if series != "outages" {
		return nil, &services.Error{Code: services.CodeBadRequest, Message: "unexpected event query series"}
	}

	history.events = append([]byte(nil), query...)

	return []byte(`{"events":[{"type":"down"}]}`), nil
}

func (*luaHistory) Status(context.Context) ([]byte, error) {
	return []byte(`{"enabled":true}`), nil
}

func TestLuaHistoryRoundTripsSamplesEventsQueriesAndNull(t *testing.T) {
	history := &luaHistory{}
	harness := startRuntimeWith(t, `
local mndw = require('mndw')
mndw.http('GET', '/history', function()
  local sampleMeta = {__index = {label = 'mine'}}
  local samples = setmetatable({
    {values = {up = 1, rtt = mndw.json.null}},
  }, sampleMeta)
  local ok, code, message = mndw.history.write_samples('wan', samples)
  if not ok then error(code .. ': ' .. message) end
  assert(samples.label == 'mine' and getmetatable(samples) == sampleMeta)
  local event = {type = 'down', agoMs = 15.9}
  assert(mndw.history.write_event('outages', event))
  assert(event.agoMs == 15.9)
  local traffic = mndw.history.query('traffic', {
    fromMs = -100.9, toMs = 200.9, keys = {'router'}, fields = {'rx'},
  })
  assert(traffic.keys.router.rx.avg[1] == mndw.json.null)
  local events = mndw.history.events('outages', {fromMs = -100.9, toMs = 200.9, types = {'down'}})
  assert(events.events[1].type == 'down')
  local legacy, legacyCode, legacyMessage = mndw.history.query('traffic', {from = 100})
  assert(legacy == nil and legacyCode == 'bad_request' and legacyMessage:find('fromMs'))
  local comma, commaCode = mndw.history.query('traffic', {keys = {'router,other'}})
  assert(comma == nil and commaCode == 'bad_request')
  local unknown, unknownCode, unknownMessage = mndw.history.query('traffic', {feilds = {'rx'}})
  assert(unknown == nil and unknownCode == 'bad_request' and unknownMessage:find('feilds'))
  assert(mndw.history.status().enabled)
  return {body = 'ok'}
end)
`, nil, nil, func(binding *Binding) { binding.config.History = history })

	response, err := harness.client.Get("http://unix/history")
	if err != nil {
		t.Fatal(err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "ok" {
		t.Fatalf("GET /history = %d %q, %v; logs: %s", response.StatusCode, body, readErr, harness.logText())
	}

	var sample []struct {
		Values map[string]json.RawMessage `json:"values"`
	}

	if err := json.Unmarshal(history.samples, &sample); err != nil || len(sample) != 1 || string(sample[0].Values["rtt"]) != "null" {
		t.Fatalf("Lua sample payload = %s, %v", history.samples, err)
	}

	if !strings.Contains(string(history.event), `"agoMs":15`) || !strings.Contains(string(history.event), `"type":"down"`) {
		t.Fatalf("Lua event payload = %s", history.event)
	}

	for name, raw := range map[string][]byte{"query": history.query, "events": history.events} {
		values, err := url.ParseQuery(string(raw))
		if err != nil || values.Get("from") != "-101" || values.Get("to") != "200" {
			t.Errorf("Lua %s options = %q, %v", name, raw, err)
		}
	}

	if values, _ := url.ParseQuery(string(history.query)); values.Get("keys") != "router" || values.Get("fields") != "rx" {
		t.Errorf("Lua query filters = %q", history.query)
	}

	if values, _ := url.ParseQuery(string(history.events)); values.Get("types") != "down" {
		t.Errorf("Lua event filters = %q", history.events)
	}
}

func TestLuaHistoryWithoutServiceReturnsNotPermitted(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require('mndw')
mndw.http('GET', '/history', function()
  local value, code, message = mndw.history.status()
  assert(value == nil and code == 'not_permitted' and message:find('manifest declares no history series'))
  return {body = message}
end)
`, nil)

	response, err := harness.client.Get("http://unix/history")
	if err != nil {
		t.Fatal(err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "not_permitted: manifest declares no history series" {
		t.Fatalf("GET /history = %d %q, %v", response.StatusCode, body, readErr)
	}
}

func TestLuaHistoryDeclaredWithoutSocketReturnsBusy(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require('mndw')
mndw.http('GET', '/history', function()
  local value, code, message = mndw.history.status()
  assert(value == nil and code == 'busy' and message:find('history socket is unavailable'))
  return {body = code}
end)
`, nil, nil, func(binding *Binding) { binding.config.HistoryDeclared = true })

	response, err := harness.client.Get("http://unix/history")
	if err != nil {
		t.Fatal(err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "busy" {
		t.Fatalf("GET /history = %d %q, %v", response.StatusCode, body, readErr)
	}
}

var _ services.HistoryService = (*luaHistory)(nil)
