package pluginrepo

import (
	"errors"

	"github.com/eralde/mndw/daemon/contracts-go/repository"
)

var (
	CheckArchive       = repository.CheckArchive
	ErrArchiveMismatch = repository.ErrArchiveMismatch
	ErrDownloadFailed  = errors.New("repository archive download failed")
)
