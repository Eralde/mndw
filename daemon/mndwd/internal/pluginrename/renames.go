// Package pluginrename owns the daemon's builtin plugin identity migrations.
package pluginrename

import "sort"

// Keep old names reserved: upgraded packages can leave stale directories on device, persisted state needs a one-time
// move, and hosts use the advertised history to migrate browser state.
var renamedBuiltins = map[string]string{
	"cpu-temp-widget": "temperature-widget",
}

// Rename describes the current identity for one historical builtin name.
type Rename struct {
	From string
	To   string
}

// IsOldName reports whether name is reserved as a historical builtin identity.
func IsOldName(name string) bool {
	_, ok := renamedBuiltins[name]

	return ok
}

// OldNames returns the historical names that should be advertised for newName.
func OldNames(newName string) []string {
	oldNames := make([]string, 0)

	for oldName, currentName := range renamedBuiltins {
		if currentName == newName {
			oldNames = append(oldNames, oldName)
		}
	}

	sort.Strings(oldNames)

	return oldNames
}

// All returns rename records in stable order for state migration.
func All() []Rename {
	oldNames := make([]string, 0, len(renamedBuiltins))

	for oldName := range renamedBuiltins {
		oldNames = append(oldNames, oldName)
	}

	sort.Strings(oldNames)

	renamed := make([]Rename, 0, len(oldNames))

	for _, oldName := range oldNames {
		renamed = append(renamed, Rename{From: oldName, To: renamedBuiltins[oldName]})
	}

	return renamed
}
