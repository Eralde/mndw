// Package proxy forwards a single outbound RCI request to a resolved target and
// returns its response under strict size and time caps.
package proxy

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/target"
)

var (
	ErrBadRequest        = errors.New("bad proxy request")
	ErrWriteNotPermitted = errors.New("write not permitted")
	ErrNoSession         = errors.New("no session for target")
	ErrUnsupported       = errors.New("target unsupported")
	ErrTargetUnreachable = errors.New("target unreachable")
	// ErrDeviceFactsNotKnown is returned while device facts may still identify an MWS controller.
	ErrDeviceFactsNotKnown       = fmt.Errorf("%w: device mode not known yet", ErrTargetUnreachable)
	ErrResolverUnavailable       = errors.New("resolver unavailable")
	ErrRedirectRejected          = errors.New("redirect rejected")
	ErrTLSVerificationFailed     = errors.New("tls verification failed")
	ErrSecureEndpointUnavailable = errors.New("secure endpoint unavailable")
	ErrSessionInvalid            = errors.New("session invalid")
	ErrResponseTooLarge          = errors.New("proxy response too large")
)

type Request struct {
	Target     string
	Method     string
	Path       string
	Body       []byte
	AllowWrite bool
}

type Response struct {
	Status  int
	Headers http.Header
	Body    []byte
}

type Destination struct {
	Controller      bool
	BaseURL         string
	Token           string
	Client          *http.Client
	Support         model.Support
	AllowInsecure   bool
	Generation      uint64
	ControllerEpoch uint64
}

type Resolver interface {
	Resolve(context.Context, string) (Destination, error)
	InvalidateController(uint64)
	Unauthorized(string, uint64)
}

type Proxy struct {
	resolver Resolver
	client   interface {
		Do(*http.Request) (*http.Response, error)
	}
	maxResponse   int64
	operationTime time.Duration
}

func New(resolver Resolver, client interface {
	Do(*http.Request) (*http.Response, error)
}, maxResponse int64, operationTime time.Duration) *Proxy {
	if client == nil {
		client = &http.Client{CheckRedirect: httpx.NoRedirect}
	}

	if maxResponse <= 0 {
		maxResponse = model.MaxResponseBytes
	}

	return &Proxy{resolver: resolver, client: client, maxResponse: maxResponse, operationTime: operationTime}
}

func (p *Proxy) Do(ctx context.Context, request Request) (Response, error) {
	if !validMethod(request.Method) {
		return Response{}, fmt.Errorf("%w: invalid method", ErrBadRequest)
	}

	if err := target.ValidateRCIPath(request.Path); err != nil {
		return Response{}, fmt.Errorf("%w: invalid path", ErrBadRequest)
	}

	if target.Classify(request.Method, request.Path, request.Body) == target.AccessWrite && !request.AllowWrite {
		return Response{}, ErrWriteNotPermitted
	}

	if p.resolver == nil {
		return Response{}, ErrResolverUnavailable
	}

	destination, err := p.resolver.Resolve(ctx, request.Target)
	if err != nil {
		return Response{}, err
	}

	if destination.Support == model.SupportUnsupported {
		return Response{}, ErrUnsupported
	}

	isController := destination.Controller

	if destination.Support == "" || (!isController && destination.Client == nil) {
		return Response{}, ErrNoSession
	}

	endpoint, err := url.Parse(strings.TrimRight(destination.BaseURL, "/") + "/" + request.Path)
	if err != nil || endpoint.Scheme == "" || endpoint.Host == "" || endpoint.User != nil || endpoint.RawQuery != "" || endpoint.Fragment != "" {
		return Response{}, fmt.Errorf("%w: invalid target URL", ErrBadRequest)
	}

	if strings.EqualFold(endpoint.Scheme, "http") && !destination.AllowInsecure {
		return Response{}, ErrSecureEndpointUnavailable
	}

	if !strings.EqualFold(endpoint.Scheme, "http") && !strings.EqualFold(endpoint.Scheme, "https") {
		return Response{}, fmt.Errorf("%w: unsupported target scheme", ErrBadRequest)
	}

	requestCtx := ctx
	var cancel context.CancelFunc

	if p.operationTime > 0 {
		requestCtx, cancel = context.WithTimeout(ctx, p.operationTime)

		defer cancel()
	}

	outbound, err := http.NewRequestWithContext(requestCtx, request.Method, endpoint.String(), bytes.NewReader(request.Body))
	if err != nil {
		return Response{}, fmt.Errorf("%w: invalid outbound request", ErrBadRequest)
	}

	if len(request.Body) > 0 {
		outbound.Header.Set("Content-Type", "application/json")
	}

	outbound.Header.Set("Accept", "application/json")

	if isController && destination.Token != "" {
		outbound.Header.Set("X-Ndma-Tkn", destination.Token)
	}

	client := p.client

	if !isController {
		client = destination.Client
	}

	response, err := client.Do(outbound)
	if err != nil {
		return Response{}, networkFailure(ctx, "outbound request failed", err)
	}

	defer func() {
		_ = response.Body.Close()
	}()

	if response.StatusCode >= 300 && response.StatusCode < 400 {
		return Response{}, ErrRedirectRejected
	}

	if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
		if isController {
			p.resolver.InvalidateController(destination.ControllerEpoch)
		} else {
			p.resolver.Unauthorized(request.Target, destination.Generation)
		}

		return Response{}, ErrSessionInvalid
	}

	body, err := io.ReadAll(io.LimitReader(response.Body, p.maxResponse+1))
	if err != nil {
		return Response{}, networkFailure(ctx, "response read failed", err)
	}

	if int64(len(body)) > p.maxResponse {
		return Response{}, ErrResponseTooLarge
	}

	return Response{Status: response.StatusCode, Headers: response.Header.Clone(), Body: body}, nil
}

// networkFailure names a failure toward the target. A caller that gave up is
// not the target's fault, so the caller's context error is returned instead
// (the proxy's own operation time is not the caller's context and still counts
// as unreachable). A certificate the daemon cannot verify gets its own error.
// The cause is wrapped so the log shows it.
func networkFailure(ctx context.Context, what string, cause error) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return fmt.Errorf("%s: %w", what, ctxErr)
	}

	if tlsVerificationFailure(cause) {
		return fmt.Errorf("%w: %s: %w", ErrTLSVerificationFailed, what, cause)
	}

	return fmt.Errorf("%w: %s: %w", ErrTargetUnreachable, what, cause)
}

// tlsVerificationFailure reports a certificate the daemon does not trust:
// the target answered, so this is a fault of its certificate or of the
// daemon's trust, not of the network, and a retry does not help.
func tlsVerificationFailure(err error) bool {
	var (
		verification *tls.CertificateVerificationError
		authority    x509.UnknownAuthorityError
		invalid      x509.CertificateInvalidError
		hostname     x509.HostnameError
	)

	return errors.As(err, &verification) || errors.As(err, &authority) || errors.As(err, &invalid) || errors.As(err, &hostname)
}

func validMethod(method string) bool {
	if method == "" {
		return false
	}

	for index := 0; index < len(method); index++ {
		character := method[index]

		if character <= 0x20 || character >= 0x7f || strings.ContainsRune("()<>@,;:\\\"/[]?={} \t", rune(character)) {
			return false
		}
	}

	return true
}
