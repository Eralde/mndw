package cloud

import (
	"testing"
	"time"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/store"
)

func TestRetainDeletesOnlySentCopiesAndKeepsNewest(t *testing.T) {
	base := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	name := func(offset time.Duration, model string) string {
		return naming.Build(naming.Fields{HWID: model, Sandbox: "sandbox", Release: "3.9", Mode: "stable"}, base.Add(offset))
	}
	current := name(4*time.Hour, "KN-3811")
	foreign := name(time.Hour, "KN-4000")
	unconfirmed := naming.Unconfirmed(name(0, "KN-3811"))
	cases := []struct {
		name    string
		entries []Entry
		sent    []store.CloudSent
		keep    int
		noDel   bool
		want    []string
	}{
		{
			name: "keep newest N of sent copies",
			entries: []Entry{{Name: name(0, "KN-3811")}, {Name: name(time.Hour, "KN-3811")},
				{Name: name(2*time.Hour, "KN-3811")}, {Name: current}, {Name: foreign}},
			sent: []store.CloudSent{{Name: name(0, "KN-3811")}, {Name: name(time.Hour, "KN-3811")},
				{Name: name(2*time.Hour, "KN-3811")}, {Name: current}},
			keep: 2, want: []string{name(0, "KN-3811"), name(time.Hour, "KN-3811")},
		},
		{
			name:    "unconfirmed, foreign, and unrelated names stay",
			entries: []Entry{{Name: unconfirmed}, {Name: foreign}, {Name: "notes.txt"}, {Name: current}},
			sent:    []store.CloudSent{{Name: current}}, keep: 1,
		},
		{
			name: "older temporary upload for this model is removed",
			entries: []Entry{{Name: current}, {Name: ".mndw-upload-old", Temp: true, Copy: name(time.Hour, "KN-3811")},
				{Name: ".mndw-upload-new", Temp: true, Copy: name(5*time.Hour, "KN-3811")},
				{Name: ".mndw-upload-other", Temp: true, Copy: name(time.Hour, "KN-4000")}},
			sent: []store.CloudSent{{Name: name(0, "KN-3811")}, {Name: current}}, keep: 7,
			want: []string{".mndw-upload-old"},
		},
		{
			name:    "noDelete removes nothing",
			entries: []Entry{{Name: name(0, "KN-3811")}, {Name: current}},
			sent:    []store.CloudSent{{Name: name(0, "KN-3811")}, {Name: current}}, keep: 1, noDel: true,
		},
		{
			name: "noDelete still removes old temporary files for this model",
			entries: []Entry{{Name: name(0, "KN-3811")}, {Name: current},
				{Name: ".mndw-upload-old", Temp: true, Copy: name(time.Hour, "KN-3811")}},
			sent: []store.CloudSent{{Name: name(0, "KN-3811")}, {Name: current}},
			keep: 1, noDel: true, want: []string{".mndw-upload-old"},
		},
		{
			name: "P2 six-day shared-folder scenario leaves foreign copies",
			entries: []Entry{{Name: name(-6*24*time.Hour, "KN-3811")},
				{Name: name(-5*24*time.Hour, "KN-3811")}, {Name: name(-4*24*time.Hour, "KN-3811")},
				{Name: name(-3*24*time.Hour, "KN-3811")}, {Name: name(-2*24*time.Hour, "KN-3811")},
				{Name: name(-24*time.Hour, "KN-3811")}, {Name: current}},
			sent: []store.CloudSent{{Name: current}}, keep: 7,
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			deletions := Retain(test.entries, store.Copy{Name: current}, test.sent, test.keep, test.noDel)

			if !sameNames(deletions, test.want) {
				t.Fatalf("retention got deletions %v, want %v", deletions, test.want)
			}
		})
	}
}

func TestRetainKeepsCopyJustSent(t *testing.T) {
	base := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	name := func(offset time.Duration) string {
		return naming.Build(naming.Fields{HWID: "KN-3811", Sandbox: "sandbox", Release: "3.9", Mode: "stable"}, base.Add(offset))
	}
	sentCopy := name(time.Hour)
	later := name(2 * time.Hour)
	entries := []Entry{{Name: sentCopy}, {Name: later}}
	sent := []store.CloudSent{{Name: sentCopy}, {Name: later}}

	if got := Retain(entries, store.Copy{Name: sentCopy}, sent, 1, false); len(got) != 0 {
		t.Fatalf("retention deleted the copy just sent: %v", got)
	}
}

func sameNames(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}

	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}

	return true
}
