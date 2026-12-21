package frontend

import (
	"compress/gzip"
	"container/list"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"sync"
)

const maxETagCacheEntries = 2048

type etagCache struct {
	mu      sync.Mutex
	entries map[string]*etagCacheEntry
	order   *list.List
}

type etagCacheEntry struct {
	key          string
	info         os.FileInfo
	identity     fileIdentity
	identitySet  bool
	etag         string
	err          error
	ready        chan struct{}
	orderElement *list.Element
}

func newETagCache() *etagCache {
	return &etagCache{
		entries: make(map[string]*etagCacheEntry),
		order:   list.New(),
	}
}

func (c *etagCache) forFile(path string, file *os.File, info os.FileInfo, suffix string, decodeGzip bool) (string, error) {
	key := path + "\x00" + suffix
	identity, identitySet := fileIdentityOf(info)

	c.mu.Lock()

	if cached, ok := c.entries[key]; ok {
		if sameFileVersion(cached, info, identity, identitySet) {
			if cached.ready != nil {
				ready := cached.ready

				c.mu.Unlock()
				<-ready

				return cached.etag, cached.err
			}

			c.order.MoveToFront(cached.orderElement)

			etag, err := cached.etag, cached.err

			c.mu.Unlock()

			return etag, err
		}

		c.remove(key, cached)
	}

	entry := &etagCacheEntry{
		key:         key,
		info:        info,
		identity:    identity,
		identitySet: identitySet,
		ready:       make(chan struct{}),
	}
	entry.orderElement = c.order.PushFront(entry)
	c.entries[key] = entry

	c.evict()
	c.mu.Unlock()

	var etag string
	var err error
	var recovered any

	func() {
		defer func() {
			if panicValue := recover(); panicValue != nil {
				recovered = panicValue
				err = fmt.Errorf("hash asset panicked: %v", panicValue)
			}

			c.mu.Lock()

			entry.etag = etag
			entry.err = err

			close(entry.ready)

			entry.ready = nil

			if c.entries[key] == entry {
				if err != nil {
					c.remove(key, entry)
				} else {
					c.evict()
				}
			}

			c.mu.Unlock()
		}()

		etag, err = hashFile(file, suffix, decodeGzip)
	}()

	if recovered != nil {
		panic(recovered)
	}

	return etag, err
}

func sameFileVersion(cached *etagCacheEntry, info os.FileInfo, identity fileIdentity, identitySet bool) bool {
	if cached.info.Size() != info.Size() || !cached.info.ModTime().Equal(info.ModTime()) || !os.SameFile(cached.info, info) {
		return false
	}

	return !cached.identitySet || !identitySet || cached.identity == identity
}

func (c *etagCache) evict() {
	for len(c.entries) > maxETagCacheEntries {
		var victim *list.Element

		for element := c.order.Back(); element != nil; element = element.Prev() {
			entry := element.Value.(*etagCacheEntry)

			if entry.ready == nil {
				victim = element

				break
			}
		}

		if victim == nil {
			return
		}

		entry := victim.Value.(*etagCacheEntry)

		delete(c.entries, entry.key)
		c.order.Remove(victim)
	}
}

func (c *etagCache) remove(key string, entry *etagCacheEntry) {
	delete(c.entries, key)
	c.order.Remove(entry.orderElement)
}

func hashFile(file *os.File, suffix string, decodeGzip bool) (string, error) {
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", fmt.Errorf("seek asset before hashing: %w", err)
	}

	hasher := sha256.New()
	var source io.Reader = file
	var compressed *gzip.Reader

	if decodeGzip {
		var err error
		compressed, err = gzip.NewReader(file)
		if err != nil {
			_, _ = file.Seek(0, io.SeekStart)

			return "", fmt.Errorf("open compressed asset for hashing: %w", err)
		}

		source = compressed
	}

	_, hashErr := io.Copy(hasher, source)

	if compressed != nil {
		if closeErr := compressed.Close(); hashErr == nil {
			hashErr = closeErr
		}
	}

	_, seekErr := file.Seek(0, io.SeekStart)

	if hashErr != nil {
		return "", fmt.Errorf("hash asset: %w", hashErr)
	}

	if seekErr != nil {
		return "", fmt.Errorf("seek asset after hashing: %w", seekErr)
	}

	return fmt.Sprintf("\"%x%s\"", hasher.Sum(nil), suffix), nil
}
