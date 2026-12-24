// See ws_proto.h.

#include "ws_proto.h"

#include <stdio.h>
#include <string.h>
#include <strings.h>

// ---------------------------------------------------------------------------
// SHA-1, for the handshake only (it proves the server speaks WebSocket; it
// isn't there for security). Input up to 119 bytes: two blocks.
// ---------------------------------------------------------------------------

static uint32_t rol(uint32_t v, int n)
{
    return v << n | v >> (32 - n);
}

static void sha1_short(const char *data, size_t len, uint8_t out[20])
{
    uint8_t m[128] = {0};
    memcpy(m, data, len);
    m[len] = 0x80;
    size_t total = len + 9 <= 64 ? 64 : 128;
    m[total - 2] = (uint8_t)(len * 8 >> 8);
    m[total - 1] = (uint8_t)(len * 8);

    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    for (size_t off = 0; off < total; off += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; i++) {
            const uint8_t *p = m + off + i * 4;
            w[i] = (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
        }
        for (int i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; i++) {
            uint32_t f, k;
            if (i < 20) f = (b & c) | (~b & d), k = 0x5A827999;
            else if (i < 40) f = b ^ c ^ d, k = 0x6ED9EBA1;
            else if (i < 60) f = (b & c) | (b & d) | (c & d), k = 0x8F1BBCDC;
            else f = b ^ c ^ d, k = 0xCA62C1D6;
            uint32_t t = rol(a, 5) + f + e + k + w[i];
            e = d, d = c, c = rol(b, 30), b = a, a = t;
        }
        h[0] += a, h[1] += b, h[2] += c, h[3] += d, h[4] += e;
    }
    for (int i = 0; i < 20; i++) out[i] = (uint8_t)(h[i / 4] >> (24 - i % 4 * 8));
}

// 20 bytes -> 28 characters and a NUL.
static void base64_20(const uint8_t in[20], char out[29])
{
    static const char A[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    char *o = out;
    for (int i = 0; i < 20; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16 | (uint32_t)in[i + 1] << 8 | (i + 2 < 20 ? in[i + 2] : 0);
        *o++ = A[v >> 18 & 63];
        *o++ = A[v >> 12 & 63];
        *o++ = A[v >> 6 & 63];
        *o++ = i + 2 < 20 ? A[v & 63] : '=';
    }
    *o = '\0';
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

// A header's value, without the spaces around it. NULL if it isn't there.
static const char *header(const char *req, const char *name, size_t *len)
{
    size_t nlen = strlen(name);
    for (const char *p = strstr(req, "\r\n"); p; p = strstr(p, "\r\n")) {
        p += 2;
        if (strncasecmp(p, name, nlen) != 0 || p[nlen] != ':') continue;
        p += nlen + 1;
        while (*p == ' ' || *p == '\t') p++;
        size_t n = strcspn(p, "\r\n");
        while (n && (p[n - 1] == ' ' || p[n - 1] == '\t')) n--;
        *len = n;
        return p;
    }
    return NULL;
}

static bool header_is(const char *req, const char *name, const char *value)
{
    size_t len;
    const char *v = header(req, name, &len);
    return v && len == strlen(value) && strncasecmp(v, value, len) == 0;
}

bool ws_handshake(const char *req, char *resp, size_t cap)
{
    size_t klen = 0;
    const char *key = header(req, "Sec-WebSocket-Key", &klen);
    if (strncmp(req, "GET ", 4) != 0 || !header_is(req, "Upgrade", "websocket") ||
        !header_is(req, "Sec-WebSocket-Version", "13") || !key || klen != 24) {
        static const char body[] = "This port is a WebSocket of AIS sentences.\n";
        snprintf(resp, cap,
                 "HTTP/1.1 426 Upgrade Required\r\nUpgrade: websocket\r\nConnection: Upgrade, close\r\n"
                 "Sec-WebSocket-Version: 13\r\nContent-Type: text/plain\r\nContent-Length: %u\r\n\r\n%s",
                 (unsigned)(sizeof(body) - 1), body);
        return false;
    }
    char joined[24 + 36 + 1];
    snprintf(joined, sizeof(joined), "%.24s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key);
    uint8_t digest[20];
    char accept[29];
    sha1_short(joined, strlen(joined), digest);
    base64_20(digest, accept);
    snprintf(resp, cap,
             "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
             "Sec-WebSocket-Accept: %s\r\n\r\n", accept);
    return true;
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

size_t ws_header(uint8_t *out, uint8_t opcode, size_t len)
{
    out[0] = 0x80 | opcode; // the whole message in one frame
    if (len < 126) {
        out[1] = (uint8_t)len;
        return 2;
    }
    out[1] = 126;
    out[2] = (uint8_t)(len >> 8);
    out[3] = (uint8_t)len;
    return 4;
}

int ws_parse(uint8_t *buf, size_t n, ws_frame_t *f)
{
    if (n < 2) return 0;
    *f = (ws_frame_t){.opcode = buf[0] & 0x0F};
    bool control = f->opcode & 0x8;
    uint64_t len = buf[1] & 0x7F;
    if (!(buf[1] & 0x80)) return -1;                            // clients must mask
    if (buf[0] & 0x70) return -1;                               // an extension we never agreed to
    if (control && (len > WS_CONTROL_MAX || !(buf[0] & 0x80))) return -1;
    size_t ext = len == 126 ? 2 : len == 127 ? 8 : 0;
    size_t hdr = 2 + ext + 4;
    if (n < hdr) return 0;
    if (ext) {
        len = 0;
        for (size_t i = 0; i < ext; i++) len = len << 8 | buf[2 + i];
    }
    if (!control) {
        f->skip = len;
        return (int)hdr;
    }
    if (n < hdr + len) return 0;
    for (size_t i = 0; i < len; i++) buf[hdr + i] ^= buf[hdr - 4 + i % 4];
    f->payload = buf + hdr;
    f->len = (size_t)len;
    return (int)(hdr + len);
}
