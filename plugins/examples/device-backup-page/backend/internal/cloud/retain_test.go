package cloud

import (
	"testing"
	"time"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/store"
)

func TestRetainAppliesModelAndCountRules(t *testing.T) {
	base := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	name := func(offset time.Duration, model string) string {
		return naming.Build(naming.Fields{HWID: model, Sandbox: "sandbox", Release: "3.9", Mode: "stable"}, base.Add(offset))
	}
	copy := store.Copy{Name: name(2*time.Hour, "KN-3811")}
	foreign := name(time.Hour, "KN-4000")
	unconfirmed := naming.Unconfirmed(name(0, "KN-3811"))

	cases := []struct {
		name     string
		sentCopy store.Copy
		entries  []Entry
		sent     []store.CloudSent
		keep     int
		noDelete bool
		want     []string
		warning  string
	}{
		{
			name:    "keep newest N of this model",
			entries: []Entry{{Name: name(0, "KN-3811")}, {Name: name(time.Hour, "KN-3811")}, {Name: copy.Name}, {Name: foreign}},
			sent:    []store.CloudSent{{Name: name(0, "KN-3811")}, {Name: name(time.Hour, "KN-3811")}, {Name: copy.Name}},
			keep:    2, want: []string{name(0, "KN-3811")},
		},
		{
			name:    "unconfirmed, foreign and unrelated entries stay",
			entries: []Entry{{Name: unconfirmed}, {Name: foreign}, {Name: "notes.txt"}, {Name: copy.Name}},
			sent:    []store.CloudSent{{Name: copy.Name}}, keep: 1,
		},
		{
			name: "only older temporary upload for this model is removed",
			entries: []Entry{
				{Name: copy.Name},
				{Name: ".mndw-upload-old", Temp: true, Copy: name(time.Hour, "KN-3811")},
				{Name: ".mndw-upload-new", Temp: true, Copy: name(3*time.Hour, "KN-3811")},
				{Name: ".mndw-upload-other", Temp: true, Copy: name(time.Hour, "KN-4000")},
			},
			sent: []store.CloudSent{{Name: name(-time.Hour, "KN-3811")}, {Name: copy.Name}}, keep: 7,
			want: []string{".mndw-upload-old"},
		},
		{
			name:    "new same-model writer prevents all deletion",
			entries: []Entry{{Name: name(0, "KN-3811")}, {Name: name(time.Hour, "KN-3811")}, {Name: copy.Name}},
			sent:    []store.CloudSent{{Name: name(0, "KN-3811")}, {Name: copy.Name}}, keep: 1,
			warning: CodeSharedFolder,
		},
		{
			name:    "noDelete counts without deleting",
			entries: []Entry{{Name: name(0, "KN-3811")}, {Name: copy.Name}},
			sent:    []store.CloudSent{{Name: name(0, "KN-3811")}, {Name: copy.Name}}, keep: 1, noDelete: true,
		},
		{
			name:     "unknown model deletes nothing",
			sentCopy: store.Copy{Name: name(2*time.Hour, naming.Unknown)},
			entries:  []Entry{{Name: name(0, naming.Unknown)}, {Name: name(time.Hour, naming.Unknown)}, {Name: name(2*time.Hour, naming.Unknown)}},
			sent:     []store.CloudSent{{Name: name(time.Hour, naming.Unknown)}, {Name: name(2*time.Hour, naming.Unknown)}},
			keep:     1,
		},
		{
			name:     "first upload into another router's shared folder counts only",
			sentCopy: store.Copy{Name: name(7*time.Hour, "KN-3811")},
			entries:  []Entry{{Name: name(0, "KN-3811")}, {Name: name(time.Hour, "KN-3811")}, {Name: name(2*time.Hour, "KN-3811")}, {Name: name(3*time.Hour, "KN-3811")}, {Name: name(4*time.Hour, "KN-3811")}, {Name: name(5*time.Hour, "KN-3811")}, {Name: name(6*time.Hour, "KN-3811")}, {Name: name(7*time.Hour, "KN-3811")}},
			sent:     []store.CloudSent{{Name: name(7*time.Hour, "KN-3811")}},
			keep:     7,
		},
		{
			name:     "earlier sent copy permits retention",
			sentCopy: store.Copy{Name: name(8*time.Hour, "KN-3811")},
			entries:  []Entry{{Name: name(-8*time.Hour, "KN-3811")}, {Name: name(-7*time.Hour, "KN-3811")}, {Name: name(-6*time.Hour, "KN-3811")}, {Name: name(-5*time.Hour, "KN-3811")}, {Name: name(-4*time.Hour, "KN-3811")}, {Name: name(-3*time.Hour, "KN-3811")}, {Name: name(-2*time.Hour, "KN-3811")}, {Name: name(-time.Hour, "KN-3811")}, {Name: name(8*time.Hour, "KN-3811")}},
			sent:     []store.CloudSent{{Name: name(-8*time.Hour, "KN-3811")}, {Name: name(-7*time.Hour, "KN-3811")}, {Name: name(-6*time.Hour, "KN-3811")}, {Name: name(-5*time.Hour, "KN-3811")}, {Name: name(-4*time.Hour, "KN-3811")}, {Name: name(-3*time.Hour, "KN-3811")}, {Name: name(-2*time.Hour, "KN-3811")}, {Name: name(-time.Hour, "KN-3811")}, {Name: name(8*time.Hour, "KN-3811")}},
			keep:     7,
			want:     []string{name(-8*time.Hour, "KN-3811"), name(-7*time.Hour, "KN-3811")},
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			sentCopy := test.sentCopy
			if sentCopy.Name == "" {
				sentCopy = copy
			}
			got, warning := Retain(test.entries, sentCopy, test.sent, test.keep, test.noDelete)
			if !sameNames(got, test.want) {
				t.Fatalf("deletions %v, want %v", got, test.want)
			}
			if warning != test.warning {
				t.Fatalf("warning %q, want %q", warning, test.warning)
			}
		})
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

func TestRetainUnknownSentCopyDoesNothing(t *testing.T) {
	copy := store.Copy{Name: "unknown-name"}
	deletions, warning := Retain([]Entry{{Name: "foreign.txt"}}, copy, nil, 1, false)
	if len(deletions) != 0 || warning != "" {
		t.Fatalf("unknown copy retention = %v, %q", deletions, warning)
	}
}
