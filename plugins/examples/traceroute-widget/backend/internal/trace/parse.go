package trace

import (
	"strconv"
	"strings"
)

type Probe struct {
	Address string   `json:"address,omitempty"`
	RTTMs   *float64 `json:"rttMs,omitempty"` // pointer: an RTT of 0 must stay in the JSON
	Timeout bool     `json:"timeout,omitempty"`
}

type Hop struct {
	TTL    int     `json:"ttl"`
	Probes []Probe `json:"probes"`
}

// ParseLine parses one complete output line. ok is false when the line gives no probes.
func ParseLine(line string) (hop Hop, ok bool) {
	fields := strings.Fields(line)

	if len(fields) == 0 || !isDecimal(fields[0]) {
		return Hop{}, false
	}

	ttl, err := strconv.Atoi(fields[0])
	if err != nil {
		return Hop{}, false
	}

	hop.TTL = ttl
	address := ""

	for index := 1; index < len(fields); index++ {
		token := fields[index]

		switch {
		case token == "*":
			hop.Probes = append(hop.Probes, Probe{Timeout: true})
		case isAddress(token):
			address = token
		case isNumber(token) && index+1 < len(fields) && fields[index+1] == "ms":
			index++

			// A time without an address before it belongs to no probe of this hop.
			if address == "" {
				continue
			}

			rtt, parseErr := strconv.ParseFloat(token, 64)

			if parseErr != nil {
				continue
			}

			hop.Probes = append(hop.Probes, Probe{Address: address, RTTMs: &rtt})
		}
	}

	if len(hop.Probes) == 0 {
		return Hop{}, false
	}

	return hop, true
}

// isNumber accepts a plain decimal number: digits with an optional fractional part. ParseFloat alone would also
// accept NaN, Inf, exponents and hex floats, and NaN cannot be marshaled into the wire message.
func isNumber(token string) bool {
	integer, fraction, fractional := strings.Cut(token, ".")

	if !isDecimal(integer) {
		return false
	}

	return !fractional || (isDecimal(fraction) && fraction != "")
}

// isAddress accepts four groups of one to three digits without a range check, because the program prints targets
// like 999.1.1.1 as addresses too.
func isAddress(token string) bool {
	groups := strings.Split(token, ".")

	if len(groups) != 4 {
		return false
	}

	for _, group := range groups {
		if len(group) > 3 || !isDecimal(group) {
			return false
		}
	}

	return true
}

func isDecimal(token string) bool {
	if token == "" {
		return false
	}

	for index := 0; index < len(token); index++ {
		if token[index] < '0' || token[index] > '9' {
			return false
		}
	}

	return true
}
