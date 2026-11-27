// Package proto defines the binary frame format used on the local WebSocket
// between the Go backend and the xterm.js frontend.
//
//	frame = [sessionID uint32 LE][type uint8][payload...]
package proto

import (
	"encoding/binary"
	"errors"
)

// HeaderLen is the size of the frame header.
const HeaderLen = 5

// Server -> client frame types.
const (
	SData  byte = 1 // payload: raw VT output bytes
	SExit  byte = 2 // payload: exit code uint32 LE
	SEvent byte = 3 // payload: JSON shell-integration event
)

// Client -> server frame types.
const (
	CInput      byte = 1 // payload: raw bytes to write to the pty
	CResize     byte = 2 // payload: cols uint16 LE, rows uint16 LE
	CAck        byte = 3 // payload: processed byte count uint32 LE
	CVisibility byte = 4 // payload: 1 visible / 0 hidden
	CShiftEnter byte = 5 // no payload; backend picks the right encoding
	CAttach     byte = 6 // no payload; frontend is ready to receive output
	CCmdLine    byte = 7 // payload: UTF-8 command line typed at a cmd prompt
)

// Encode builds a frame in a freshly allocated slice.
func Encode(sid uint32, typ byte, payload []byte) []byte {
	b := make([]byte, HeaderLen+len(payload))
	binary.LittleEndian.PutUint32(b, sid)
	b[4] = typ
	copy(b[HeaderLen:], payload)
	return b
}

// Decode splits a frame. The payload aliases b.
func Decode(b []byte) (sid uint32, typ byte, payload []byte, err error) {
	if len(b) < HeaderLen {
		return 0, 0, nil, errors.New("short frame")
	}
	return binary.LittleEndian.Uint32(b), b[4], b[HeaderLen:], nil
}
