package disk

import (
	"bytes"
	"strconv"
	"strings"
)

// Mount is one line of /proc/self/mountinfo.
type Mount struct {
	// Dev is the file system's device number as `major:minor`.
	Dev    string
	Point  string
	FSType string
	Source string
}

// ParseMountinfo reads /proc/self/mountinfo. Each line is
// `id parent major:minor root point options [tags] - fstype source super-options`.
func ParseMountinfo(data []byte) []Mount {
	var mounts []Mount

	for _, line := range bytes.Split(data, []byte("\n")) {
		fields := strings.Fields(string(line))

		if len(fields) < 10 {
			continue
		}

		separator := -1

		for index := 6; index < len(fields); index++ {
			if fields[index] == "-" {
				separator = index

				break
			}
		}

		if separator < 0 || separator+2 >= len(fields) {
			continue
		}

		mounts = append(mounts, Mount{
			Dev:    fields[2],
			Point:  unescape(fields[4]),
			FSType: fields[separator+1],
			Source: unescape(fields[separator+2]),
		})
	}

	return mounts
}

// unescape reverses the kernel's octal escapes (\040 for a space).
func unescape(text string) string {
	if !strings.Contains(text, `\`) {
		return text
	}

	var out strings.Builder

	for index := 0; index < len(text); index++ {
		if text[index] == '\\' && index+3 < len(text) {
			if value, err := strconv.ParseUint(text[index+1:index+4], 8, 8); err == nil {
				out.WriteByte(byte(value))

				index += 3

				continue
			}
		}

		out.WriteByte(text[index])
	}

	return out.String()
}
