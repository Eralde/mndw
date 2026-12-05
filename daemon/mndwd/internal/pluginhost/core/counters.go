package core

import "sync/atomic"

type websocket1013Cause uint8

const (
	websocket1013Queue websocket1013Cause = iota + 1
	websocket1013Budget
)

type counterSnapshot struct {
	WebSocket1013Queue   uint64 `json:"websocket_1013_queue"`
	WebSocket1013Budget  uint64 `json:"websocket_1013_budget"`
	BudgetRefusedAnswers uint64 `json:"budget_refused_answers"`
	LogLinesDropped      uint64 `json:"log_lines_dropped"`
}

// hostCounters belongs to one host value; atomic fields are updated by its concurrent I/O loops.
type hostCounters struct {
	websocket1013Queue  atomic.Uint64
	websocket1013Budget atomic.Uint64
	budgetRefusedAnswer atomic.Uint64
	logLinesDropped     atomic.Uint64
}

func (counters *hostCounters) recordWebSocketClose1013(cause websocket1013Cause) {
	switch cause {
	case websocket1013Queue:
		counters.websocket1013Queue.Add(1)
	case websocket1013Budget:
		counters.websocket1013Budget.Add(1)
	}
}

func (counters *hostCounters) recordBudgetRefusedAnswer() {
	counters.budgetRefusedAnswer.Add(1)
}

func (counters *hostCounters) recordLogLineDropped() {
	counters.logLinesDropped.Add(1)
}

func (counters *hostCounters) snapshot() counterSnapshot {
	return counterSnapshot{
		WebSocket1013Queue:   counters.websocket1013Queue.Load(),
		WebSocket1013Budget:  counters.websocket1013Budget.Load(),
		BudgetRefusedAnswers: counters.budgetRefusedAnswer.Load(),
		LogLinesDropped:      counters.logLinesDropped.Load(),
	}
}
