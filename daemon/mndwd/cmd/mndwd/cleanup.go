package main

import (
	"context"
	"errors"
	"fmt"
)

// cleanupStack runs registered closers newest first, the way deferred calls
// unwind. Every closer runs even when an earlier one fails. All closers share
// one context: on a signal shutdown that is the daemon-wide deadline started
// at TERM, so a slow stage leaves the later stages only what is left of it.
type cleanupStack struct {
	closers []namedCloser
}

type namedCloser struct {
	name    string
	closeFn func(context.Context) error
}

func (s *cleanupStack) push(name string, closeFn func(context.Context) error) {
	s.closers = append(s.closers, namedCloser{name: name, closeFn: closeFn})
}

// closeAll runs every closer once, newest first, under ctx, and joins their
// errors, each prefixed with its closer name. A second call is a no-op.
func (s *cleanupStack) closeAll(ctx context.Context) error {
	closers := s.closers
	s.closers = nil

	var errs []error

	for index := len(closers) - 1; index >= 0; index-- {
		if err := closers[index].closeFn(ctx); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", closers[index].name, err))
		}
	}

	return errors.Join(errs...)
}
