// Package mwsevents holds the signals shared by mesh event readers and tracker.
package mwsevents

import "time"

// BackhaulSignal records an association change observed in a device log.
type BackhaulSignal struct {
	MAC       string
	Iface     string
	Band      *string
	Connected bool
	At        time.Time
}

// LogReadSignal records one extender log read and its cursor outcome.
type LogReadSignal struct {
	CID       string
	At        time.Time
	HighestID int
	Reset     bool
	Err       error
}

// SessionSignal records a session transition for one mesh member.
type SessionSignal struct {
	CID    string
	MAC    string
	Name   string
	From   string
	To     string
	Reason string
	At     time.Time
}

// Member is the identity and current state needed by the mesh event tracker.
type Member struct {
	CID          string
	MAC          string
	Name         string
	IP           string
	Link         string
	HasBackhaul  bool
	SystemUptime float64
	HasUptime    bool
}

// MembersSignal carries a fresh member list or the error that prevented one.
type MembersSignal struct {
	At      time.Time
	Members []Member
	Err     error
}
