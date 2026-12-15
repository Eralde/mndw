package cloud

import (
	"sort"
	"time"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/store"
)

type namedEntry struct {
	entry Entry
	time  time.Time
}

// Retain plans cloud deletions for the hardware model of just-sent copy.
// Entries from other models, unconfirmed copies, and unrelated files stay.
func Retain(entries []Entry, sentCopy store.Copy, sent []store.CloudSent, keep int, noDelete bool) ([]string, string) {
	current, ok := naming.Parse(sentCopy.Name)
	if !ok || current.Unconfirmed || current.Fields.HWID == naming.Unknown {
		return nil, ""
	}

	hasEarlierSent := false
	for _, entry := range sent {
		parsed, valid := naming.Parse(entry.Name)
		if valid && !parsed.Unconfirmed && parsed.Fields.HWID == current.Fields.HWID &&
			parsed.Time.Before(current.Time) {
			hasEarlierSent = true
			break
		}
	}
	if !hasEarlierSent {
		return nil, ""
	}

	if keep < 1 {
		keep = 1
	}

	sentNames := map[string]bool{sentCopy.Name: true}
	var oldestSent time.Time
	for _, entry := range sent {
		parsed, valid := naming.Parse(entry.Name)
		if !valid || parsed.Unconfirmed || parsed.Fields.HWID != current.Fields.HWID {
			continue
		}

		sentNames[entry.Name] = true
		if oldestSent.IsZero() || parsed.Time.Before(oldestSent) {
			oldestSent = parsed.Time
		}
	}

	var candidates []namedEntry
	temporary := make([]string, 0)
	shared := false
	for _, entry := range entries {
		if entry.Temp {
			parsed, valid := naming.Parse(entry.Copy)
			if valid && !parsed.Unconfirmed && parsed.Fields.HWID == current.Fields.HWID &&
				parsed.Time.Before(current.Time) {
				temporary = append(temporary, entry.Name)
			}

			continue
		}

		parsed, valid := naming.Parse(entry.Name)
		if !valid || parsed.Unconfirmed || parsed.Fields.HWID != current.Fields.HWID {
			continue
		}

		if !sentNames[entry.Name] && !oldestSent.IsZero() && parsed.Time.After(oldestSent) {
			shared = true
		}
		candidates = append(candidates, namedEntry{entry: entry, time: parsed.Time})
	}

	if shared {
		return nil, CodeSharedFolder
	}

	if noDelete {
		return nil, ""
	}

	sort.Slice(candidates, func(left, right int) bool {
		if candidates[left].time.Equal(candidates[right].time) {
			return candidates[left].entry.Name < candidates[right].entry.Name
		}

		return candidates[left].time.Before(candidates[right].time)
	})

	remove := make(map[string]bool)
	for _, name := range temporary {
		if name != "" {
			remove[name] = true
		}
	}
	for index := 0; index < len(candidates)-keep; index++ {
		remove[candidates[index].entry.Name] = true
	}

	deletions := make([]string, 0, len(remove))
	for name := range remove {
		deletions = append(deletions, name)
	}
	sort.Strings(deletions)

	return deletions, ""
}

func remoteSummary(entries []Entry, copyName string, removed map[string]bool) (int, string) {
	current, ok := naming.Parse(copyName)
	if !ok || current.Unconfirmed || current.Fields.HWID == naming.Unknown {
		return 0, ""
	}

	count := 0
	newest := ""
	var newestAt time.Time
	for _, entry := range entries {
		if entry.Temp || removed[entry.Name] {
			continue
		}

		parsed, valid := naming.Parse(entry.Name)
		if !valid || parsed.Unconfirmed || parsed.Fields.HWID != current.Fields.HWID {
			continue
		}

		count++
		if newestAt.IsZero() || parsed.Time.After(newestAt) {
			newest, newestAt = entry.Name, parsed.Time
		}
	}

	return count, newest
}
