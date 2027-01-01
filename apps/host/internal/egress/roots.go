package egress

import (
	"crypto/sha256"
	"crypto/x509"
	"sync"
)

// maxCertPools bounds how many upstream CA pools are kept in memory.
const maxCertPools = 64

var (
	systemRootsOnce sync.Once
	systemRootsPool *x509.CertPool
)

// loadSystemRoots reads the host's system certificate pool once for the process.
func loadSystemRoots() *x509.CertPool {
	systemRootsOnce.Do(func() {
		if pool, err := x509.SystemCertPool(); err == nil {
			systemRootsPool = pool
		}
	})
	return systemRootsPool
}

type certPoolEntry struct {
	key  [32]byte
	pool *x509.CertPool
}

// certPools caches read-only root pools that combine the system roots with an upstream proxy's CA certificate, keyed by
// the PEM's SHA-256 and bounded to maxCertPools least-recently-used entries.
type certPools struct {
	mu         sync.Mutex
	systemOnce sync.Once
	system     *x509.CertPool
	// loadSystem stands in for loadSystemRoots in tests.
	loadSystem func() *x509.CertPool
	// limit stands in for maxCertPools in tests.
	limit   int
	entries []certPoolEntry
}

func (c *certPools) base() *x509.CertPool {
	c.systemOnce.Do(func() {
		load := c.loadSystem
		if load == nil {
			load = loadSystemRoots
		}
		c.system = load()
	})
	return c.system
}

func (c *certPools) with(pem string) *x509.CertPool {
	key := sha256String(pem)
	c.mu.Lock()
	if pool := c.take(key); pool != nil {
		c.mu.Unlock()
		return pool
	}
	c.mu.Unlock()

	var pool *x509.CertPool
	if base := c.base(); base != nil {
		pool = base.Clone()
	} else {
		pool = x509.NewCertPool()
	}
	pool.AppendCertsFromPEM([]byte(pem))

	c.mu.Lock()
	defer c.mu.Unlock()
	if existing := c.take(key); existing != nil {
		return existing
	}
	limit := c.limit
	if limit <= 0 {
		limit = maxCertPools
	}
	if len(c.entries) >= limit {
		copy(c.entries, c.entries[1:])
		c.entries[len(c.entries)-1] = certPoolEntry{key: key, pool: pool}
	} else {
		c.entries = append(c.entries, certPoolEntry{key: key, pool: pool})
	}
	return pool
}

// take finds key in entries and moves it to the most-recently-used end. The caller holds mu.
func (c *certPools) take(key [32]byte) *x509.CertPool {
	for i := len(c.entries) - 1; i >= 0; i-- {
		if c.entries[i].key != key {
			continue
		}
		entry := c.entries[i]
		if i != len(c.entries)-1 {
			copy(c.entries[i:], c.entries[i+1:])
			c.entries[len(c.entries)-1] = entry
		}
		return entry.pool
	}
	return nil
}

// sha256String hashes s without copying it onto the heap.
func sha256String(s string) [32]byte {
	var buf [256]byte
	h := sha256.New()
	for len(s) > 0 {
		n := copy(buf[:], s)
		_, _ = h.Write(buf[:n])
		s = s[n:]
	}
	var sum [32]byte
	h.Sum(sum[:0])
	return sum
}
