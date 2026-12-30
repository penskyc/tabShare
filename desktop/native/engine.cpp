// tabshare_engine.node: the desktop audio engine. Everything per block runs in the driver's own audio callback:
// input → gain → plugins → NAM → cab IR → plugins → gain → output, plus room audio. JS (engine.mjs) only controls it.
// Rules for process(): no locks that wait, no allocation, no JS. Models, IRs and chains are built on the JS thread and
// handed over through Handoff; audio for the page goes out through a Fifo that JS drains when uv_async wakes it.
#include "net/room.hpp" // first: winsock2.h before windows.h
#include "addon.h"
#include "convolver.hpp"
#include "NAM/get_dsp.h"
#include "RtAudio.h"
#include <uv.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <avrt.h>
#endif
#if defined(_M_X64) || defined(__x86_64__)
#include <xmmintrin.h>
#endif

namespace {

constexpr int kMaxBlock = 2048;
#ifdef __APPLE__
constexpr auto kApi = RtAudio::MACOSX_CORE;
#else
constexpr auto kApi = RtAudio::WINDOWS_ASIO;
#endif
constexpr int kFeed = 512; // samples per message to the page (call audio; latency there doesn't matter much)

/** Gives the audio thread a new object without locks, and takes the old one back to delete it on the JS thread. */
template <typename T> class Handoff {
  std::atomic<T *> next{nullptr}, used{nullptr};
  T *cur = nullptr;

public:
  void publish(std::unique_ptr<T> t) {
    collect();
    delete next.exchange(t.release());
  }
  void collect() { delete used.exchange(nullptr); }
  /** Audio thread (or JS with no stream running). Null only before the first publish. */
  T *get() {
    if (!used.load())
      if (T *n = next.exchange(nullptr)) {
        used = cur;
        cur = n;
      }
    return cur;
  }
};

/** One writer (audio), one reader (JS). Drops input when full. */
class Fifo {
  std::vector<float> buf = std::vector<float>(1 << 15);
  std::atomic<size_t> w{0}, r{0};

public:
  size_t size() const { return w.load(std::memory_order_acquire) - r.load(std::memory_order_acquire); }
  void push(const float *x, int n, int stride = 1) {
    const size_t wi = w.load(std::memory_order_relaxed);
    if (size() + n > buf.size()) return;
    for (int i = 0; i < n; i++) buf[(wi + i) & (buf.size() - 1)] = x[i * stride];
    w.store(wi + n, std::memory_order_release);
  }
  void pop(float *x, int n) {
    const size_t ri = r.load(std::memory_order_relaxed);
    for (int i = 0; i < n; i++) x[i] = buf[(ri + i) & (buf.size() - 1)];
    r.store(ri + n, std::memory_order_release);
  }
  void clear() { r = w.load(); }
};

/** Denormals (a decaying IR or amp tail) can cost 100x; flush them during our block only. */
struct NoDenormals {
#if defined(_M_X64) || defined(__x86_64__)
  unsigned old = _mm_getcsr();
  NoDenormals() { _mm_setcsr(old | 0x8040); }
  ~NoDenormals() { _mm_setcsr(old); }
#elif defined(__aarch64__)
  uint64_t old;
  NoDenormals() {
    asm volatile("mrs %0, fpcr" : "=r"(old));
    asm volatile("msr fpcr, %0" : : "r"(old | (1ull << 24)));
  }
  ~NoDenormals() { asm volatile("msr fpcr, %0" : : "r"(old)); }
#endif
};

struct Amp { std::unique_ptr<nam::DSP> dsp; };
struct Cab { std::unique_ptr<Convolver> conv; };
struct Chain { std::vector<int> pre, post; };

// Controls (JS writes, audio reads).
std::atomic<int> channel{0};
std::atomic<float> inGain{1}, outGain{0.5f};
std::atomic<bool> monitor{true}, bypass{false}, tapOn{false};
Handoff<Amp> amp;
Handoff<Cab> cab;
Handoff<Chain> chain;

// Audio → JS.
std::atomic<float> peak{0};
std::atomic<int64_t> late{0}, skipped{0}, xruns{0};
Fifo feed, tap;
uv_async_t wake;

// JS thread only (process() reads them; they change only while no stream runs).
double rate = 48000;
int block = 128;
int inputs = 0; // channels of the open stream
std::string modelJson;
std::vector<float> ir;
std::vector<float> x(kMaxBlock), y(kMaxBlock);
std::unique_ptr<RtAudio> rt;
Napi::FunctionReference onData;
std::chrono::steady_clock::time_point lastStart;

std::mutex errMx; // driver errors while running; never taken in process()
std::string driverError;

void process(const float *in, int nIn, float *out, int n) {
  auto *room = tsnet::Room::attached.load();
  if (!in) { // Hear the room with the rig off: output only
    std::fill_n(out, 2 * n, 0.0f);
    if (room) room->process(nullptr, out, n);
    return;
  }
  const int ch = std::clamp(channel.load(), 0, nIn - 1);
  const float g = inGain, og = outGain;
  float pk = 0;
  for (int i = 0; i < n; i++) {
    x[i] = in[i * nIn + ch] * g;
    pk = std::max(pk, std::abs(x[i]));
  }
  if (pk > peak.load()) peak = pk;
  if (tapOn) tap.push(in + ch, n, nIn);

  Chain *c = chain.get();
  Amp *a = amp.get();
  Cab *k = cab.get();
  if (c) for (int slot : c->pre) vst::process(slot, x.data(), n);
  if (a && a->dsp && !bypass) {
    float *xi[] = {x.data()}, *yi[] = {y.data()};
    a->dsp->process(xi, yi, n);
  } else std::copy_n(x.data(), n, y.data());
  if (k && k->conv && n == block) k->conv->process(y.data());
  if (c) for (int slot : c->post) vst::process(slot, y.data(), n);

  const bool mon = monitor;
  for (int i = 0; i < n; i++) {
    y[i] *= og;
    out[2 * i] = out[2 * i + 1] = mon ? y[i] : 0.0f;
  }
  if (room) room->process(y.data(), out, n);
  feed.push(y.data(), n);
}

int callback(void *out, void *in, unsigned n, double, RtAudioStreamStatus status, void *) {
#ifdef _WIN32
  // Most drivers already do this for their thread; the ones that don't would lose to any busy process.
  thread_local HANDLE mmcss = [] {
    DWORD task = 0;
    HANDLE h = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task);
    if (h) AvSetMmThreadPriority(h, AVRT_PRIORITY_HIGH);
    return h;
  }();
  (void)mmcss;
#endif
  NoDenormals nd;
  using clock = std::chrono::steady_clock;
  const auto t0 = clock::now();
  const double blockSec = n / rate;
  // Two buffers in flight, so a gap over two blocks means the driver couldn't call us in time.
  if (lastStart != clock::time_point{}) {
    const double gap = std::chrono::duration<double>(t0 - lastStart).count() / blockSec;
    if (gap > 2.5) skipped += (int64_t)gap - 1;
  }
  lastStart = t0;
  if (status) xruns++;
  process((const float *)in, inputs, (float *)out, (int)n);
  if (std::chrono::duration<double>(clock::now() - t0).count() > blockSec) late++;
  if (feed.size() >= kFeed || tap.size() >= kFeed) uv_async_send(&wake);
  return 0;
}

// ---------- JS API ----------

Napi::Value fail(Napi::Env env, const std::string &msg) {
  Napi::Error::New(env, msg).ThrowAsJavaScriptException();
  return env.Undefined();
}

void closeStream() {
  if (!rt) return;
  if (rt->isStreamRunning()) rt->stopStream();
  if (rt->isStreamOpen()) rt->closeStream();
  rt.reset();
}

/** Builds the amp for the current rate/block and hands it over. False (and no amp) when the JSON isn't a usable model. */
bool buildAmp() {
  auto a = std::make_unique<Amp>();
  if (!modelJson.empty()) {
    try {
      a->dsp = nam::get_dsp(nlohmann::json::parse(modelJson));
      if (a->dsp && (a->dsp->NumInputChannels() != 1 || a->dsp->NumOutputChannels() != 1)) a->dsp.reset(); // mono rig
      if (a->dsp) a->dsp->Reset(rate, block); // also runs the model's warm-up
    } catch (const std::exception &e) {
      fprintf(stderr, "NAM model: %s\n", e.what());
      a->dsp.reset();
    }
    if (!a->dsp) modelJson.clear();
  }
  const bool ok = !!a->dsp;
  amp.publish(std::move(a));
  return ok;
}

void buildCab() {
  auto c = std::make_unique<Cab>();
  if (!ir.empty()) c->conv = std::make_unique<Convolver>(ir.data(), (int)ir.size(), block);
  cab.publish(std::move(c));
}

/** configure(rate, block): prepares the chain for a stream. Only while no stream runs. */
void configure(double r, int b) {
  rate = r;
  block = b;
  buildAmp();
  buildCab();
}
Napi::Value Configure(const Napi::CallbackInfo &info) {
  const int b = info[1].ToNumber().Int32Value();
  if (rt) return fail(info.Env(), "configure: a stream is running");
  if (b < 1 || b > kMaxBlock) return fail(info.Env(), "configure: bad block size");
  configure(info[0].ToNumber().DoubleValue(), b);
  return info.Env().Undefined();
}

/** devices() → [{ name, inputs, outputs }]. Windows: only the ASIO driver named in TABSHARE_ASIO_ONLY is loaded. */
Napi::Value Devices(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  auto list = Napi::Array::New(env);
  RtAudio probe(kApi, [](RtAudioErrorType, const std::string &) {});
  uint32_t n = 0;
  for (auto id : probe.getDeviceIds()) {
    auto d = probe.getDeviceInfo(id);
    auto o = Napi::Object::New(env);
    o.Set("name", d.name);
    o.Set("inputs", d.inputChannels);
    o.Set("outputs", d.outputChannels);
    list.Set(n++, o);
  }
  return list;
}

/**
 * open({ device, outChannel, blockSize, listen }) → { sampleRate, block, inputs, outputs, latencyMs }: opens the
 * device by name without starting it. `listen` opens the output only.
 */
Napi::Value Open(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  auto o = info[0].As<Napi::Object>();
  const std::string name = o.Get("device").ToString();
  const bool listen = o.Get("listen").ToBoolean();
  closeStream();
  auto running = std::make_shared<std::atomic<bool>>(false);
  // Errors while opening come back as return values; later ones (interface unplugged) go to JS through wake.
  rt = std::make_unique<RtAudio>(kApi, [running](RtAudioErrorType type, const std::string &msg) {
    if (type <= RTAUDIO_WARNING || !*running) return;
    std::lock_guard l(errMx);
    driverError = msg;
    uv_async_send(&wake);
  });
  RtAudio::DeviceInfo d;
  for (auto id : rt->getDeviceIds()) {
    auto i = rt->getDeviceInfo(id);
    if (i.name == name) d = i;
  }
  if (!d.ID || d.outputChannels < 1 || (!listen && d.inputChannels < 1)) {
    rt.reset();
    return fail(env, "Couldn't open " + name + ". Is it plugged in, and not in use by another app?");
  }
  RtAudio::StreamParameters outP, inP;
  outP.deviceId = inP.deviceId = d.ID;
  outP.nChannels = 2;
  outP.firstChannel = std::clamp(o.Get("outChannel").ToNumber().Int32Value(), 0, std::max(0, (int)d.outputChannels - 2));
  inP.nChannels = d.inputChannels;
  // Use the rate the interface is already running at, so we don't flip its clock under other apps.
  const unsigned sr = d.preferredSampleRate ? d.preferredSampleRate : 48000;
  // 0 = the interface's own size: changing it resets some interfaces (UA Volt: every Windows input/output drops for ~1 min).
  const int want = o.Get("blockSize").ToNumber().Int32Value();
  unsigned frames = want > 0 ? std::clamp(want, 16, kMaxBlock) : 0;
  if (rt->openStream(&outP, listen ? nullptr : &inP, RTAUDIO_FLOAT32, sr, &frames, callback) != RTAUDIO_NO_ERROR || frames > kMaxBlock) {
    const std::string err = frames > kMaxBlock ? "The driver's buffer is too big" : rt->getErrorText();
    closeStream();
    return fail(env, err);
  }
  inputs = listen ? 0 : (int)d.inputChannels;
  configure(rt->getStreamSampleRate(), (int)frames);
  *running = true;
  auto r = Napi::Object::New(env);
  r.Set("sampleRate", rate);
  r.Set("block", block);
  r.Set("inputs", d.inputChannels);
  r.Set("outputs", d.outputChannels);
  r.Set("latencyMs", rt->getStreamLatency() * 1000.0 / rate);
  return r;
}

Napi::Value Start(const Napi::CallbackInfo &info) {
  if (!rt) return fail(info.Env(), "start: no open stream");
  feed.clear();
  tap.clear();
  late = skipped = xruns = 0;
  lastStart = {};
  if (rt->startStream() != RTAUDIO_NO_ERROR) {
    const std::string err = rt->getErrorText();
    closeStream();
    return fail(info.Env(), err);
  }
  return info.Env().Undefined();
}

Napi::Value Close(const Napi::CallbackInfo &info) {
  closeStream();
  return info.Env().Undefined();
}

/** params({ channel, inGain, outGain, monitor, bypass }), any subset. */
Napi::Value Params(const Napi::CallbackInfo &info) {
  auto o = info[0].As<Napi::Object>();
  auto num = [&](const char *k, auto &to) {
    if (o.Get(k).IsNumber() && std::isfinite(o.Get(k).ToNumber().DoubleValue())) to = o.Get(k).ToNumber();
  };
  auto flag = [&](const char *k, std::atomic<bool> &to) {
    if (o.Has(k)) to = o.Get(k).ToBoolean().Value();
  };
  num("channel", channel);
  num("inGain", inGain);
  num("outGain", outGain);
  flag("monitor", monitor);
  flag("bypass", bypass);
  return info.Env().Undefined();
}

/** loadModel(json) → ok; loadModel('') removes the model. The old one keeps playing until the new one is ready. */
Napi::Value LoadModel(const Napi::CallbackInfo &info) {
  modelJson = info[0].ToString();
  return Napi::Boolean::New(info.Env(), buildAmp());
}

/** setIr(Float32Array | null), at the stream's sample rate. */
Napi::Value SetIr(const Napi::CallbackInfo &info) {
  // From the page: another typed array would be read past its end.
  if (info[0].IsTypedArray() && info[0].As<Napi::TypedArray>().TypedArrayType() != napi_float32_array) return fail(info.Env(), "setIr: expected a Float32Array");
  ir.clear();
  if (info[0].IsTypedArray()) {
    auto a = info[0].As<Napi::Float32Array>();
    ir.assign(a.Data(), a.Data() + a.ElementLength());
  }
  buildCab();
  return info.Env().Undefined();
}

/** setChain(preSlots, postSlots): plugin slots before the amp and after the cab. */
Napi::Value SetChain(const Napi::CallbackInfo &info) {
  auto c = std::make_unique<Chain>();
  for (int k = 0; k < 2; k++) {
    auto a = info[k].As<Napi::Array>();
    for (uint32_t i = 0; i < a.Length(); i++) (k ? c->post : c->pre).push_back(a.Get(i).ToNumber().Int32Value());
  }
  chain.publish(std::move(c));
  return info.Env().Undefined();
}

Napi::Value SetTap(const Napi::CallbackInfo &info) {
  if (!tapOn) tap.clear();
  tapOn = info[0].ToBoolean().Value();
  return info.Env().Undefined();
}

/** peak() → highest input level since the last call. */
Napi::Value Peak(const Napi::CallbackInfo &info) { return Napi::Number::New(info.Env(), peak.exchange(0)); }

/** stats() → blocks lost since the stream started. */
Napi::Value Stats(const Napi::CallbackInfo &info) {
  amp.collect();
  cab.collect();
  chain.collect();
  auto o = Napi::Object::New(info.Env());
  o.Set("late", (double)late);
  o.Set("skipped", (double)skipped);
  o.Set("xruns", (double)xruns);
  return o;
}

/** process(interleavedIn, nIn, stereoOut): one block without a device, for tests. */
Napi::Value Process(const Napi::CallbackInfo &info) {
  auto in = info[0].As<Napi::Float32Array>();
  auto out = info[2].As<Napi::Float32Array>();
  const int nIn = info[1].ToNumber().Int32Value(), n = (int)(out.ElementLength() / 2);
  if (rt || nIn < 1 || n > kMaxBlock || in.ElementLength() < (size_t)(n * nIn)) return fail(info.Env(), "process: bad arguments");
  NoDenormals nd;
  process(in.Data(), nIn, out.Data(), n);
  return info.Env().Undefined();
}

/** onData(fn): fn(type, payload) with 'pcm' | 'tap' (Float32Array) or 'error' (string). */
Napi::Value OnData(const Napi::CallbackInfo &info) {
  onData = Napi::Persistent(info[0].As<Napi::Function>());
  return info.Env().Undefined();
}

void drain(Napi::Env env) {
  Napi::HandleScope scope(env);
  auto send = [&](const char *type, napi_value payload) {
    if (onData.IsEmpty()) return;
    onData.MakeCallback(env.Global(), {Napi::String::New(env, type), payload});
    if (env.IsExceptionPending()) env.GetAndClearPendingException();
  };
  for (auto [type, fifo] : {std::pair{"pcm", &feed}, std::pair{"tap", &tap}})
    while (fifo->size() >= kFeed) {
      auto a = Napi::Float32Array::New(env, kFeed);
      fifo->pop(a.Data(), kFeed);
      send(type, a);
    }
  std::string err;
  {
    std::lock_guard l(errMx);
    std::swap(err, driverError);
  }
  if (!err.empty()) send("error", Napi::String::New(env, err));
}

} // namespace

Napi::Object InitModule(Napi::Env env, Napi::Object exports) {
  uv_loop_t *loop = nullptr;
  napi_get_uv_event_loop(env, &loop);
  uv_async_init(loop, &wake, [](uv_async_t *h) { drain(Napi::Env((napi_env)h->data)); });
  wake.data = (napi_env)env;
  uv_unref((uv_handle_t *)&wake);
  napi_add_env_cleanup_hook(env, [](void *) {
    closeStream(); // no callback may outlive the environment
    onData.Reset();
    uv_close((uv_handle_t *)&wake, nullptr);
  }, nullptr);

  for (auto [name, fn] : std::initializer_list<std::pair<const char *, Napi::Value (*)(const Napi::CallbackInfo &)>>{
         {"devices", Devices}, {"open", Open}, {"start", Start}, {"close", Close}, {"configure", Configure},
         {"params", Params}, {"loadModel", LoadModel}, {"setIr", SetIr}, {"setChain", SetChain}, {"setTap", SetTap},
         {"peak", Peak}, {"stats", Stats}, {"process", Process}, {"onData", OnData}})
    exports.Set(name, Napi::Function::New(env, fn));
  auto v = Napi::Object::New(env);
  vst::init(env, v);
  exports.Set("vst", v);
  tsnet::init(env, exports); // Room, startTestServer, stopTestServer
  return exports;
}

NODE_API_MODULE(tabshare_engine, InitModule)
