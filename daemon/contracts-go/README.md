# contracts-go

The Go code that mndw shares with its own web service for plugin authors, which lives in a separate repository: the
manifest validator and capability vocabulary, the wire types and close codes used by mndwd, and the fixture corpus
shared with the TypeScript SDK. Its `repository` package holds the plugin repository checks: the index parser and
types, compatibility levels, signature verification, archive checks, the live site address and public keys, and the
generated list of built-in plugin names. It is not meant as a general library.

Its `repository/drafttest` package embeds the draft corpus (`ParseDraft`) for tests; import it from tests only.

## Import path

```go
import (
	"github.com/eralde/mndw/daemon/contracts-go/manifest"
)
```

The path is all lower case. The go command fetches the module from the mndw repository on GitHub; nothing is published
separately. Pin a commit: `go get github.com/eralde/mndw/daemon/contracts-go@<commit>`. From mndw 0.9 on, each release
also has a tag `daemon/contracts-go/v<version>`.

## Promise to importers

Little, on purpose:

- The module path never changes again.
- Its verdicts are exactly mndwd's, because mndwd runs the same code.
- Versions stay v0: any exported name may change between mndw commits. A change that breaks an importer is made in
  mndw first and taken by the importer in its next module bump.
- Its `go` line follows mndwd's.
- Module tags never move.

## For importers

The changes that break importers, newest first.

_None yet._
