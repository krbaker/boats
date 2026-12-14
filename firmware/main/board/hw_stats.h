// Hardware readings for the Debug tab: why the board last reset, the chip's
// temperature, and the microSD card's link, state and errors. The P4 can't
// measure its own supply voltages; a brownout reset is the nearest thing.

#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef struct {
    bool present;
    char name[8];               // from the card's CID
    uint64_t size_bytes;
    int freq_khz;               // the bus clock it's actually running at
    int bus_width;              // 1, 4 or 8 bits
    bool status_ok;             // the card answered a status request (CMD13)
    int state;                  // its R1 state: 4 tran (ready), 6 rcv (stuck mid-write), ...
    const char *state_name;
    uint32_t status;            // the whole R1 status word
    uint32_t write_errors;      // failed sector writes and reads since boot
    uint32_t read_errors;
    int64_t last_error_us;      // esp_timer time of the last one, 0 if none
    int last_error;             // its esp_err_t
} hw_sd_stats_t;

// Starts the temperature sensor. Call once at boot.
void hw_stats_init(void);

// Why the last run ended, as text: "power on", "brownout", "crash", ...
const char *hw_stats_reset_reason(void);

// The chip's temperature; false if the sensor isn't running.
bool hw_stats_temp_c(float *out);

// Asks the card for its status, so this does a bus transaction.
void hw_stats_sd(hw_sd_stats_t *out);
