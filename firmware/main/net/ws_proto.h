// The server's side of the WebSocket protocol (RFC 6455), as much as the
// WebSocket server in ais_fwd.c needs. No sockets here: it works on buffers.

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { WS_OP_TEXT = 0x1, WS_OP_CLOSE = 0x8, WS_OP_PING = 0x9, WS_OP_PONG = 0xA };

#define WS_HEADER_MAX   4       // a header ws_header() writes
#define WS_CONTROL_MAX  125     // the longest payload of a close, ping or pong

// Answers an opening request (NUL-terminated, up to its blank line). True if
// it was a WebSocket one and resp accepts it; otherwise resp is an HTTP error
// to send before closing. resp should hold 256 bytes.
bool ws_handshake(const char *req, char *resp, size_t cap);

// Writes the header of an unfragmented frame from the server (len < 65536).
// Returns its length.
size_t ws_header(uint8_t *out, uint8_t opcode, size_t len);

typedef struct {
    uint8_t opcode;
    const uint8_t *payload;     // close, ping, pong: unmasked, in the buffer given
    size_t len;
    uint64_t skip;              // other frames: payload bytes that follow, to throw away
} ws_frame_t;

// Reads a client's frame from the start of buf. Returns the bytes used, 0 if
// more are needed, or -1 if it breaks the protocol. Control frames are used
// whole; for the rest only the header is, and the caller skips f->skip bytes.
int ws_parse(uint8_t *buf, size_t n, ws_frame_t *f);
