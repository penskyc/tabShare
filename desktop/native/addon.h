// The parts of tabshare_engine.node: engine.cpp (audio callback + module), vst.cpp (plugins), net/addon.cpp (room audio).
#pragma once
#include <napi.h>

namespace vst {
void init(Napi::Env env, Napi::Object exports);
/** Audio thread: mono, in place. Passes audio through untouched if the slot is empty, busy or too slow. */
void process(int slot, float *x, int n);
} // namespace vst

namespace tsnet {
void init(Napi::Env env, Napi::Object exports);
}
