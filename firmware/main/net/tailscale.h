// Tailscale client (MicroLink): joins the tailnet with the auth key saved from
// the web page's Network tab (settings_get_ts_key), while Tailscale is switched
// on there. Without a key it does nothing. On the tailnet the display gets a
// 100.x address on its own network interface, so the config page and the TCP
// server answer there too.

#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef struct {
    const char *state;  // "off" (switched off or no key), "waiting for network", "stopping", "connecting", "registering",
                        // "connected", "reconnecting", "error", "auth failed", "needs login"
    char ip[16];        // 100.x.y.z once connected, else ""
    int peers;
} tailscale_status_t;

// Call once at start-up, after wifi_mgr_start() and settings_init(). Joins once
// the station has an address, and follows the settings after that.
void tailscale_start(void);
void tailscale_get_status(tailscale_status_t *out);
