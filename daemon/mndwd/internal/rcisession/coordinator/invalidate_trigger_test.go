package coordinator

import (
	"context"
	"errors"
	"net"
	"net/http"
	"testing"

	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/model"
)

type failingEnumerator struct {
	// err is built per call so the epoch can be read from the live service.
	err func() error
}

func (e failingEnumerator) List(context.Context) ([]enumeration.Member, error) { return nil, e.err() }

func (failingEnumerator) Invalidate() {}

func (failingEnumerator) Status() enumeration.CacheStatus { return enumeration.CacheStatus{} }

func reconcileWithEnumerationError(t *testing.T, build func(epoch uint64) error) model.Support {
	t.Helper()

	store := &assemblySessionStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller-token", Support: model.SupportSupported}}}

	var service *rcisession.Service

	service = newCoordinatorService(t, rcisession.ServiceConfig{
		Store:      store,
		Enumerator: failingEnumerator{err: func() error { return build(service.ControllerEpoch()) }},
	})

	assembly := &Coordinator{
		service:    service,
		manager:    service.SessionManager(),
		enumerator: service.Enumerator(),
		logger:     coordinatorTestLogger(),
	}

	assembly.reconcileSessions(context.Background())

	return store.document.Controller.Support
}

// Pins every enumeration outcome that may mark the stored controller token
// invalid: only the controller rejecting it (401/403) does.
func TestReconcileSessionsInvalidatesControllerOnlyOnRejectedToken(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		got := reconcileWithEnumerationError(t, func(epoch uint64) error {
			return enumeration.ControllerHTTPError{Status: status, Epoch: epoch}
		})

		if got != model.SupportInvalid {
			t.Errorf("status %d: support = %q, want invalid", status, got)
		}
	}
}

func TestReconcileSessionsKeepsControllerOnTransientEnumerationError(t *testing.T) {
	for name, failure := range map[string]error{
		"deadline":           context.DeadlineExceeded,
		"connection refused": &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")},
		"unreachable":        enumeration.ErrTargetUnreachable,
		"malformed":          errors.New("malformed members"),
	} {
		got := reconcileWithEnumerationError(t, func(uint64) error { return failure })

		if got != model.SupportSupported {
			t.Errorf("%s: support = %q, want supported", name, got)
		}
	}
}
