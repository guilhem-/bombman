#ifndef BOMBMAN_WS_H
#define BOMBMAN_WS_H

#include <stddef.h>
#include <stdint.h>

/* HTTP/WebSocket buffer cap for handshake. */
#define WS_HTTP_MAX 2048

/* Maximum app-frame size we accept (binary, masked from client). */
#define WS_FRAME_MAX 2048

/*
 * Parse an HTTP upgrade request and write a 101 Switching Protocols response.
 * `req_buf` must contain the full request terminated by CRLFCRLF.
 * Returns 0 on success, -1 on parse/send error.
 */
int ws_handshake(int fd, const char *req_buf);

/*
 * Attempt to read one full WS frame from `fd` into `out` (capacity `cap`).
 *
 * `rxbuf`/`rxlen` is a persistent per-client byte buffer (cap WS_HTTP_MAX
 * is fine — we never accept frames > WS_FRAME_MAX). The caller appends raw
 * recv() bytes into rxbuf before calling this; this function consumes a
 * complete frame and shifts the buffer.
 *
 *   return  1 → one binary frame written to out[*outlen]
 *   return  2 → ping received (echoed automatically as pong, no payload)
 *   return  0 → not enough bytes yet (EAGAIN)
 *   return -1 → protocol violation
 *   return -2 → peer requested close
 */
int ws_consume_frame(int fd, uint8_t *rxbuf, size_t *rxlen,
                     uint8_t *out, size_t cap, size_t *outlen);

/* Write a single binary frame, FIN=1, unmasked. Returns 0/-1. */
int ws_write_frame(int fd, const uint8_t *buf, size_t len);

#endif
