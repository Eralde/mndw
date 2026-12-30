// Package clientlinks remembers, per client MAC, how a client was last connected (cable or Wi-Fi, and to which
// node), so the host can show it for a client that is offline now. The link rule is the one the host applies in
// frontend/host/src/services/domain/clients/clients-read.ts; both pass contracts/clients/link-cases.json.
package clientlinks

import (
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
)

// Link kinds and node kinds as they appear in the file and on the wire.
const (
	KindWired = "wired"
	KindWiFi  = "wifi"

	NodeController = "controller"
	NodeExtender   = "extender"
)

// Node is where a client was attached: the controller itself, or the extender with this cid.
type Node struct {
	Kind string `json:"kind"`
	CID  string `json:"cid,omitempty"`
}

// Link is the part of a connection worth remembering. Port is set for a cable when the device names it; Band for
// Wi-Fi when the radio is known ("2.4", "5" or "6").
type Link struct {
	Kind string
	Node Node
	Port string
	Band string
}

// Observation is one online client seen in a device-list read. Name and IP are what the row has; a part the row does
// not have is an empty string, never a placeholder. Registered is the row's own mark: the device has the client in
// its list of known hosts. A missing mark counts as not registered.
type Observation struct {
	MAC        string
	Name       string
	IP         string
	Link       Link
	Registered bool
}

var (
	macPattern = regexp.MustCompile(`^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$`)
	radioBands = map[string]string{"0": "2.4", "1": "5", "2": "6"}
	radioRe    = regexp.MustCompile(`^WifiMaster([012])/`)

	// ErrShape means the reply was not a batched `show device-list` answer.
	ErrShape = errors.New("device-list reply has no host list")
)

// ParseDeviceList reads the answer to the batched POST `[{"show":{"device-list":{}}}]`. A row that is not an object,
// has no valid unicast MAC, is an extender or is not online with a cable or Wi-Fi link is left out; the rest are
// returned.
func ParseDeviceList(body []byte) ([]Observation, error) {
	var reply []struct {
		Show struct {
			DeviceList struct {
				Host []json.RawMessage `json:"host"`
			} `json:"device-list"`
		} `json:"show"`
	}

	if err := json.Unmarshal(body, &reply); err != nil || len(reply) == 0 || reply[0].Show.DeviceList.Host == nil {
		return nil, ErrShape
	}

	rows := reply[0].Show.DeviceList.Host
	observations := make([]Observation, 0, len(rows))

	for _, row := range rows {
		var host map[string]any

		if err := json.Unmarshal(row, &host); err != nil || host == nil {
			continue
		}

		mac, ok := normalizeMAC(host["mac"])

		if !ok || isExtender(host) {
			continue
		}

		if link, linked := linkOf(host); linked {
			observations = append(observations, Observation{
				MAC:        mac,
				Name:       nameOf(host),
				IP:         addressOf(host),
				Link:       link,
				Registered: host["registered"] == true,
			})
		}
	}

	return observations, nil
}

// linkOf is the link rule of the host: an offline client has no link; a port (own or `mws.port`) means a cable;
// otherwise an access point (own or `mws.ap`) or a non-empty `mld` means Wi-Fi; otherwise there is nothing to
// remember. The details come from `mws` when it names an extender, else from the row itself.
func linkOf(host map[string]any) (Link, bool) {
	if host["active"] != true {
		return Link{}, false
	}

	mws, _ := host["mws"].(map[string]any)
	node := Node{Kind: NodeController}

	if cid := text(mws["cid"]); cid != "" {
		node = Node{Kind: NodeExtender, CID: cid}
	}

	details := host

	if node.Kind == NodeExtender {
		details = mws
	}

	if port(host["port"]) != "" || port(mws["port"]) != "" {
		return Link{Kind: KindWired, Node: node, Port: port(details["port"])}, true
	}

	if text(host["ap"]) != "" || text(mws["ap"]) != "" || hasMLD(host["mld"]) || hasMLD(mws["mld"]) {
		return Link{Kind: KindWiFi, Node: node, Band: BandOf(text(details["ap"]))}, true
	}

	return Link{}, false
}

// BandOf maps the radio of a WifiMasterN/... interface to a band; an unknown radio gives no band.
func BandOf(accessPoint string) string {
	match := radioRe.FindStringSubmatch(accessPoint)

	if match == nil {
		return ""
	}

	return radioBands[match[1]]
}

// nameOf is the name a person gave the client, else the host name it announced, as the host shows it.
func nameOf(host map[string]any) string {
	if name := text(host["name"]); name != "" {
		return name
	}

	return text(host["hostname"])
}

// addressOf is the IPv4 address of the row; the device prints 0.0.0.0 for a client that has none.
func addressOf(host map[string]any) string {
	address := text(host["ip"])

	if address == "0.0.0.0" {
		return ""
	}

	return address
}

// isRandomMAC reports the locally administered bit of the first byte: phones and laptops set it on the address they
// make up per network. mac is a normalized one.
func isRandomMAC(mac string) bool {
	first, err := strconv.ParseUint(mac[:2], 16, 8)

	return err == nil && first&0x02 != 0
}

func isExtender(host map[string]any) bool {
	return host["system-mode"] == "extender" || host["mws-backhaul"] == true
}

// normalizeMAC accepts what the host accepts: trimmed, any case, `-` or `:`, and a unicast address.
func normalizeMAC(value any) (string, bool) {
	mac := strings.ReplaceAll(strings.ToLower(text(value)), "-", ":")

	if !macPattern.MatchString(mac) {
		return "", false
	}

	first, err := strconv.ParseUint(mac[:2], 16, 8)

	return mac, err == nil && first%2 == 0
}

func text(value any) string {
	raw, _ := value.(string)

	return strings.TrimSpace(raw)
}

// port keeps a number as the device prints it ("2") and a string as is; anything else is no port.
func port(value any) string {
	if number, ok := value.(float64); ok {
		return strconv.FormatFloat(number, 'f', -1, 64)
	}

	return text(value)
}

func hasMLD(value any) bool {
	switch typed := value.(type) {
	case string:
		return strings.TrimSpace(typed) != ""
	case []any:
		return len(typed) > 0
	default:
		return false
	}
}
