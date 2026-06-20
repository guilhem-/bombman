/*
 * Minimal RFC 6455 WebSocket helpers — just enough for the bombman test
 * server. No fragmentation, no extensions, no TLS. Inline SHA-1 (RFC 3174)
 * so we don't drag in libcrypto.
 */
#define _GNU_SOURCE
#include "ws.h"

#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>

#define WS_GUID "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

/* ---- SHA-1 (RFC 3174) ----------------------------------------------- */

typedef struct {
    uint32_t h[5];
    uint64_t nbits;
    uint8_t  buf[64];
    size_t   buflen;
} sha1_ctx;

static uint32_t sha1_rol(uint32_t x, int n) {
    return (x << n) | (x >> (32 - n));
}

static void sha1_init(sha1_ctx *c) {
    c->h[0] = 0x67452301;
    c->h[1] = 0xEFCDAB89;
    c->h[2] = 0x98BADCFE;
    c->h[3] = 0x10325476;
    c->h[4] = 0xC3D2E1F0;
    c->nbits = 0;
    c->buflen = 0;
}

static void sha1_block(sha1_ctx *c, const uint8_t *p) {
    uint32_t w[80];
    for (int i = 0; i < 16; i++) {
        w[i] = ((uint32_t)p[i*4] << 24) | ((uint32_t)p[i*4+1] << 16)
             | ((uint32_t)p[i*4+2] << 8) | (uint32_t)p[i*4+3];
    }
    for (int i = 16; i < 80; i++) {
        w[i] = sha1_rol(w[i-3] ^ w[i-8] ^ w[i-14] ^ w[i-16], 1);
    }
    uint32_t a = c->h[0], b = c->h[1], cc = c->h[2], d = c->h[3], e = c->h[4];
    for (int i = 0; i < 80; i++) {
        uint32_t f, k;
        if (i < 20)      { f = (b & cc) | ((~b) & d);            k = 0x5A827999; }
        else if (i < 40) { f = b ^ cc ^ d;                       k = 0x6ED9EBA1; }
        else if (i < 60) { f = (b & cc) | (b & d) | (cc & d);    k = 0x8F1BBCDC; }
        else             { f = b ^ cc ^ d;                       k = 0xCA62C1D6; }
        uint32_t t = sha1_rol(a, 5) + f + e + k + w[i];
        e = d; d = cc; cc = sha1_rol(b, 30); b = a; a = t;
    }
    c->h[0] += a; c->h[1] += b; c->h[2] += cc; c->h[3] += d; c->h[4] += e;
}

static void sha1_update(sha1_ctx *c, const uint8_t *data, size_t len) {
    c->nbits += (uint64_t)len * 8;
    while (len) {
        size_t take = 64 - c->buflen;
        if (take > len) take = len;
        memcpy(c->buf + c->buflen, data, take);
        c->buflen += take;
        data += take;
        len  -= take;
        if (c->buflen == 64) {
            sha1_block(c, c->buf);
            c->buflen = 0;
        }
    }
}

static void sha1_final(sha1_ctx *c, uint8_t out[20]) {
    uint64_t total = c->nbits;
    uint8_t pad = 0x80;
    sha1_update(c, &pad, 1);
    uint8_t zero = 0;
    while (c->buflen != 56) sha1_update(c, &zero, 1);
    uint8_t lenb[8];
    for (int i = 0; i < 8; i++) lenb[i] = (uint8_t)(total >> (56 - 8*i));
    sha1_update(c, lenb, 8);
    for (int i = 0; i < 5; i++) {
        out[i*4]   = (uint8_t)(c->h[i] >> 24);
        out[i*4+1] = (uint8_t)(c->h[i] >> 16);
        out[i*4+2] = (uint8_t)(c->h[i] >> 8);
        out[i*4+3] = (uint8_t)(c->h[i]);
    }
}

static void sha1(const uint8_t *in, size_t len, uint8_t out[20]) {
    sha1_ctx c;
    sha1_init(&c);
    sha1_update(&c, in, len);
    sha1_final(&c, out);
}

/* ---- base64 --------------------------------------------------------- */

static const char B64[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static size_t base64_encode(const uint8_t *in, size_t len, char *out) {
    size_t i = 0, j = 0;
    while (i + 3 <= len) {
        uint32_t v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i+1] << 8) | in[i+2];
        out[j++] = B64[(v >> 18) & 0x3F];
        out[j++] = B64[(v >> 12) & 0x3F];
        out[j++] = B64[(v >> 6)  & 0x3F];
        out[j++] = B64[v & 0x3F];
        i += 3;
    }
    if (i < len) {
        uint32_t v = (uint32_t)in[i] << 16;
        int rem = (int)(len - i);
        if (rem == 2) v |= (uint32_t)in[i+1] << 8;
        out[j++] = B64[(v >> 18) & 0x3F];
        out[j++] = B64[(v >> 12) & 0x3F];
        out[j++] = (rem == 2) ? B64[(v >> 6) & 0x3F] : '=';
        out[j++] = '=';
    }
    out[j] = '\0';
    return j;
}

/* ---- handshake ------------------------------------------------------ */

static int send_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    while (len) {
        ssize_t n = send(fd, p, len, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        p   += (size_t)n;
        len -= (size_t)n;
    }
    return 0;
}

int ws_handshake(int fd, const char *req_buf) {
    /* Find Sec-WebSocket-Key header (case-insensitive). */
    const char *p = req_buf;
    const char *key = NULL;
    size_t      keylen = 0;
    while (*p) {
        if (strncasecmp(p, "Sec-WebSocket-Key:", 18) == 0) {
            p += 18;
            while (*p == ' ' || *p == '\t') p++;
            key = p;
            while (*p && *p != '\r' && *p != '\n') p++;
            keylen = (size_t)(p - key);
            break;
        }
        /* Advance to next line. */
        while (*p && *p != '\n') p++;
        if (*p) p++;
    }
    if (!key || keylen == 0 || keylen > 80) return -1;

    /* concat key + GUID, SHA-1, base64. */
    uint8_t buf[128];
    if (keylen + sizeof(WS_GUID) - 1 > sizeof(buf)) return -1;
    memcpy(buf, key, keylen);
    memcpy(buf + keylen, WS_GUID, sizeof(WS_GUID) - 1);
    uint8_t digest[20];
    sha1(buf, keylen + sizeof(WS_GUID) - 1, digest);
    char accept[40];
    base64_encode(digest, 20, accept);

    char resp[256];
    int n = snprintf(resp, sizeof(resp),
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Accept: %s\r\n"
        "\r\n", accept);
    if (n <= 0 || (size_t)n >= sizeof(resp)) return -1;
    return send_all(fd, resp, (size_t)n);
}

/* ---- frame I/O ------------------------------------------------------ */

/* Write a server→client frame (FIN=1, no mask). opcode in low 4 bits. */
static int ws_write_op(int fd, uint8_t op, const uint8_t *buf, size_t len) {
    uint8_t hdr[10];
    size_t  hlen;
    hdr[0] = 0x80 | (op & 0x0F);
    if (len < 126) {
        hdr[1] = (uint8_t)len;
        hlen = 2;
    } else if (len < 65536) {
        hdr[1] = 126;
        hdr[2] = (uint8_t)(len >> 8);
        hdr[3] = (uint8_t)(len);
        hlen = 4;
    } else {
        hdr[1] = 127;
        uint64_t L = (uint64_t)len;
        for (int i = 0; i < 8; i++) hdr[2 + i] = (uint8_t)(L >> (56 - 8*i));
        hlen = 10;
    }
    if (send_all(fd, hdr, hlen) < 0) return -1;
    if (len && send_all(fd, buf, len) < 0) return -1;
    return 0;
}

int ws_write_frame(int fd, const uint8_t *buf, size_t len) {
    return ws_write_op(fd, 0x2, buf, len);
}

int ws_consume_frame(int fd, uint8_t *rxbuf, size_t *rxlen,
                     uint8_t *out, size_t cap, size_t *outlen) {
    if (*rxlen < 2) return 0;
    uint8_t b0 = rxbuf[0];
    uint8_t b1 = rxbuf[1];
    int     fin    = (b0 >> 7) & 1;
    int     opcode = b0 & 0x0F;
    int     masked = (b1 >> 7) & 1;
    uint64_t plen  = b1 & 0x7F;
    size_t  off    = 2;

    if (!fin)    return -1; /* no fragmentation support */
    if (!masked) return -1; /* client→server MUST mask */

    if (plen == 126) {
        if (*rxlen < off + 2) return 0;
        plen = ((uint64_t)rxbuf[off] << 8) | rxbuf[off+1];
        off += 2;
    } else if (plen == 127) {
        if (*rxlen < off + 8) return 0;
        plen = 0;
        for (int i = 0; i < 8; i++) plen = (plen << 8) | rxbuf[off + i];
        off += 8;
    }
    if (plen > WS_FRAME_MAX) return -1;

    if (*rxlen < off + 4 + plen) return 0;
    uint8_t mask[4];
    memcpy(mask, rxbuf + off, 4);
    off += 4;

    if (opcode == 0x8) {
        /* close */
        return -2;
    }
    if (opcode == 0x9) {
        /* ping → pong (echo payload, must be ≤125 bytes per spec) */
        uint8_t tmp[125];
        size_t pn = plen > 125 ? 125 : (size_t)plen;
        for (size_t i = 0; i < pn; i++) tmp[i] = rxbuf[off + i] ^ mask[i & 3];
        ws_write_op(fd, 0xA, tmp, pn);
        size_t consumed = off + (size_t)plen;
        memmove(rxbuf, rxbuf + consumed, *rxlen - consumed);
        *rxlen -= consumed;
        return 2;
    }
    if (opcode == 0xA) {
        /* pong from client — ignore */
        size_t consumed = off + (size_t)plen;
        memmove(rxbuf, rxbuf + consumed, *rxlen - consumed);
        *rxlen -= consumed;
        return 0;
    }
    if (opcode != 0x2) return -1; /* binary only */

    if ((size_t)plen > cap) return -1;
    for (size_t i = 0; i < (size_t)plen; i++) {
        out[i] = rxbuf[off + i] ^ mask[i & 3];
    }
    *outlen = (size_t)plen;
    size_t consumed = off + (size_t)plen;
    memmove(rxbuf, rxbuf + consumed, *rxlen - consumed);
    *rxlen -= consumed;
    return 1;
}
