package rcisession

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"mndwd/internal/rcisession/model"
)

func invalidStoredService(t *testing.T) (*Service, *testServiceStore) {
	t.Helper()

	store := &testServiceStore{document: model.Document{Controller: &model.TokenRecord{Token: "stored-secret", Support: model.SupportInvalid}}}

	return newTestService(t, ServiceConfig{Store: store}), store
}

func TestServiceRecheckControllerRecoversStoredToken(t *testing.T) {
	service, store := invalidStoredService(t)

	var tested string

	verdict, err := service.RecheckController(context.Background(), serviceTestTesterFunc(func(_ context.Context, token string) (ControllerVerdict, error) {
		tested = token

		return ControllerValid, nil
	}))

	if err != nil || verdict != ControllerValid || tested != "stored-secret" {
		t.Fatalf("verdict=%q err=%v tested=%q", verdict, err, tested)
	}

	if got := store.document.Controller.Support; got != model.SupportSupported {
		t.Fatalf("support after recheck = %q, want supported", got)
	}

	if service.ControllerSupport() != model.SupportSupported {
		t.Fatalf("service support = %q", service.ControllerSupport())
	}
}

func TestServiceRecheckControllerKeepsInvalidOnRejection(t *testing.T) {
	service, store := invalidStoredService(t)

	verdict, err := service.RecheckController(context.Background(), serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) {
		return ControllerInvalidToken, nil
	}))

	if err != nil || verdict != ControllerInvalidToken {
		t.Fatalf("verdict=%q err=%v", verdict, err)
	}

	if got := store.document.Controller.Support; got != model.SupportInvalid {
		t.Fatalf("support after rejection = %q, want invalid", got)
	}
}

func TestServiceRecheckControllerKeepsInvalidWhenUnreachable(t *testing.T) {
	service, store := invalidStoredService(t)

	verdict, err := service.RecheckController(context.Background(), serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) {
		return ControllerUnreachable, errors.New("connection refused")
	}))

	if err == nil || verdict != ControllerUnreachable {
		t.Fatalf("verdict=%q err=%v", verdict, err)
	}

	if got := store.document.Controller.Support; got != model.SupportInvalid {
		t.Fatalf("support after unreachable = %q, want invalid", got)
	}
}

func TestServiceRecheckControllerWithoutStoredToken(t *testing.T) {
	for name, document := range map[string]model.Document{
		"no record":   {},
		"empty token": {Controller: &model.TokenRecord{Support: model.SupportNeedsToken}},
	} {
		t.Run(name, func(t *testing.T) {
			service := newTestService(t, ServiceConfig{Store: &testServiceStore{document: document}})

			_, err := service.RecheckController(context.Background(), serviceTestControllerTester{})

			if !errors.Is(err, ErrNoStoredController) {
				t.Fatalf("err = %v, want ErrNoStoredController", err)
			}
		})
	}
}

func TestServiceRecheckControllerRequiresTokenMode(t *testing.T) {
	service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, EnabledStore: &testEnabledStore{enabled: true, set: true}, AuthModeSource: testAuthModeSource{mode: AuthModeNone}})

	_, err := service.RecheckController(context.Background(), serviceTestControllerTester{})

	if !errors.Is(err, ErrAuthModeMismatch) {
		t.Fatalf("err = %v, want ErrAuthModeMismatch", err)
	}
}

func TestHandlerControllerRecheck(t *testing.T) {
	valid := serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) { return ControllerValid, nil })
	invalid := serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) { return ControllerInvalidToken, nil })
	unreachable := serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) {
		return ControllerUnreachable, errors.New("down")
	})

	tests := []struct {
		name       string
		tester     ControllerTester
		csrf       bool
		body       string
		wantStatus int
		wantResult string
	}{
		{name: "valid", tester: valid, csrf: true, wantStatus: http.StatusOK, wantResult: `"result":"valid"`},
		{name: "rejected", tester: invalid, csrf: true, wantStatus: http.StatusOK, wantResult: `"result":"invalid-token"`},
		{name: "unreachable", tester: unreachable, csrf: true, wantStatus: http.StatusBadGateway, wantResult: "RCI_DEVICE_UNREACHABLE"},
		{name: "csrf required", tester: valid, csrf: false, wantStatus: http.StatusForbidden, wantResult: "CSRF_REQUIRED"},
		{name: "body not allowed", tester: valid, csrf: true, body: `{"token":"x"}`, wantStatus: http.StatusBadRequest, wantResult: "BAD_REQUEST"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			service, _ := invalidStoredService(t)
			response := serveHandlerRequest(t, service, test.tester, http.MethodPost, "/api/mndw/rci-session/controller/recheck", test.body, test.csrf)

			if response.Code != test.wantStatus || !strings.Contains(response.Body.String(), test.wantResult) {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}

			if strings.Contains(response.Body.String(), "stored-secret") {
				t.Fatalf("response leaks the stored token: %s", response.Body.String())
			}
		})
	}
}

func TestHandlerControllerRecheckWithoutStoredToken(t *testing.T) {
	service := newTestService(t, ServiceConfig{Store: &testServiceStore{}})
	response := serveHandlerRequest(t, service, serviceTestControllerTester{}, http.MethodPost, "/api/mndw/rci-session/controller/recheck", "", true)

	if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "CONFLICT") {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
}

func TestHandlerControllerRecheckRecoversCapability(t *testing.T) {
	service, _ := invalidStoredService(t)

	if got := service.ControllerSupport(); got != model.SupportInvalid {
		t.Fatalf("precondition support = %q", got)
	}

	response := serveHandlerRequest(t, service, serviceTestControllerTester{}, http.MethodPost, "/api/mndw/rci-session/controller/recheck", "", true)

	if response.Code != http.StatusOK || service.ControllerSupport() != model.SupportSupported {
		t.Fatalf("status=%d support=%q body=%s", response.Code, service.ControllerSupport(), response.Body.String())
	}
}

// A recheck tests the token it read first. If the record is replaced or cleared while the device
// answers, the verdict about the old token must not touch the new state.
func TestServiceRecheckControllerDoesNotRecoverAReplacedRecord(t *testing.T) {
	service, store := invalidStoredService(t)

	verdict, err := service.RecheckController(context.Background(), serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) {
		if replaceErr := store.ReplaceController(model.TokenRecord{Token: "newer-secret", Support: model.SupportInvalid}); replaceErr != nil {
			t.Fatal(replaceErr)
		}

		return ControllerValid, nil
	}))

	if err != nil || verdict != ControllerValid {
		t.Fatalf("verdict=%q err=%v", verdict, err)
	}

	if got := store.document.Controller; got == nil || got.Token != "newer-secret" || got.Support != model.SupportInvalid {
		t.Fatalf("controller after replaced record = %#v, want the newer token still invalid", got)
	}
}

func TestServiceRecheckControllerDoesNotResurrectAClearedRecord(t *testing.T) {
	service, store := invalidStoredService(t)

	_, err := service.RecheckController(context.Background(), serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) {
		if deleteErr := service.DeleteController(); deleteErr != nil {
			t.Fatal(deleteErr)
		}

		return ControllerValid, nil
	}))

	if err != nil || store.document.Controller != nil {
		t.Fatalf("err=%v controller after clear = %#v, want none", err, store.document.Controller)
	}
}
