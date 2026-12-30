package events

import "golang.org/x/sys/windows"

func statAvailable(path string) (uint64, uint64, error) {
	directory, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, 0, err
	}

	var available, total uint64

	if err := windows.GetDiskFreeSpaceEx(directory, &available, &total, nil); err != nil {
		return 0, 0, err
	}

	return available, total, nil
}
