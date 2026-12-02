package protocol

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWebSocketCloseCodesMatchContractFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "fixtures", "protocol", "backend-websocket-close-codes.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatal(err)
	}

	var rows []struct {
		Code      int    `json:"code"`
		ErrorCode string `json:"errorCode"`
		Meaning   string `json:"meaning"`
	}

	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatalf("decode WebSocket close-code fixture: %v", err)
	}

	if len(rows) != len(BackendSocketCloseCodes) {
		t.Fatalf("contract rows = %d, want %d", len(rows), len(BackendSocketCloseCodes))
	}

	for index, row := range rows {
		if row.Code != 4001+index {
			t.Errorf("row %d close code = %d, want %d", index, row.Code, 4001+index)
		}

		if got, ok := BackendSocketCloseCodes[row.ErrorCode]; row.ErrorCode == "" || !ok || got != row.Code {
			t.Errorf("%s close code = %d, want %d (present=%t)", row.ErrorCode, row.Code, got, ok)
		}

		if row.Meaning == "" {
			t.Errorf("%s meaning is empty", row.ErrorCode)
		}

		if len(row.ErrorCode) > 123 {
			t.Errorf("%s reason length = %d, want at most 123 bytes", row.ErrorCode, len(row.ErrorCode))
		}

		if row.ErrorCode == "BACKEND_BUSY" && !strings.Contains(strings.ToLower(row.Meaning), "reserved; mndw does not send it yet") {
			t.Errorf("BACKEND_BUSY meaning = %q, want reserved-not-sent note", row.Meaning)
		}
	}
}
