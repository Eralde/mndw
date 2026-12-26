// Package eventsock lets a plugin backend receive mndwd events over the Unix
// socket named by MNDW_EVENTS_SOCKET. It speaks the browser's /ws/events
// protocol: subscribe, wait for the daemon's hello, then replay from the last
// delivered event after every reconnect.
//
// Run reconnects on its own, delivers each event once and in order, and tells
// the caller through OnResync when events may be missing, so the caller reads
// the state again:
//
//	err := eventsock.Run(ctx, eventsock.Config{
//		Socket:   os.Getenv("MNDW_EVENTS_SOCKET"),
//		Topics:   []string{"mws"},
//		OnEvent:  func(ctx context.Context, event eventsock.Event) { ... },
//		OnResync: func(ctx context.Context, reason eventsock.ResyncReason) { ... },
//	})
//
// The helper keeps no state outside memory. A restarted backend starts with a
// resync, and so does a backend that reconnects to a restarted daemon.
package eventsock
