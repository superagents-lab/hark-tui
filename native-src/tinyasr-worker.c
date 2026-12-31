// Runs tinyasr (https://github.com/dkaraush/tinyasr) as hark's speech engine: one language pack
// per process, audio on file descriptor 3, events on stdout.
//
//   hark-tinyasr worker --pack zh.tzf --vad silero_vad.onnx --lang zh-Hans [--para x.tpar] [--threads 4]
//
// Audio in: 16 kHz mono signed 16-bit little-endian on fd 3, any chunk size. hark-capture's
// `--engine raw` writes exactly that, and sends paused time as silence, so the audio clock here
// stays in step with the recording's clock. The end of fd 3 is the end of the recording: this
// program finishes the open sentence, writes what it heard, and exits.
//
// Events out: JSON lines on stdout. tinyasr's own event arrays are forwarded verbatim, one line
// each -- [{"type":"commit","words":[...]},{"type":"eou","at":3.1,"p":0.93}] -- and this program
// adds
//   {"type":"loading"}                                   before the model is read
//   {"type":"ready","lang":"zh-Hans","chunkMs":640}       once it is, with the model's chunk
//   {"type":"error","code":"...","message":"..."}         when it can't
//   {"type":"stopped"}                                    last, after the final events
// hark's Node side parses them (src/engines/tinyasr.js).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <unistd.h>
#include "tinyasr.h"

static void emit(const char *line) {
  fputs(line, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static void error(const char *code, const char *message) {
  // The message is a model or system string: escape what JSON needs.
  char safe[1024];
  size_t at = 0;
  for (const char *p = message; *p && at + 7 < sizeof safe; p++) {
    if (*p == '"' || *p == '\\') { safe[at++] = '\\'; safe[at++] = *p; }
    else if (*p == '\n') { safe[at++] = '\\'; safe[at++] = 'n'; }
    else safe[at++] = *p;
  }
  safe[at] = 0;
  char out[1200];
  snprintf(out, sizeof out, "{\"type\":\"error\",\"code\":\"%s\",\"message\":\"%s\"}", code, safe);
  emit(out);
}

static void to_float(const char *buf, size_t samples, float *pcm) {
  const int16_t *s16 = (const int16_t *)buf;
  for (size_t i = 0; i < samples; i++) pcm[i] = s16[i] / 32768.0f;
}

// Decodes the audio in whole chunks as it arrives, then whatever is left.
static void run(tinyasr_models *m, const char *lang, uint32_t threads) {
  char err[512] = {0};
  tinyasr_set_threads(m, threads);
  uint32_t chunk_ms = tinyasr_chunk_ms(m);
  if (!chunk_ms) chunk_ms = 320;
  size_t chunk = (size_t)chunk_ms * 16; // 16 samples per millisecond at 16 kHz
  size_t chunk_bytes = chunk * sizeof(int16_t);

  tinyasr_session *s = tinyasr_session_new(m, lang, NULL, 0, 0, err, sizeof err);
  if (!s) { error("unsupported_language", err[0] ? err : "the model doesn't know this language"); return; }

  char *buf = malloc(chunk_bytes * 2);
  float *pcm = malloc(chunk * sizeof(float));
  if (!buf || !pcm) { error("out_of_memory", "couldn't allocate the audio buffer"); free(buf); free(pcm); tinyasr_session_free(s); return; }

  size_t have = 0; // bytes waiting in buf
  for (;;) {
    ssize_t n = read(3, buf + have, chunk_bytes);
    if (n < 0) { error("audio_read_failed", "couldn't read the audio on file descriptor 3"); break; }
    if (n == 0) break; // hark-capture closed fd 3: the recording ended
    have += (size_t)n;
    while (have >= chunk_bytes) {
      to_float(buf, chunk, pcm);
      const char *events = tinyasr_session_push(s, pcm, chunk);
      if (events && *events) emit(events);
      memmove(buf, buf + chunk_bytes, have - chunk_bytes);
      have -= chunk_bytes;
    }
  }

  size_t rest = have / sizeof(int16_t); // a read can end mid-sample; the last half is dropped
  if (rest) to_float(buf, rest, pcm);
  if (rest) {
    const char *events = tinyasr_session_push(s, pcm, rest);
    if (events && *events) emit(events);
  }
  const char *last = tinyasr_session_finish(s);
  if (last && *last) emit(last);

  free(buf);
  free(pcm);
  tinyasr_session_free(s);
}

int main(int argc, char **argv) {
  if (argc >= 2 && !strcmp(argv[1], "--version")) { printf("%u\n", tinyasr_version()); return 0; }
  if (argc < 2 || strcmp(argv[1], "worker") != 0) {
    fprintf(stderr,
            "usage: %s worker --pack <x.tzf> --vad <silero_vad.onnx> --lang <code> [--para <x.tpar>] [--threads N]\n"
            "       %s --version\n",
            argv[0], argv[0]);
    return 2;
  }
  const char *pack = NULL, *vad = NULL, *lang = NULL, *para = NULL;
  uint32_t threads = 4;
  for (int i = 2; i < argc - 1; i += 2) {
    const char *flag = argv[i];
    const char *value = argv[i + 1];
    if (!strcmp(flag, "--pack")) pack = value;
    else if (!strcmp(flag, "--vad")) vad = value;
    else if (!strcmp(flag, "--lang")) lang = value;
    else if (!strcmp(flag, "--para")) para = value;
    else if (!strcmp(flag, "--threads")) threads = (uint32_t)atoi(value);
    else { fprintf(stderr, "%s: unknown option %s\n", argv[0], flag); return 2; }
  }
  if (!pack || !vad || !lang) {
    fprintf(stderr, "%s: --pack, --vad and --lang are all needed\n", argv[0]);
    return 2;
  }

  emit("{\"type\":\"loading\"}");
  char err[512] = {0};
  tinyasr_models *m = tinyasr_load_file(pack, vad, err, sizeof err);
  if (!m) { error("local_model", err[0] ? err : "couldn't read the TinyASR model"); return 1; }
  // Paragraphing rewrites words that were already committed, and hark's lines are appended once
  // and never revised, so it's only for whole-file transcriptions.
  if (para && !tinyasr_set_para_file(m, para, err, sizeof err)) fprintf(stderr, "tinyasr: para: %s\n", err);

  char ready[256];
  snprintf(ready, sizeof ready, "{\"type\":\"ready\",\"lang\":\"%s\",\"chunkMs\":%u}", lang, tinyasr_chunk_ms(m));
  emit(ready);

  run(m, lang, threads ? threads : 4);
  emit("{\"type\":\"stopped\"}");
  tinyasr_free(m);
  return 0;
}
