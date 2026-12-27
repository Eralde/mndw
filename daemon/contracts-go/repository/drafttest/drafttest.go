// Package drafttest holds the fixture corpus of the repository draft contract, for the tests of whoever builds or reads
// a draft: the authors' service, and this module's own tests. Import it from tests only, so that no program carries
// the files.
//
// The corpus is copied from contracts/repository/fixtures/draft in the mndw repository; do not edit it here.
package drafttest

import (
	"embed"
	"io/fs"
)

//go:embed corpus
var corpus embed.FS

// Corpus returns the corpus folder. It holds:
//
//   - base.json, the published index that every file in valid/ is a draft for (basedOnSerial 41);
//   - valid/*.json, drafts that ParseDraft accepts;
//   - invalid/*.json, drafts that ParseDraft refuses, each with one defect, and unsupported/*.json, drafts of a
//     format this package does not read;
//   - expected.json, whose "invalid" object gives for each invalid file the path that InvalidDraftPath reports ("" for
//     the document as a whole), and whose "unsupported" object gives the formatVersion number of each unsupported file.
func Corpus() fs.FS {
	sub, err := fs.Sub(corpus, "corpus")

	if err != nil {
		panic(err)
	}

	return sub
}
