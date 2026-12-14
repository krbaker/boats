#include "tailscale.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "microlink.h"
#include "sdkconfig.h"
#include "settings.h"
#include "wifi_mgr.h"

static const char *TAG = "tailscale";

static microlink_t *s_ml;
static volatile bool s_waiting; // started, but the station has no address yet

static const char *state_str(microlink_state_t s)
{
    switch (s) {
    case ML_STATE_IDLE: return "idle";
    case ML_STATE_WIFI_WAIT: return "waiting for network";
    case ML_STATE_CONNECTING: return "connecting";
    case ML_STATE_REGISTERING: return "registering";
    case ML_STATE_CONNECTED: return "connected";
    case ML_STATE_RECONNECTING: return "reconnecting";
    case ML_STATE_ERROR: return "error";
    case ML_STATE_AUTH_FAILED: return "auth failed";
    case ML_STATE_NEEDS_LOGIN: return "needs login";
    }
    return "?";
}

static void on_state(microlink_t *ml, microlink_state_t state, void *arg)
{
    if (state == ML_STATE_CONNECTED) {
        char ip[16];
        microlink_ip_to_str(microlink_get_vpn_ip(ml), ip);
        ESP_LOGI(TAG, "connected: %s", ip);
    } else {
        ESP_LOGI(TAG, "%s", state_str(state));
    }
}

// MicroLink starts once the station has an address. Its own tasks are created
// by microlink_start(); this one only waits, then ends.
static void start_task(void *arg)
{
    while (!wifi_mgr_has_ip()) vTaskDelay(pdMS_TO_TICKS(1000));

    // On the tailnet under the same name as on the local network (Network tab).
    static char name[32];
    settings_t *cfg = malloc(sizeof(*cfg));
    if (cfg) {
        settings_get(cfg);
        strlcpy(name, cfg->mdns_name, sizeof(name));
        free(cfg);
    }
    const microlink_config_t mc = {
        .auth_key = CONFIG_ML_TAILSCALE_AUTH_KEY,
        .device_name = name[0] ? name : NULL, // NULL: MicroLink's esp32-XXYYZZ
        .enable_derp = true,
        .enable_stun = true,
        .enable_disco = true,
        .max_peers = CONFIG_ML_MAX_PEERS,
        .wifi_tx_power_dbm = 0, // leave the Wi-Fi chip's power alone (it's the C6's, via esp_hosted)
    };
    ESP_LOGI(TAG, "joining the tailnet as %s (internal RAM free %u)", name[0] ? name : "(default name)",
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    microlink_t *ml = microlink_init(&mc);
    if (!ml) {
        ESP_LOGE(TAG, "microlink_init failed");
    } else {
        microlink_set_state_callback(ml, on_state, NULL);
        esp_err_t err = microlink_start(ml);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "microlink_start: %s", esp_err_to_name(err));
            microlink_destroy(ml);
        } else {
            s_ml = ml;
            ESP_LOGI(TAG, "started (internal RAM free %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
        }
    }
    s_waiting = false;
    vTaskDeleteWithCaps(NULL);
}

void tailscale_start(void)
{
    if (!CONFIG_ML_TAILSCALE_AUTH_KEY[0]) {
        ESP_LOGI(TAG, "no auth key set (menuconfig): off");
        return;
    }
    s_waiting = true;
    // Core 0: core 1 is the SDR decoder's (MicroLink pins two of its own tasks
    // there, below the decoder's priority).
    if (xTaskCreatePinnedToCoreWithCaps(start_task, "ts_start", 4096, NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) {
        s_waiting = false;
        ESP_LOGE(TAG, "could not start");
    }
}

void tailscale_get_status(tailscale_status_t *out)
{
    memset(out, 0, sizeof(*out));
    if (!s_ml) {
        out->state = s_waiting ? "waiting for network" : CONFIG_ML_TAILSCALE_AUTH_KEY[0] ? "error" : "off";
        return;
    }
    microlink_state_t st = microlink_get_state(s_ml);
    out->state = state_str(st);
    if (st == ML_STATE_CONNECTED) microlink_ip_to_str(microlink_get_vpn_ip(s_ml), out->ip);
    out->peers = microlink_get_peer_count(s_ml);
}
