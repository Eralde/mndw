package persistent

import (
	"context"
	"sync"
	"time"

	"mndw.local/rcisock"
)

type dispatcher struct {
	mu           sync.Mutex
	rpcSlot      chan struct{}
	rpc          *rcisock.Client
	inflight     chan struct{}
	store        *targetStore
	ioTimeout    time.Duration
	onCallResult func(*rcisock.Client, error)
}

type sendRequester struct {
	dispatch *dispatcher
	target   string
}

func (requester sendRequester) Do(ctx context.Context, request Request) (Response, error) {
	return requester.dispatch.send(ctx, requester.target, request)
}

func newDispatcher(maxInflight int, store *targetStore, ioTimeout time.Duration) *dispatcher {
	return &dispatcher{
		inflight:  make(chan struct{}, maxInflight),
		rpcSlot:   make(chan struct{}, 1),
		store:     store,
		ioTimeout: ioTimeout,
	}
}

func (p *dispatcher) send(ctx context.Context, nodeID string, request Request) (Response, error) {
	p.mu.Lock()

	rpc := p.rpc

	p.mu.Unlock()

	if rpc == nil {
		return Response{}, ErrNoSession
	}

	// Keep the device operation running after client disconnect, bounded by the timeout: a half-applied setting is worse.
	callContext, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.ioTimeout)

	defer cancel()

	return p.callRPC(callContext, rpc, nodeID, request)
}

func (p *dispatcher) call(ctx context.Context, rpc *rcisock.Client, nodeID string, request Request) (Response, error) {
	return p.callRPC(ctx, rpc, nodeID, request)
}

func (p *dispatcher) callRPC(ctx context.Context, rpc *rcisock.Client, nodeID string, request Request) (Response, error) {
	if err := acquire(ctx, p.inflight); err != nil {
		return Response{}, err
	}

	defer release(p.inflight)

	targetLock, err := p.store.acquireLock(ctx, nodeID)
	if err != nil {
		return Response{}, err
	}

	defer p.store.releaseLock(nodeID, targetLock)

	frame, err := p.callFrame(ctx, rpc, rcisock.RequestFrame{
		Target: nodeID, Method: request.Method, Path: request.Path, Body: request.Body,
	})
	if err != nil {
		return Response{}, err
	}

	return Response{Status: frame.Status, Body: append([]byte(nil), frame.Body...)}, nil
}

func (p *dispatcher) callFrame(ctx context.Context, rpc *rcisock.Client, request rcisock.RequestFrame) (rcisock.ResponseFrame, error) {
	if err := acquire(ctx, p.rpcSlot); err != nil {
		return rcisock.ResponseFrame{}, err
	}

	defer release(p.rpcSlot)

	if err := ctx.Err(); err != nil {
		return rcisock.ResponseFrame{}, err
	}

	response, err := rpc.Call(ctx, request)

	p.observeCallResult(rpc, err)

	return response, err
}

func (p *dispatcher) observeCallResult(rpc *rcisock.Client, err error) {
	p.mu.Lock()

	defer p.mu.Unlock()

	if p.rpc == rpc && p.onCallResult != nil {
		p.onCallResult(rpc, err)
	}
}

func (p *dispatcher) setRPC(rpc *rcisock.Client) {
	p.mu.Lock()

	p.rpc = rpc

	p.mu.Unlock()
}

func (p *dispatcher) clearRPC(rpc *rcisock.Client) {
	p.mu.Lock()

	if p.rpc == rpc {
		p.rpc = nil
	}

	p.mu.Unlock()
}

func acquire(ctx context.Context, semaphore chan struct{}) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	select {
	case semaphore <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func release(semaphore chan struct{}) {
	<-semaphore
}

func acquireTarget(ctx context.Context, lock chan struct{}) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	select {
	case <-lock:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type rpcRequester struct {
	dispatch *dispatcher
	rpc      *rcisock.Client
	target   string
}

func (r rpcRequester) Do(ctx context.Context, request Request) (Response, error) {
	if r.dispatch != nil {
		return r.dispatch.call(ctx, r.rpc, r.target, request)
	}

	frame, err := r.rpc.Call(ctx, rcisock.RequestFrame{Target: r.target, Method: request.Method, Path: request.Path, Body: request.Body})
	if err != nil {
		return Response{}, err
	}

	return Response{Status: frame.Status, Body: append([]byte(nil), frame.Body...)}, nil
}
