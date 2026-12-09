# Code Workbench

[Документация на русском](README.ru.md)

An independent, source-available desktop application for Claude Code. It is not affiliated with Anthropic, Claudo or OpenChamber. The application does not include Claude Code, a model account, an API key, or access to anyone else's server.

## Downloads

Use [GitHub Releases](https://github.com/1jony128/claude-code-workbench/releases). Choose macOS **arm64** for Apple Silicon or **x64** for Intel. Check SHA-256 against the release's `SHA256SUMS.txt` before extracting. Releases without Apple Developer ID notarization are marked as previews; macOS may refuse to open them. Do not disable Gatekeeper or run unverified binaries. You can build from the published source instead.

## Connect a provider

- **SSH:** configure a dedicated, unprivileged account on your own Linux server with Node.js, GNU `timeout` and Claude Code CLI available in a non-interactive shell. Create an Anthropic Console **API key** for that account. On the server only, put it in `~/.config/code-workbench/anthropic-api-key` (owned by that account, mode `0600`) or provide it as `ANTHROPIC_API_KEY` in the non-interactive environment. Never add keys to the repository, send them to the maintainer, or put them in SSH arguments. Check the SSH host key against your hosting console before trusting it. Use a personal OpenSSH alias and set it in the app. SSH does not use Claude subscription credentials. Code Workbench uses its own remote session directory, separate from other Claude Code installations. API charges belong to the key owner.
- **Claudo:** optional third-party API using your own Claudo key. Install Claude Code CLI locally and enter your key in Settings. The app sends requests to Claudo only when you choose that mode. Review the provider's [documentation and terms](https://claudo.ru/docs) before sending sensitive content.

The app runs project tools locally and forwards the prompt, attachments and relevant results to the selected provider. Start with a trusted project and use Manual or Plan mode when reviewing unfamiliar content. Full access is opt-in and permits commands under your OS user; it is **not** a sandbox. See [SECURITY.md](SECURITY.md).

## Build from source

Node.js 24, npm and Bun 1.4.4. On macOS, install Xcode Command Line Tools and CMake separately. Build on a Mac with the target architecture. The macOS speech worker is built from pinned whisper.cpp source without Homebrew runtime libraries; local dictation still needs the two matching model files listed in the [desktop guide](apps/claudo-desktop/README.md).

```sh
npm ci
npm test
npm run build:mac
```

The app bundle is under `apps/claudo-desktop/dist`. For Windows, build from macOS or Linux with CMake and the verified models: `npm run build:win -- x64` or `npm run build:win -- arm64`. A Windows ZIP needs to be fully extracted before running `Code Workbench.exe`.

For source builds or optional local dictation on macOS, download the pinned [Whisper model](https://huggingface.co/ggerganov/whisper.cpp/resolve/fb5ed9369c26eaf08392504d8446da431e0fffb9/ggml-large-v3-turbo-q5_0.bin) and [Silero VAD model](https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin) into a directory you own. Point `CLAUDO_DICTATION_MODELS` to it before building or launching. The builder checks both files against hashes in the source; it aborts if they do not match.

This repository carries a clean, independent source snapshot, not the original workspace or its Git history. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for inherited components.
