// Command events-client is a service backend that reads the wan events of the device and sends one notice when the
// internet is lost. After a reconnect it catches up on what it missed, and it says when it must read the state again.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/coder/websocket"
)

// frame is a message of the daemon. A field that a message does not carry stays empty.
type frame struct {
	Type    string  `json:"type"`
	Event   event   `json:"event"`
	Events  []event `json:"events"`
	HasMore bool    `json:"hasMore"`
	Code    string  `json:"code"`
	Message string  `json:"message"`
}

type event struct {
	ID    string `json:"id"`
	Topic string `json:"topic"`
}

var errNotGranted = errors.New(`TOPIC_NOT_GRANTED: add "events:wan" to the capabilities of the manifest`)

func main() {
	log.SetFlags(0) // the log of a service is small: mndwd keeps its last lines, and a date costs bytes in each one

	socketPath := os.Getenv("MNDW_EVENTS_SOCKET")

	if socketPath == "" {
		log.Fatal("MNDW_EVENTS_SOCKET is not set: this is not a service backend")
	}

	cursor := "" // the id of the last event that was dealt with; it must outlive a connection

	for {
		err := session(socketPath, &cursor)

		// A retry cannot fix a manifest. The service exits, and mndwd shows why.
		if errors.Is(err, errNotGranted) {
			log.Fatal(err)
		}

		// The socket is not ready for a short time when the service starts first, so keep trying.
		log.Printf("event socket lost: %v", err)

		time.Sleep(500 * time.Millisecond)
	}
}

// session runs one connection until it fails.
func session(socketPath string, cursor *string) error {
	ctx := context.Background()
	conn, _, err := websocket.Dial(ctx, "http://events/ws/events", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: &http.Transport{
			// The host name is not used: every connection goes to the socket.
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
			},
		}},
	})
	if err != nil {
		return err
	}

	defer conn.CloseNow()

	conn.SetReadLimit(1 << 20) // the default is 32 KiB, which a page of replayed events can pass

	send := func(message any) error {
		data, err := json.Marshal(message)
		if err != nil {
			return err
		}

		return conn.Write(ctx, websocket.MessageText, data)
	}
	replay := func() error {
		return send(map[string]any{"type": "replay", "after": *cursor, "limit": 100})
	}

	var (
		catchingUp bool
		held       []event
		replayed   = map[string]bool{}
	)

	// deliver handles one event and then moves the cursor, so a failed send is tried again after a reconnect.
	// The daemon can send an event live and in a replay: it is dealt with once.
	deliver := func(e event) error {
		if replayed[e.ID] {
			return nil
		}

		log.Printf("event %s %s", e.Topic, e.ID)

		if e.Topic == "wan.internet_lost" {
			// The only place that sends a notice: one notice for one event, never one for each start.
			notice := map[string]any{"key": "wan.lost", "level": "warning", "text": "The internet is lost"}

			if err := send(map[string]any{"type": "publish", "notice": notice}); err != nil {
				return err
			}
		}

		*cursor = e.ID

		return nil
	}
	// release ends a catch-up and deals with the live events that came meanwhile.
	release := func() error {
		catchingUp = false

		for _, e := range held {
			if err := deliver(e); err != nil {
				return err
			}
		}

		held = nil

		return nil
	}

	if err = send(map[string]any{"type": "subscribe", "topics": []string{"wan"}}); err != nil {
		return err
	}

	for {
		var in frame

		_, data, err := conn.Read(ctx)
		if err == nil {
			err = json.Unmarshal(data, &in)
		}

		switch {
		case err != nil:
			return err
		case in.Type == "hello" && *cursor == "":
			log.Print("resync: no cursor") // a new process, or no event yet: events may be missing
		case in.Type == "hello":
			catchingUp = true
			err = replay()
		case in.Type == "event" && catchingUp:
			held = append(held, in.Event) // keep the order: the replay comes first
		case in.Type == "event":
			err = deliver(in.Event)
		case in.Type == "replay":
			for _, e := range in.Events {
				if err = deliver(e); err != nil {
					return err
				}

				replayed[e.ID] = true
			}

			if in.HasMore {
				err = replay()
			} else {
				err = release()
			}
		case in.Type == "published":
			log.Print("notice published")
		case in.Code == "TOPIC_NOT_GRANTED":
			return errNotGranted
		case in.Code == "CURSOR_EXPIRED":
			// The daemon restarted, or the cursor fell out of its ring. Go on with live events, read the state again.
			*cursor = ""

			log.Print("resync: cursor expired")

			err = release()
		case in.Type == "error":
			log.Printf("daemon refused a request: %s: %s", in.Code, in.Message)
		}

		if err != nil {
			return err
		}
	}
}
