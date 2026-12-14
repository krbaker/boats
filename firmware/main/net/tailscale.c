#include "tailscale.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "microlink.h"
#include "sdkconfig.h"
#include "settings.h"
#include "wifi_mgr.h"

static const char *TAG = "tailscale";

// s_ml is swapped by ts_task alone; the lock keeps tailscale_get_status() from
// using one that's being destroyed.
static SemaphoreHandle_t s_lock;
static microlink_t *s_ml;
static const char *volatile s_idle_state = "off"; // shown while s_ml is NULL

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

static void stop(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    microlink_t *ml = s_ml;
    s_ml = NULL;
    xSemaphoreGive(s_lock);
    if (!ml) return;
    s_idle_state = "stopping";
    ESP_LOGI(TAG, "stopping");
    microlink_destroy(ml); // stops it first; frees it later itself if a task is slow to end
}

static void start(const char *key)
{
    // MicroLink keeps pointers to these until it's destroyed: static.
    static char s_key[TS_KEY_MAX];
    static char s_name[32];
    strlcpy(s_key, key, sizeof(s_key));
    settings_t *cfg = malloc(sizeof(*cfg));
    s_name[0] = '\0';
    if (cfg) {
        settings_get(cfg);
        strlcpy(s_name, cfg->mdns_name, sizeof(s_name)); // on the tailnet under its local network name
        free(cfg);
    }
    const microlink_config_t mc = {
        .auth_key = s_key,
        .device_name = s_name[0] ? s_name : NULL, // NULL: MicroLink's esp32-XXYYZZ
        .enable_derp = true,
        .enable_stun = true,
        .enable_disco = true,
        .max_peers = CONFIG_ML_MAX_PEERS,
        .wifi_tx_power_dbm = 0, // leave the Wi-Fi chip's power alone (it's the C6's, via esp_hosted)
    };
    ESP_LOGI(TAG, "joining the tailnet as %s (internal RAM free %u)", s_name[0] ? s_name : "(default name)",
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    microlink_t *ml = microlink_init(&mc);
    if (!ml) {
        ESP_LOGE(TAG, "microlink_init failed");
        s_idle_state = "error";
        return;
    }
    microlink_set_state_callback(ml, on_state, NULL);
    esp_err_t err = microlink_start(ml);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "microlink_start: %s", esp_err_to_name(err));
        microlink_destroy(ml);
        s_idle_state = "error";
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_ml = ml;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "started (internal RAM free %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
}

// Follows the settings: runs MicroLink while Tailscale is on and has a key,
// starting it once the station has an address; a new key or name restarts it.
static void ts_task(void *arg)
{
    EventGroupHandle_t ev = (EventGroupHandle_t)arg;
    bool restart = false;
    for (;;) {
        settings_t *cfg = malloc(sizeof(*cfg));
        char *key = malloc(TS_KEY_MAX);
        if (cfg && key) {
            settings_get(cfg);
            settings_get_ts_key(key);
            bool want = cfg->ts_enabled && key[0];
            if (s_ml && (!want || restart)) stop();
            if (!want) {
                s_idle_state = "off"; // switched off, or no key saved yet
            } else if (!s_ml) {
                if (wifi_mgr_has_ip()) start(key);
                else s_idle_state = "waiting for network";
            }
            memset(key, 0, TS_KEY_MAX);
        }
        free(key);
        free(cfg);
        // While waiting for an address, look again every second.
        EventBits_t bits = xEventGroupWaitBits(ev, SETTINGS_EV_TAILSCALE | SETTINGS_EV_NAME, pdTRUE, pdFALSE,
                                               s_ml ? portMAX_DELAY : pdMS_TO_TICKS(1000));
        restart = bits & (SETTINGS_EV_TAILSCALE | SETTINGS_EV_NAME);
    }
}

void tailscale_start(void)
{
    s_lock = xSemaphoreCreateMutex();
    EventGroupHandle_t ev = settings_subscribe();
    // Core 0: core 1 is the SDR decoder's (MicroLink pins two of its own tasks
    // there, below the decoder's priority). Stack in internal RAM: it reads and
    // MicroLink writes NVS, which turns off the cache PSRAM is reached through.
    if (xTaskCreatePinnedToCore(ts_task, "tailscale", 4096, ev, 3, NULL, 0) != pdPASS) {
        ESP_LOGE(TAG, "could not start");
    }
}

void tailscale_get_status(tailscale_status_t *out)
{
    memset(out, 0, sizeof(*out));
    if (!s_lock) { // not started yet
        out->state = "off";
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (!s_ml) {
        out->state = s_idle_state;
    } else {
        microlink_state_t st = microlink_get_state(s_ml);
        out->state = state_str(st);
        if (st == ML_STATE_CONNECTED) microlink_ip_to_str(microlink_get_vpn_ip(s_ml), out->ip);
        out->peers = microlink_get_peer_count(s_ml);
    }
    xSemaphoreGive(s_lock);
}
