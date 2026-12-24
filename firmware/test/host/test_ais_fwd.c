// Host test for the retransmitter (main/net/ais_fwd.c): runs the real code,
// with the FreeRTOS stand-ins in fwd_stubs/, against UDP and TCP listeners on
// 127.0.0.1, and TCP and WebSocket
// clients of its servers. Takes about 25 s: it waits out the TCP reconnect back-off.

#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/select.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>

#include "ais_fwd.h"
#include "wifi_mgr.h"

static int failures;

#define CHECK(cond)                                                    \
    do {                                                               \
        if (!(cond)) {                                                 \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);     \
            failures++;                                                \
        }                                                              \
    } while (0)

// ---------------------------------------------------------------------------
// What ais_fwd.c needs from the rest of the firmware
// ---------------------------------------------------------------------------

static settings_t s_cfg;
static pthread_mutex_t s_cfg_lock = PTHREAD_MUTEX_INITIALIZER;
static EventGroupHandle_t s_group;
static volatile bool s_has_ip = true;

void settings_get(settings_t *out)
{
    pthread_mutex_lock(&s_cfg_lock);
    *out = s_cfg;
    pthread_mutex_unlock(&s_cfg_lock);
}

EventGroupHandle_t settings_subscribe(void)
{
    s_group = xEventGroupCreate();
    return s_group;
}

bool wifi_mgr_has_ip(void)
{
    return s_has_ip;
}

static void set_dest(int i, bool on, fwd_proto_t proto, const char *host, uint16_t port)
{
    pthread_mutex_lock(&s_cfg_lock);
    s_cfg.fwd[i] = (fwd_dest_t){.enabled = on, .proto = proto, .port = port};
    snprintf(s_cfg.fwd[i].host, sizeof(s_cfg.fwd[i].host), "%s", host);
    pthread_mutex_unlock(&s_cfg_lock);
    if (s_group) xEventGroupSetBits(s_group, SETTINGS_EV_FWD);
}

// ---------------------------------------------------------------------------
// Sockets on the receiving end
// ---------------------------------------------------------------------------

static int listen_on(int type, uint16_t *port)
{
    int s = socket(AF_INET, type, 0);
    int one = 1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    bind(s, (struct sockaddr *)&a, sizeof(a));
    socklen_t len = sizeof(a);
    getsockname(s, (struct sockaddr *)&a, &len);
    *port = ntohs(a.sin_port);
    if (type == SOCK_STREAM) listen(s, 4);
    return s;
}

static bool readable(int s, int ms)
{
    fd_set r;
    FD_ZERO(&r);
    FD_SET(s, &r);
    struct timeval tv = {.tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000};
    return select(s + 1, &r, NULL, NULL, &tv) > 0;
}

// One datagram, or "" if none arrives in ms.
static const char *udp_recv(int s, int ms)
{
    static char buf[512];
    buf[0] = '\0';
    if (!readable(s, ms)) return buf;
    int n = recv(s, buf, sizeof(buf) - 1, 0);
    buf[n > 0 ? n : 0] = '\0';
    return buf;
}

static int tcp_accept(int l, int ms)
{
    return readable(l, ms) ? accept(l, NULL, NULL) : -1;
}

// Reads from a TCP connection until `want` bytes or ms pass.
static const char *tcp_read(int s, size_t want, int ms)
{
    static char buf[1024];
    size_t got = 0;
    while (got < want && readable(s, ms)) {
        int n = recv(s, buf + got, sizeof(buf) - 1 - got, 0);
        if (n <= 0) break;
        got += n;
    }
    buf[got] = '\0';
    return buf;
}

static void set_server(bool on, uint16_t port)
{
    pthread_mutex_lock(&s_cfg_lock);
    s_cfg.srv_enabled = on;
    s_cfg.srv_port = port;
    pthread_mutex_unlock(&s_cfg_lock);
    xEventGroupSetBits(s_group, SETTINGS_EV_FWD);
}

// A client of the server. -1 if it can't connect.
static int tcp_connect(uint16_t port)
{
    int s = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    if (connect(s, (struct sockaddr *)&a, sizeof(a)) < 0) {
        close(s);
        return -1;
    }
    return s;
}

static bool wait_server(fwd_state_t want, int ms)
{
    for (int t = 0; t < ms; t += 20) {
        srv_status_t st;
        ais_fwd_get_server_status(SRV_TCP, &st);
        if (st.state == want) return true;
        usleep(20000);
    }
    return false;
}

static bool wait_clients(int want, int ms)
{
    for (int t = 0; t < ms; t += 20) {
        srv_status_t st;
        ais_fwd_get_server_status(SRV_TCP, &st);
        if (st.nclients == want) return true;
        usleep(20000);
    }
    return false;
}

static bool wait_state(int dest, fwd_state_t want, int ms)
{
    for (int t = 0; t < ms; t += 20) {
        fwd_status_t st;
        ais_fwd_get_status(dest, &st);
        if (st.state == want) return true;
        usleep(20000);
    }
    return false;
}

static fwd_status_t status(int dest)
{
    fwd_status_t st;
    ais_fwd_get_status(dest, &st);
    return st;
}

// ---- WebSocket clients ----

static srv_status_t ws_status(void)
{
    srv_status_t st;
    ais_fwd_get_server_status(SRV_WS, &st);
    return st;
}

static void set_ws(bool on, uint16_t port)
{
    pthread_mutex_lock(&s_cfg_lock);
    s_cfg.ws_enabled = on;
    s_cfg.ws_port = port;
    pthread_mutex_unlock(&s_cfg_lock);
    xEventGroupSetBits(s_group, SETTINGS_EV_FWD);
}

static bool wait_ws(fwd_state_t state, int clients, int ms)
{
    for (int t = 0; t < ms; t += 20) {
        srv_status_t st = ws_status();
        if (st.state == state && st.nclients == clients) return true;
        usleep(20000);
    }
    return false;
}

// RFC 6455's own example key, whose answer it gives.
#define WS_REQ                                                                                             \
    "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nupgrade: WebSocket\r\nConnection: keep-alive, Upgrade\r\n"         \
    "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
#define WS_RESP                                                                                            \
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"                     \
    "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"

static int ws_connect(uint16_t port)
{
    int s = tcp_connect(port);
    CHECK(s >= 0);
    // In two pieces, as a network may deliver it.
    send(s, WS_REQ, 40, 0);
    usleep(300000);
    send(s, WS_REQ + 40, strlen(WS_REQ) - 40, 0);
    CHECK(strcmp(tcp_read(s, strlen(WS_RESP), 1000), WS_RESP) == 0);
    return s;
}

// One frame's payload, its opcode in *op. "" if none arrives in ms.
static const char *ws_read(int s, int *op, int ms)
{
    *op = -1;
    if (!readable(s, ms)) return "";
    uint8_t h[4];
    if (recv(s, h, 2, MSG_WAITALL) != 2) return "";
    size_t len = h[1]; // a server's frames aren't masked
    if (len == 126) {
        recv(s, h + 2, 2, MSG_WAITALL);
        len = h[2] << 8 | h[3];
        CHECK(len >= 126);
    }
    CHECK((h[0] & 0xF0) == 0x80 && len < 1024);
    *op = h[0] & 0x0F;
    return len ? tcp_read(s, len, ms) : "";
}

// The same, passing over the server's pings (the test's are frequent).
static const char *ws_text(int s, int ms)
{
    int op;
    const char *p;
    do p = ws_read(s, &op, ms); while (op == 0x9);
    return op == 0x1 ? p : "";
}

static void ws_send(int s, int op, const char *data, size_t len)
{
    uint8_t f[600] = {0x80 | op, 0x80 | (len < 126 ? len : 126)};
    static const uint8_t mask[4] = {0x12, 0x34, 0x56, 0x78};
    size_t h = 2;
    if (len >= 126) f[2] = len >> 8, f[3] = len & 0xFF, h = 4;
    memcpy(f + h, mask, 4);
    for (size_t i = 0; i < len; i++) f[h + 4 + i] = data[i] ^ mask[i % 4];
    send(s, f, h + 4 + len, 0);
}

// ---------------------------------------------------------------------------

#define S1  "!AIVDM,1,1,,A,15RTgt0PAso;90TKcjM8h6g208CQ,0*4A"
#define T5A "!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C"
#define T5B "!AIVDM,2,2,1,A,88888888880,2*25"

int main(void)
{
    signal(SIGPIPE, SIG_IGN); // Linux raises it on a write to a closed socket; lwIP doesn't
    uint16_t up, tp, up2, closed_port, sp, qp;
    int udp = listen_on(SOCK_DGRAM, &up);
    int tl = listen_on(SOCK_STREAM, &tp);
    int udp2 = listen_on(SOCK_DGRAM, &up2);
    int nobody = listen_on(SOCK_STREAM, &closed_port);
    close(nobody); // a port with nothing listening

    set_dest(0, true, FWD_UDP, "127.0.0.1", up);
    set_dest(1, true, FWD_TCP, "localhost", tp);
    ais_fwd_start();

    // Both come up; the third is off.
    int tc = tcp_accept(tl, 2000);
    CHECK(tc >= 0);
    CHECK(wait_state(0, FWD_STATE_SENDING, 2000));
    CHECK(wait_state(1, FWD_STATE_SENDING, 2000));
    CHECK(status(2).state == FWD_STATE_OFF);
    CHECK(status(1).connected_us > 0);

    // A single sentence and a two-part message: one datagram per sentence over
    // UDP, the lines in order over TCP.
    ais_fwd_sentence(S1);
    ais_fwd_sentence(T5A);
    ais_fwd_sentence(T5B);
    CHECK(strcmp(udp_recv(udp, 1000), S1 "\r\n") == 0);
    CHECK(strcmp(udp_recv(udp, 1000), T5A "\r\n") == 0);
    CHECK(strcmp(udp_recv(udp, 1000), T5B "\r\n") == 0);
    const char *all = S1 "\r\n" T5A "\r\n" T5B "\r\n";
    CHECK(strcmp(tcp_read(tc, strlen(all), 1000), all) == 0);

    // The second part of a message whose first part went missing isn't sent.
    ais_fwd_sentence(T5B);
    ais_fwd_sentence(S1);
    CHECK(strcmp(udp_recv(udp, 1000), S1 "\r\n") == 0);
    CHECK(strcmp(tcp_read(tc, strlen(S1) + 2, 1000), S1 "\r\n") == 0);
    usleep(100000);
    CHECK(status(0).sent == 4 && status(0).dropped == 0);
    CHECK(status(1).sent == 4 && status(1).dropped == 0);

    // The TCP receiver goes away: noticed, UDP carries on, and TCP reconnects
    // after the 5 s back-off.
    close(tc);
    CHECK(wait_state(1, FWD_STATE_ERROR, 2000));
    CHECK(strcmp(status(1).error, "closed by the other end") == 0);
    ais_fwd_sentence(S1);
    CHECK(strcmp(udp_recv(udp, 1000), S1 "\r\n") == 0);
    usleep(100000);
    CHECK(status(1).dropped == 1);
    tc = tcp_accept(tl, 8000);
    CHECK(tc >= 0);
    CHECK(wait_state(1, FWD_STATE_SENDING, 2000));
    CHECK(status(1).error[0] == '\0');
    ais_fwd_sentence(S1);
    CHECK(strcmp(udp_recv(udp, 1000), S1 "\r\n") == 0);
    CHECK(strcmp(tcp_read(tc, strlen(S1) + 2, 1000), S1 "\r\n") == 0);

    // Wi-Fi drops: both wait, sentences are dropped; back again, both resume
    // straight away.
    s_has_ip = false;
    CHECK(wait_state(0, FWD_STATE_WAITING_NETWORK, 2000));
    CHECK(wait_state(1, FWD_STATE_WAITING_NETWORK, 2000));
    uint32_t d0 = status(0).dropped;
    ais_fwd_sentence(S1);
    usleep(400000);
    CHECK(status(0).dropped == d0 + 1);
    s_has_ip = true;
    close(tc);
    tc = tcp_accept(tl, 2000);
    CHECK(tc >= 0);
    CHECK(wait_state(0, FWD_STATE_SENDING, 2000));
    CHECK(wait_state(1, FWD_STATE_SENDING, 2000));
    ais_fwd_sentence(S1);
    CHECK(strcmp(udp_recv(udp, 1000), S1 "\r\n") == 0);
    CHECK(strcmp(tcp_read(tc, strlen(S1) + 2, 1000), S1 "\r\n") == 0);

    // A settings change moves destination 1 to another port, live.
    set_dest(0, true, FWD_UDP, "127.0.0.1", up2);
    usleep(500000);
    CHECK(wait_state(0, FWD_STATE_SENDING, 2000));
    ais_fwd_sentence(S1);
    CHECK(strcmp(udp_recv(udp2, 1000), S1 "\r\n") == 0);
    CHECK(strcmp(udp_recv(udp, 300), "") == 0);
    CHECK(strcmp(tcp_read(tc, strlen(S1) + 2, 1000), S1 "\r\n") == 0);

    // Turned on without an address; then TCP to a port nobody listens on.
    set_dest(2, true, FWD_UDP, "", 0);
    CHECK(wait_state(2, FWD_STATE_NOT_CONFIGURED, 2000));
    set_dest(2, true, FWD_TCP, "127.0.0.1", closed_port);
    CHECK(wait_state(2, FWD_STATE_ERROR, 2000));
    CHECK(strcmp(status(2).error, "connection refused") == 0);
    // ...which doesn't hold up the others.
    ais_fwd_sentence(S1);
    CHECK(strcmp(udp_recv(udp2, 1000), S1 "\r\n") == 0);
    CHECK(strcmp(tcp_read(tc, strlen(S1) + 2, 1000), S1 "\r\n") == 0);

    // Turned off.
    set_dest(1, false, FWD_TCP, "localhost", tp);
    CHECK(wait_state(1, FWD_STATE_OFF, 2000));
    CHECK(strcmp(tcp_read(tc, 1, 1000), "") == 0); // the connection was closed

    // ---- TCP server ----
    int spare = listen_on(SOCK_STREAM, &sp);
    close(spare); // a free port for the server
    set_server(true, sp);
    CHECK(wait_server(FWD_STATE_SENDING, 2000));
    int c1 = tcp_connect(sp), c2 = tcp_connect(sp);
    CHECK(c1 >= 0 && c2 >= 0);
    CHECK(wait_clients(2, 2000));
    srv_status_t ss;
    ais_fwd_get_server_status(SRV_TCP, &ss);
    int seen = 0;
    for (int i = 0; i < SRV_CLIENTS_MAX; i++) {
        if (ss.client[i].connected_us) seen += strcmp(ss.client[i].addr, "127.0.0.1") == 0;
    }
    CHECK(seen == 2);

    // Both clients get each message, a two-part one whole and in order.
    ais_fwd_sentence(S1);
    ais_fwd_sentence(T5A);
    ais_fwd_sentence(T5B);
    CHECK(strcmp(tcp_read(c1, strlen(all), 1000), all) == 0);
    CHECK(strcmp(tcp_read(c2, strlen(all), 1000), all) == 0);
    usleep(100000);
    ais_fwd_get_server_status(SRV_TCP, &ss);
    CHECK(ss.sent == 6 && ss.dropped == 0);

    // One goes away: noticed, and the other carries on.
    close(c1);
    CHECK(wait_clients(1, 2000));
    ais_fwd_sentence(S1);
    CHECK(strcmp(tcp_read(c2, strlen(S1) + 2, 1000), S1 "\r\n") == 0);

    // A client gets messages only from when it connects.
    c1 = tcp_connect(sp);
    CHECK(wait_clients(2, 2000));
    CHECK(strcmp(tcp_read(c1, 1, 300), "") == 0);

    // Four slots: a fifth is turned away.
    int c3 = tcp_connect(sp), c4 = tcp_connect(sp);
    CHECK(wait_clients(4, 2000));
    int c5 = tcp_connect(sp);
    CHECK(strcmp(tcp_read(c5, 1, 1000), "") == 0); // closed straight away
    ais_fwd_get_server_status(SRV_TCP, &ss);
    CHECK(ss.refused == 1 && ss.nclients == 4);
    close(c5);
    ais_fwd_sentence(S1);
    for (int i = 0; i < 4; i++) {
        int c = (int[]){c1, c2, c3, c4}[i];
        CHECK(strcmp(tcp_read(c, strlen(S1) + 2, 1000), S1 "\r\n") == 0);
    }

    // The port taken by something else: an error, not a crash.
    int squat = listen_on(SOCK_STREAM, &qp);
    set_server(true, qp);
    CHECK(wait_server(FWD_STATE_ERROR, 2000));
    ais_fwd_get_server_status(SRV_TCP, &ss);
    CHECK(strcmp(ss.error, "port already in use") == 0);
    CHECK(strcmp(tcp_read(c2, 1, 1000), "") == 0); // moving port closed the old clients
    close(squat);

    // Back on the free port; then Wi-Fi drops and returns.
    set_server(true, sp);
    CHECK(wait_server(FWD_STATE_SENDING, 2000));
    int c6 = tcp_connect(sp);
    CHECK(wait_clients(1, 2000));
    s_has_ip = false;
    CHECK(wait_server(FWD_STATE_WAITING_NETWORK, 2000));
    CHECK(strcmp(tcp_read(c6, 1, 1000), "") == 0);
    s_has_ip = true;
    CHECK(wait_server(FWD_STATE_SENDING, 2000));
    int c7 = tcp_connect(sp);
    CHECK(wait_clients(1, 2000));
    ais_fwd_sentence(S1);
    CHECK(strcmp(tcp_read(c7, strlen(S1) + 2, 1000), S1 "\r\n") == 0);

    // Turned off: the client is closed, and nothing listens.
    set_server(false, sp);
    CHECK(wait_server(FWD_STATE_OFF, 2000));
    CHECK(strcmp(tcp_read(c7, 1, 1000), "") == 0);
    CHECK(tcp_connect(sp) < 0);
    close(c1), close(c2), close(c3), close(c4), close(c6), close(c7);

    // ---- WebSocket server ----
    uint16_t wp;
    spare = listen_on(SOCK_STREAM, &wp);
    close(spare);
    set_server(true, sp); // both servers at once
    set_ws(true, wp);
    CHECK(wait_ws(FWD_STATE_SENDING, 0, 2000));
    CHECK(wait_server(FWD_STATE_SENDING, 2000));
    int t1 = tcp_connect(sp);
    CHECK(wait_clients(1, 2000));
    int w1 = ws_connect(wp);
    CHECK(wait_ws(FWD_STATE_SENDING, 1, 2000));

    // A frame for each message, a two-part one whole;
    // the TCP client gets the bare lines.
    ais_fwd_sentence(S1);
    ais_fwd_sentence(T5A);
    ais_fwd_sentence(T5B);
    CHECK(strcmp(ws_text(w1, 1000), S1 "\r\n") == 0);
    CHECK(strcmp(ws_text(w1, 1000), T5A "\r\n" T5B "\r\n") == 0);
    CHECK(strcmp(tcp_read(t1, strlen(all), 1000), all) == 0);
    usleep(100000);
    CHECK(ws_status().sent == 3 && ws_status().dropped == 0);

    // Its ping is answered with the same payload; what it says is ignored,
    // even in a longer frame.
    char big[500];
    memset(big, 'x', sizeof(big));
    int op;
    ws_send(w1, 0x1, big, sizeof(big));
    ws_send(w1, 0x9, "hello", 5);
    const char *p;
    do p = ws_read(w1, &op, 1000); while (op == 0x9);
    CHECK(op == 0xA && strcmp(p, "hello") == 0);

    // Its close is answered, and the slot freed.
    ws_send(w1, 0x8, "\x03\xe8", 2);
    do p = ws_read(w1, &op, 1000); while (op == 0x9);
    CHECK(op == 0x8 && memcmp(p, "\x03\xe8", 2) == 0);
    CHECK(wait_ws(FWD_STATE_SENDING, 0, 2000));
    close(w1);

    // A plain web request gets an HTTP answer; a client that breaks the
    // protocol (an unmasked frame) is dropped.
    int w2 = tcp_connect(wp);
    send(w2, "GET / HTTP/1.1\r\nHost: x\r\n\r\n", 27, 0);
    CHECK(strncmp(tcp_read(w2, 1000, 1000), "HTTP/1.1 426 ", 13) == 0);
    close(w2);
    w2 = ws_connect(wp);
    send(w2, "\x81\x02hi", 4, 0);
    CHECK(wait_ws(FWD_STATE_SENDING, 0, 2000));
    close(w2);

    // One that answers pings stays; one that doesn't is dropped after three
    // times the ping interval (1 s here).
    w1 = ws_connect(wp);
    w2 = ws_connect(wp);
    CHECK(wait_ws(FWD_STATE_SENDING, 2, 2000));
    for (int t = 0, pings = 0; t < 50; t++) {
        ws_read(w1, &op, 100);
        if (op == 0x9) ws_send(w1, 0xA, "", 0), pings++;
        if (t == 49) CHECK(pings >= 2);
    }
    CHECK(wait_ws(FWD_STATE_SENDING, 1, 1000));
    ais_fwd_sentence(S1);
    CHECK(strcmp(ws_text(w1, 1000), S1 "\r\n") == 0);

    // Turned off: closed, and the TCP server carries on.
    set_ws(false, wp);
    CHECK(wait_ws(FWD_STATE_OFF, 0, 2000));
    CHECK(tcp_connect(wp) < 0);
    tcp_read(t1, strlen(S1) + 2, 1000);
    ais_fwd_sentence(S1);
    CHECK(strcmp(tcp_read(t1, strlen(S1) + 2, 1000), S1 "\r\n") == 0);
    close(w1), close(w2), close(t1);

    if (failures) {
        printf("%d failure(s)\n", failures);
        return 1;
    }
    printf("all retransmit tests passed\n");
    return 0;
}
