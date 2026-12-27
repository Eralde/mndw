package pluginrepo

import "github.com/eralde/mndw/daemon/contracts-go/repository"

type (
	Index       = repository.Index
	Repository  = repository.Repository
	Plugin      = repository.Plugin
	Author      = repository.Author
	Version     = repository.Version
	VersionText = repository.VersionText
	Archive     = repository.Archive
	Yanked      = repository.Yanked
)

var (
	ParseIndex       = repository.ParseIndex
	InvalidIndexPath = repository.InvalidIndexPath
)
