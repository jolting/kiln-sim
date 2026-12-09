// Kiln OS's step glue simulation (klipper/creator5/motor/sim/stepglue_sim.cpp
// in Kiln OS) for the browser: the glue, SimpleFOC and the hybrid stepper
// model, unmodified, driven by a belt path the page sends. The sim's own
// run() does the work; its CSV goes to Emscripten's in-memory file system
// (/run.csv), where the page reads it.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.
#include <emscripten/emscripten.h>

#define main stepglue_sim_main
#include "stepglue_sim.cpp"
#undef main

static RunResult g_res;

extern "C" {

EMSCRIPTEN_KEEPALIVE double *mw_alloc(int n) { return (double *)malloc(n * sizeof(double)); }
EMSCRIPTEN_KEEPALIVE void mw_free(void *p) { free(p); }

// ref: the motor's belt position in mm, SG_REF_HZ samples from t = 0, the
// first at rest and 0. Steps where the path crosses a half step, timed
// within the sample by interpolation (as make_own() places them).
EMSCRIPTEN_KEEPALIVE int mw_run(const double *ref, int n, int lead_us)
{
    Stream st;
    st.ref.assign(ref, ref + n);
    long sp = 0;
    for (int i = 1; i < n; i++) {
        const double p0 = ref[i - 1] / SG_STEP_DIST, p1 = ref[i] / SG_STEP_DIST;
        const double t0 = (i - 1) / (double)SG_REF_HZ;
        while (p1 > sp + 0.5) {
            const double f = (sp + 0.5 - p0) / (p1 - p0);
            st.steps.push_back({(uint64_t)std::llround((t0 + f / SG_REF_HZ) * FREQ), 1});
            sp++;
        }
        while (p1 < sp - 0.5) {
            const double f = (p0 - (sp - 0.5)) / (p0 - p1);
            st.steps.push_back({(uint64_t)std::llround((t0 + f / SG_REF_HZ) * FREQ), -1});
            sp--;
        }
    }
    RunOpts o;
    o.lead_us = (int16_t)lead_us;
    o.csv = "/run.csv";
    sg_scenario s = {"web", "a path from the page", 0, 0, {}};
    g_res = run(s, st, o);
    return g_res.fault;
}

// rms and max error (um), peak current (A), saturated and extrapolated (%),
// steps the glue saw, blocking calls
EMSCRIPTEN_KEEPALIVE void mw_result(double *out)
{
    out[0] = g_res.rms_um;
    out[1] = g_res.max_um;
    out[2] = g_res.peak_a;
    out[3] = g_res.sat_pct;
    out[4] = g_res.extrap_pct;
    out[5] = (double)g_res.steps_seen;
    out[6] = g_res.blocking;
}

}
