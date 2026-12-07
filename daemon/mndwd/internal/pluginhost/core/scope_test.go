package core

import (
	"context"
	"testing"
	"time"
)

func TestScopeClosingRefusesNewResources(t *testing.T) {
	scope := NewScope()
	ended := make(chan struct{}, 1)
	release, accepted := scope.Add(func() { ended <- struct{}{} })

	if !accepted {
		t.Fatal("open scope refused a resource")
	}

	scope.End()

	select {
	case <-ended:
	case <-time.After(time.Second):
		t.Fatal("scope did not end its resource")
	}

	if _, accepted := scope.Add(func() {}); accepted {
		t.Fatal("closing scope accepted a new resource")
	}

	release()
	waitForScope(t, scope)
}

func TestSpawnedTaskInheritsScope(t *testing.T) {
	scope := NewScope()
	finished := make(chan struct{})

	if !scope.Go(func(ctx context.Context) {
		<-ctx.Done()
		close(finished)
	}) {
		t.Fatal("open scope refused a spawned task")
	}

	scope.End()

	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("spawned task did not inherit scope cancellation")
	}

	waitForScope(t, scope)
}

func TestPluginScopeOutlivesConnection(t *testing.T) {
	pluginScope := NewScope()
	connectionScope := NewScope()
	pluginRelease, accepted := pluginScope.Add(func() {})

	if !accepted {
		t.Fatal("plugin scope refused its resource")
	}

	connectionRelease, accepted := connectionScope.Add(func() {})

	if !accepted {
		t.Fatal("connection scope refused its resource")
	}

	connectionScope.End()
	connectionRelease()
	waitForScope(t, connectionScope)

	select {
	case <-pluginScope.Done():
		t.Fatal("connection end closed the plugin scope")
	default:
	}

	pluginScope.End()
	pluginRelease()
	waitForScope(t, pluginScope)
}

func waitForScope(t *testing.T, scope *Scope) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := scope.Wait(ctx); err != nil {
		t.Fatalf("scope did not close: %v", err)
	}
}
