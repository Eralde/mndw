// Package folder is the only way the plugin touches files on the disk. The disk
// is not trusted: it may hold symlinks, directories and files put there by
// anyone, so a Folder is opened without following a symlink, holds the
// directory open, and checks with lstat right before each remove, rename and
// open that the file is a plain regular file inside it. A symlink or a
// directory is refused, never followed and never deleted through.
package folder

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
)

var (
	// ErrUnsafe: a symlink or something that is not a regular file, or a folder
	// that is not a plain directory, where a plain one is needed.
	ErrUnsafe = errors.New("folder: not a plain file or directory")

	// ErrExists: the new name is taken; nothing was replaced.
	ErrExists = errors.New("folder: name exists")

	// ErrName: not one plain name (a path, a dot name or an empty name).
	ErrName = errors.New("folder: not a plain name")
)

// Folder is a directory on the disk held open. Close it.
type Folder struct {
	root *os.Root

	// mount, dev, name and held say which directory it is, so Verify can tell
	// whether the path still leads to it.
	mount, dev, name string
	held             fs.FileInfo

	// afterCheck runs between the lstat of a file and its use, and link makes a
	// hard link; tests replace them to race the check and to take the link away.
	afterCheck func()
	link       func(oldName, newName string) error
}

// Entry is a regular file in the folder.
type Entry struct {
	Name string
	Size int64
}

// DeviceOf returns the device number of the file system that holds path as
// `major:minor`, the way a mount list gives it; empty where the platform has no
// such number.
func DeviceOf(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}

	dev, _ := deviceOf(info)

	return dev, nil
}

// Open opens the folder `name` of the mount. The mount's directory must be on
// the file system with the device number dev (the one the disk was resolved to),
// and so must the folder. A missing folder is created (mode 0700) when create is
// set, else the error is fs.ErrNotExist. A folder that is a symlink, not a
// directory or on another file system gives ErrUnsafe.
func Open(mount, dev, name string, create bool) (*Folder, error) {
	if !plain(name) {
		return nil, ErrName
	}

	parent, err := os.OpenRoot(mount)
	if err != nil {
		return nil, err
	}

	defer parent.Close()

	if err := onDevice(parent, ".", dev); err != nil {
		return nil, err
	}

	info, err := parent.Lstat(name)

	if errors.Is(err, fs.ErrNotExist) && create {
		if err = parent.Mkdir(name, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, err
		}

		info, err = parent.Lstat(name)
	}

	if err != nil {
		return nil, err
	}

	if !info.IsDir() {
		return nil, ErrUnsafe
	}

	root, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}

	// The directory that was opened must be the one that was checked: a
	// symlink put in its place in between would lead somewhere else.
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		_ = root.Close()

		return nil, ErrUnsafe
	}

	if got, ok := deviceOf(opened); ok && got != dev {
		_ = root.Close()

		return nil, ErrUnsafe
	}

	return &Folder{root: root, mount: mount, dev: dev, name: name, held: info}, nil
}

// onDevice checks the directory is on the file system with the device number.
func onDevice(root *os.Root, name, dev string) error {
	info, err := root.Stat(name)
	if err != nil {
		return err
	}

	if got, ok := deviceOf(info); ok && got != dev {
		return ErrUnsafe
	}

	return nil
}

// Verify checks that the folder's path still leads to the directory that is
// held open, on the same file system. Something else written to the path in the
// meantime (a symlink, another directory) gives ErrUnsafe. It is for after an
// operation that names the folder by path, which no descriptor can protect.
func (f *Folder) Verify() error {
	parent, err := os.OpenRoot(f.mount)
	if err != nil {
		return err
	}

	defer parent.Close()

	if err := onDevice(parent, ".", f.dev); err != nil {
		return err
	}

	info, err := parent.Lstat(f.name)

	switch {
	case errors.Is(err, fs.ErrNotExist):
		return ErrUnsafe
	case err != nil:
		return err
	case !info.IsDir() || !os.SameFile(info, f.held):
		return ErrUnsafe
	}

	return nil
}

// Close releases the folder.
func (f *Folder) Close() {
	_ = f.root.Close()
}

// List returns the regular files of the folder. Symlinks, directories and
// devices are left out.
func (f *Folder) List() ([]Entry, error) {
	dir, err := f.root.Open(".")
	if err != nil {
		return nil, err
	}

	defer dir.Close()

	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil, err
	}

	var entries []Entry

	for _, name := range names {
		if info, err := f.Regular(name); err == nil {
			entries = append(entries, Entry{Name: name, Size: info.Size()})
		}
	}

	return entries, nil
}

// Regular returns the lstat of a regular file: fs.ErrNotExist when there is
// none, ErrUnsafe for a symlink or anything else.
func (f *Folder) Regular(name string) (fs.FileInfo, error) {
	if !plain(name) {
		return nil, ErrName
	}

	info, err := f.root.Lstat(name)
	if err != nil {
		return nil, err
	}

	if !info.Mode().IsRegular() {
		return nil, ErrUnsafe
	}

	return info, nil
}

// Open opens a regular file for reading. The file opened is checked to be the
// one that was looked at, so a symlink put in its place in between is refused.
func (f *Folder) Open(name string) (*os.File, fs.FileInfo, error) {
	checked, err := f.Regular(name)
	if err != nil {
		return nil, nil, err
	}

	f.between()

	file, err := f.root.Open(name)
	if err != nil {
		return nil, nil, err
	}

	opened, err := file.Stat()
	if err != nil || !os.SameFile(checked, opened) || !opened.Mode().IsRegular() {
		_ = file.Close()

		return nil, nil, ErrUnsafe
	}

	return file, opened, nil
}

// Remove deletes a regular file. A symlink or a directory is refused. Remove
// unlinks the name and never follows it, so a swap after the check can at worst
// remove a link or an empty directory inside the folder.
func (f *Folder) Remove(name string) error {
	if _, err := f.Regular(name); err != nil {
		return err
	}

	f.between()

	return f.root.Remove(name)
}

// Rename gives a regular file a new name that is not taken: ErrExists when it
// is, and nothing is replaced. The new name is made with a hard link, which
// fails if the name exists however late it appeared, and the old name is then
// removed. A file system without hard links (FAT) takes another way: the new
// name is claimed with an exclusive create, then the file is renamed onto the
// claim.
func (f *Folder) Rename(oldName, newName string) error {
	if _, err := f.Regular(oldName); err != nil {
		return err
	}

	if !plain(newName) {
		return ErrName
	}

	f.between()

	err := f.hardLink(oldName, newName)

	switch {
	case err == nil:
		if err := f.root.Remove(oldName); err != nil {
			return fmt.Errorf("folder: %s is linked as %s but the old name stayed: %w", oldName, newName, err)
		}

		return nil
	case errors.Is(err, fs.ErrExist):
		return ErrExists
	}

	claim, err := f.root.OpenFile(newName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)

	if errors.Is(err, fs.ErrExist) {
		return ErrExists
	}

	if err != nil {
		return err
	}

	_ = claim.Close()

	if err := f.root.Rename(oldName, newName); err != nil {
		_ = f.root.Remove(newName)

		return err
	}

	return nil
}

func (f *Folder) hardLink(oldName, newName string) error {
	if f.link != nil {
		return f.link(oldName, newName)
	}

	return f.root.Link(oldName, newName)
}

func (f *Folder) between() {
	if f.afterCheck != nil {
		f.afterCheck()
	}
}

func plain(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00")
}
