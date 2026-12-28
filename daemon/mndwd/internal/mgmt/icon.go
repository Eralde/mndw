package mgmt

import (
	"archive/zip"
	"fmt"
	"io"

	"mndwd/internal/manifest"
	"mndwd/internal/svgcheck"
)

// validateIconArchive refuses an archive whose declared icon is missing or fails the SVG check, so a stored icon is
// always a valid one. Only svgcheck.MaxBytes+1 bytes are read, whatever size the entry claims.
func validateIconArchive(zr *zip.Reader, m *manifest.Manifest) error {
	if m == nil || m.Icon == "" {
		return nil
	}

	file := archiveFile(zr, m.Icon)

	if file == nil {
		return fmt.Errorf("icon is missing at %q", m.Icon)
	}

	rc, err := file.Open()
	if err != nil {
		return fmt.Errorf("icon at %q is invalid: %w", m.Icon, err)
	}

	defer func() {
		_ = rc.Close()
	}()

	contents, err := io.ReadAll(io.LimitReader(rc, svgcheck.MaxBytes+1))
	if err != nil {
		return fmt.Errorf("icon at %q is invalid: %w", m.Icon, err)
	}

	if result := svgcheck.Check(contents); !result.Accepted {
		return fmt.Errorf("icon at %q is invalid: %s", m.Icon, result.Reason)
	}

	return nil
}
