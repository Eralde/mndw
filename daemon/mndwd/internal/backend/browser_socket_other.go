//go:build !linux

package backend

import "net"

// Without fd polling, keep waiting because a stalled write may be normal backpressure.
func browserSocketGone(net.Conn) bool {
	return false
}
