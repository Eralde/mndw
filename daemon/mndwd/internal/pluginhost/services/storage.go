package services

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"syscall"
)

const (
	// MaxDocumentBytes is the size of the largest document: storage holds whole documents, not streams.
	MaxDocumentBytes = 1 << 20

	maxNameBytes = 128
	tempPrefix   = ".put-"
	tempSuffix   = ".tmp"
)

// A name is one path segment of the exec: grammar's kind, so a document is never a path: no slash, no `..`,
// and no leading dot, which keeps the host's temporary files out of every name.
var storageNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]*$`)

// Storage reads and writes whole documents in one plugin's data directory.
type Storage struct {
	dir string
}

// NewStorage returns the storage of dataDir, which must be an absolute path. The directory is created on the
// first write.
func NewStorage(dataDir string) (*Storage, error) {
	if !filepath.IsAbs(dataDir) {
		return nil, fmt.Errorf("storage data directory %q is not absolute", dataDir)
	}

	return &Storage{dir: filepath.Clean(dataDir)}, nil
}

// Get returns the document called name; not_found when there is none.
func (s *Storage) Get(name string) ([]byte, error) {
	path, err := s.path(name)
	if err != nil {
		return nil, err
	}

	file, err := openDocument(path, name)
	if err != nil {
		return nil, err
	}

	defer func() {
		_ = file.Close()
	}()

	data, err := io.ReadAll(io.LimitReader(file, MaxDocumentBytes+1))
	if err != nil {
		return nil, wrapError(CodeInternal, fmt.Sprintf("read %q", name), err)
	}

	if len(data) > MaxDocumentBytes {
		return nil, newError(CodeLimit, fmt.Sprintf("document %q is larger than %d bytes", name, MaxDocumentBytes))
	}

	return data, nil
}

// Put replaces the document called name with data. It is atomic: a reader and a crash see the old document or
// the new one, never a part. The way: a temporary file in the same directory, its sync, a rename, then a sync
// of the directory.
func (s *Storage) Put(name string, data []byte) error {
	path, err := s.path(name)
	if err != nil {
		return err
	}

	if len(data) > MaxDocumentBytes {
		return newError(CodeLimit, fmt.Sprintf("document %q is larger than %d bytes", name, MaxDocumentBytes))
	}

	if mkdirErr := os.MkdirAll(s.dir, 0o700); mkdirErr != nil {
		return mapFileError(mkdirErr, name)
	}

	temp, err := os.CreateTemp(s.dir, tempPrefix+"*"+tempSuffix)
	if err != nil {
		return mapFileError(err, name)
	}

	committed := false

	defer func() {
		if !committed {
			_ = temp.Close()
			_ = os.Remove(temp.Name())
		}
	}()

	if _, err := temp.Write(data); err != nil {
		return mapFileError(err, name)
	}

	if err := temp.Sync(); err != nil {
		return mapFileError(err, name)
	}

	if err := temp.Close(); err != nil {
		return mapFileError(err, name)
	}

	if err := os.Rename(temp.Name(), path); err != nil {
		return mapFileError(err, name)
	}

	committed = true

	if err := syncDirectory(s.dir); err != nil {
		return mapFileError(err, name)
	}

	return nil
}

// Remove deletes the document called name. A document that is not there is already removed: no error.
func (s *Storage) Remove(name string) error {
	path, err := s.path(name)
	if err != nil {
		return err
	}

	if err := os.Remove(path); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}

		return mapFileError(err, name)
	}

	if err := syncDirectory(s.dir); err != nil {
		return mapFileError(err, name)
	}

	return nil
}

// List returns the names of the documents, sorted.
func (s *Storage) List() ([]string, error) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return []string{}, nil
		}

		return nil, mapFileError(err, "")
	}

	names := make([]string, 0, len(entries))

	for _, entry := range entries {
		if entry.Type().IsRegular() && validName(entry.Name()) {
			names = append(names, entry.Name())
		}
	}

	slices.Sort(names)

	return names, nil
}

func (s *Storage) path(name string) (string, error) {
	if !validName(name) {
		return "", newError(CodeBadRequest, fmt.Sprintf("storage name %q is not a plain file name", name))
	}

	return filepath.Join(s.dir, name), nil
}

// validName is the one rule for names, so List never shows a name that Get refuses.
func validName(name string) bool {
	return len(name) <= maxNameBytes && storageNameRe.MatchString(name)
}

func mapFileError(err error, name string) error {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		// No cause in the text: the operating system's error names the data directory, so with it the message
		// would differ from machine to machine. The code is what a guest branches on.
		return newError(CodeNotFound, fmt.Sprintf("no document %q", name))
	case errors.Is(err, fs.ErrPermission):
		return wrapError(CodePermission, "data directory is not accessible", err)
	case errors.Is(err, syscall.ENOSPC):
		return wrapError(CodeLimit, "no space left on the device", err)
	default:
		return wrapError(CodeInternal, "storage failed", err)
	}
}
