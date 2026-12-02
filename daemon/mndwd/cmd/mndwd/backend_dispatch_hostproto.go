//go:build hostproto

package main

import "mndwd/internal/hostproto"

func init() {
	builtinBackendEntries = append(builtinBackendEntries, backendEntry{name: "host", main: hostproto.Main})
}
