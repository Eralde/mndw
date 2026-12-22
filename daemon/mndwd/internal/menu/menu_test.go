package menu

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func ptr[T any](value T) *T {
	return &value
}

func item(id string) Entry {
	return Entry{Kind: "item", ID: id}
}

func separator(id string) Entry {
	return Entry{Kind: "separator", ID: id}
}

func group(id, title string, items ...Entry) Entry {
	return Entry{Kind: "group", ID: id, Title: &title, Items: &items}
}

func layout(items ...Entry) MenuLayoutV1 {
	if items == nil {
		items = []Entry{}
	}

	return MenuLayoutV1{Version: 1, Items: items}
}

func TestValidateMenuLayout(t *testing.T) {
	tests := []struct {
		name    string
		layout  MenuLayoutV1
		wantErr bool
	}{
		{name: "empty layout", layout: layout()},
		{name: "host and unknown plugin items", layout: layout(item("host:dashboard"), item("host:packages"), item("plugin:future-plugin"))},
		{name: "group with curated icon and separator", layout: func() MenuLayoutV1 {
			entry := group("g-network", "Network", item("plugin:router"), separator("s-break"))
			entry.Icon = ptr("network")
			return layout(entry)
		}()},
		{name: "upload icon reference", layout: func() MenuLayoutV1 {
			entry := group("g-tools", "Tools")
			entry.Icon = ptr("upload:0123456789ab")
			return layout(entry)
		}()},
		{name: "unsupported version", layout: MenuLayoutV1{Version: 2, Items: []Entry{}}, wantErr: true},
		{name: "nil items", layout: MenuLayoutV1{Version: 1}, wantErr: true},
		{name: "id exactly at limit", layout: layout(item("plugin:" + strings.Repeat("a", MaxIDLength-len("plugin:"))))},
		{name: "settings item is forbidden", layout: layout(item("host:settings")), wantErr: true},
		{name: "item id pattern is case sensitive", layout: layout(item("plugin:Future")), wantErr: true},
		{name: "item id length", layout: layout(item("plugin:" + strings.Repeat("a", MaxIDLength))), wantErr: true},
		{name: "separator id pattern", layout: layout(separator("s-Upper")), wantErr: true},
		{name: "separator id with 17-character suffix", layout: layout(separator("s-" + strings.Repeat("a", 17))), wantErr: true},
		{name: "group id pattern", layout: layout(group("g-x!", "Network")), wantErr: true},
		{name: "group title must already be trimmed", layout: layout(group("g-network", " Network ")), wantErr: true},
		{name: "group title must not be empty", layout: layout(group("g-network", "")), wantErr: true},
		{name: "group title code point limit", layout: layout(group("g-network", strings.Repeat("😀", MaxTitleLength+1))), wantErr: true},
		{name: "group title control character", layout: layout(group("g-network", "Net\nwork")), wantErr: true},
		{name: "group items required", layout: layout(Entry{Kind: "group", ID: "g-network", Title: ptr("Network")}), wantErr: true},
		{name: "nested group refused", layout: layout(group("g-parent", "Parent", group("g-child", "Child"))), wantErr: true},
		{name: "ids unique across containers", layout: layout(item("plugin:router"), group("g-network", "Network", item("plugin:router"))), wantErr: true},
		{name: "icon reference pattern", layout: func() MenuLayoutV1 {
			entry := group("g-network", "Network")
			entry.Icon = ptr("Bad Icon")
			return layout(entry)
		}(), wantErr: true},
		{name: "curated icon reference length", layout: func() MenuLayoutV1 {
			entry := group("g-network", "Network")
			entry.Icon = ptr(strings.Repeat("a", MaxIconRefLength+1))
			return layout(entry)
		}(), wantErr: true},
		{name: "exact group limit", layout: func() MenuLayoutV1 {
			items := make([]Entry, 0, MaxGroups)
			for index := 0; index < MaxGroups; index++ {
				items = append(items, group(fmt.Sprintf("g-%d", index), "Group"))
			}
			return layout(items...)
		}()},
		{name: "128 items plus 32 empty groups", layout: func() MenuLayoutV1 {
			items := make([]Entry, 0, MaxEntries+MaxGroups)
			for index := 0; index < MaxEntries; index++ {
				items = append(items, item(fmt.Sprintf("plugin:p%d", index)))
			}
			for index := 0; index < MaxGroups; index++ {
				items = append(items, group(fmt.Sprintf("g-%d", index), "Group"))
			}
			return layout(items...)
		}()},
		{name: "group limit", layout: func() MenuLayoutV1 {
			items := make([]Entry, 0, MaxGroups+1)
			for index := 0; index <= MaxGroups; index++ {
				items = append(items, group(fmt.Sprintf("g-%d", index), "Group"))
			}
			return layout(items...)
		}(), wantErr: true},
		{name: "entry limit includes group children", layout: func() MenuLayoutV1 {
			items := make([]Entry, 0, MaxEntries)
			for index := 0; index < MaxEntries; index++ {
				items = append(items, item(fmt.Sprintf("plugin:p%d", index)))
			}
			items = append(items, group("g-child", "Child", separator("s-child")))
			return layout(items...)
		}(), wantErr: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := test.layout.Validate()
			if (err != nil) != test.wantErr {
				t.Fatalf("Validate() error = %v, wantErr %t", err, test.wantErr)
			}
		})
	}

	if got := utf8.RuneCountInString(strings.Repeat("😀", MaxTitleLength)); got != MaxTitleLength {
		t.Fatalf("test title has %d code points, want %d", got, MaxTitleLength)
	}
	if err := layout(group("g-network", strings.Repeat("😀", MaxTitleLength))).Validate(); err != nil {
		t.Fatalf("title at code point limit rejected: %v", err)
	}
}

func TestTitleRulesFromSharedFixture(t *testing.T) {
	path := filepath.Join("..", "mgmt", "fixtures", "mgmt", "menu-title-cases.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read shared title cases: %v (run pnpm generate-contracts)", err)
	}

	var cases []struct {
		Name    string `json:"name"`
		Raw     string `json:"raw"`
		Valid   bool   `json:"valid"`
		Problem string `json:"problem"`
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatalf("decode shared title cases: %v", err)
	}

	for _, test := range cases {
		t.Run(test.Name, func(t *testing.T) {
			err := validateTitle(test.Raw)
			if (err == nil) != test.Valid {
				t.Fatalf("validateTitle(%q) error = %v, valid = %t", test.Raw, err, test.Valid)
			}
			if got := titleProblem(err); got != test.Problem {
				t.Fatalf("validateTitle(%q) problem = %q, want %q", test.Raw, got, test.Problem)
			}
		})
	}
}

func titleProblem(err error) string {
	if err == nil {
		return ""
	}

	message := err.Error()
	switch {
	case strings.Contains(message, "must be trimmed"):
		return "untrimmed"
	case strings.Contains(message, "must not be empty"):
		return "empty"
	case strings.Contains(message, "exceeds"):
		return "too-long"
	case strings.Contains(message, "control characters"):
		return "control-characters"
	default:
		return "other"
	}
}

func TestLimitsMatchSharedFixture(t *testing.T) {
	path := filepath.Join("..", "mgmt", "fixtures", "mgmt", "menu-limits.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read shared menu limits: %v (run pnpm generate-contracts)", err)
	}

	var got map[string]int
	if err := json.Unmarshal(data, &got); err != nil {
		t.Fatalf("decode shared menu limits: %v", err)
	}

	want := map[string]int{
		"maxGroups":         MaxGroups,
		"maxEntries":        MaxEntries,
		"maxIdLength":       MaxIDLength,
		"maxTitleLength":    MaxTitleLength,
		"maxIconRefLength":  MaxIconRefLength,
		"maxIcons":          MaxIcons,
		"maxIconBytes":      MaxIconBytes,
		"maxIconNameLength": MaxIconNameLength,
		"maxBodyBytes":      MaxBodyBytes,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("menu limits = %#v, want %#v", got, want)
	}
}

func TestEntryJSONShapeIsStrict(t *testing.T) {
	tests := []struct {
		name string
		json string
	}{
		{name: "item with title", json: `{"kind":"item","id":"host:dashboard","title":"Dashboard"}`},
		{name: "separator with unknown field", json: `{"kind":"separator","id":"s-a","extra":true}`},
		{name: "group with null icon", json: `{"kind":"group","id":"g-a","title":"A","icon":null,"items":[]}`},
		{name: "group missing items", json: `{"kind":"group","id":"g-a","title":"A"}`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var entry Entry
			if err := json.Unmarshal([]byte(test.json), &entry); err == nil {
				if err := layout(entry).Validate(); err == nil {
					t.Fatal("invalid entry accepted")
				}
			}
		})
	}
}
