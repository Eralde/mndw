package httpapi

import (
	"os"
	"strconv"
	"strings"
)

func readRSS(statusPath string) *int64 {
	data, err := os.ReadFile(statusPath)
	if err != nil {
		return nil
	}

	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)

		if len(fields) < 2 || fields[0] != "VmRSS:" {
			continue
		}

		value, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			return nil
		}

		return &value
	}

	return nil
}
