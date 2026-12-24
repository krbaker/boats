// Retransmit: see ais_fwd.h and RETRANSMIT_PLAN.md.
//
// The decoder hands each sentence to ais_fwd_sentence(), which groups the
// fragments of a multi-part message and queues the whole message (lines with
// CR LF) in a ring buffer. One task owns every socket: it connects, sends
// each queued message to every destination that's ready, and retries the
// others with back-off. Nothing here blocks the decoder, and a destination
// that's down or slow never holds up the others: TCP sockets are
// non-blocking, and a message one can't take is dropped and counted there.
//
// The same task runs the TCP server (BOARDS_PLAN.md) and the WebSocket server
// (for the TV app, tvapp/): each a listening socket and up to SRV_CLIENTS_MAX
// clients, fed like TCP destinations. A client gets messages from when it
// connects; nothing is kept back for it. They differ only in the WebSocket
// one's handshake, framing and pings (ws_proto.c).

#include "ais_fwd.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>

#include "esp_attr.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/ringbuf.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/netdb.h"
#include "lwip/sockets.h"

#include "wifi_mgr.h"
#include "ws_proto.h"

static const char *TAG = "fwd";

#define QUEUE_BYTES         8192
#define GROUP_MAX           512                     // one message, all fragments, with CR LF
#define PENDING_MAX         1024                    // TCP: accepted but not yet written
#define POLL_MS             200
#define CONNECT_TIMEOUT_US  (10LL * 1000000)
#define STUCK_US            (30LL * 1000000)        // TCP taking nothing for this long: reconnect
#define RESOLVE_EVERY_US    (10LL * 60 * 1000000)   // UDP: look the host name up again
#define BACKOFF_MIN_MS      5000
#define BACKOFF_MAX_MS      60000
#define WS_RX_MAX           2048                    // the longest opening request (browsers send ~500 bytes)
#define WS_HANDSHAKE_US     (10LL * 1000000)        // connected without asking for a WebSocket: dropped
#ifndef WS_PING_US                                  // shorter in the host test
#define WS_PING_US          (30LL * 1000000)        // nothing heard for this long: ping; for three times: dropped
#endif

typedef struct {
    fwd_dest_t cfg;
    int sock;                   // -1 when closed
    struct sockaddr_in addr;
    int64_t resolved_us;
    int64_t retry_at_us;
    uint32_t backoff_ms;
    int64_t connect_started_us;
    char pending[PENDING_MAX];  // TCP: the unsent end of a message
    int npending;
    int64_t pending_since_us;
    uint32_t minute_count;
    fwd_status_t st;            // copied out under s_lock
} dest_t;

static dest_t s_dest[FWD_DEST_MAX];

typedef struct {
    int sock;                   // -1 = free slot
    bool ready;                 // gets messages (WebSocket: the handshake is done)
    char addr[16];
    char pending[PENDING_MAX];
    int npending;
    int64_t pending_since_us;
    // WebSocket only
    int64_t accepted_us, last_rx_us, pinged_us;
    uint64_t skip;              // bytes of a data frame still to throw away
    int nrx;
    char rx[WS_RX_MAX + 1];
} client_t;

typedef struct {
    const char *name;           // for the log
    bool ws;
    bool enabled;
    uint16_t port;
    int listen_sock;            // -1 when closed
    int64_t retry_at_us;
    uint32_t backoff_ms;
    uint32_t minute_count;
    client_t client[SRV_CLIENTS_MAX];
    srv_status_t st;            // copied out under s_lock
} server_t;

static EXT_RAM_BSS_ATTR server_t s_srv[SRV_COUNT]; // ~25 KB of buffers: in PSRAM

static SemaphoreHandle_t s_lock;
static RingbufHandle_t s_queue;
static EventGroupHandle_t s_events;
static volatile bool s_active;  // a destination is on: worth queueing
static uint32_t s_queue_dropped; // lines dropped because the queue was full

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

static void set_state(dest_t *d, fwd_state_t state, const char *err)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    d->st.state = state;
    if (err) strlcpy(d->st.error, err, sizeof(d->st.error));
    xSemaphoreGive(s_lock);
}

static void count(dest_t *d, uint32_t sent, uint32_t dropped)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    d->st.sent += sent;
    d->st.dropped += dropped;
    xSemaphoreGive(s_lock);
    d->minute_count += sent;
}

void ais_fwd_get_status(int dest, fwd_status_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    *out = s_dest[dest].st;
    xSemaphoreGive(s_lock);
}

void ais_fwd_get_server_status(srv_id_t srv, srv_status_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    *out = s_srv[srv].st;
    xSemaphoreGive(s_lock);
}

const char *ais_fwd_server_state_str(fwd_state_t s)
{
    return s == FWD_STATE_SENDING ? "listening" : ais_fwd_state_str(s);
}

const char *ais_fwd_state_str(fwd_state_t s)
{
    switch (s) {
    case FWD_STATE_OFF: return "off";
    case FWD_STATE_NOT_CONFIGURED: return "not configured";
    case FWD_STATE_WAITING_NETWORK: return "waiting for network";
    case FWD_STATE_CONNECTING: return "connecting";
    case FWD_STATE_SENDING: return "sending";
    case FWD_STATE_ERROR: return "error";
    }
    return "?";
}

// ---------------------------------------------------------------------------
// Queueing (the decoder's task)
// ---------------------------------------------------------------------------

static int count_lines(const char *p, size_t len)
{
    int n = 0;
    for (size_t i = 0; i < len; i++) n += p[i] == '\n';
    return n;
}

void ais_fwd_sentence(const char *sentence)
{
    static char group[GROUP_MAX];
    static int len, lines;
    if (!s_active || !s_queue) return;

    // "!AIVDM,<count>,<number>,...": collect fragments until the last one.
    int total = 1, num = 1;
    if (sscanf(sentence, "!%*5[A-Z],%d,%d,", &total, &num) != 2 || total < 1 || num < 1 || num > total) total = num = 1;
    if (num == 1) len = lines = 0;
    if (num != lines + 1) { // a fragment went missing: drop the message
        len = lines = 0;
        return;
    }
    int n = snprintf(group + len, sizeof(group) - len, "%s\r\n", sentence);
    if (n < 0 || n >= (int)sizeof(group) - len) {
        len = lines = 0;
        return;
    }
    len += n;
    lines++;
    if (num < total) return;

    if (xRingbufferSend(s_queue, group, len, 0) != pdTRUE) {
        __atomic_add_fetch(&s_queue_dropped, lines, __ATOMIC_RELAXED);
    }
    len = lines = 0;
}

// ---------------------------------------------------------------------------
// Connections (the forwarder task)
// ---------------------------------------------------------------------------

static void close_dest(dest_t *d)
{
    if (d->sock >= 0) close(d->sock);
    d->sock = -1;
    d->npending = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    d->st.connected_us = 0;
    xSemaphoreGive(s_lock);
}

// Close, and try again after the back-off, which doubles each time up to a minute.
static void retry_later(dest_t *d, const char *why)
{
    const char *proto = d->cfg.proto == FWD_TCP ? "TCP" : "UDP";
    ESP_LOGW(TAG, "%s %s:%u: %s; retrying in %lu s", proto, d->cfg.host, d->cfg.port, why,
             (unsigned long)(d->backoff_ms / 1000));
    close_dest(d);
    set_state(d, FWD_STATE_ERROR, why);
    d->retry_at_us = esp_timer_get_time() + (int64_t)d->backoff_ms * 1000;
    d->backoff_ms = d->backoff_ms * 2 > BACKOFF_MAX_MS ? BACKOFF_MAX_MS : d->backoff_ms * 2;
}

static bool resolve(dest_t *d)
{
    struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = d->cfg.proto == FWD_TCP ? SOCK_STREAM : SOCK_DGRAM};
    struct addrinfo *res = NULL;
    char port[8];
    snprintf(port, sizeof(port), "%u", d->cfg.port);
    if (getaddrinfo(d->cfg.host, port, &hints, &res) != 0 || !res) return false;
    memcpy(&d->addr, res->ai_addr, sizeof(d->addr));
    freeaddrinfo(res);
    d->resolved_us = esp_timer_get_time();
    return true;
}

static void open_dest(dest_t *d, int64_t now)
{
    set_state(d, FWD_STATE_CONNECTING, NULL);
    if (!resolve(d)) return retry_later(d, "host name not found");
    bool tcp = d->cfg.proto == FWD_TCP;
    d->sock = socket(AF_INET, tcp ? SOCK_STREAM : SOCK_DGRAM, 0);
    if (d->sock < 0) return retry_later(d, "no socket available");
    fcntl(d->sock, F_SETFL, fcntl(d->sock, F_GETFL, 0) | O_NONBLOCK);
    if (!tcp) {
        ESP_LOGI(TAG, "UDP %s:%u: sending", d->cfg.host, d->cfg.port);
        set_state(d, FWD_STATE_SENDING, "");
        d->backoff_ms = BACKOFF_MIN_MS;
        return;
    }
    int keepalive = 1;
    setsockopt(d->sock, SOL_SOCKET, SO_KEEPALIVE, &keepalive, sizeof(keepalive));
    if (connect(d->sock, (struct sockaddr *)&d->addr, sizeof(d->addr)) < 0 && errno != EINPROGRESS) {
        return retry_later(d, "connect failed");
    }
    d->connect_started_us = now;
}

// TCP: has the connection been made, refused, or timed out?
static void check_connect(dest_t *d, int64_t now)
{
    fd_set wfds;
    FD_ZERO(&wfds);
    FD_SET(d->sock, &wfds);
    struct timeval tv = {0};
    if (select(d->sock + 1, NULL, &wfds, NULL, &tv) <= 0) {
        if (now - d->connect_started_us > CONNECT_TIMEOUT_US) retry_later(d, "connect timed out");
        return;
    }
    int err = 0;
    socklen_t len = sizeof(err);
    getsockopt(d->sock, SOL_SOCKET, SO_ERROR, &err, &len);
    if (err) return retry_later(d, err == ECONNREFUSED ? "connection refused" : "connect failed");
    ESP_LOGI(TAG, "TCP %s:%u: connected", d->cfg.host, d->cfg.port);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    d->st.state = FWD_STATE_SENDING;
    d->st.error[0] = '\0';
    d->st.connected_us = now;
    xSemaphoreGive(s_lock);
    d->backoff_ms = BACKOFF_MIN_MS;
}

// TCP: write what's left of the last message. False if the connection failed.
static bool flush_pending(dest_t *d, int64_t now)
{
    if (!d->npending) return true;
    int n = send(d->sock, d->pending, d->npending, MSG_DONTWAIT);
    if (n < 0) {
        if (errno != EAGAIN && errno != EWOULDBLOCK) {
            retry_later(d, "connection lost");
            return false;
        }
        if (now - d->pending_since_us > STUCK_US) {
            retry_later(d, "not accepting data");
            return false;
        }
        return true;
    }
    memmove(d->pending, d->pending + n, d->npending - n);
    d->npending -= n;
    d->pending_since_us = now;
    return true;
}

// TCP: notice the far end closing even when there's nothing to send.
static bool check_closed(dest_t *d)
{
    char buf[64];
    int n = recv(d->sock, buf, sizeof(buf), MSG_DONTWAIT); // anything sent to us is ignored
    if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
        retry_later(d, "closed by the other end");
        return false;
    }
    return true;
}

// On, with an address and port to send to.
static bool usable(const dest_t *d)
{
    return d->cfg.enabled && d->cfg.host[0] && d->cfg.port;
}

// Bring a destination towards "sending", as far as it can go without waiting.
static void service(dest_t *d, bool has_ip, int64_t now)
{
    if (!usable(d)) return;
    if (!has_ip) {
        if (d->sock >= 0) close_dest(d);
        set_state(d, FWD_STATE_WAITING_NETWORK, NULL);
        d->retry_at_us = 0;
        return;
    }
    if (d->sock < 0) {
        if (now >= d->retry_at_us) open_dest(d, now);
        return;
    }
    if (d->cfg.proto == FWD_UDP) {
        if (now - d->resolved_us > RESOLVE_EVERY_US) resolve(d); // keeps the old address if it fails
        return;
    }
    if (d->st.state == FWD_STATE_CONNECTING) return check_connect(d, now);
    if (flush_pending(d, now)) check_closed(d);
}

static void deliver(dest_t *d, const char *msg, size_t len, int lines, int64_t now)
{
    if (!usable(d)) return;
    if (d->st.state != FWD_STATE_SENDING) return count(d, 0, lines);

    if (d->cfg.proto == FWD_UDP) {
        // One datagram per sentence.
        int sent = 0;
        for (const char *p = msg, *end = msg + len; p < end;) {
            const char *nl = memchr(p, '\n', end - p);
            size_t n = nl ? (size_t)(nl - p + 1) : (size_t)(end - p);
            if (sendto(d->sock, p, n, 0, (struct sockaddr *)&d->addr, sizeof(d->addr)) == (int)n) sent++;
            p += n;
        }
        if (sent < lines) set_state(d, FWD_STATE_SENDING, "some datagrams couldn't be sent");
        return count(d, sent, lines - sent);
    }

    if (!flush_pending(d, now)) return count(d, 0, lines);
    if (d->npending) return count(d, 0, lines); // still busy with the last one
    int n = send(d->sock, msg, len, MSG_DONTWAIT);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) return count(d, 0, lines);
        retry_later(d, "connection lost");
        return count(d, 0, lines);
    }
    if ((size_t)n < len) { // the rest goes out on the next pass, before anything else
        memcpy(d->pending, msg + n, len - n);
        d->npending = len - n;
        d->pending_since_us = now;
    }
    count(d, lines, 0);
}

// ---------------------------------------------------------------------------
// TCP and WebSocket servers (the forwarder task)
// ---------------------------------------------------------------------------

static void srv_set_state(server_t *s, fwd_state_t state, const char *err)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s->st.state = state;
    if (err) strlcpy(s->st.error, err, sizeof(s->st.error));
    xSemaphoreGive(s_lock);
}

static void srv_count_clients(server_t *s)
{
    int n = 0;
    for (int i = 0; i < SRV_CLIENTS_MAX; i++) n += s->client[i].sock >= 0 && s->client[i].ready;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s->st.nclients = n;
    xSemaphoreGive(s_lock);
}

static void srv_drop_client(server_t *s, int i, const char *why)
{
    client_t *c = &s->client[i];
    if (c->sock < 0) return;
    ESP_LOGI(TAG, "%s: client %s %s", s->name, c->addr, why);
    close(c->sock);
    c->sock = -1;
    c->ready = false;
    c->npending = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s->st.client[i] = (srv_client_status_t){0};
    xSemaphoreGive(s_lock);
    srv_count_clients(s);
}

static void srv_close(server_t *s)
{
    for (int i = 0; i < SRV_CLIENTS_MAX; i++) srv_drop_client(s, i, "disconnected: server stopped");
    if (s->listen_sock >= 0) close(s->listen_sock);
    s->listen_sock = -1;
}

static void srv_open(server_t *s, int64_t now)
{
    int l = socket(AF_INET, SOCK_STREAM, 0);
    if (l < 0) {
        srv_set_state(s, FWD_STATE_ERROR, "no socket available");
    } else {
        int one = 1;
        setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
        struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(s->port), .sin_addr.s_addr = htonl(INADDR_ANY)};
        if (bind(l, (struct sockaddr *)&a, sizeof(a)) == 0 && listen(l, 2) == 0) {
            fcntl(l, F_SETFL, fcntl(l, F_GETFL, 0) | O_NONBLOCK);
            s->listen_sock = l;
            s->backoff_ms = BACKOFF_MIN_MS;
            ESP_LOGI(TAG, "%s: listening on port %u", s->name, s->port);
            return srv_set_state(s, FWD_STATE_SENDING, "");
        }
        int err = errno;
        close(l);
        srv_set_state(s, FWD_STATE_ERROR, err == EADDRINUSE ? "port already in use" : "can't listen on the port");
    }
    ESP_LOGW(TAG, "%s: port %u: %s; retrying in %lu s", s->name, s->port, s->st.error,
             (unsigned long)(s->backoff_ms / 1000));
    s->retry_at_us = now + (int64_t)s->backoff_ms * 1000;
    s->backoff_ms = s->backoff_ms * 2 > BACKOFF_MAX_MS ? BACKOFF_MAX_MS : s->backoff_ms * 2;
}

// The client gets messages from now on: once connected (TCP), or once the
// handshake is done (WebSocket).
static void srv_client_ready(server_t *s, int i, int64_t now)
{
    client_t *c = &s->client[i];
    c->ready = true;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    srv_client_status_t *cs = &s->st.client[i];
    *cs = (srv_client_status_t){.connected_us = now};
    strlcpy(cs->addr, c->addr, sizeof(cs->addr));
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "%s: client %s connected", s->name, c->addr);
    srv_count_clients(s);
}

static void srv_accept(server_t *s, int64_t now)
{
    for (;;) {
        struct sockaddr_in a;
        socklen_t alen = sizeof(a);
        int fd = accept(s->listen_sock, (struct sockaddr *)&a, &alen);
        if (fd < 0) return; // none waiting (or a transient error: tried again next pass)
        int slot = -1;
        for (int i = 0; i < SRV_CLIENTS_MAX && slot < 0; i++) {
            if (s->client[i].sock < 0) slot = i;
        }
        if (slot < 0) {
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s->st.refused++;
            xSemaphoreGive(s_lock);
            close(fd);
            ESP_LOGW(TAG, "%s: turned a client away: all %d slots in use", s->name, SRV_CLIENTS_MAX);
            continue;
        }
        fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one));
        client_t *c = &s->client[slot];
        memset(c, 0, sizeof(*c));
        c->sock = fd;
        c->accepted_us = c->last_rx_us = c->pinged_us = now;
        inet_ntoa_r(a.sin_addr, c->addr, sizeof(c->addr));
        if (!s->ws) srv_client_ready(s, slot, now);
    }
}

// Write what's left of the last message. False if the client was dropped.
static bool srv_flush(server_t *s, int i, int64_t now)
{
    client_t *c = &s->client[i];
    if (!c->npending) return true;
    int n = send(c->sock, c->pending, c->npending, MSG_DONTWAIT);
    if (n < 0) {
        if (errno != EAGAIN && errno != EWOULDBLOCK) {
            srv_drop_client(s, i, "disconnected");
            return false;
        }
        if (now - c->pending_since_us > STUCK_US) {
            srv_drop_client(s, i, "dropped: not taking data");
            return false;
        }
        return true;
    }
    memmove(c->pending, c->pending + n, c->npending - n);
    c->npending -= n;
    c->pending_since_us = now;
    return true;
}

static void srv_count(server_t *s, int i, uint32_t sent, uint32_t dropped)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s->st.client[i].sent += sent;
    s->st.client[i].dropped += dropped;
    s->st.sent += sent;
    s->st.dropped += dropped;
    xSemaphoreGive(s_lock);
    s->minute_count += sent;
}

// WebSocket: send something of the protocol's own, after anything still
// waiting (never inside a half-sent message). Left out if there's no room.
// False if the client was dropped.
static bool ws_put(server_t *s, int i, const void *data, size_t len, int64_t now)
{
    client_t *c = &s->client[i];
    if (c->npending + len > sizeof(c->pending)) return true;
    if (!c->npending) c->pending_since_us = now;
    memcpy(c->pending + c->npending, data, len);
    c->npending += len;
    return srv_flush(s, i, now);
}

static bool ws_put_control(server_t *s, int i, uint8_t opcode, const void *payload, size_t len, int64_t now)
{
    uint8_t f[WS_HEADER_MAX + WS_CONTROL_MAX];
    size_t h = ws_header(f, opcode, len);
    if (len) memcpy(f + h, payload, len);
    return ws_put(s, i, f, h + len, now);
}

// WebSocket: use what has been received: the opening request, then frames.
// What a client sends is ignored, but pings and closes are answered. False if
// the client was dropped.
static bool ws_consume(server_t *s, int i, int64_t now)
{
    client_t *c = &s->client[i];
    size_t used = 0;
    if (!c->ready) {
        c->rx[c->nrx] = '\0';
        char *end = strstr(c->rx, "\r\n\r\n");
        if (!end) {
            if (c->nrx < WS_RX_MAX) return true;
            srv_drop_client(s, i, "dropped: request too long");
            return false;
        }
        used = end + 4 - c->rx;
        end[2] = '\0'; // keeps the last header's CR LF
        char resp[256];
        bool ok = ws_handshake(c->rx, resp, sizeof(resp));
        if (!ws_put(s, i, resp, strlen(resp), now)) return false;
        if (!ok) {
            srv_drop_client(s, i, "dropped: not a WebSocket request");
            return false;
        }
        srv_client_ready(s, i, now);
    }
    while (used < (size_t)c->nrx) {
        size_t left = c->nrx - used;
        if (c->skip) {
            size_t n = c->skip < left ? (size_t)c->skip : left;
            c->skip -= n;
            used += n;
            continue;
        }
        ws_frame_t f;
        int n = ws_parse((uint8_t *)c->rx + used, left, &f);
        if (n == 0) break; // the rest is still to come
        if (n < 0) {
            srv_drop_client(s, i, "dropped: broke the WebSocket protocol");
            return false;
        }
        used += n;
        c->skip = f.skip;
        if (f.opcode == WS_OP_PING && !ws_put_control(s, i, WS_OP_PONG, f.payload, f.len, now)) return false;
        if (f.opcode == WS_OP_CLOSE) {
            if (ws_put_control(s, i, WS_OP_CLOSE, f.payload, f.len, now)) srv_drop_client(s, i, "disconnected");
            return false;
        }
    }
    memmove(c->rx, c->rx + used, c->nrx - used);
    c->nrx -= used;
    return true;
}

static void ws_service_client(server_t *s, int i, int64_t now)
{
    client_t *c = &s->client[i];
    for (int pass = 0; pass < 4; pass++) { // a client that never stops sending can't hold up the rest
        int n = recv(c->sock, c->rx + c->nrx, WS_RX_MAX - c->nrx, MSG_DONTWAIT);
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
        if (n <= 0) return srv_drop_client(s, i, "disconnected");
        c->last_rx_us = now;
        c->nrx += n;
        if (!ws_consume(s, i, now)) return;
    }
    if (!c->ready) {
        if (now - c->accepted_us > WS_HANDSHAKE_US) srv_drop_client(s, i, "dropped: no WebSocket request");
        return;
    }
    // A TV switched off at the wall says nothing: ping, so its slot is freed.
    if (now - c->last_rx_us > 3 * WS_PING_US) return srv_drop_client(s, i, "dropped: not answering");
    if (now - c->last_rx_us > WS_PING_US && now - c->pinged_us > WS_PING_US) {
        c->pinged_us = now;
        ws_put_control(s, i, WS_OP_PING, NULL, 0, now);
    }
}

static void srv_service(server_t *s, bool has_ip, int64_t now)
{
    if (!s->enabled) return;
    if (!has_ip) {
        if (s->listen_sock >= 0) srv_close(s);
        srv_set_state(s, FWD_STATE_WAITING_NETWORK, NULL);
        s->retry_at_us = 0;
        return;
    }
    if (s->listen_sock < 0) {
        if (now >= s->retry_at_us) srv_open(s, now);
        if (s->listen_sock < 0) return;
    }
    srv_accept(s, now);
    for (int i = 0; i < SRV_CLIENTS_MAX; i++) {
        client_t *c = &s->client[i];
        if (c->sock < 0 || !srv_flush(s, i, now)) continue;
        if (s->ws) {
            ws_service_client(s, i, now);
            continue;
        }
        char buf[64];
        int n = recv(c->sock, buf, sizeof(buf), MSG_DONTWAIT); // anything a client sends is ignored
        if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) srv_drop_client(s, i, "disconnected");
    }
}

static void srv_deliver(server_t *s, const char *msg, size_t len, int lines, int64_t now)
{
    if (s->listen_sock < 0) return;
    static EXT_RAM_BSS_ATTR char frame[WS_HEADER_MAX + GROUP_MAX];
    if (s->ws) { // a WebSocket message for each AIS message, all its lines
        size_t h = ws_header((uint8_t *)frame, WS_OP_TEXT, len);
        memcpy(frame + h, msg, len);
        msg = frame;
        len += h;
    }
    for (int i = 0; i < SRV_CLIENTS_MAX; i++) {
        client_t *c = &s->client[i];
        if (c->sock < 0 || !c->ready) continue;
        if (!srv_flush(s, i, now)) continue;
        if (c->npending) { // still busy with the last one
            srv_count(s, i, 0, lines);
            continue;
        }
        int n = send(c->sock, msg, len, MSG_DONTWAIT);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) srv_count(s, i, 0, lines);
            else srv_drop_client(s, i, "disconnected");
            continue;
        }
        if ((size_t)n < len) {
            memcpy(c->pending, msg + n, len - n);
            c->npending = len - n;
            c->pending_since_us = now;
        }
        srv_count(s, i, lines, 0);
    }
}

static void srv_load_settings(server_t *s, bool enabled, uint16_t port)
{
    if (s->enabled == enabled && s->port == port) return;
    srv_close(s);
    s->enabled = enabled;
    s->port = port;
    s->retry_at_us = 0;
    s->backoff_ms = BACKOFF_MIN_MS;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s->st = (srv_status_t){.state = enabled ? FWD_STATE_CONNECTING : FWD_STATE_OFF, .port = port};
    xSemaphoreGive(s_lock);
}

// Picks up changed settings. A destination whose settings changed starts over.
static void load_settings(void)
{
    settings_t cfg;
    settings_get(&cfg);
    srv_load_settings(&s_srv[SRV_TCP], cfg.srv_enabled, cfg.srv_port);
    srv_load_settings(&s_srv[SRV_WS], cfg.ws_enabled, cfg.ws_port);
    bool active = cfg.srv_enabled || cfg.ws_enabled;
    for (int i = 0; i < FWD_DEST_MAX; i++) {
        dest_t *d = &s_dest[i];
        const fwd_dest_t *c = &cfg.fwd[i];
        active |= c->enabled && c->host[0] && c->port;
        if (d->cfg.enabled == c->enabled && d->cfg.proto == c->proto && d->cfg.port == c->port &&
            strcmp(d->cfg.host, c->host) == 0) {
            continue;
        }
        close_dest(d);
        d->cfg = *c;
        d->retry_at_us = 0;
        d->backoff_ms = BACKOFF_MIN_MS;
        d->resolved_us = 0;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        d->st = (fwd_status_t){.state = !c->enabled ? FWD_STATE_OFF
                                        : (!c->host[0] || !c->port) ? FWD_STATE_NOT_CONFIGURED
                                                                    : FWD_STATE_CONNECTING};
        xSemaphoreGive(s_lock);
    }
    s_active = active;
}

static void fwd_task(void *arg)
{
    int64_t minute_start = esp_timer_get_time();
    load_settings();
    for (;;) {
        if (xEventGroupClearBits(s_events, SETTINGS_EV_FWD) & SETTINGS_EV_FWD) load_settings();
        int64_t now = esp_timer_get_time();
        bool has_ip = wifi_mgr_has_ip();
        for (int i = 0; i < FWD_DEST_MAX; i++) service(&s_dest[i], has_ip, now);
        for (int k = 0; k < SRV_COUNT; k++) srv_service(&s_srv[k], has_ip, now);

        uint32_t qdrop = __atomic_exchange_n(&s_queue_dropped, 0, __ATOMIC_RELAXED);
        if (qdrop) {
            for (int i = 0; i < FWD_DEST_MAX; i++) {
                if (usable(&s_dest[i])) count(&s_dest[i], 0, qdrop);
            }
            for (int k = 0; k < SRV_COUNT; k++) {
                for (int i = 0; i < SRV_CLIENTS_MAX; i++) {
                    if (s_srv[k].client[i].ready) srv_count(&s_srv[k], i, 0, qdrop);
                }
            }
        }

        size_t len;
        char *msg = xRingbufferReceive(s_queue, &len, pdMS_TO_TICKS(POLL_MS));
        if (msg) {
            int lines = count_lines(msg, len);
            now = esp_timer_get_time();
            for (int i = 0; i < FWD_DEST_MAX; i++) deliver(&s_dest[i], msg, len, lines, now);
            for (int k = 0; k < SRV_COUNT; k++) srv_deliver(&s_srv[k], msg, len, lines, now);
            vRingbufferReturnItem(s_queue, msg);
        }

        if (now - minute_start >= 60LL * 1000000) {
            minute_start = now;
            xSemaphoreTake(s_lock, portMAX_DELAY);
            for (int i = 0; i < FWD_DEST_MAX; i++) {
                s_dest[i].st.sent_last_min = s_dest[i].minute_count;
                s_dest[i].minute_count = 0;
            }
            for (int k = 0; k < SRV_COUNT; k++) {
                s_srv[k].st.sent_last_min = s_srv[k].minute_count;
                s_srv[k].minute_count = 0;
            }
            xSemaphoreGive(s_lock);
        }
    }
}

void ais_fwd_start(void)
{
    s_lock = xSemaphoreCreateMutex();
    s_events = settings_subscribe();
    for (int i = 0; i < FWD_DEST_MAX; i++) s_dest[i].sock = -1;
    for (int k = 0; k < SRV_COUNT; k++) {
        s_srv[k].name = k == SRV_WS ? "WebSocket server" : "TCP server";
        s_srv[k].ws = k == SRV_WS;
        s_srv[k].listen_sock = -1;
        for (int i = 0; i < SRV_CLIENTS_MAX; i++) s_srv[k].client[i].sock = -1;
    }
    s_queue = xRingbufferCreate(QUEUE_BYTES, RINGBUF_TYPE_NOSPLIT);
    if (!s_queue) {
        ESP_LOGE(TAG, "no memory for the retransmit queue");
        return;
    }
    // The stack in PSRAM: it waits on the network, and internal RAM is short.
    xTaskCreateWithCaps(fwd_task, "ais_fwd", 5120, NULL, 3, NULL, MALLOC_CAP_SPIRAM);
}
