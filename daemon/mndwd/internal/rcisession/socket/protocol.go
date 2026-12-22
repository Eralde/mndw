package socket

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"time"

	"mndw.local/rcisock"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/target"
)

type Grants struct {
	CanRead  bool
	CanWrite bool
}

type Config struct {
	PluginID     string
	Grants       Grants
	Logger       *slog.Logger
	MaxLineBytes int
	MaxInflight  int
	IdleTimeout  time.Duration
	DrainTimeout time.Duration
}

const (
	DefaultMaxInflight  = 8
	DefaultIdleTimeout  = 2 * time.Minute
	DefaultDrainTimeout = 2 * time.Second
)

func (c Config) withDefaults() Config {
	if c.Logger == nil {
		c.Logger = slog.New(slog.DiscardHandler)
	}

	if c.MaxLineBytes <= 0 {
		c.MaxLineBytes = 64 * 1024
	}

	if c.MaxInflight <= 0 {
		c.MaxInflight = DefaultMaxInflight
	}

	if c.IdleTimeout <= 0 {
		c.IdleTimeout = DefaultIdleTimeout
	}

	if c.DrainTimeout <= 0 {
		c.DrainTimeout = DefaultDrainTimeout
	}

	return c
}

type Handler interface {
	Do(context.Context, proxy.Request) (proxy.Response, error)
	Targets(context.Context) ([]rcisock.Target, error)
}

func ServeConnection(ctx context.Context, connection net.Conn, config Config, handler Handler) error {
	return serveConnection(ctx, connection, config.withDefaults(), handler)
}

func serveConnection(ctx context.Context, connection net.Conn, config Config, handler Handler) error {

	reader := rcisock.NewReader[rcisock.RequestFrame](connection, config.MaxLineBytes)
	connectionContext, cancel := context.WithCancel(ctx)

	defer cancel()

	var writeMu sync.Mutex
	write := func(frame any) error {
		writeMu.Lock()

		defer writeMu.Unlock()

		deadlineSet := false

		if config.IdleTimeout > 0 {
			if err := connection.SetWriteDeadline(time.Now().Add(config.IdleTimeout)); err != nil {
				return err
			}

			deadlineSet = true
		}

		writeErr := rcisock.WriteFrame(connection, frame)
		var clearErr error

		if deadlineSet {
			clearErr = connection.SetWriteDeadline(time.Time{})
		}

		if writeErr != nil {
			return writeErr
		}

		return clearErr
	}

	if config.IdleTimeout > 0 {
		_ = connection.SetReadDeadline(time.Now().Add(config.IdleTimeout))
	}

	first, err := readRequestFrame(reader)
	if err != nil {
		return err
	}

	if first.Hello == nil {
		id := first.ID
		_ = write(rcisock.ResponseFrame{ID: &id, Error: &rcisock.Error{Code: "bad-request", Message: "hello must be first"}})

		return fmt.Errorf("hello required")
	}

	grants := config.Grants

	if grants.CanWrite {
		grants.CanRead = true
	}

	if first.Hello.Proto != rcisock.ProtocolVersion || first.Hello.PluginID != config.PluginID || !grants.CanRead {
		_ = write(rcisock.ResponseFrame{Error: &rcisock.Error{Code: "not-permitted", Message: "plugin is not permitted"}})

		return fmt.Errorf("plugin hello rejected")
	}

	if err := write(rcisock.ResponseFrame{Hello: &rcisock.ServerHello{Proto: rcisock.ProtocolVersion, OK: true}}); err != nil {
		return err
	}

	config.Logger.Debug("persistent RCI socket hello accepted", "plugin", config.PluginID)

	semaphore := make(chan struct{}, config.MaxInflight)
	var workers sync.WaitGroup

	for {
		if config.IdleTimeout > 0 {
			_ = connection.SetReadDeadline(time.Now().Add(config.IdleTimeout))
		}

		frame, err := readRequestFrame(reader)
		if err != nil {
			cancel()
			workers.Wait()

			return err
		}

		if frame.ID <= 0 {
			_ = write(rcisock.ResponseFrame{Error: &rcisock.Error{Code: "bad-request", Message: "id must be positive"}})

			cancel()
			workers.Wait()

			return fmt.Errorf("invalid request id")
		}

		select {
		case semaphore <- struct{}{}:
		case <-connectionContext.Done():
			cancel()
			workers.Wait()

			return connectionContext.Err()
		}

		if frame.Op == "targets" {
			workers.Add(1)

			go func(frame rcisock.RequestFrame) {
				defer workers.Done()

				defer func() { <-semaphore }()

				targets, err := handler.Targets(connectionContext)
				if err != nil {
					logRequestError(connectionContext, config.Logger, "persistent RCI target enumeration failed", config.PluginID, err)

					_ = writeError(write, frame.ID, err)

					return
				}

				config.Logger.Debug("persistent RCI targets enumerated", "plugin", config.PluginID, "count", len(targets))

				id := frame.ID
				_ = write(rcisock.ResponseFrame{ID: &id, Targets: targets})
			}(frame)

			continue
		}

		workers.Add(1)

		go func(frame rcisock.RequestFrame) {
			defer workers.Done()

			defer func() { <-semaphore }()

			if err := target.ValidateRCIPath(frame.Path); err != nil {
				_ = writeError(write, frame.ID, fmt.Errorf("%w: invalid path", proxy.ErrBadRequest))

				return
			}

			access := target.Classify(frame.Method, frame.Path, frame.Body)

			if access == target.AccessWrite && !grants.CanWrite {
				_ = writeError(write, frame.ID, proxy.ErrWriteNotPermitted)

				return
			}

			response, err := handler.Do(connectionContext, proxy.Request{
				Target: frame.Target, Method: frame.Method, Path: frame.Path, Body: frame.Body, AllowWrite: grants.CanWrite,
			})
			if err != nil {
				logRequestError(connectionContext, config.Logger, "persistent RCI request failed", config.PluginID, err, "target", frame.Target, "method", frame.Method, "path", frame.Path)

				_ = writeError(write, frame.ID, err)

				return
			}

			config.Logger.Debug("persistent RCI request completed", "plugin", config.PluginID, "target", frame.Target, "method", frame.Method, "path", frame.Path, "status", response.Status)

			body := json.RawMessage(response.Body)

			if !json.Valid(body) {
				body, _ = json.Marshal(string(response.Body))
			}

			id := frame.ID
			_ = write(rcisock.ResponseFrame{ID: &id, Status: response.Status, Body: body})
		}(frame)
	}
}

func readRequestFrame(reader *rcisock.Reader[rcisock.RequestFrame]) (rcisock.RequestFrame, error) {
	frame, err := reader.Next()
	if err == nil {
		return frame, nil
	}

	if errors.Is(err, io.EOF) {
		return rcisock.RequestFrame{}, err
	}

	var networkError net.Error

	if errors.As(err, &networkError) && networkError.Timeout() {
		return rcisock.RequestFrame{}, err
	}

	if !errors.Is(err, rcisock.ErrMalformedFrame) {
		return rcisock.RequestFrame{}, err
	}

	//nolint:errorlint // only ErrBadRequest should be observable through errors.Is
	return rcisock.RequestFrame{}, fmt.Errorf("%w: invalid request frame: %v", proxy.ErrBadRequest, err)
}

func writeError(write func(any) error, id int64, err error) error {
	code := protocolErrorCode(err)

	return write(rcisock.ResponseFrame{ID: &id, Error: &rcisock.Error{Code: code, Message: code}})
}

func protocolErrorCode(err error) string {
	code := "internal-error"

	switch {
	case errors.Is(err, proxy.ErrBadRequest):
		code = "bad-request"
	case errors.Is(err, proxy.ErrWriteNotPermitted):
		code = "write-not-permitted"
	case errors.Is(err, proxy.ErrNoSession):
		code = "no-session-for-target"
	case errors.Is(err, proxy.ErrUnsupported):
		code = "unsupported-firmware"
	case errors.Is(err, proxy.ErrSessionInvalid):
		code = "session-invalid"
	case errors.Is(err, proxy.ErrSecureEndpointUnavailable):
		code = "secure-endpoint-unavailable"
	case errors.Is(err, proxy.ErrResolverUnavailable):
		code = "resolver-unavailable"
	case errors.Is(err, proxy.ErrRedirectRejected):
		code = "redirect-rejected"
	case errors.Is(err, proxy.ErrTLSVerificationFailed):
		code = "tls-verification-failed"
	case errors.Is(err, proxy.ErrTargetUnreachable):
		code = "target-unreachable"
	}

	return code
}

// logRequestError records the socket word. The word alone does not say what to
// fix for internal-error (many causes), tls-verification-failed (trust, expiry
// or host name) or target-unreachable (DNS, refused, no route, timeout), so the
// cause is logged for those. The cause of the others adds nothing to the word.
func logRequestError(ctx context.Context, logger *slog.Logger, message, plugin string, err error, attributes ...any) {
	code := protocolErrorCode(err)
	level := slog.LevelWarn

	if code == "no-session-for-target" || code == "unsupported-firmware" || errors.Is(err, proxy.ErrDeviceFactsNotKnown) {
		level = slog.LevelDebug
	}

	args := append([]any{"plugin", plugin, "code", code}, attributes...)

	if code == "internal-error" || code == "target-unreachable" || code == "tls-verification-failed" {
		args = append(args, "error", err)
	}

	logger.Log(ctx, level, message, args...)
}
