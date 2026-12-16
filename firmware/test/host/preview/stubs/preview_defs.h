// Force-included into every preview compile (see build.sh).
#define LV_CONF_KCONFIG_EXTERNAL_INCLUDE "preview_sdkconfig.h"
#define MAP_ROOT "sd"  // build.sh links out/sd/ais_map to the chart set being previewed
#define UI_PREVIEW     // ui_map.c: ui_map_preview_pill(), for the preview's taps
