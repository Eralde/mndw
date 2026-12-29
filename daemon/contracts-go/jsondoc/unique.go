// Package jsondoc checks JSON documents before decoding can discard repeated members.
package jsondoc

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

const maxDepth = 256

// Violation identifies a repeated object member.
type Violation struct {
	Key  string
	Path string
}

func (e *Violation) Error() string {
	return fmt.Sprintf("%s: %q is written twice", e.Path, e.Key)
}

type pathSegment struct {
	parent *pathSegment
	field  string
	index  int
	isItem bool
}

// Check rejects repeated object members at any depth. Callers must bound the
// bytes they read; this walk bounds nesting independently. It builds document
// paths only after it finds a repeated member or excessive nesting.
func Check(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))

	decoder.UseNumber()

	first, err := decoder.Token()
	if err != nil {
		return err
	}

	if err := walk(decoder, first, nil, 0); err != nil {
		return err
	}

	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		if err != nil {
			return err
		}

		return errors.New("unexpected trailing JSON value")
	}

	return nil
}

// Path returns a violation's document path. Other parse errors have no path.
func Path(err error) string {
	var violation *Violation

	if errors.As(err, &violation) {
		parent := strings.TrimPrefix(violation.Path, "$")
		parent = strings.TrimPrefix(parent, ".")

		if parent == "" {
			return violation.Key
		}

		return parent + "." + violation.Key
	}

	return ""
}

func walk(decoder *json.Decoder, token json.Token, path *pathSegment, depth int) error {
	delim, isDelim := token.(json.Delim)

	if !isDelim {
		return nil
	}

	if depth >= maxDepth {
		return fmt.Errorf("%s: JSON nesting exceeds %d levels", documentPath(path), maxDepth)
	}

	switch delim {
	case '{':
		return walkObject(decoder, path, depth+1)
	case '[':
		return walkArray(decoder, path, depth+1)
	default:
		return fmt.Errorf("%s: unexpected JSON delimiter %q", documentPath(path), delim)
	}
}

func walkObject(decoder *json.Decoder, path *pathSegment, depth int) error {
	seen := make(map[string]struct{})

	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return err
		}

		key, ok := keyToken.(string)

		if !ok {
			return fmt.Errorf("%s: object member name is not a string", documentPath(path))
		}

		if _, exists := seen[key]; exists {
			return &Violation{Key: key, Path: documentPath(path)}
		}

		seen[key] = struct{}{}

		value, err := decoder.Token()
		if err != nil {
			return err
		}

		child := path

		if _, isDelim := value.(json.Delim); isDelim {
			child = &pathSegment{parent: path, field: key}
		}

		if err := walk(decoder, value, child, depth); err != nil {
			return err
		}
	}

	_, err := decoder.Token()

	return err
}

func walkArray(decoder *json.Decoder, path *pathSegment, depth int) error {
	for index := 0; decoder.More(); index++ {
		value, err := decoder.Token()
		if err != nil {
			return err
		}

		child := path

		if _, isDelim := value.(json.Delim); isDelim {
			child = &pathSegment{parent: path, index: index, isItem: true}
		}

		if err := walk(decoder, value, child, depth); err != nil {
			return err
		}
	}

	_, err := decoder.Token()

	return err
}

func documentPath(path *pathSegment) string {
	if path == nil {
		return "$"
	}

	var result strings.Builder

	result.WriteString(documentPath(path.parent))
	result.WriteByte('.')

	if path.isItem {
		result.WriteString(strconv.Itoa(path.index))
	} else {
		result.WriteString(path.field)
	}

	return result.String()
}
