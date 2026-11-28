// Package transport serves the single local binary WebSocket that carries
// all terminal I/O between the Go backend and the frontend.
package transport

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"wterm/internal/applog"
	"wterm/internal/proto"
	"wterm/internal/session"
)

// Hub implements session.Sink and dispatches client frames to sessions.
type Hub struct {
	Token string
	URL   string

	mgr *session.Manager

	mu      sync.Mutex
	clients map[string]*client // client id -> connection
}

type client struct {
	ws   *websocket.Conn
	out  chan []byte
	done chan struct{}
	once sync.Once
}

func (c *client) close() {
	c.once.Do(func() {
		close(c.done)
		c.ws.Close()
	})
}

// NewHub creates a hub; call Start before use and SetManager afterwards.
func NewHub() *Hub {
	b := make([]byte, 16)
	rand.Read(b)
	return &Hub{Token: hex.EncodeToString(b), clients: map[string]*client{}}
}

// SetManager wires the session manager (it needs the hub as its sink).
func (h *Hub) SetManager(m *session.Manager) { h.mgr = m }

// Start listens on a random loopback port.
func (h *Hub) Start() error {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	h.URL = fmt.Sprintf("ws://%s/pty", ln.Addr().String())
	mux := http.NewServeMux()
	mux.HandleFunc("/pty", h.serve)
	go http.Serve(ln, mux)
	return nil
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  64 << 10,
	WriteBufferSize: 64 << 10,
	// Access is guarded by the random token; origins differ between the
	// packaged app (wails.localhost) and dev mode (localhost:34115).
	CheckOrigin: func(*http.Request) bool { return true },
}

func (h *Hub) serve(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.URL.Query().Get("token")), []byte(h.Token)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	// Every frontend instance (window, or a browser tab in dev mode) has its
	// own client id and owns its own sessions.
	id := r.URL.Query().Get("client")
	if id == "" || len(id) > 64 {
		http.Error(w, "missing client id", http.StatusBadRequest)
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	c := &client{ws: ws, out: make(chan []byte, 4096), done: make(chan struct{})}
	h.mu.Lock()
	old := h.clients[id]
	h.clients[id] = c
	h.mu.Unlock()
	if old != nil {
		old.close()
	}
	if h.mgr != nil {
		h.mgr.ResetFlow(id)
	}
	applog.Info("client %s connected", id)
	go h.writeLoop(c)
	h.readLoop(id, c)
	applog.Info("client %s disconnected", id)
	h.mu.Lock()
	if h.clients[id] == c {
		delete(h.clients, id)
	}
	h.mu.Unlock()
	c.close()
	if h.mgr != nil {
		h.mgr.ResetFlow(id)
		// A closed window or reloaded page never comes back with the same id;
		// reap its shells unless it reconnects shortly (transient drop).
		go func() {
			time.Sleep(reapAfter)
			h.mu.Lock()
			_, back := h.clients[id]
			h.mu.Unlock()
			if !back {
				h.mgr.CloseAll(id)
			}
		}()
	}
}

const reapAfter = 5 * time.Second

func (h *Hub) writeLoop(c *client) {
	for {
		select {
		case f := <-c.out:
			if err := c.ws.WriteMessage(websocket.BinaryMessage, f); err != nil {
				c.close()
				return
			}
		case <-c.done:
			return
		}
	}
}

func (h *Hub) readLoop(id string, c *client) {
	for {
		typ, msg, err := c.ws.ReadMessage()
		if err != nil {
			return
		}
		if typ != websocket.BinaryMessage {
			continue
		}
		sid, ft, p, err := proto.Decode(msg)
		if err != nil || h.mgr == nil {
			continue
		}
		s := h.mgr.Get(sid)
		if s == nil || s.Owner() != id {
			continue // not this client's session
		}
		switch ft {
		case proto.CInput:
			s.Write(p)
		case proto.CResize:
			if len(p) >= 4 {
				s.Resize(int(binary.LittleEndian.Uint16(p)), int(binary.LittleEndian.Uint16(p[2:])))
			}
		case proto.CAck:
			if len(p) >= 4 {
				s.Ack(int64(binary.LittleEndian.Uint32(p)))
			}
		case proto.CVisibility:
			if len(p) >= 1 {
				s.SetVisible(p[0] == 1)
			}
		case proto.CShiftEnter:
			go s.ShiftEnter() // process snapshot takes a few ms; keep reading
		case proto.CAttach:
			s.Attach()
		case proto.CCmdLine:
			s.CommandLine(string(p))
		default:
			applog.Warn("unknown frame type %d from client %s", ft, id)
		}
	}
}

// Send queues a frame for the owning client. It blocks while the outgoing
// queue is full (natural backpressure) and returns false when that client is
// not connected.
func (h *Hub) Send(owner string, f []byte) bool {
	h.mu.Lock()
	c := h.clients[owner]
	h.mu.Unlock()
	if c == nil {
		return false
	}
	select {
	case c.out <- f:
		return true
	case <-c.done:
		return false
	}
}
