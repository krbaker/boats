#include "hw_stats.h"

#include <string.h>

#include "board.h"
#include "driver/temperature_sensor.h"
#include "esp_log.h"
#include "esp_memory_utils.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "sd_protocol_defs.h"
#include "sdmmc_cmd.h"

static const char *TAG = "hw_stats";

static temperature_sensor_handle_t s_tsens;

// Card sector errors, counted by wrapping IDF's sector read and write (the
// linker's --wrap, set in CMakeLists.txt): every FAT access goes through them,
// whoever made it. The Wi-Fi chip's SDIO traffic doesn't.
static volatile uint32_t s_write_errors, s_read_errors;
static volatile int64_t s_last_error_us;
static volatile int s_last_error;

esp_err_t __real_sdmmc_write_sectors(sdmmc_card_t *card, const void *src, size_t start_sector, size_t sector_count);
esp_err_t __real_sdmmc_read_sectors(sdmmc_card_t *card, void *dst, size_t start_sector, size_t sector_count);

// The last write that worked, logged with the first one that fails: the card
// can be left stuck by the write before the one that reports the error.
static struct {
    const void *src;
    size_t sector, count;
} s_last_ok;

static const char *where(const void *p)
{
    return esp_ptr_external_ram(p) ? "PSRAM" : esp_ptr_internal(p) ? "internal" : "other";
}

// Workaround: write one sector at a time. Multi-sector writes (CMD25) left
// the card stuck receiving data (R1 state 6, then every command illegal until
// power-off), on every card tried; single-sector writes (CMD24) never did.
// Likely cause, unproven: IDF 5.5.6 ends a multi-block write when its data is
// out and frees the SDMMC host, without waiting for the hardware's automatic
// stop (CMD12). ESP-Hosted's traffic to the Wi-Fi chip on slot 1 can then
// switch the shared host away mid-CMD12; the card sees a garbled stop
// (COM_CRC_ERROR) and never leaves rcv. Slower writes, but they work.
#define SD_SINGLE_SECTOR_WRITES 1

esp_err_t __wrap_sdmmc_write_sectors(sdmmc_card_t *card, const void *src, size_t start_sector, size_t sector_count)
{
    esp_err_t err = ESP_OK;
#if SD_SINGLE_SECTOR_WRITES
    for (size_t i = 0; i < sector_count && err == ESP_OK; i++) {
        err = __real_sdmmc_write_sectors(card, (const uint8_t *)src + i * card->csd.sector_size, start_sector + i, 1);
    }
#else
    err = __real_sdmmc_write_sectors(card, src, start_sector, sector_count);
#endif
    if (err == ESP_OK) {
        s_last_ok.src = src;
        s_last_ok.sector = start_sector;
        s_last_ok.count = sector_count;
        return err;
    }
    if (s_write_errors++ == 0) {
        ESP_LOGW(TAG, "first failed write: sector %u x %u from %p (%s, %u-byte aligned): %s",
                 (unsigned)start_sector, (unsigned)sector_count, src, where(src),
                 (unsigned)((uintptr_t)src & -(uintptr_t)src), esp_err_to_name(err));
        ESP_LOGW(TAG, "the write before it: sector %u x %u from %p (%s, %u-byte aligned)",
                 (unsigned)s_last_ok.sector, (unsigned)s_last_ok.count, s_last_ok.src, where(s_last_ok.src),
                 (unsigned)((uintptr_t)s_last_ok.src & -(uintptr_t)s_last_ok.src));
    }
    s_last_error = err;
    s_last_error_us = esp_timer_get_time();
    return err;
}

esp_err_t __wrap_sdmmc_read_sectors(sdmmc_card_t *card, void *dst, size_t start_sector, size_t sector_count)
{
    esp_err_t err = __real_sdmmc_read_sectors(card, dst, start_sector, sector_count);
    if (err != ESP_OK) {
        s_read_errors++;
        s_last_error = err;
        s_last_error_us = esp_timer_get_time();
    }
    return err;
}

void hw_stats_init(void)
{
    temperature_sensor_config_t cfg = TEMPERATURE_SENSOR_CONFIG_DEFAULT(-10, 80);
    esp_err_t err = temperature_sensor_install(&cfg, &s_tsens);
    if (err == ESP_OK) err = temperature_sensor_enable(s_tsens);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "temperature sensor: %s", esp_err_to_name(err));
        s_tsens = NULL;
    }
}

const char *hw_stats_reset_reason(void)
{
    switch (esp_reset_reason()) {
    case ESP_RST_POWERON:   return "power on";
    case ESP_RST_EXT:       return "reset pin";
    case ESP_RST_SW:        return "restarted by the firmware";
    case ESP_RST_PANIC:     return "crash";
    case ESP_RST_INT_WDT:   return "watchdog (interrupt)";
    case ESP_RST_TASK_WDT:  return "watchdog (task)";
    case ESP_RST_WDT:       return "watchdog";
    case ESP_RST_DEEPSLEEP: return "wake from deep sleep";
    case ESP_RST_BROWNOUT:  return "brownout (supply voltage dipped)";
    case ESP_RST_SDIO:      return "SDIO";
    case ESP_RST_USB:       return "USB";
    case ESP_RST_JTAG:      return "JTAG";
    case ESP_RST_EFUSE:     return "eFuse error";
    case ESP_RST_PWR_GLITCH: return "power glitch";
    case ESP_RST_CPU_LOCKUP: return "CPU lockup";
    default:                return "unknown";
    }
}

bool hw_stats_temp_c(float *out)
{
    return s_tsens && temperature_sensor_get_celsius(s_tsens, out) == ESP_OK;
}

static const char *state_name(int state)
{
    static const char *const names[] = {"idle", "ready", "ident", "stby", "tran (ready)", "data (sending)",
                                        "rcv (receiving data)", "prg (programming)", "dis"};
    return state >= 0 && state < (int)(sizeof(names) / sizeof(names[0])) ? names[state] : "?";
}

void hw_stats_sd(hw_sd_stats_t *out)
{
    memset(out, 0, sizeof(*out));
    out->write_errors = s_write_errors;
    out->read_errors = s_read_errors;
    out->last_error_us = s_last_error_us;
    out->last_error = s_last_error;

    sdmmc_card_t *card = board_sdcard();
    if (!card) return;
    out->present = true;
    strlcpy(out->name, card->cid.name, sizeof(out->name));
    out->size_bytes = (uint64_t)card->csd.capacity * card->csd.sector_size;
    out->freq_khz = card->real_freq_khz;
    out->bus_width = 1 << card->log_bus_width;

    // CMD13 (SEND_STATUS) is allowed in every data state, so it answers even
    // when the card is stuck mid-write; the host serialises it with FAT's own
    // commands and the Wi-Fi chip's. Asked at most every 10 s: the web page
    // polls often, and with the card stuck each FAT command holds the bus for
    // up to 5 s, so asking every time would stall the web server.
    static int64_t s_asked_us;
    static bool s_ok;
    static uint32_t s_status;
    int64_t now = esp_timer_get_time();
    if (!s_asked_us || now - s_asked_us >= 10 * 1000000LL) {
        s_asked_us = now;
        sdmmc_command_t cmd = {
            .opcode = MMC_SEND_STATUS,
            .arg = card->rca << 16,
            .flags = SCF_CMD_AC | SCF_RSP_R1,
            .timeout_ms = 1000,
        };
        s_ok = card->host.do_transaction(card->host.slot, &cmd) == ESP_OK && cmd.error == ESP_OK;
        s_status = cmd.response[0];
    }
    if (s_ok) {
        out->status_ok = true;
        out->status = s_status;
        out->state = MMC_R1_CURRENT_STATE_STATUS(s_status);
        out->state_name = state_name(out->state);
    }
}
