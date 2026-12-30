package rcisession

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"mndwd/internal/rcisession/model"
)

const DefaultControllerURL = "http://127.0.0.1:79"

// ValidateControllerURLShape parses raw (without trimming) and enforces the
// controller-URL shape shared by the daemon flag and the session service: an
// absolute HTTP(S) URL carrying only a scheme and host — no userinfo, query,
// fragment, or path beyond "/". It returns the parsed URL on success. Callers
// layer their own policy (whitespace trimming, default-filling, loopback/remote
// rules) on top.
func ValidateControllerURLShape(raw string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.Hostname() == "" {
		return nil, fmt.Errorf("controller URL must be an absolute HTTP(S) URL, got %q", raw)
	}

	if parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.Path != "" && parsed.Path != "/") {
		return nil, fmt.Errorf("controller URL must contain only scheme and host, got %q", raw)
	}

	return parsed, nil
}

// IsLoopbackHost reports whether host is a loopback IP literal.
func IsLoopbackHost(host string) bool {
	ip := net.ParseIP(host)

	return ip != nil && ip.IsLoopback()
}

type ControllerHTTPTester struct {
	Client  *http.Client
	Timeout time.Duration
	BaseURL string
}

func (t ControllerHTTPTester) Test(ctx context.Context, token string) (ControllerVerdict, error) {
	client := t.Client

	if client == nil {
		client = &http.Client{}
	}

	requestContext := ctx
	var cancel context.CancelFunc

	if t.Timeout > 0 {
		requestContext, cancel = context.WithTimeout(ctx, t.Timeout)

		defer cancel()
	}

	request, err := http.NewRequestWithContext(requestContext, http.MethodGet, strings.TrimRight(controllerURL(t.BaseURL), "/")+"/rci/show/version", nil)
	if err != nil {
		return ControllerUnreachable, fmt.Errorf("build controller test request: %w", err)
	}

	if token != "" {
		request.Header.Set("X-Ndma-Tkn", token)
	}

	response, err := client.Do(request)
	if err != nil {
		return ControllerUnreachable, fmt.Errorf("controller test request failed: %w", err)
	}

	defer func() {
		_ = response.Body.Close()
	}()

	_, _ = io.CopyN(io.Discard, response.Body, 512<<10)

	switch response.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden:
		return ControllerInvalidToken, nil
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return ControllerUnsupported, nil
	case http.StatusOK:
		return ControllerValid, nil
	default:
		return ControllerUnreachable, fmt.Errorf("controller test returned status %d", response.StatusCode)
	}
}

func controllerURL(baseURL string) string {
	if strings.TrimSpace(baseURL) == "" {
		return DefaultControllerURL
	}

	return strings.TrimRight(baseURL, "/")
}

type ControllerVerdict string

const (
	ControllerValid        ControllerVerdict = "valid"
	ControllerInvalidToken ControllerVerdict = "invalid-token"
	ControllerUnsupported  ControllerVerdict = "unsupported-firmware"
	ControllerUnreachable  ControllerVerdict = "unreachable"
)

type ControllerTester interface {
	Test(context.Context, string) (ControllerVerdict, error)
}

func (s *Service) TestController(ctx context.Context, tester ControllerTester, token string) (ControllerVerdict, error) {
	if token == "" {
		return ControllerInvalidToken, nil
	}

	if tester == nil {
		return ControllerUnreachable, fmt.Errorf("controller tester unavailable")
	}

	verdict, err := tester.Test(ctx, token)
	if err != nil {
		s.logControllerTesterFailure("test", verdict, err)
	}

	if err == nil && verdict == ControllerValid {
		recovered := false

		s.controllerMu.Lock()

		document, snapshotErr := s.store.Snapshot()

		if snapshotErr == nil && document.Controller != nil && document.Controller.Token == token && document.Controller.Support == model.SupportInvalid {
			record := *document.Controller
			record.Support = model.SupportSupported

			if replaceErr := s.store.ReplaceController(record); replaceErr == nil {
				s.bumpControllerEpochLocked()

				recovered = true
			}
		}

		s.controllerMu.Unlock()

		if recovered {
			s.notifyMutation("controller-token-recovered")
		}
	}

	return verdict, err
}

// RecheckController tests the token already stored on the daemon, so a token
// the user can no longer read back can still recover from `invalid`. The token
// never leaves the daemon: only the verdict is returned. Recovery itself is
// TestController's existing path (tested token equals the stored one).
func (s *Service) RecheckController(ctx context.Context, tester ControllerTester) (ControllerVerdict, error) {
	if s.AuthMode() != AuthModeToken {
		return ControllerUnreachable, ErrAuthModeMismatch
	}

	document, err := s.store.Snapshot()
	if err != nil {
		return ControllerUnreachable, err
	}

	if document.Controller == nil || document.Controller.Token == "" {
		return ControllerUnreachable, ErrNoStoredController
	}

	return s.TestController(ctx, tester, document.Controller.Token)
}

func (s *Service) SaveController(ctx context.Context, tester ControllerTester, token string) (ControllerVerdict, error) {
	if token == "" {
		return ControllerInvalidToken, nil
	}

	if tester == nil {
		return ControllerUnreachable, fmt.Errorf("controller tester unavailable")
	}

	verdict, err := tester.Test(ctx, token)
	if err != nil {
		s.logControllerTesterFailure("save", verdict, err)
	}

	if err != nil || verdict != ControllerValid {
		return verdict, err
	}

	checked := s.now().UTC()
	previous, previousErr := s.store.Snapshot()

	if previousErr == nil && previous.Controller != nil && previous.Controller.Token != token {
		s.notifyBeforeSessionDiscard("controller-replaced")
	}

	s.controllerMu.Lock()

	document, snapshotErr := s.store.Snapshot()
	previousToken := ""

	if snapshotErr == nil && document.Controller != nil {
		previousToken = document.Controller.Token
	}

	if err := s.store.ReplaceController(model.TokenRecord{
		Token:         token,
		Support:       model.SupportSupported,
		LastCheckedAt: &checked,
	}); err != nil {
		s.controllerMu.Unlock()
		s.notifyMutation("controller-token-save-failed")

		return ControllerUnreachable, err
	}

	changed := previousToken != token

	if changed {
		s.bumpControllerEpochLocked()
	}

	var enabledErr error

	if enabledStore := s.enabledStore; enabledStore != nil {
		enabled, set := enabledStore.PersistentRCIEnabled()

		if set && !enabled {
			enabledErr = enabledStore.SetPersistentRCIEnabled(true)
		}
	}

	s.controllerMu.Unlock()

	if changed {
		if manager := s.SessionManager(); manager != nil {
			manager.DiscardAll()
		}
	}

	s.notifyMutation("controller-token-saved")

	if enabledErr != nil {
		return ControllerUnreachable, enabledErr
	}

	return verdict, nil
}

func (s *Service) logControllerTesterFailure(operation string, verdict ControllerVerdict, err error) {
	host := ""

	if controllerURL, parseErr := url.Parse(s.controllerURL); parseErr == nil {
		host = controllerURL.Host
	}

	s.logger.Warn("controller "+operation+" failed", "verdict", verdict, "error", err, "host", host)
}

func (s *Service) DeleteController() error {
	mode := s.AuthMode()

	s.notifyBeforeSessionDiscard("controller-deleted")

	s.controllerMu.Lock()

	if enabledStore := s.enabledStore; enabledStore != nil {
		if err := enabledStore.SetPersistentRCIEnabled(false); err != nil {
			s.controllerMu.Unlock()
			s.notifyMutation("controller-delete-failed")

			return err
		}
	}

	var deleteErr error

	if mode != AuthModeNone {
		deleteErr = s.store.DeleteController()
	}

	s.bumpControllerEpochLocked()
	s.controllerMu.Unlock()

	if manager := s.SessionManager(); manager != nil {
		manager.DiscardAll()
	}

	if s.enumerator != nil {
		s.enumerator.Invalidate()
	}

	s.notifyMutation("controller-token-deleted")

	return deleteErr
}

func (s *Service) bumpControllerEpochLocked() {
	s.controllerEpoch++
}
