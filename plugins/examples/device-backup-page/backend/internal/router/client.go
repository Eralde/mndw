// Package router talks to the router's RCI through the plugin's persistent
// session socket and reads the few answers the backup needs.
package router

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"

	"mndw.local/rcisock"
)

// Controller is the socket target of the router the plugin runs on.
const Controller = "controller"

// Errors a request can end with, each wrapping the word the socket gave.
var (
	// ErrNoAccess: the grant, the router session or the target is missing.
	ErrNoAccess = errors.New("router: no access")

	// ErrUnreachable: the router did not answer in time or at all.
	ErrUnreachable = errors.New("router: unreachable")

	// ErrUnsupported: the firmware does not have what was asked for.
	ErrUnsupported = errors.New("router: unsupported firmware")
)

// Dialer opens a connection to the session socket.
type Dialer func(ctx context.Context) (net.Conn, error)

// Response is the router's HTTP status and body.
type Response struct {
	Status int
	Body   []byte
}

// Requester sends one RCI request.
type Requester interface {
	Do(ctx context.Context, method, path string, body []byte) (Response, error)
}

// Client is a Requester over one session socket connection. It connects when
// first used and again after the connection is gone. The IO timeout bounds each
// call; a long command gets a client of its own so a short read never waits
// behind it.
type Client struct {
	dial      Dialer
	pluginID  string
	ioTimeout time.Duration

	mu  sync.Mutex
	rpc *rcisock.Client
}

// NewClient returns a client that has not connected yet.
func NewClient(dial Dialer, pluginID string, ioTimeout time.Duration) *Client {
	return &Client{dial: dial, pluginID: pluginID, ioTimeout: ioTimeout}
}

// Do sends the request to the router the plugin runs on.
func (c *Client) Do(ctx context.Context, method, path string, body []byte) (Response, error) {
	rpc, err := c.connection(ctx)
	if err != nil {
		return Response{}, err
	}

	frame, err := rpc.Call(ctx, rcisock.RequestFrame{Target: Controller, Method: method, Path: path, Body: body})
	if err != nil {
		c.drop(rpc)

		return Response{}, c.classify(ctx, err)
	}

	return Response{Status: frame.Status, Body: append([]byte(nil), frame.Body...)}, nil
}

// Close ends the connection.
func (c *Client) Close() {
	c.mu.Lock()

	rpc := c.rpc
	c.rpc = nil

	c.mu.Unlock()

	if rpc != nil {
		_ = rpc.Close()
	}
}

func (c *Client) connection(ctx context.Context) (*rcisock.Client, error) {
	c.mu.Lock()

	defer c.mu.Unlock()

	if c.rpc != nil {
		select {
		case <-c.rpc.Done():
			c.rpc = nil
		default:
			return c.rpc, nil
		}
	}

	conn, err := c.dial(ctx)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrNoAccess, err)
	}

	rpc := rcisock.NewClient(conn, rcisock.WithIOTimeout(c.ioTimeout))

	if err := rpc.Handshake(ctx, rcisock.ClientHello{PluginID: c.pluginID, Proto: rcisock.ProtocolVersion}); err != nil {
		_ = rpc.Close()

		if ctx.Err() != nil {
			return nil, ctx.Err()
		}

		return nil, fmt.Errorf("%w: handshake: %v", ErrNoAccess, err)
	}

	c.rpc = rpc

	return rpc, nil
}

// drop forgets a connection that failed, so the next call connects again.
func (c *Client) drop(failed *rcisock.Client) {
	c.mu.Lock()

	if c.rpc == failed {
		c.rpc = nil
	}

	c.mu.Unlock()

	_ = failed.Close()
}

// classify turns the socket's word into one of the package errors. A word the
// plugin has no use for stays a plain error that carries it.
func (c *Client) classify(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}

	var remote *rcisock.RemoteError

	if errors.As(err, &remote) {
		switch remote.Code {
		case "write-not-permitted", "session-invalid", "no-session-for-target", "not-permitted":
			return fmt.Errorf("%w: %s", ErrNoAccess, remote.Code)
		case "target-unreachable":
			return fmt.Errorf("%w: %s", ErrUnreachable, remote.Code)
		case "unsupported-firmware":
			return fmt.Errorf("%w: %s", ErrUnsupported, remote.Code)
		}

		return fmt.Errorf("router: %s", remote.Code)
	}

	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w: no answer within %s", ErrUnreachable, c.ioTimeout)
	}

	return fmt.Errorf("%w: %v", ErrUnreachable, err)
}
