//go:build linux

package run

import (
	"os"
	"strconv"
)

const oomScoreAdjustment = 500

func setOomScoreAdj() {
	_ = os.WriteFile("/proc/self/oom_score_adj", []byte(strconv.Itoa(oomScoreAdjustment)), 0)
}
