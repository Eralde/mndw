// Package mwsmembers parses the controller's mesh-member listing for the
// enumeration cache: it applies the shared MAC rule, derives member
// identities, and reports the members it skipped because they could not be
// identified.
package mwsmembers

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"strconv"
	"strings"
)

type Member struct {
	CID                  string                     `json:"cid"`
	Model                string                     `json:"model"`
	MAC                  string                     `json:"mac"`
	Name                 string                     `json:"known-host"`
	IP                   string                     `json:"ip"`
	FQDN                 string                     `json:"fqdn"`
	FQDNCertificateValid bool                       `json:"fqdn-certificate-valid"`
	Capabilities         map[string]json.RawMessage `json:"capabilities"`
	Firmware             string                     `json:"fw"`
	Parent               string                     `json:"-"`
	LinkType             string                     `json:"-"`
	HasBackhaul          bool                       `json:"-"`
	SystemUptime         float64                    `json:"-"`
	HasSystemUptime      bool                       `json:"-"`
	Online               bool                       `json:"-"`
	LastPeer             string                     `json:"-"`
}

// SkippedMember names one listing entry the parser left out. Identity is the
// member's CID when it has one, so a log line can say which node was skipped.
type SkippedMember struct {
	Index    int
	Identity string
	Reason   string
}

type statusReply struct {
	Status []struct {
		Status  string `json:"status"`
		Message string `json:"message"`
	} `json:"status"`
}

// NormalizeMAC applies the shared MAC rule from
// contracts/mws-member/mac-addresses.json: net.ParseMAC, six bytes, canonical
// lowercase colon form. The daemon and the mws-page backend both apply it, so
// a member keeps one address on every path.
func NormalizeMAC(value string) (string, bool) {
	address, err := net.ParseMAC(value)
	if err != nil || len(address) != 6 {
		return "", false
	}

	return address.String(), true
}

// ParseMembers decodes the show.mws.member reply. A member with an invalid
// MAC, an invalid IP, or no identity is skipped and reported instead of
// failing the whole listing; duplicate identities among the kept members
// still fail the listing, because the ambiguity cannot be resolved safely.
func ParseMembers(data []byte) ([]Member, []SkippedMember, error) {
	var members []Member

	membersErr := json.Unmarshal(data, &members)

	if membersErr == nil {
		var fields []map[string]json.RawMessage

		if err := json.Unmarshal(data, &fields); err != nil {
			membersErr = err
		} else {
			for index := range members {
				members[index].Parent, members[index].LinkType, members[index].HasBackhaul = parseBackhaul(fields[index]["backhaul"])
				members[index].SystemUptime, members[index].HasSystemUptime = parseSystemUptime(fields[index]["system"])
			}
		}

		if membersErr != nil {
			return nil, nil, fmt.Errorf("invalid controller member response: %w", membersErr)
		}

		seen := make(map[string]struct{}, len(members))
		kept := make([]Member, 0, len(members))
		var skipped []SkippedMember

		for index := range members {
			mac, ok := NormalizeMAC(members[index].MAC)
			identity := members[index].CID

			if !ok {
				reason := "member has no valid MAC"

				if identity == "" {
					reason = "member has no CID and no valid MAC"
				}

				skipped = append(skipped, SkippedMember{Index: index, Identity: identity, Reason: reason})

				continue
			}

			members[index].MAC = mac

			if identity == "" {
				identity = mac
			}

			if members[index].IP != "" && net.ParseIP(members[index].IP) == nil {
				skipped = append(skipped, SkippedMember{Index: index, Identity: identity, Reason: "member has an invalid IP"})

				continue
			}

			if _, exists := seen[identity]; exists {
				return nil, nil, fmt.Errorf("controller member identity is ambiguous")
			}

			seen[identity] = struct{}{}
			members[index].Online = members[index].IP != ""
			kept = append(kept, members[index])
		}

		return kept, skipped, nil
	}

	var status statusReply

	if err := json.Unmarshal(data, &status); err == nil && len(status.Status) > 0 {
		return nil, nil, fmt.Errorf("controller discovery unsupported: %s", status.Status[0].Message)
	}

	return nil, nil, fmt.Errorf("invalid controller member response: %w", membersErr)
}

func parseBackhaul(raw json.RawMessage) (string, string, bool) {
	var fields map[string]json.RawMessage

	if json.Unmarshal(raw, &fields) != nil {
		return "", "", false
	}

	if fields == nil {
		return "", "", false
	}

	parent := ""
	var bridge string

	if json.Unmarshal(fields["bridge"], &bridge) == nil {
		if len(bridge) > 5 && bridge[4] == '.' {
			bridge = bridge[5:]
		}

		parent, _ = NormalizeMAC(bridge)
	}

	if _, ok := fields["ap"]; ok {
		return parent, "wifi", true
	}

	if _, ok := fields["port-label"]; ok {
		return parent, "wired", true
	}

	if _, ok := fields["speed"]; ok {
		return parent, "wired", true
	}

	return parent, "", true
}

func parseSystemUptime(raw json.RawMessage) (float64, bool) {
	var fields map[string]json.RawMessage

	if json.Unmarshal(raw, &fields) != nil {
		return 0, false
	}

	value, ok := fields["uptime"]

	if !ok || string(value) == "null" {
		return 0, false
	}

	var uptime float64

	if json.Unmarshal(value, &uptime) == nil {
		return uptime, uptime >= 0 && !math.IsNaN(uptime) && !math.IsInf(uptime, 0)
	}

	var text string

	if json.Unmarshal(value, &text) != nil {
		return 0, false
	}

	uptime, err := strconv.ParseFloat(strings.TrimSpace(text), 64)

	if err != nil || uptime < 0 || math.IsNaN(uptime) || math.IsInf(uptime, 0) {
		return 0, false
	}

	return uptime, true
}

func (member Member) Identity() string {
	if member.CID != "" {
		return member.CID
	}

	mac, _ := NormalizeMAC(member.MAC)

	return mac
}

func (member Member) AuthTokenCapable() bool {
	value, ok := member.Capabilities["auth-token"]

	if !ok {
		return false
	}

	var capable bool

	if err := json.Unmarshal(value, &capable); err != nil {
		return false
	}

	return capable
}
