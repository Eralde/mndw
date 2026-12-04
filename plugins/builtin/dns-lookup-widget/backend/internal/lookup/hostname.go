package lookup

import "net"

const (
	maxHostnameLength = 253
	maxLabelLength    = 63
)

// ValidHostname reports whether name is an IP address literal or an ASCII DNS name: dot-separated labels of
// letters, digits and hyphens, at most 63 bytes per label and 253 in total. One trailing dot (the root) is allowed
// and is not counted. Internationalized names arrive already converted to punycode by the widget; the widget leaves
// ASCII input, IPv6 literals included, untouched.
func ValidHostname(name string) bool {
	if net.ParseIP(name) != nil {
		return true
	}

	if len(name) > 0 && name[len(name)-1] == '.' {
		name = name[:len(name)-1]
	}

	if name == "" || len(name) > maxHostnameLength {
		return false
	}

	labelLength := 0

	for index := 0; index < len(name); index++ {
		char := name[index]

		switch {
		case char == '.':
			if labelLength == 0 {
				return false
			}

			labelLength = 0
		case char >= 'a' && char <= 'z', char >= 'A' && char <= 'Z', char >= '0' && char <= '9', char == '-':
			labelLength++

			if labelLength > maxLabelLength {
				return false
			}
		default:
			return false
		}
	}

	return labelLength > 0
}
