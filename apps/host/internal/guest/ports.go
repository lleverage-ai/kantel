package guest

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Byte streams to the guest's own ports.

// port upgrades the request to a byte stream to a TCP port on the guest's loopback (SSH, VNC, DevTools, an app).
func (s *Server) port(w http.ResponseWriter, r *http.Request) {
	port, err := strconv.Atoi(r.PathValue("port"))
	if err != nil || port <= 0 || port > 65535 {
		fail(w, 400, errors.New("bad port"))
		return
	}
	if !strings.EqualFold(r.Header.Get("upgrade"), PortUpgrade) {
		fail(w, 400, errors.New("expected Upgrade: "+PortUpgrade))
		return
	}
	if port == PortSSH && s.Injected {
		// Kantel's SSH is the agent's own server, the same in every image, sshd or none.
		hijacker, ok := w.(http.Hijacker)
		if !ok {
			fail(w, 500, errors.New("cannot hijack"))
			return
		}
		conn, buffered, err := hijacker.Hijack()
		if err != nil {
			return
		}
		_, _ = conn.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + PortUpgrade + "\r\n\r\n"))
		s.sshServer().ServeConn(&bufferedConn{Conn: conn, r: buffered.Reader})
		return
	}
	// An on-demand port's service (the browser's stream) is started for its first connection (OnDemandFile).
	target, done, err := s.onDemand().dial(r.Context(), port, func() (net.Conn, error) {
		return net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 5*time.Second)
	})
	if err != nil {
		fail(w, 502, err)
		return
	}
	defer done()
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		target.Close()
		fail(w, 500, errors.New("cannot hijack"))
		return
	}
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		target.Close()
		return
	}
	_, _ = conn.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + PortUpgrade + "\r\n\r\n"))
	Pipe(conn, buffered, target)
}

// onDemand is the image's on-demand services (OnDemandFile), read once.
func (s *Server) onDemand() *onDemand {
	s.demandOnce.Do(func() { s.demand = loadOnDemand() })
	return s.demand
}

// bufferedConn reads what the HTTP server had already buffered before the rest of the connection.
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func (s *Server) sshServer() *SSHServer {
	s.sshOnce.Do(func() { s.ssh = &SSHServer{Server: s, HostKey: HostKeyPath} })
	return s.ssh
}

// Pipe copies both ways until either side ends, then closes both.
func Pipe(a net.Conn, aReader *bufio.ReadWriter, b net.Conn) {
	var once sync.Once
	closeBoth := func() {
		once.Do(func() {
			a.Close()
			b.Close()
		})
	}
	go func() {
		var src io.Reader = a
		if aReader != nil {
			src = aReader
		}
		_, _ = io.Copy(b, src)
		closeBoth()
	}()
	_, _ = io.Copy(a, b)
	closeBoth()
}
