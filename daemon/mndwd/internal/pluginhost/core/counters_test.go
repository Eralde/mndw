package core

import "testing"

func TestCountersReport1013ByCause(t *testing.T) {
	var counters hostCounters

	counters.recordWebSocketClose1013(websocket1013Queue)
	counters.recordWebSocketClose1013(websocket1013Budget)
	counters.recordWebSocketClose1013(websocket1013Budget)

	got := counters.snapshot()

	if got.WebSocket1013Queue != 1 {
		t.Errorf("queue 1013 closes = %d, want 1", got.WebSocket1013Queue)
	}

	if got.WebSocket1013Budget != 2 {
		t.Errorf("budget 1013 closes = %d, want 2", got.WebSocket1013Budget)
	}

	if got.BudgetRefusedAnswers != 0 {
		t.Errorf("budget-refused answers = %d, want 0", got.BudgetRefusedAnswers)
	}
}

func TestCountersReportBudgetRefusedAnswers(t *testing.T) {
	var counters hostCounters

	counters.recordBudgetRefusedAnswer()
	counters.recordBudgetRefusedAnswer()

	got := counters.snapshot()

	if got.BudgetRefusedAnswers != 2 {
		t.Errorf("budget-refused answers = %d, want 2", got.BudgetRefusedAnswers)
	}
}
