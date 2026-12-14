#pragma once
// Host stand-in for main/board/board.h: map_store.c mounts the card through it.
#include "esp_err.h"
static inline esp_err_t board_sdcard_mount(void) { return ESP_OK; }
