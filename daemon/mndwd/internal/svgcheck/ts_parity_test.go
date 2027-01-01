package svgcheck

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"os"
	"strconv"
	"strings"
	"testing"
)

func TestGeneratedTSParity(t *testing.T) {
	casePath := os.Getenv("MNDW_SVG_CASE_FILE")

	if casePath == "" {
		t.Skip("TypeScript comparison cases were not supplied")
	}

	seed := os.Getenv("MNDW_SVG_PARITY_SEED")
	file, err := os.Open(casePath)
	if err != nil {
		t.Fatalf("open TypeScript comparison cases: %v", err)
	}

	defer func() {
		if closeErr := file.Close(); closeErr != nil {
			t.Errorf("close TypeScript comparison cases: %v", closeErr)
		}
	}()

	scanner := bufio.NewScanner(file)

	scanner.Buffer(make([]byte, 0, 64*1024), 1<<20)

	caseIndex := 0
	generatedCases := 0
	generatedAccepted := 0

	for scanner.Scan() {
		parts := strings.Fields(scanner.Text())

		if len(parts) != 3 || parts[2] != "0" && parts[2] != "1" {
			t.Fatalf("invalid TypeScript comparison case %d: %q", caseIndex, scanner.Text())
		}

		caseName := parts[0]
		var input []byte

		if parts[1] != "-" {
			input, err = base64.StdEncoding.DecodeString(parts[1])
			if err != nil {
				t.Fatalf("decode TypeScript comparison case %s (%d): %v", caseName, caseIndex, err)
			}
		}

		result := Check(input)
		tsAccepted := parts[2] == "1"

		if strings.HasPrefix(caseName, "case-") {
			generatedCases++

			if result.Accepted {
				generatedAccepted++
			}
		}

		if tsAccepted && !result.Accepted {
			t.Fatalf("TypeScript accepted but Go refused %s (case %d, seed %s, Go reason %q): %s",
				caseName, caseIndex, seed, result.Reason, strconv.Quote(string(input)))
		}

		if result.Accepted && !tsAccepted && !hasNonASCIINamespacePrefix(input) {
			t.Fatalf("TypeScript refused but Go accepted %s (case %d, seed %s): %s",
				caseName, caseIndex, seed, strconv.Quote(string(input)))
		}

		caseIndex++
	}

	if err := scanner.Err(); err != nil {
		t.Fatalf("read TypeScript comparison cases: %v", err)
	}

	if caseIndex == 0 {
		t.Fatal("TypeScript comparison supplied no cases")
	}

	if generatedCases > 0 {
		t.Logf("Go accepted %d/%d generated cases (%.2f%%)", generatedAccepted, generatedCases,
			100*float64(generatedAccepted)/float64(generatedCases))
	}
}

// RawToken retains namespace-prefix spellings so this exception comes from the XML names, not the TypeScript reason.
func hasNonASCIINamespacePrefix(input []byte) bool {
	decoder := xml.NewDecoder(bytes.NewReader(bytes.TrimPrefix(input, []byte{0xef, 0xbb, 0xbf})))

	for {
		token, err := decoder.RawToken()
		if err != nil {
			return false
		}

		switch value := token.(type) {
		case xml.StartElement:
			if hasNonASCII(value.Name.Space) {
				return true
			}

			for _, attribute := range value.Attr {
				if hasNonASCII(attribute.Name.Space) || attribute.Name.Space == "xmlns" && hasNonASCII(attribute.Name.Local) {
					return true
				}
			}
		case xml.EndElement:
			if hasNonASCII(value.Name.Space) {
				return true
			}
		}
	}
}

func hasNonASCII(value string) bool {
	for _, character := range value {
		if character > 0x7f {
			return true
		}
	}

	return false
}
