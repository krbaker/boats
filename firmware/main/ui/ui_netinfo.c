// Network and settings screen (opened by holding a finger on the screen for
// 10 s): the Network tab here, the settings tabs in ui_settings.c.

#include <stdio.h>
#include <string.h>

#include "ais_fwd.h"
#include "mdns_adv.h"
#include "nmea_client.h"
#include "sdr_probe.h"
#include "settings.h"
#include "tailscale.h"
#include "tide.h"
#include "ui.h"
#include "vessel_db.h"
#include "wifi_mgr.h"

#define CONFIRM_TIMEOUT_MS 4000
#define TABS_W             UI_PX(540)  // the tab box; its corners just fit inside the round screen
#define TABS_H             UI_PX(560)
#define TABS_Y             (-16)   // offset of its centre from the screen's

static lv_obj_t *s_scr, *s_tabs, *s_info, *s_ap_box, *s_ap_ssid, *s_ap_pass, *s_ap_url, *s_ap_btn, *s_ap_lbl;
static lv_obj_t *s_pass_cap, *s_pass_btn, *s_ts_sw;
static uint32_t s_pass_confirm_since; // 0 = not awaiting confirmation of a new AP password
static uint32_t s_ts_refused;         // lv_tick a switch-on was refused (no auth key), 0 = none

static void back_cb(lv_event_t *e)
{
    ui_show_map();
}

static void set_pass_confirm(bool on)
{
    s_pass_confirm_since = on ? lv_tick_get() | 1 : 0;
    lv_label_set_text(s_pass_cap, on ? "Tap " LV_SYMBOL_REFRESH " again for a new password" : "Password");
    lv_obj_set_style_text_color(s_pass_cap, on ? UI_COLOR_BAD : UI_COLOR_MUTED, 0);
    lv_obj_set_style_bg_color(s_pass_btn, on ? UI_COLOR_BAD : UI_COLOR_PANEL, 0);
}

// A new access-point password (it restarts the AP, so confirm first).
static void new_pass_cb(lv_event_t *e)
{
    if (!s_pass_confirm_since) {
        set_pass_confirm(true);
        return;
    }
    set_pass_confirm(false);
    wifi_mgr_new_ap_password();
}

// The access point (alongside the station) on or off.
static void ap_cb(lv_event_t *e)
{
    wifi_mgr_status_t w;
    wifi_mgr_get_status(&w);
    wifi_mgr_ap(!w.ap_active);
}

static bool ts_key_saved(void)
{
    char key[TS_KEY_MAX];
    settings_get_ts_key(key);
    bool set = key[0] != '\0';
    memset(key, 0, sizeof(key));
    return set;
}

// Tailscale on or off. The auth key is pasted on the web page, so without one
// the switch stays off.
static void ts_cb(lv_event_t *e)
{
    lv_obj_t *sw = lv_event_get_target(e);
    bool on = lv_obj_has_state(sw, LV_STATE_CHECKED);
    if (on && !ts_key_saved()) {
        lv_obj_remove_state(sw, LV_STATE_CHECKED);
        s_ts_refused = lv_tick_get() | 1;
        return;
    }
    s_ts_refused = 0;
    settings_t cfg;
    settings_get(&cfg);
    cfg.ts_enabled = on;
    settings_set(&cfg);
}

static const char *net_text(const wifi_mgr_status_t *w)
{
    switch (w->net) {
    case WIFI_NET_ONLINE: return "#3ccf7a online#";
    case WIFI_NET_PORTAL: return "#f5b13f captive portal (sign-in needed)#";
    case WIFI_NET_OFFLINE: return "#f2545b offline#";
    default: return "checking...";
    }
}

static void refresh(void)
{
    wifi_mgr_status_t w;
    wifi_mgr_get_status(&w);
    nmea_status_t n;
    nmea_client_get_status(&n);
    tide_status_t t;
    tide_get_status(&t);

    if (s_pass_confirm_since && lv_tick_elaps(s_pass_confirm_since) > CONFIRM_TIMEOUT_MS) set_pass_confirm(false);

    char buf[896];
    int len = 0;
    char host[64];
    mdns_adv_hostname(host, sizeof(host));
    if (w.state == WIFI_MGR_STA_CONNECTED) {
        len += snprintf(buf + len, sizeof(buf) - len,
                        "Wi-Fi: #3ccf7a %s#  (%d dBm)\nIP address: #3fa7f5 %s#  /  %s\nGateway: %s\nMAC: %s\n"
                        "Internet: %s\nSettings: http://%s/",
                        w.sta_ssid, w.rssi, w.sta_ip, w.sta_netmask, w.sta_gw, w.sta_mac, net_text(&w), w.sta_ip);
        if (host[0]) len += snprintf(buf + len, sizeof(buf) - len, "  or  http://%s.local/", host);
        len += snprintf(buf + len, sizeof(buf) - len, "\n");
    } else if (w.state == WIFI_MGR_STA_CONNECTING) {
        len += snprintf(buf + len, sizeof(buf) - len, "Wi-Fi: #f5b13f connecting to %s...#\nMAC: %s\n", w.sta_ssid,
                        w.sta_mac);
    } else {
        len += snprintf(buf + len, sizeof(buf) - len, "Wi-Fi: #f5b13f no network set up#\n");
    }

    // Tailscale: its state (as on the web page), or why the switch won't turn on.
    settings_t cfg;
    settings_get(&cfg);
    tailscale_status_t ts;
    tailscale_get_status(&ts);
    if (s_ts_refused && lv_tick_elaps(s_ts_refused) > CONFIRM_TIMEOUT_MS) s_ts_refused = 0;
    if (s_ts_refused) {
        len += snprintf(buf + len, sizeof(buf) - len, "Tailscale: #f2545b paste an auth key on the web page first#\n");
    } else if (strcmp(ts.state, "off") != 0) {
        const char *c = strcmp(ts.state, "connected") == 0 ? "3ccf7a"
                        : (strstr(ts.state, "error") || strstr(ts.state, "failed") || strstr(ts.state, "login")) ? "f2545b"
                                                                                                                 : "f5b13f";
        if (ts.ip[0]) {
            len += snprintf(buf + len, sizeof(buf) - len, "Tailscale: #%s %s#  #3fa7f5 %s#, %d peer%s\n", c, ts.state,
                            ts.ip, ts.peers, ts.peers == 1 ? "" : "s");
        } else {
            len += snprintf(buf + len, sizeof(buf) - len, "Tailscale: #%s %s#\n", c, ts.state);
        }
    } else if (cfg.ts_enabled && !ts_key_saved()) {
        len += snprintf(buf + len, sizeof(buf) - len, "Tailscale: #f5b13f no auth key (paste one on the web page)#\n");
    }
    bool ts_on = cfg.ts_enabled && !s_ts_refused;
    if (lv_obj_has_state(s_ts_sw, LV_STATE_CHECKED) != ts_on) lv_obj_set_state(s_ts_sw, LV_STATE_CHECKED, ts_on);

    lv_obj_set_hidden(s_ap_box, !w.ap_active);
    if (w.ap_active) {
        lv_label_set_text(s_ap_ssid, w.ap_ssid);
        if (strcmp(lv_label_get_text(s_ap_pass), w.ap_pass) != 0) lv_label_set_text(s_ap_pass, w.ap_pass);
        lv_label_set_text_fmt(s_ap_url, "then open  http://%s/", w.ap_ip);
    }
    // With no network set up the AP stays on: it's the only way in.
    char bl[40] = "Enable AP";
    if (w.ap_active && w.ap_left_s) snprintf(bl, sizeof(bl), "Disable AP (%u min left)", (w.ap_left_s + 59) / 60);
    else if (w.ap_active) strcpy(bl, "AP on");
    if (strcmp(lv_label_get_text(s_ap_lbl), bl) != 0) lv_label_set_text(s_ap_lbl, bl);
    if (w.ap_active && !w.ap_left_s) lv_obj_add_state(s_ap_btn, LV_STATE_DISABLED);
    else lv_obj_remove_state(s_ap_btn, LV_STATE_DISABLED);

    len += snprintf(buf + len, sizeof(buf) - len, "\nAIS: %s%s%s", nmea_state_str(n.state),
                    n.host[0] ? " to " : "", n.host);
    if (n.host[0]) len += snprintf(buf + len, sizeof(buf) - len, ":%u", n.port);
    if (n.state != NMEA_STATE_CONNECTED && n.last_error[0]) {
        len += snprintf(buf + len, sizeof(buf) - len, "\n(%s)", n.last_error);
    }
    len += snprintf(buf + len, sizeof(buf) - len, "\n%lu messages, %d vessels", (unsigned long)n.stats.reports,
                    vessel_db_count());
    sdr_status_t r;
    sdr_get_status(&r);
    if (r.state != SDR_OFF) {
        len += snprintf(buf + len, sizeof(buf) - len, "\nRTL-SDR: %s", sdr_state_str(r.state));
        if (r.state == SDR_READY || r.state == SDR_CAPTURING) {
            len += snprintf(buf + len, sizeof(buf) - len, ", %lu packets, CPU %.0f%%",
                            (unsigned long)(r.demod.packets[0] + r.demod.packets[1]), r.cpu_pct);
        }
    }
    // Retransmit: one line, plus the first problem if a destination isn't sending.
    int on = 0, sending = 0;
    char problem[64] = "";
    for (int i = 0; i < FWD_DEST_MAX; i++) {
        fwd_status_t fs;
        ais_fwd_get_status(i, &fs);
        if (fs.state == FWD_STATE_OFF) continue;
        on++;
        if (fs.state == FWD_STATE_SENDING) sending++;
        else if (!problem[0]) snprintf(problem, sizeof(problem), "%d: %s", i + 1, fs.error[0] ? fs.error : ais_fwd_state_str(fs.state));
    }
    if (on) {
        len += snprintf(buf + len, sizeof(buf) - len, "\nRetransmit: sending to %d of %d", sending, on);
        if (problem[0]) len += snprintf(buf + len, sizeof(buf) - len, "\n(%s)", problem);
    }
    for (int i = 0; i < SRV_COUNT; i++) {
        const char *name = i == SRV_WS ? "WebSocket" : "TCP";
        srv_status_t ss;
        ais_fwd_get_server_status(i, &ss);
        if (ss.state == FWD_STATE_SENDING) {
            len += snprintf(buf + len, sizeof(buf) - len, "\n%s server: port %u, %d client%s", name, ss.port, ss.nclients,
                            ss.nclients == 1 ? "" : "s");
        } else if (ss.state != FWD_STATE_OFF) {
            len += snprintf(buf + len, sizeof(buf) - len, "\n%s server: %s", name,
                            ss.error[0] ? ss.error : ais_fwd_server_state_str(ss.state));
        }
    }
    if (t.station[0]) {
        len += snprintf(buf + len, sizeof(buf) - len, "\nTide station: %s %s", t.station, t.station_name);
    }
    if (strcmp(lv_label_get_text(s_info), buf) != 0) lv_label_set_text(s_info, buf);
}

static void timer_cb(lv_timer_t *tm)
{
    if (lv_screen_active() != s_scr) return;
    refresh();
    ui_settings_refresh();
}

static lv_obj_t *centered_label(lv_obj_t *parent, const lv_font_t *font, lv_color_t color)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_obj_set_width(l, lv_pct(100));
    lv_obj_set_style_text_align(l, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(l, font, 0);
    lv_obj_set_style_text_color(l, color, 0);
    lv_label_set_text(l, "");
    return l;
}

lv_obj_t *ui_netinfo_create(void)
{
    s_scr = lv_obj_create(NULL);
    lv_obj_set_style_bg_color(s_scr, UI_COLOR_BG, 0);
    lv_obj_set_scrollable(s_scr, false);

    s_tabs = lv_tabview_create(s_scr);
    lv_obj_set_size(s_tabs, TABS_W, TABS_H);
    lv_obj_align(s_tabs, LV_ALIGN_CENTER, 0, TABS_Y);
    lv_obj_set_style_bg_color(s_tabs, UI_COLOR_BG, 0);
    lv_obj_set_style_radius(s_tabs, 24, 0);
    lv_obj_set_style_clip_corner(s_tabs, true, 0);
    lv_tabview_set_tab_bar_size(s_tabs, 52);
    // Tabs switch from the tab bar only, so drags on the slider don't swipe tabs.
    lv_obj_set_scrollable(lv_tabview_get_content(s_tabs), false);
    lv_obj_t *bar = lv_tabview_get_tab_bar(s_tabs);
    lv_obj_set_style_bg_color(bar, UI_COLOR_PANEL, 0);
    // Six tabs: on a smaller screen they only fit in the smaller font.
    lv_obj_set_style_text_font(bar, UI_SIZE < 800 ? &lv_font_montserrat_16 : &lv_font_montserrat_20, 0);

    // Network: what it's connected to, and the access point.
    lv_obj_t *tab = lv_tabview_add_tab(s_tabs, "Network");
    lv_obj_set_flex_flow(tab, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(tab, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_hor(tab, 16, 0);
    lv_obj_set_style_pad_ver(tab, 16, 0);
    lv_obj_set_style_pad_row(tab, 14, 0);

    // Access-point credentials, at the top while the access point is on.
    s_ap_box = lv_obj_create(tab);
    lv_obj_remove_style_all(s_ap_box);
    lv_obj_set_size(s_ap_box, lv_pct(100), LV_SIZE_CONTENT);
    lv_obj_set_flex_flow(s_ap_box, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(s_ap_box, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_row(s_ap_box, 6, 0);
    lv_label_set_text(centered_label(s_ap_box, &lv_font_montserrat_20, UI_COLOR_MUTED), "Join Wi-Fi network");
    s_ap_ssid = centered_label(s_ap_box, &lv_font_montserrat_32, UI_COLOR_TEXT);
    s_pass_cap = centered_label(s_ap_box, &lv_font_montserrat_20, UI_COLOR_MUTED);

    // The password with a new-password button to its right, and an empty
    // spacer as wide on its left so the password stays centred.
    lv_obj_t *row = lv_obj_create(s_ap_box);
    lv_obj_remove_style_all(row);
    lv_obj_set_size(row, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
    lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(row, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(row, 20, 0);
    lv_obj_t *spacer = lv_obj_create(row);
    lv_obj_remove_style_all(spacer);
    lv_obj_set_size(spacer, 56, 56);
    s_ap_pass = centered_label(row, &lv_font_montserrat_48, UI_COLOR_WARN);
    lv_obj_set_width(s_ap_pass, LV_SIZE_CONTENT);
    s_pass_btn = ui_round_button(row, LV_SYMBOL_REFRESH, 56, 56);
    lv_obj_add_event_cb(s_pass_btn, new_pass_cb, LV_EVENT_CLICKED, NULL);
    set_pass_confirm(false);

    s_ap_url = centered_label(s_ap_box, &lv_font_montserrat_24, UI_COLOR_ACCENT);
    lv_obj_set_hidden(s_ap_box, true);

    s_info = centered_label(tab, &lv_font_montserrat_20, UI_COLOR_TEXT);
    lv_label_set_recolor(s_info, true);
    lv_obj_set_style_text_line_space(s_info, 6, 0);

    // Tailscale on/off, as wide as the AP button below it.
    lv_obj_t *ts_row = lv_obj_create(tab);
    lv_obj_remove_style_all(ts_row);
    lv_obj_set_size(ts_row, 320, LV_SIZE_CONTENT);
    lv_obj_set_flex_flow(ts_row, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(ts_row, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_t *ts_lbl = lv_label_create(ts_row);
    lv_label_set_text(ts_lbl, "Tailscale");
    lv_obj_set_style_text_font(ts_lbl, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(ts_lbl, UI_COLOR_TEXT, 0);
    s_ts_sw = lv_switch_create(ts_row);
    lv_obj_set_size(s_ts_sw, 70, 38);
    lv_obj_set_style_bg_color(s_ts_sw, UI_COLOR_PANEL, LV_PART_MAIN);
    lv_obj_set_style_bg_color(s_ts_sw, UI_COLOR_ACCENT, LV_PART_INDICATOR | LV_STATE_CHECKED);
    lv_obj_add_event_cb(s_ts_sw, ts_cb, LV_EVENT_VALUE_CHANGED, NULL);

    s_ap_btn = ui_round_button(tab, "", 320, 64);
    s_ap_lbl = lv_obj_get_child(s_ap_btn, 0);
    lv_obj_set_style_text_font(s_ap_lbl, &lv_font_montserrat_20, 0);
    lv_obj_set_style_opa(s_ap_btn, LV_OPA_50, LV_STATE_DISABLED);
    lv_obj_add_event_cb(s_ap_btn, ap_cb, LV_EVENT_CLICKED, NULL);

    ui_settings_build(s_tabs);
    // Each tab as wide as its name needs (equal widths cut "Retransmit" short).
    for (uint32_t i = 0; i < lv_obj_get_child_count(bar); i++) {
        lv_obj_t *b = lv_obj_get_child(bar, i);
        lv_obj_set_style_text_color(b, UI_COLOR_TEXT, 0);
        lv_obj_set_style_pad_hor(b, 4, 0);
        lv_obj_t *l = lv_obj_get_child(b, 0);
        if (l) lv_obj_set_flex_grow(b, (uint8_t)(strlen(lv_label_get_text(l)) + 3));
    }

    lv_obj_t *back = ui_round_button(s_scr, LV_SYMBOL_LEFT " Map", 160, 64);
    lv_obj_align(back, LV_ALIGN_BOTTOM_MID, 0, -28);
    lv_obj_add_event_cb(back, back_cb, LV_EVENT_CLICKED, NULL);

    lv_timer_create(timer_cb, 1000, NULL);
    return s_scr;
}

void ui_netinfo_on_show(void)
{
    set_pass_confirm(false);
    s_ts_refused = 0;
    refresh();
    ui_settings_refresh();
}
