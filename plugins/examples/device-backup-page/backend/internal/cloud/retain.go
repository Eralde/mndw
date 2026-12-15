package cloud

import (
	"sort"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/store"
)

// Retain deletes old copies only when this router marked them as sent.
func Retain(entries []Entry, sentCopy store.Copy, sent []store.CloudSent, keep int, noDelete bool) []string {
	sentNames := make(map[string]bool, len(sent))

	for _, entry := range sent {
		sentNames[entry.Name] = true
	}

	current, currentOK := naming.Parse(sentCopy.Name)
	candidates := make([]Entry, 0, len(sent))
	deletions := make([]string, 0)

	for _, entry := range entries {
		if entry.Temp {
			parsed, valid := naming.Parse(entry.Copy)

			if currentOK && valid && !current.Unconfirmed && !parsed.Unconfirmed &&
				parsed.Fields.HWID == current.Fields.HWID && parsed.Time.Before(current.Time) {
				deletions = append(deletions, entry.Name)
			}

			continue
		}

		if !sentNames[entry.Name] {
			continue
		}

		if noDelete {
			continue
		}

		_, valid := copyTime(entry.Name)

		if valid {
			candidates = append(candidates, entry)
		}
	}

	sort.Slice(candidates, func(left, right int) bool {
		leftTime, _ := copyTime(candidates[left].Name)
		rightTime, _ := copyTime(candidates[right].Name)

		if leftTime.Equal(rightTime) {
			return candidates[left].Name < candidates[right].Name
		}

		return leftTime.Before(rightTime)
	})

	for index := 0; index < len(candidates)-keep; index++ {
		if candidates[index].Name != sentCopy.Name {
			deletions = append(deletions, candidates[index].Name)
		}
	}

	sort.Strings(deletions)

	return deletions
}

func keptSent(entries []Entry, sent []store.CloudSent, removed map[string]bool) []store.CloudSent {
	listed := make(map[string]bool, len(entries))

	for _, entry := range entries {
		if !entry.Temp {
			listed[entry.Name] = true
		}
	}

	kept := make([]store.CloudSent, 0, len(sent))
	seen := make(map[string]bool, len(sent))

	for _, entry := range sent {
		if listed[entry.Name] && !removed[entry.Name] && !seen[entry.Name] && safeCopyName(entry.Name) {
			kept = append(kept, entry)
			seen[entry.Name] = true
		}
	}

	return kept
}

// SentSummary derives the remote count and newest name from this router's sent marks.
func SentSummary(sent []store.CloudSent) (int, string) {
	if len(sent) == 0 {
		return 0, ""
	}

	return len(sent), sent[len(sent)-1].Name
}
