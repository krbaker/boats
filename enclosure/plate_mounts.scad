// Snap-in clips for the Bud NBX-10984-PL internal panel (NBF-32010 box family):
// one for an RTL-SDR Blog V3 standing on edge, one for the Waveshare
// ESP32-P4-WIFI6-POE-ETH and one for the ESP32-P4-WIFI6-DB. Use two clips per
// device, spaced along its length.
//
// Each clip is a flat profile, printed lying on its side (the profile on the
// bed), so every layer runs the full length of the pins and arms:
//   - two pins go down through the panel's square holes; barbs on their inner
//     faces hook toward each other under the panel. Each pin hangs from the
//     roof of a pocket in the base, so it bends over a longer length. The
//     pins lean slightly toward each other (pinch), so once in they press
//     against the inner edges of their holes and grip the web between them.
//   - two arms rise either side of the device and snap over it with a ramped
//     lip. Each arm is a tongue separated from the base by slots, so it bends
//     from near the bottom.
// The pins are thinner than the clip (pin_t) and sit flush with the bed side,
// so nothing overhangs.
//
// Profile coordinates: x across the clip, y up from the panel's top face
// (y = 0); the panel occupies y = -panel_t .. 0.
//
// Panel grid (measured): 2.2 mm square holes, 4.5 mm pitch, panel 3.15 mm
// thick at the holes.
// POE-ETH: 55 x 68 mm (Waveshare drawing); the clip spans the 55 mm width and
//   grips the two 68 mm edges.
// DB: 70 x 21 mm (Waveshare drawing), headers soldered pointing up; the clip
//   spans the 21 mm width, rests on a pedestal between the header rows and
//   its lips catch the top outer edge of the header strips.
// RTL-SDR V3: case faces bow outward: 11.5 mm thick at the long edges, 13 mm
//   in the middle (measured). The arms follow the bow, and the lips reach over
//   the top edge. Case width (standing height) 27.95 mm, measured.
//
// Printing: no supports. PETG is the better choice: the pins bend about 2%
// going in, which is near PLA's limit. Print the fit_test first.
//
// Exports: openscad -D 'part="sdr"' -o plate_mount_sdr.stl plate_mounts.scad
//          (likewise "poe", "db", "fit_test")

part = "assembly";      // "sdr", "poe", "db", "fit_test", "assembly"

/* [Panel grid] */
pitch = 4.5;            // hole centre to centre
hole = 2.2;             // square hole size
panel_t = 3.15;         // panel thickness at the holes

/* [Pins] */
pin_w = 1.6;            // across the clip (in the profile); pin_w + barb must pass the hole
pin_t = 2.0;            // pin thickness (extrusion direction, flush with the bed)
barb = 0.55;            // how far each barb reaches under the panel
barb_h = 2.0;           // length of the barb's lead-in ramp, down to the pin tip
pinch = 0.15;           // pins lean inward this much at the panel's underside
catch_gap = 0.1;        // barb catch sits this far below the panel's underside
pocket_h = 5.0;         // pins hang from this height inside the base: longer = more flexible
pocket_in = 0.5;        // pocket clearance on the pin's inner side
pocket_out = 0.9;       // pocket clearance on the outer side: room to bend outward
preload = 0.05;         // pins sit this much further in, to pull the clip down tight
wall_min = 1.2;         // minimum wall around pockets and slots

/* [Arms] */
arm_t = 1.6;            // arm thickness
slot_w = 0.8;           // slots that free the arms from the base
foot_h = 1.6;           // arms join the base this high up
lip_t = 1.0;            // vertical land above the lip's catch face
fit = 0.25;             // clearance each side of the device

/* [RTL-SDR Blog V3, standing on edge] */
sdr_t = 13.0;           // case thickness in the middle (measured)
sdr_edge_t = 11.5;      // case thickness at the long edges (measured)
sdr_h = 27.95;          // case width (stands vertical, measured)
sdr_squeeze = 0.3;      // arms sit this far inside the case on each side, to grip it
sdr_lip = 1.5;          // reach over the top edge
sdr_arm_t = 2.0;
sdr_w = 10;             // clip width (along the dongle)
sdr_base_w = 33;        // wider base, for a 28 mm tall dongle

/* [ESP32-P4-WIFI6-POE-ETH] */
poe_w = 55.0;           // board width spanned by the clip
pcb_t = 1.6;
poe_clear = 5.0;        // gap under the board, for through-hole leads
poe_ledge = 1.5;        // edge ledges the board rests on
poe_lip = 0.8;
poe_clip_w = 8;

/* [ESP32-P4-WIFI6-DB] */
db_w = 21.0;
db_clear = 3.5;         // gap under the board, for the header leads
db_header_h = 2.5;      // plastic header strip height above the board
db_pedestal = 14.0;     // support between the header rows (rows at 1.43 mm from each edge)
db_lip = 1.0;           // lip over the header strip (strip starts ~0.16 mm in from the edge, pins at 1.1 mm)
db_clip_w = 8;

$show_panel = false;    // assembly view only

$fn = 24;
eps = 0.01;
base_h = pocket_h + 2.0;

// ---------------------------------------------------------------- pins

// Pin centre offset from the clip centre for pins n pitches apart: the pin's
// inner face sits against the hole's inner edge, so the barb gets its full reach.
function pin_c(n) = n * pitch / 2 - hole / 2 + pin_w / 2 - preload;

// x ranges [a, b] (positive side) the pins' pockets must stay out of.
function pocket_lo(n) = pin_c(n) - pin_w / 2 - pocket_in;
function pocket_hi(n) = pin_c(n) + pin_w / 2 + pocket_out + pinch / panel_t * pocket_h;
function clear_of(n, keep_out) =
    len([for (k = keep_out) if (pocket_hi(n) + wall_min > k[0] && pocket_lo(n) - wall_min < k[1]) 1]) == 0;
function pick_n(half, keep_out) =
    max(concat([0], [for (n = [1:60]) if (pocket_lo(n) >= wall_min / 2 && pocket_hi(n) <= half - wall_min && clear_of(n, keep_out)) n]));

// Inward lean per mm: the pins (and their pockets) are skewed about y = 0, so
// the inner face meets the hole edge at the panel's top face, sits pinch
// further in at its underside, and the root sits a little further out.
lean = pinch / panel_t;
module leaned(xc) multmatrix([[1, xc > 0 ? lean : -lean, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]) children();

module pin_2d(xc) {
    d = xc > 0 ? -1 : 1;                    // inward direction
    xi = xc + d * pin_w / 2;                // inner face
    xo = xc - d * pin_w / 2;                // outer face
    yc = -(panel_t + catch_gap);
    yt = yc - barb_h;                       // pin tip
    // the tip's inner corner is cut back past the lean, so it still lands in the hole
    xt = xi - d * (lean * -yt + 0.15);
    leaned(xc) polygon([[xo, pocket_h + eps], [xi, pocket_h + eps], [xi, yc],
                        [xi + d * barb, yc], [xt, yt], [xo, yt]]);
}

module pocket_2d(xc) {
    d = xc > 0 ? 1 : -1;                    // outward direction
    lo = xc - d * (pin_w / 2 + pocket_in);
    hi = xc + d * (pin_w / 2 + pocket_out);
    leaned(xc) translate([min(lo, hi), -eps]) square([abs(hi - lo), pocket_h + eps]);
}

// ---------------------------------------------------------------- clip

// gap: inner width between the arms. rest: height the device sits at.
// hold: device height above rest up to the lip. lip: lip reach.
// support: "none" (sits on the base), "edges" (ledges), "center" (pedestal).
// half: half the base width (at least to the arms' outer faces).
// bulge: how far each arm bows outward mid-height, for a device with convex
// sides (gap is then the width at the device's top and bottom edges).
module clip(w, gap, rest, hold, lip, a_t, support, half, ledge = 1.5, ped = 10, bulge = 0) {
    g = gap / 2;
    arm_out = g + a_t;
    half_b = max(half, arm_out);
    y_lip = rest + hold + 0.15;
    top = y_lip + lip_t + lip * 1.5;
    keep = [[g - slot_w, arm_out]];
    n = pick_n(half_b, keep);
    assert(n > 0, "no grid spacing fits this clip: widen the base");
    pc = pin_c(n);
    if ($show_panel) panel_strip(half_b, n, w);
    echo(str("clip pins ", n, " holes apart (", n * pitch, " mm), base ", 2 * half_b, " mm wide, ", top, " mm tall"));

    // body
    linear_extrude(w) difference() {
        union() {
            translate([-half_b, 0]) square([2 * half_b, base_h]);
            for (s = [-1, 1]) mirror([s < 0 ? 1 : 0, 0]) {
                // arm (bowed to follow the device's sides) with ramped lip
                inner = concat([[g, 0]],
                    [for (i = [0:16]) let(y = rest + hold * i / 16)
                        [g + bulge * 4 * (i / 16) * (1 - i / 16), y]],
                    [[g, top]]);
                polygon(concat(inner, [for (i = [len(inner) - 1:-1:0]) inner[i] + [a_t, 0]]));
                polygon([[g + eps, y_lip], [g - lip, y_lip], [g - lip, y_lip + lip_t], [g + eps, y_lip + lip_t + lip * 1.5]]);
                if (support == "edges")
                    translate([g - slot_w - ledge, base_h - eps]) square([ledge, rest - base_h + eps]);
            }
            if (support == "center")
                translate([-ped / 2, base_h - eps]) square([ped, rest - base_h + eps]);
        }
        for (s = [-1, 1]) mirror([s < 0 ? 1 : 0, 0]) {
            translate([g - slot_w, foot_h]) square([slot_w, base_h]);
        }
        for (x = [-pc, pc]) pocket_2d(x);
    }
    // pins, flush with the bed side
    linear_extrude(pin_t) for (x = [-pc, pc]) pin_2d(x);
}

module sdr_clip()
    clip(sdr_w, sdr_edge_t - 2 * sdr_squeeze, base_h, sdr_h, sdr_lip, sdr_arm_t, "none", sdr_base_w / 2,
         bulge = (sdr_t - sdr_edge_t) / 2);

module poe_clip()
    clip(poe_clip_w, poe_w + 2 * fit, base_h + poe_clear, pcb_t, poe_lip, arm_t, "edges", 0, ledge = poe_ledge);

module db_clip()
    clip(db_clip_w, db_w + 2 * fit, base_h + db_clear, pcb_t + db_header_h, db_lip, arm_t, "center", 0, ped = db_pedestal);

// Short base with one pair of pins two holes apart: checks the snap fit.
module fit_test() {
    pc = pin_c(2);
    half = pocket_hi(2) + wall_min + 0.5;
    linear_extrude(6) difference() {
        translate([-half, 0]) square([2 * half, base_h]);
        for (x = [-pc, pc]) pocket_2d(x);
    }
    linear_extrude(pin_t) for (x = [-pc, pc]) pin_2d(x);
}

// ---------------------------------------------------------------- preview

// A strip of panel under a clip, holes lined up with its pins (assembly only).
module panel_strip(half, n, w) {
    off = n % 2 == 1 ? pitch / 2 : 0;
    k = ceil(half / pitch) + 1;
    color("lightgray", 0.6) difference() {
        translate([-k * pitch, -panel_t, -pitch]) cube([2 * k * pitch, panel_t, w + 2 * pitch]);
        for (i = [-k:k], j = [-1:ceil(w / pitch)])
            translate([i * pitch + off - hole / 2, -panel_t - 1, j * pitch + pin_t / 2 - hole / 2])
                cube([hole, panel_t + 2, hole]);
    }
}

if (part == "sdr") sdr_clip();
else if (part == "poe") poe_clip();
else if (part == "db") db_clip();
else if (part == "fit_test") fit_test();
else if (part == "assembly") {
    // the three clips standing on a patch of panel, as they'd sit in the box
    rotate([90, 0, 0]) {
        translate([-45, 0, 0]) sdr_clip($show_panel = true);
        translate([10, 0, 0]) db_clip($show_panel = true);
        translate([70, 0, 0]) poe_clip($show_panel = true);
    }
}
