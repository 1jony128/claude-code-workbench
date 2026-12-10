#include <whisper.h>
#include <ggml-backend.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

namespace {
// The desktop host and this worker use little-endian uint32 and Float32 PCM.
constexpr uint32_t max_samples = 16 * WHISPER_SAMPLE_RATE;
constexpr char vocabulary[] = "Клаудо, Claude Code, OpenChamber, OpenCode, Codex, Electron, JavaScript, TypeScript, macOS.";

void reply(uint32_t status, const std::string &text = {}) {
    const uint32_t header[] = {status, static_cast<uint32_t>(text.size())};
    std::cout.write(reinterpret_cast<const char *>(header), sizeof(header));
    std::cout.write(text.data(), static_cast<std::streamsize>(text.size()));
    std::cout.flush();
}
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    ggml_backend_load_all();
    if (ggml_backend_dev_count() == 0) { reply(1); return 1; }
    auto context_options = whisper_context_default_params();
    std::unique_ptr<whisper_context, decltype(&whisper_free)> context(
        whisper_init_from_file_with_params(argv[1], context_options), whisper_free);
    if (!context) { reply(1); return 1; }
    reply(0);

    uint32_t header[2];
    std::vector<float> pcm;
    while (std::cin.read(reinterpret_cast<char *>(header), sizeof(header))) {
        const auto [size, final] = header;
        if (!size || size > max_samples || final > 1) return 2;
        pcm.resize(size);
        if (!std::cin.read(reinterpret_cast<char *>(pcm.data()), size * sizeof(float))) return 2;

        // Remove low-frequency rumble without writing a recording to disk.
        constexpr float alpha = 0.9714f;
        float filtered = 0, previous = 0;
        for (auto &sample : pcm) {
            const float current = std::isfinite(sample) ? std::clamp(sample, -1.f, 1.f) : 0.f;
            filtered = alpha * (filtered + current - previous);
            previous = current;
            sample = filtered;
        }

        auto params = whisper_full_default_params(final ? WHISPER_SAMPLING_BEAM_SEARCH : WHISPER_SAMPLING_GREEDY);
        const unsigned cores = std::thread::hardware_concurrency();
        params.n_threads = static_cast<int>(std::clamp(cores > 1 ? cores - 1 : 1u, 1u, 6u));
        // Whisper's default encoder processes a 30-second window. Allow headroom
        // for padding and VAD while keeping short dictation fragments cheaper.
        const int frames = static_cast<int>((size + 319) / 320);
        params.audio_ctx = std::clamp(((frames + 64 + 31) / 32) * 32, 512, whisper_n_audio_ctx(context.get()));
        params.language = "ru";
        params.initial_prompt = vocabulary;
        params.no_context = true;
        params.no_timestamps = true;
        params.print_progress = params.print_realtime = params.print_timestamps = params.print_special = false;
        params.greedy.best_of = 1;
        params.beam_search.beam_size = 5;
        params.temperature_inc = 0;
        params.vad = true;
        params.vad_model_path = argv[2];
        params.vad_params.min_speech_duration_ms = 160;
        params.vad_params.min_silence_duration_ms = 350;
        params.vad_params.speech_pad_ms = 100;
        if (whisper_full(context.get(), params, pcm.data(), static_cast<int>(size)) != 0) {
            reply(1);
            continue;
        }

        std::string text;
        for (int i = 0; i < whisper_full_n_segments(context.get()); ++i) {
            text += whisper_full_get_segment_text(context.get(), i);
        }
        reply(0, text);
    }
}
