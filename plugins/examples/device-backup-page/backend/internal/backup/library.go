package backup

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"sort"
	"sync"

	"device-backup-page/internal/folder"
	"device-backup-page/internal/naming"
	"device-backup-page/internal/router"
	"device-backup-page/internal/store"
)

// ErrNoCopy means the index has no copy of that name for the destination.
var ErrNoCopy = errors.New("backup: no such copy")

// Dest is where the copies of the current settings live.
type Dest struct {
	UUID      string
	Subfolder string
	// Mount is where the disk is mounted; empty when the disk is away. Dev is the
	// device number of its file system, `major:minor`.
	Mount, Dev string
}

func (d Dest) present() bool {
	return d.Mount != ""
}

// Library is the index of copies and what is done with it: listing, retention,
// delete and opening a copy for download. It deletes only files the index lists,
// and the index lists only names in the firmware's format that are regular files
// in the folder; the folder is opened without following symlinks (see package
// folder), so nothing outside it is ever read, listed or deleted.
type Library struct {
	store  *store.Store
	router Router
	log    *slog.Logger

	mu sync.Mutex
}

// NewLibrary returns a Library over the store.
func NewLibrary(storage *store.Store, rt Router, log *slog.Logger) *Library {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}

	return &Library{store: storage, router: rt, log: log}
}

// open opens the destination's folder. A folder that does not exist yet is nil
// with no error: there are no copies. A folder that is a symlink is an error.
func (l *Library) open(dest Dest) (*folder.Folder, error) {
	if !dest.present() {
		return nil, nil
	}

	opened, err := folder.Open(dest.Mount, dest.Dev, dest.Subfolder, false)

	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}

	return opened, err
}

// Copies lists the copies of the destination, newest first. An index that is
// lost is rebuilt from the folder; an entry whose file is gone, is not a regular
// file or has a name that is not the firmware's is dropped from the index (the
// file itself is never touched).
func (l *Library) Copies(ctx context.Context, dest Dest) ([]store.Copy, error) {
	l.mu.Lock()

	defer l.mu.Unlock()

	f, err := l.open(dest)
	if err != nil {
		return nil, err
	}

	if f != nil {
		defer f.Close()
	}

	all, err := l.load(ctx, dest, f)
	if err != nil {
		return nil, err
	}

	return sorted(forDest(all, dest)), nil
}

// Add records a finished copy.
func (l *Library) Add(ctx context.Context, dest Dest, entry store.Copy) error {
	l.mu.Lock()

	defer l.mu.Unlock()

	f, err := l.open(dest)
	if err != nil {
		return err
	}

	if f != nil {
		defer f.Close()
	}

	all, err := l.load(ctx, dest, f)
	if err != nil {
		return err
	}

	// A rebuilt index already lists a file that was renamed a moment ago.
	return l.store.SaveIndex(append(without(all, dest, map[string]bool{entry.Name: true}), entry))
}

// Retain deletes the files of the destination beyond the newest keep copies the
// router confirmed, and the unconfirmed ones that a newer confirmed copy has
// replaced. An unconfirmed copy newer than every confirmed one stays: it may be
// the only backup there is. A file that cannot be deleted stays in the index and
// is tried again next time.
func (l *Library) Retain(ctx context.Context, dest Dest, keep int) error {
	l.mu.Lock()

	defer l.mu.Unlock()

	f, err := l.open(dest)
	if err != nil || f == nil {
		return err
	}

	defer f.Close()

	all, err := l.load(ctx, dest, f)
	if err != nil {
		return err
	}

	drop := map[string]bool{}
	confirmed := 0

	for _, entry := range sorted(forDest(all, dest)) {
		switch {
		case entry.Unconfirmed && confirmed == 0:
			continue
		case !entry.Unconfirmed && confirmed < keep:
			confirmed++

			continue
		}

		if err := f.Remove(entry.Name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			l.log.Warn("retention could not delete a copy", "name", entry.Name, "error", err)

			continue
		}

		drop[entry.Name] = true
	}

	if len(drop) == 0 {
		return nil
	}

	return l.store.SaveIndex(without(all, dest, drop))
}

// Delete removes one copy the index lists.
func (l *Library) Delete(ctx context.Context, dest Dest, name string) error {
	l.mu.Lock()

	defer l.mu.Unlock()

	f, err := l.open(dest)
	if err != nil {
		return err
	}

	if f != nil {
		defer f.Close()
	}

	all, err := l.load(ctx, dest, f)
	if err != nil {
		return err
	}

	if f == nil || !has(forDest(all, dest), name) {
		return ErrNoCopy
	}

	if err := f.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}

	return l.store.SaveIndex(without(all, dest, map[string]bool{name: true}))
}

// Open opens a copy the index lists for reading; the caller closes the file.
// The file is checked to be a regular file, and the one that was checked.
func (l *Library) Open(ctx context.Context, dest Dest, name string) (*os.File, store.Copy, error) {
	l.mu.Lock()

	defer l.mu.Unlock()

	f, err := l.open(dest)
	if err != nil {
		return nil, store.Copy{}, err
	}

	if f == nil {
		return nil, store.Copy{}, ErrNoCopy
	}

	defer f.Close()

	all, err := l.load(ctx, dest, f)
	if err != nil {
		return nil, store.Copy{}, err
	}

	for _, entry := range forDest(all, dest) {
		if entry.Name != name {
			continue
		}

		file, _, err := f.Open(name)
		if err != nil {
			return nil, store.Copy{}, err
		}

		return file, entry, nil
	}

	return nil, store.Copy{}, ErrNoCopy
}

// load returns the whole index, rebuilt first when the file was lost, without
// the entries of the destination that were seen not to hold: the name is not one
// the plugin makes, or the folder was opened and the file is not in it as a
// regular file. The unconfirmed mark is taken from the name. f is nil when the
// folder is absent now, which says nothing about its files: the disk may be
// halfway out, or back in a moment, so the index is left as it is and not
// rebuilt. A destination whose disk is away is the same.
func (l *Library) load(ctx context.Context, dest Dest, f *folder.Folder) ([]store.Copy, error) {
	all, found := l.store.Index()

	if !dest.present() || f == nil {
		return all, nil
	}

	if !found {
		identity, err := l.router.Identity(ctx)
		if err != nil {
			return nil, err
		}

		all = rebuild(f, dest, identity)

		if err := l.store.SaveIndex(all); err != nil {
			return nil, err
		}

		return all, nil
	}

	kept := make([]store.Copy, 0, len(all))

	for _, entry := range all {
		if sameDest(entry, dest) {
			parsed, ok := naming.Parse(entry.Name)

			if !ok || missing(f, entry.Name) {
				continue
			}

			entry.Unconfirmed = parsed.Unconfirmed
		}

		kept = append(kept, entry)
	}

	if len(kept) != len(all) {
		if err := l.store.SaveIndex(kept); err != nil {
			return nil, err
		}
	}

	return kept, nil
}

// missing tells that the file is not there as a regular file. Any other error
// (a disk that hiccups) says nothing, and the entry stays.
func missing(f *folder.Folder, name string) bool {
	_, err := f.Regular(name)

	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, folder.ErrUnsafe) || errors.Is(err, folder.ErrName)
}

// rebuild lists the folder's regular files in the firmware's name format that
// are this router's own: files of other models on a shared disk are never
// indexed, so never deleted.
func rebuild(f *folder.Folder, dest Dest, identity router.Identity) []store.Copy {
	copies := []store.Copy{}

	if f == nil {
		return copies
	}

	entries, err := f.List()
	if err != nil {
		return copies
	}

	for _, entry := range entries {
		parsed, ok := naming.Parse(entry.Name)

		if !ok || parsed.Fields.HWID != naming.Clean(identity.HWID) {
			continue
		}

		copies = append(copies, store.Copy{
			Name: entry.Name, Size: entry.Size, Time: parsed.Time, Disk: dest.UUID, Folder: dest.Subfolder,
			Unconfirmed: parsed.Unconfirmed,
		})
	}

	return copies
}

func sameDest(entry store.Copy, dest Dest) bool {
	return entry.Disk == dest.UUID && entry.Folder == dest.Subfolder
}

func forDest(all []store.Copy, dest Dest) []store.Copy {
	mine := []store.Copy{}

	for _, entry := range all {
		if sameDest(entry, dest) {
			mine = append(mine, entry)
		}
	}

	return mine
}

func without(all []store.Copy, dest Dest, names map[string]bool) []store.Copy {
	kept := make([]store.Copy, 0, len(all))

	for _, entry := range all {
		if sameDest(entry, dest) && names[entry.Name] {
			continue
		}

		kept = append(kept, entry)
	}

	return kept
}

func has(copies []store.Copy, name string) bool {
	for _, entry := range copies {
		if entry.Name == name {
			return true
		}
	}

	return false
}

func sorted(copies []store.Copy) []store.Copy {
	sort.SliceStable(copies, func(left, right int) bool {
		if copies[left].Time.Equal(copies[right].Time) {
			return copies[left].Name > copies[right].Name
		}

		return copies[left].Time.After(copies[right].Time)
	})

	return copies
}
