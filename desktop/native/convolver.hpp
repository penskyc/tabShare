// Uniformly partitioned overlap-save FFT convolution: cab IRs at the driver's block size, with no added latency.
// Any block size works (the FFT is the next power of two that holds two blocks). process() doesn't allocate.
#pragma once
#include <algorithm>
#include <cmath>
#include <vector>

class Convolver {
public:
  Convolver(const float *ir, int len, int block) : B(block), N(2), P(std::max(1, (len + block - 1) / block)) {
    while (N < 2 * B) N *= 2;
    H = N / 2 + 1;
    rev.resize(N);
    for (int i = 0, bits = (int)std::lround(std::log2(N)); i < N; i++)
      for (int b = 0; b < bits; b++) rev[i] |= ((i >> b) & 1) << (bits - 1 - b);
    for (int i = 0; i < N / 2; i++) {
      tc.push_back((float)std::cos(2 * 3.14159265358979323846 * i / N));
      ts.push_back((float)-std::sin(2 * 3.14159265358979323846 * i / N));
    }
    re.resize(N);
    im.resize(N);
    past.resize(N);
    for (auto *v : {&hr, &hi, &xr, &xi}) v->resize((size_t)P * H);
    for (int p = 0; p < P; p++) {
      std::fill(re.begin(), re.end(), 0.0f);
      std::fill(im.begin(), im.end(), 0.0f);
      std::copy_n(ir + p * B, std::min(B, len - p * B), re.begin());
      fft(1);
      std::copy_n(re.begin(), H, hr.begin() + p * H);
      std::copy_n(im.begin(), H, hi.begin() + p * H);
    }
  }

  /** Convolves one block (exactly the constructor's size) in place. */
  void process(float *x) {
    std::copy(past.begin() + B, past.end(), past.begin()); // the last N input samples
    std::copy_n(x, B, past.end() - B);
    std::copy(past.begin(), past.end(), re.begin());
    std::fill(im.begin(), im.end(), 0.0f);
    fft(1);
    std::copy_n(re.begin(), H, xr.begin() + pos * H);
    std::copy_n(im.begin(), H, xi.begin() + pos * H);
    std::fill(re.begin(), re.end(), 0.0f);
    std::fill(im.begin(), im.end(), 0.0f);
    float *yr = re.data(), *yi = im.data();
    for (int p = 0; p < P; p++) {
      const size_t k = (size_t)((pos - p + P) % P) * H, q = (size_t)p * H;
      const float *ar = &xr[k], *ai = &xi[k], *br = &hr[q], *bi = &hi[q];
      for (int i = 0; i < H; i++) {
        yr[i] += ar[i] * br[i] - ai[i] * bi[i];
        yi[i] += ar[i] * bi[i] + ai[i] * br[i];
      }
    }
    for (int i = H; i < N; i++) { // real signal: the upper half mirrors the lower
      yr[i] = yr[N - i];
      yi[i] = -yi[N - i];
    }
    fft(-1);
    for (int i = 0; i < B; i++) x[i] = re[N - B + i] / (float)N;
    pos = (pos + 1) % P;
  }

private:
  int B, N, P, H = 0, pos = 0;
  std::vector<int> rev;
  std::vector<float> tc, ts, re, im, past, hr, hi, xr, xi;

  /** In-place radix-2 FFT of re/im; sign -1 is the unscaled inverse. */
  void fft(float sign) {
    for (int i = 0; i < N; i++)
      if (rev[i] > i) {
        std::swap(re[i], re[rev[i]]);
        std::swap(im[i], im[rev[i]]);
      }
    for (int size = 2; size <= N; size *= 2) {
      const int half = size / 2, step = N / size;
      for (int s = 0; s < N; s += size)
        for (int k = 0; k < half; k++) {
          const float wr = tc[k * step], wi = sign * ts[k * step];
          const int a = s + k, b = a + half;
          const float zr = re[b] * wr - im[b] * wi, zi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - zr;
          im[b] = im[a] - zi;
          re[a] += zr;
          im[a] += zi;
        }
    }
  }
};
