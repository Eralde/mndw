// Package cloudnet provides the verified, proxy-free HTTP transport shared by
// cloud storage clients.
package cloudnet

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"device-backup-page/internal/cloud"
)

const (
	DefaultRootsPath             = "/opt/etc/ssl/certs/ca-certificates.crt"
	DefaultConnectTimeout        = 15 * time.Second
	DefaultTLSHandshakeTimeout   = 15 * time.Second
	DefaultResponseHeaderTimeout = 60 * time.Second
	DefaultIdleTimeout           = 60 * time.Second
	DefaultUploadTimeout         = 2 * time.Hour
	DefaultExpectContinueTimeout = time.Second
	DefaultIdleConnectionTimeout = 90 * time.Second
)

var (
	errIdle          = errors.New("cloud request idle")
	errUploadTimeout = errors.New("cloud upload timeout")
)

// Options controls the transport. RootCAs and Dial are injectable for local
// tests; production callers normally set only RootsPath when needed.
type Options struct {
	RootsPath             string
	RootCAs               *x509.CertPool
	Dial                  func(context.Context, string, string) (net.Conn, error)
	ConnectTimeout        time.Duration
	TLSHandshakeTimeout   time.Duration
	ResponseHeaderTimeout time.Duration
	IdleTimeout           time.Duration
	UploadTimeout         time.Duration
	ExpectContinueTimeout time.Duration
}

// Client executes requests through a transport with no proxy or redirects.
type Client struct {
	http *http.Client
	opts Options
}

// Roots reads a PEM certificate bundle. A missing, empty, or invalid bundle
// is reported without exposing its path.
func Roots(path string) (*x509.CertPool, error) {
	if path == "" {
		path = DefaultRootsPath
	}

	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return nil, &cloud.Error{Code: cloud.CodeNoRoots}
	}

	roots := x509.NewCertPool()

	if !roots.AppendCertsFromPEM(data) {
		return nil, &cloud.Error{Code: cloud.CodeNoRoots}
	}

	return roots, nil
}

// Transport builds the shared HTTP transport. Proxy is deliberately nil so
// proxy environment variables cannot receive credentials or backup data.
func Transport(options Options) (*http.Transport, error) {
	opts := withDefaults(options)
	roots := opts.RootCAs

	if roots == nil {
		var err error
		roots, err = Roots(opts.RootsPath)
		if err != nil {
			return nil, err
		}
	}

	dial := opts.Dial

	if dial == nil {
		dialer := &net.Dialer{KeepAlive: 30 * time.Second}
		dial = dialer.DialContext
	}

	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network string, address string) (net.Conn, error) {
			dialCtx, cancel := context.WithTimeout(ctx, opts.ConnectTimeout)

			defer cancel()

			return dial(dialCtx, network, address)
		},
		TLSClientConfig:       &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout:   opts.TLSHandshakeTimeout,
		ResponseHeaderTimeout: opts.ResponseHeaderTimeout,
		ExpectContinueTimeout: opts.ExpectContinueTimeout,
		ForceAttemptHTTP2:     false,
		MaxIdleConnsPerHost:   2,
		IdleConnTimeout:       DefaultIdleConnectionTimeout,
	}, nil
}

// New loads roots and builds a reusable HTTP client. Construct a new client
// for each upload or check so a later root bundle installation is observed.
func New(options Options) (*Client, error) {
	opts := withDefaults(options)
	transport, err := Transport(opts)
	if err != nil {
		return nil, err
	}

	return &Client{
		http: &http.Client{
			Transport: transport,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		opts: opts,
	}, nil
}

// UploadContext applies the whole-upload deadline. Its cause lets Do return a
// stable code while preserving ordinary caller cancellation.
func (c *Client) UploadContext(parent context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeoutCause(parent, c.opts.UploadTimeout, errUploadTimeout)
}

// Do sends req and maps transport failures to safe cloud error codes. step and
// host contain only caller-selected diagnostic metadata.
func (c *Client) Do(req *http.Request, step string, host string) (*http.Response, error) {
	parent := req.Context()
	ctx, cancel := context.WithCancelCause(parent)
	watch := newIdleWatchdog(c.opts.IdleTimeout, func() {
		cancel(errIdle)
	})
	state := &requestState{
		watch:  watch,
		cancel: cancel,
		cause:  context.Cause,
		ctx:    ctx,
		parent: parent,
		step:   step,
		host:   host,
	}
	clone := req.Clone(ctx)

	state.wrapRequestBody(clone)

	resp, err := c.http.Do(clone)
	if err != nil {
		watch.Stop()
		cancel(nil)

		return nil, state.mapError(err)
	}

	watch.Touch()

	resp.Body = &responseBody{ReadCloser: resp.Body, state: state}

	return resp, nil
}

// CloseIdleConnections releases connections retained by this client.
func (c *Client) CloseIdleConnections() {
	c.http.CloseIdleConnections()
}

func withDefaults(options Options) Options {
	if options.RootsPath == "" {
		options.RootsPath = DefaultRootsPath
	}

	if options.ConnectTimeout <= 0 {
		options.ConnectTimeout = DefaultConnectTimeout
	}

	if options.TLSHandshakeTimeout <= 0 {
		options.TLSHandshakeTimeout = DefaultTLSHandshakeTimeout
	}

	if options.ResponseHeaderTimeout <= 0 {
		options.ResponseHeaderTimeout = DefaultResponseHeaderTimeout
	}

	if options.IdleTimeout <= 0 {
		options.IdleTimeout = DefaultIdleTimeout
	}

	if options.UploadTimeout <= 0 {
		options.UploadTimeout = DefaultUploadTimeout
	}

	if options.ExpectContinueTimeout <= 0 {
		options.ExpectContinueTimeout = DefaultExpectContinueTimeout
	}

	return options
}

type requestState struct {
	watch   *idleWatchdog
	cancel  context.CancelCauseFunc
	cause   func(context.Context) error
	ctx     context.Context
	parent  context.Context
	step    string
	host    string
	bodyMu  sync.Mutex
	bodyErr error
}

func (s *requestState) wrapRequestBody(req *http.Request) {
	if req.Body == nil {
		return
	}

	getBody := req.GetBody
	req.Body = &requestBody{ReadCloser: req.Body, state: s}

	if getBody != nil {
		req.GetBody = func() (io.ReadCloser, error) {
			body, err := getBody()
			if err != nil {
				s.setBodyError(err)

				return nil, err
			}

			return &requestBody{ReadCloser: body, state: s}, nil
		}
	}
}

func (s *requestState) setBodyError(err error) {
	if err == nil || errors.Is(err, io.EOF) {
		return
	}

	s.bodyMu.Lock()

	if s.bodyErr == nil {
		s.bodyErr = err
	}

	s.bodyMu.Unlock()
}

func (s *requestState) getBodyError() error {
	s.bodyMu.Lock()

	defer s.bodyMu.Unlock()

	return s.bodyErr
}

func (s *requestState) mapError(err error) error {
	if bodyErr := s.getBodyError(); bodyErr != nil {
		return &cloud.Error{Code: cloud.CodeReadFailed, Step: s.step, Host: s.host}
	}

	if errors.Is(s.cause(s.ctx), errIdle) || errors.Is(err, errIdle) {
		return &cloud.Error{Code: cloud.CodeStalled, Step: s.step, Host: s.host}
	}

	if errors.Is(s.cause(s.ctx), errUploadTimeout) {
		return &cloud.Error{Code: cloud.CodeTimeout, Step: s.step, Host: s.host}
	}

	if errors.Is(s.parent.Err(), context.Canceled) {
		return context.Canceled
	}

	if errors.Is(s.parent.Err(), context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}

	var dnsErr *net.DNSError

	if errors.As(err, &dnsErr) {
		return &cloud.Error{Code: cloud.CodeDNS, Step: s.step, Host: s.host}
	}

	if code := tlsErrorCode(err); code != "" {
		return &cloud.Error{Code: code, Step: s.step, Host: s.host}
	}

	return &cloud.Error{Code: cloud.CodeUnreachable, Step: s.step, Host: s.host}
}

func tlsErrorCode(err error) string {
	var invalid x509.CertificateInvalidError

	if errors.As(err, &invalid) && invalid.Reason == x509.Expired {
		return cloud.CodeClock
	}

	var unknownAuthority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var verification *tls.CertificateVerificationError

	if errors.As(err, &unknownAuthority) || errors.As(err, &hostname) || errors.As(err, &verification) {
		return cloud.CodeTLS
	}

	return ""
}

type requestBody struct {
	io.ReadCloser
	state *requestState
}

func (b *requestBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)

	if n > 0 {
		b.state.watch.Touch()

		// WithProgress stores the byte delta callback on the request context.
		if progress, ok := b.state.ctx.Value(progressKey{}).(func(int64)); ok && progress != nil {
			progress(int64(n))
		}
	}

	b.state.setBodyError(err)

	return n, err
}

type progressKey struct{}

// WithProgress stores a byte-delta callback in ctx for the next Do call.
func WithProgress(ctx context.Context, sent func(int64)) context.Context {
	if sent == nil {
		return ctx
	}

	return context.WithValue(ctx, progressKey{}, sent)
}

type responseBody struct {
	io.ReadCloser
	state *requestState
	ended atomic.Bool
}

func (b *responseBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)

	if n > 0 {
		b.state.watch.Touch()
	}

	if err != nil {
		b.finish()

		if !errors.Is(err, io.EOF) {
			return n, b.state.mapError(err)
		}
	}

	return n, err
}

func (b *responseBody) Close() error {
	b.finish()

	return b.ReadCloser.Close()
}

func (b *responseBody) finish() {
	if b.ended.CompareAndSwap(false, true) {
		b.state.watch.Stop()
		b.state.cancel(nil)
	}
}

type idleWatchdog struct {
	activity chan struct{}
	done     chan struct{}
	onIdle   func()
	stopOnce sync.Once
}

func newIdleWatchdog(timeout time.Duration, onIdle func()) *idleWatchdog {
	watch := &idleWatchdog{
		activity: make(chan struct{}, 1),
		done:     make(chan struct{}),
		onIdle:   onIdle,
	}

	go watch.run(timeout)

	return watch
}

func (w *idleWatchdog) run(timeout time.Duration) {
	timer := time.NewTimer(timeout)

	defer timer.Stop()

	for {
		select {
		case <-w.done:
			return
		case <-w.activity:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}

			timer.Reset(timeout)
		case <-timer.C:
			w.onIdle()

			return
		}
	}
}

func (w *idleWatchdog) Touch() {
	select {
	case w.activity <- struct{}{}:
	default:
	}
}

func (w *idleWatchdog) Stop() {
	w.stopOnce.Do(func() {
		close(w.done)
	})
}
