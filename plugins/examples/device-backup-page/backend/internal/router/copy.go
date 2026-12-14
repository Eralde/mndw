package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
)

// Codes of the router's answers to `copy`. The message text is for the log.
const (
	codeCopied            = "8586236"
	codeNoSuchFile        = "3867624"
	codeUnknownFilesystem = "3867684"
)

// What goes into the command is checked against these, so a request can never
// put free text into it.
var (
	uuidPattern     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,63}$`)
	folderPattern   = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$`)
	incomingPattern = regexp.MustCompile(`^mndw-incoming-[a-z0-9]{12}$`)
)

// IncomingPrefix starts the name of a copy while the router is writing it.
const IncomingPrefix = "mndw-incoming-"

// ErrBadCommand means an argument does not fit its pattern.
var ErrBadCommand = errors.New("router: copy argument refused")

// ValidUUID tells whether text can be a disk UUID in the command.
func ValidUUID(text string) bool {
	return uuidPattern.MatchString(text)
}

// ValidFolder tells whether text can be the backup folder: letters, digits,
// dot, dash and underscore, 64 at most, not starting with a dot.
func ValidFolder(text string) bool {
	return folderPattern.MatchString(text)
}

// ValidIncoming tells whether text is a temporary file name made by IncomingName.
func ValidIncoming(text string) bool {
	return incomingPattern.MatchString(text)
}

// IncomingName is the temporary name for run id (12 characters of a-z0-9).
func IncomingName(id string) string {
	return IncomingPrefix + id
}

type copyArguments struct {
	Source      string `json:"source"`
	Destination string `json:"destination"`
}

// CopyCommand builds the request that makes the router write its backup to
// `<uuid>:/<folder>/<incoming>` on the disk.
func CopyCommand(uuid, folder, incoming string) ([]byte, error) {
	if !ValidUUID(uuid) || !ValidFolder(folder) || !ValidIncoming(incoming) {
		return nil, ErrBadCommand
	}

	return json.Marshal(map[string]copyArguments{"copy": {
		Source:      "flash:/backup",
		Destination: uuid + ":/" + folder + "/" + incoming,
	}})
}

// CopyError is an error the router answered to `copy`.
type CopyError struct {
	Code    string
	Message string
}

func (e *CopyError) Error() string {
	return fmt.Sprintf("router: copy refused (%s): %s", e.Code, e.Message)
}

// NoSuchFile: the folder is missing; the firmware does not create it.
func (e *CopyError) NoSuchFile() bool {
	return e.Code == codeNoSuchFile
}

// UnknownFilesystem: the router knows no disk with that UUID.
func (e *CopyError) UnknownFilesystem() bool {
	return e.Code == codeUnknownFilesystem
}

// Copy makes the router write its backup to the disk and returns when the file
// is written. It takes about 15 seconds; the long connection's timeout decides
// how long the plugin waits. A refusal is a *CopyError.
func (r *Router) Copy(ctx context.Context, uuid, folder, incoming string) error {
	command, err := CopyCommand(uuid, folder, incoming)
	if err != nil {
		return err
	}

	response, err := r.long.Do(ctx, http.MethodPost, "rci/", command)
	if err != nil {
		return err
	}

	if response.Status != http.StatusOK {
		return fmt.Errorf("router: copy answered %d", response.Status)
	}

	return parseCopyAnswer(response.Body)
}

func parseCopyAnswer(body []byte) error {
	var answer struct {
		Copy struct {
			Status []struct {
				Status  string `json:"status"`
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"status"`
		} `json:"copy"`
	}

	if err := json.Unmarshal(body, &answer); err != nil {
		return fmt.Errorf("%w: copy: %v", errAnswer, err)
	}

	copied := false

	for _, status := range answer.Copy.Status {
		if status.Status == "error" {
			return &CopyError{Code: status.Code, Message: status.Message}
		}

		if status.Code == codeCopied {
			copied = true
		}
	}

	if !copied {
		return fmt.Errorf("%w: copy: no confirmation", errAnswer)
	}

	return nil
}
