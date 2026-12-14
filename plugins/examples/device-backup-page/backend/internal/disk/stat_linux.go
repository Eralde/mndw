//go:build linux

package disk

import "syscall"

// StatFS asks the kernel about the file system that holds path.
func StatFS(path string) (Stat, error) {
	var stat syscall.Statfs_t

	if err := syscall.Statfs(path, &stat); err != nil {
		return Stat{}, err
	}

	// The field types differ between architectures (int32 on mipsle, int64 on
	// arm64); the type is a magic number, so it is read as unsigned 32 bits.
	return Stat{
		Type:       int64(uint32(stat.Type)),
		TotalBytes: uint64(stat.Blocks) * uint64(stat.Bsize),
		FreeBytes:  uint64(stat.Bavail) * uint64(stat.Bsize),
	}, nil
}
