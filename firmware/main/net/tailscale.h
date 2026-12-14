// Tailscale client (MicroLink), a test: joins the tailnet with the auth key set
// in menuconfig (MicroLink V2 Configuration → Credentials → Tailscale Auth Key,
// kept in the git-ignored sdkconfig). With no key it does nothing and costs no
// RAM. On the tailnet the display gets a 100.x address on its own network
// interface, so the config page and the TCP server answer there too.

#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef struct {
    const char *state;  // "off" (no auth key), "waiting for network", "connecting", "registering",
                        // "connected", "reconnecting", "error", "auth failed", "needs login"
    char ip[16];        // 100.x.y.z once connected, else ""
    int peers;
} tailscale_status_t;

// Call once at start-up, after wifi_mgr_start(). Joins once the station has an
// address.
void tailscale_start(void);
void tailscale_get_status(tailscale_status_t *out);
