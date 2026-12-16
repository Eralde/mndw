package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

// Router reads the router's answers and sends its backup command. Short reads
// and the long `copy` go over separate connections.
type Router struct {
	short Requester
	long  Requester
}

// New returns a Router. long carries only `copy`.
func New(short, long Requester) *Router {
	return &Router{short: short, long: long}
}

// BackupStatus is the part of `show system backup status` the plugin uses.
type BackupStatus struct {
	// PasswordSet is false only when the answer says so: the firmware makes the
	// backup once a backup password is set. An answer without the field does not
	// stop a run, the router's own reply to `copy` will say what is wrong.
	PasswordSet bool
}

// Identity is what the backup's file name says about the router. A field the
// router did not give is empty.
type Identity struct {
	HWID    string
	Sandbox string
	Release string
	Mode    string
}

// Clock is the zone part of `show clock date`.
type Clock struct {
	Locality string
	Rule     string
}

// keyCommandProbe asks the router whether it has `system backup password set`,
// the command that makes a full backup possible.
const keyCommandProbe = `{"probe":"system backup password set"}`

// BackupStatus asks first whether the firmware has the command that sets the
// backup password, then reads `show system backup status`. A firmware without
// the command gives ErrUnsupported and its status is not read. A probe that
// fails or answers something else decides nothing: the status read does, as it
// did before the probe.
func (r *Router) BackupStatus(ctx context.Context) (BackupStatus, error) {
	if found, known := r.hasKeyCommand(ctx); known && !found {
		return BackupStatus{}, fmt.Errorf("%w: system backup password set", ErrUnsupported)
	}

	body, err := r.get(ctx, "show/system/backup/status")
	if err != nil {
		return BackupStatus{}, err
	}

	var answer struct {
		PasswordSet *bool `json:"password-set"`
	}

	if err := json.Unmarshal(body, &answer); err != nil {
		return BackupStatus{}, fmt.Errorf("router: backup status: %w", err)
	}

	return BackupStatus{PasswordSet: answer.PasswordSet == nil || *answer.PasswordSet}, nil
}

// Identity reads `show version` and `show system mode`. A read that fails
// leaves its fields empty and the file name says `unknown`; only a canceled
// context is reported.
func (r *Router) Identity(ctx context.Context) (Identity, error) {
	var identity Identity

	if body, err := r.get(ctx, "show/version"); err == nil {
		var version struct {
			HWID    string `json:"hw_id"`
			Sandbox string `json:"sandbox"`
			Release string `json:"release"`
		}

		if json.Unmarshal(body, &version) == nil {
			identity.HWID, identity.Sandbox, identity.Release = version.HWID, version.Sandbox, version.Release
		}
	}

	if body, err := r.get(ctx, "show/system/mode"); err == nil {
		var mode struct {
			Active string `json:"active"`
		}

		if json.Unmarshal(body, &mode) == nil {
			identity.Mode = mode.Active
		}
	}

	return identity, ctx.Err()
}

// Clock reads the zone from `show clock date` (`tz[0]`).
func (r *Router) Clock(ctx context.Context) (Clock, error) {
	body, err := r.get(ctx, "show/clock/date")
	if err != nil {
		return Clock{}, err
	}

	var answer struct {
		TZ []struct {
			Locality string `json:"locality"`
			Rule     string `json:"rule"`
		} `json:"tz"`
	}

	if err := json.Unmarshal(body, &answer); err != nil {
		return Clock{}, fmt.Errorf("router: clock: %w", err)
	}

	if len(answer.TZ) == 0 {
		return Clock{}, nil
	}

	return Clock{Locality: answer.TZ[0].Locality, Rule: answer.TZ[0].Rule}, nil
}

// hasKeyCommand reports the probe's answer; known is false when there is none.
func (r *Router) hasKeyCommand(ctx context.Context) (found, known bool) {
	response, err := r.short.Do(ctx, http.MethodPost, "rci/", []byte(keyCommandProbe))
	if err != nil || response.Status != http.StatusOK {
		return false, false
	}

	var answer struct {
		Probe struct {
			Found *bool `json:"found"`
		} `json:"probe"`
	}

	if json.Unmarshal(response.Body, &answer) != nil || answer.Probe.Found == nil {
		return false, false
	}

	return *answer.Probe.Found, true
}

func (r *Router) get(ctx context.Context, path string) ([]byte, error) {
	response, err := r.short.Do(ctx, http.MethodGet, "rci/"+path, nil)
	if err != nil {
		return nil, err
	}

	switch {
	case response.Status == http.StatusNotFound:
		return nil, fmt.Errorf("%w: %s", ErrUnsupported, path)
	case response.Status != http.StatusOK:
		return nil, fmt.Errorf("router: %s answered %d", path, response.Status)
	}

	return response.Body, nil
}

var errAnswer = errors.New("router: unexpected answer")
