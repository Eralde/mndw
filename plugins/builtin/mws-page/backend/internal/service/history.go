package service

import (
	"context"
	"errors"
	"fmt"
	"time"

	"mndw.local/rcisock"
	"mws-page/internal/parenthistory"
	"mws-page/internal/persistent"
)

const parentHistoryPollInterval = time.Minute
const parentHistoryStartupRetryInterval = 5 * time.Second

type controllerRequester struct {
	writer Writer
}

func (requester controllerRequester) Do(ctx context.Context, request persistent.Request) (persistent.Response, error) {
	return requester.writer.Send(ctx, "controller", request)
}

func (s *Service) pollHistoryLoop(ctx context.Context) {
	writer, ok := s.source.(Writer)
	if !ok {
		s.history.SetUnavailable()
		return
	}
	requester := controllerRequester{writer: writer}
	startedAt := time.Now()
	hasSuccessfulPoll := false
	planner := newHistoryPlanner(s.historyTimings)

	for {
		if ctx.Err() != nil {
			return
		}

		due, kind := planner.next()
		timer := time.NewTimer(time.Until(due))

		select {
		case <-ctx.Done():
			timer.Stop()

			return
		case <-s.historyNudge:
			timer.Stop()
			planner.event(time.Now())

			continue
		case <-timer.C:
		}

		err := s.pollParentHistory(ctx, requester)
		if err == nil {
			hasSuccessfulPoll = true
		}

		now := time.Now()
		delay, unavailable := historyPollDelay(startedAt, now, hasSuccessfulPoll, err)

		if unavailable {
			s.history.SetUnavailable()
		}

		planner.finished(now, kind, delay)
	}
}

// nudgeHistory asks the history loop for a read after an event of the mesh. It never blocks: a request that is
// already waiting covers this one.
func (s *Service) nudgeHistory() {
	select {
	case s.historyNudge <- struct{}{}:
	default:
	}
}

func historyPollDelay(startedAt, now time.Time, hasSuccessfulPoll bool, pollErr error) (time.Duration, bool) {
	if !hasSuccessfulPoll && isUnavailable(pollErr) {
		if now.Sub(startedAt) < time.Minute {
			return parentHistoryStartupRetryInterval, false
		}
		return parentHistoryPollInterval, true
	}
	return parentHistoryPollInterval, false
}

func (s *Service) History(_ context.Context) (parenthistory.Response, error) {
	if s.source == nil {
		s.history.SetUnavailable()
	}
	return s.history.Snapshot(), nil
}

func (s *Service) pollParentHistory(ctx context.Context, requester persistent.Requester) error {
	response, err := requester.Do(ctx, persistent.Request{Method: "GET", Path: "rci/show/mws/member"})
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		s.history.PollFailed(isUnavailable(err))
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if response.Status != 200 {
		err := fmt.Errorf("controller MWS history request returned status %d", response.Status)
		s.history.PollFailed(false)
		return err
	}
	if len(response.Body) == 0 || string(response.Body) == "null" {
		err := fmt.Errorf("controller returned an empty MWS member list")
		s.history.PollFailed(false)
		return err
	}
	if err := s.history.Observe(response.Body, s.clock().UTC()); err != nil {
		s.history.PollFailed(false)
		return err
	}
	return nil
}

func isUnavailable(err error) bool {
	if errors.Is(err, persistent.ErrNoSession) {
		return true
	}
	var remote *rcisock.RemoteError
	return errors.As(err, &remote) && remote.Code == "no-session-for-target"
}
