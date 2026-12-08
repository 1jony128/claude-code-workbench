# Claude

A personal Electron frontend for Claude Code. Choose your own SSH server or Claudo as the connection for new chats. Project tools run on the desktop that opened the project. OpenChamber does not need to be running.

## Run on macOS

Open `dist/mac-arm64/Code Workbench.app` on Apple Silicon, or `dist/mac/Code Workbench.app` after an Intel build. The bundle is signed for local use and is not notarized.

The account menu and About dialog show the running app's version.
In an SSH chat, send `/delegate fable 5.2: Read BRIEF.md and carry out the task`
to start a separate chat in the same project and on the same SSH server.
The new chat receives only the task and any attached files.
In an SSH chat, use Anthropic Console to check billing and API usage for the server account.
In a Claudo chat, **Usage** opens the Claudo usage history.
In a Claudo chat, use **Don’t ask again for web search** on a WebSearch request
to allow pending and future searches in that chat until the app quits. Other
tools still follow the selected permission mode. Revoke the grant from the
mode menu, even during a reply. In a Claudo chat, the **Full access** button
below the composer is available before the first message. After one confirmation, that chat's tool
requests are approved automatically until you switch modes or quit. Turning
it off during an elevated reply stops that reply.
You can also turn it on from a permission card to continue the reply without
resubmitting it.

For Claudo and macOS SSH, Claude Code must be installed locally. The app checks `~/.local/bin`, Homebrew and the inherited `PATH`. Choose a project folder and confirm that you trust it. Under **Settings → Connection for new chats**, choose **My server over SSH** on macOS or Windows, or choose **Claudo** and enter your API key. You can also start the app with `CLAUDO_API_KEY` set in the environment. Changing this setting does not move existing chats.

For SSH, enter an alias from `~/.ssh/config` on macOS or `%USERPROFILE%\.ssh\config` on Windows. The host key must already be trusted, and `ssh -o BatchMode=yes <alias>` must work without a prompt. The Linux host needs Node.js, GNU `timeout`, and Claude Code 2.1.268 or newer with a user-owned Anthropic API key available in the non-interactive shell. The app starts and stops a bridge over SSH for each request; it does not open a public port. A short network interruption reconnects to the same active worker and resumes the response without repeating the message or local tools. Messages, attachments, project instructions and relevant tool results go to the server. The transcript that Claude Code resumes, compacts, or forks stays on the server. The project operations run on the client computer. SSH does not run local plugin hooks.

## Try an SSH chat

1. Select **My server over SSH** for new chats, open a disposable project and start a chat. Send a message with an easy-to-recognize detail, then send a follow-up.
2. With the chat idle, open **Context → Compact context**. The conversation remains visible. Ask the same chat to recall the detail you wanted it to keep.
3. Use **Create fork** in the chat menu and send a different follow-up in the fork. Open the source chat again: its conversation must not include the fork's follow-up. The two chats share the same project files; the fork does not make a separate working copy.

These are real Claude requests and can count toward your server account's usage. To check the history flow without using model quota, run the disposable history test below instead.

## Development

From this directory, with the repository's Electron runtime already installed:

```sh
bun run start
bun run test
bun run package:mac
```

Build a portable Windows archive with `bun run package:win` (x64) or
`bun run package:win arm64`. Extract the entire ZIP and run `Code Workbench.exe`.
For Claudo chats, install the native Windows Claude Code CLI (`claude.exe`)
and add the Claudo API key in Settings. For SSH chats, use the Windows OpenSSH
Client and an alias in `%USERPROFILE%\.ssh\config`. No local Claude Code
installation is needed in this mode. In Full access, on both platforms, the
Linux Claude Code session runs its built-in WebSearch; the desktop does not
send a separate search request from the client. Remote requirements are the same as on
macOS. SSH on Windows supports text file tools, search, images, and selected
PDF pages in the project and any separately approved folders. **Full access** allows PowerShell commands on
the Windows PC after native confirmation. Without it, SSH chats cannot run
local commands. For HTTPS MCP servers, add the
endpoint under **Plugins**, then enable it under **SSH chat connectors**.
Each tool call still requires approval. Compatible stdio connectors from
installed plugins can run locally after a separate launch confirmation. A plugin
may require its own native executable or runtime; the app can use its bundled
Node runtime for a compatible Node script. Windows SSH supports browser OAuth
for servers with dynamic client registration or a registered client ID. Use
`http://localhost:17321/callback` for pre-registered clients. For a server
that supports a Client ID Metadata Document, enter the URL of your public
HTTPS document as the Client ID and leave the secret blank. Publish that same
URL as its JSON `client_id`, include a `client_name`, set `redirect_uris` to
`["http://127.0.0.1:17321/callback"]`, and declare `application_type: "native"`,
`grant_types: ["authorization_code", "refresh_token"]`, and
`response_types: ["code"]`. Use public client authentication
(`token_endpoint_auth_methods_supported` set to `["none"]`; older servers may
also need `token_endpoint_auth_method` set to `"none"`). Do not publish any credentials. The archive
is not code-signed. iOS Simulator integration remains macOS-only.
The Windows ZIP includes offline Russian dictation and its model files.

Run `Verify-Windows.cmd` beside `Code Workbench.exe` in the unpacked Windows ZIP.
`Windows-SSH-Check.txt` reports OpenSSH startup, the bundled Whisper model
checksums and offline audio processing, PowerShell with Stop, stdio MCP,
and PDF rendering. No Node installation, SSH credentials, or network
requests are needed. Check a physical microphone and a live authenticated
SSH chat separately in the app.

Run `node qa-gateway.mjs` on macOS to exercise a real Claude Code session against a loopback model fixture. It reads, edits and runs a test in a disposable local project, then checks that file tools and shell commands cannot access a sibling file. No live provider credentials or existing projects are used.

Run `node qa-remote-gateway.mjs <ssh-host>` on macOS to check the same model/tool split with a trusted Linux host that already has an authenticated Claude Code CLI and Node.js. The test uses the server account's real model quota. It opens a temporary loopback listener over SSH, sends only disposable project data, checks cancellation and duplicate results, and closes the listener. It does not configure the desktop app or install a service.

Run `node qa-native-session-history.mjs <ssh-host>` to check the history workflow with the installed Claude Code on that host. Omit the alias to run it on the machine with the CLI installed. It exercises focused compaction, forking from an earlier answer, and continuing that fork while checking that the source transcript stays byte-for-byte unchanged. It also checks same-session rewind before and after compaction, including verification from a new tunnel when the commit reply is lost. It also checks repeated partial compaction with unmodified later messages, validation of native preservation links, concurrent writes, and safe staging cleanup. It uses a loopback model fixture and a disposable Claude profile, so it needs no provider credentials and uses no model quota.

Run `node qa-claudo-history.mjs` on macOS to check local context inspection, prefix compaction, summary display, rewind, and point and queued forks. It uses a real Claude Code CLI, an isolated desktop profile, and a loopback model fixture. Add `--late-stop` to simulate a stop during cleanup after the compaction response is lost.

Run `node qa-claudo-queue.mjs` on macOS to check that a busy Claudo chat runs a queued `/compact` before the next message. The test uses a disposable desktop profile and a fake CLI, with no provider credentials. Run it with `--unpersisted`, `--stop-after-save` or `--stop-after-write-error` to check the queue when compaction cannot confirm a write or is stopped after a write.

After building on macOS, run `node qa-packaged-ssh.mjs` to check the packaged app with an invalid SSH connection and a saved local chat. It verifies that failed SSH history actions do not replace history, and that Claudo can list a rewind checkpoint and rename a local transcript. It does not need an SSH server or a model account.

Run `node qa-workbench.mjs` on macOS to check live Changes and review comments, the file editor and its file actions, and independent browser and terminal tabs in Electron. The test uses disposable projects, loopback pages, and a scripted Claude Code process. It uses no model quota. Set `QA_PROJECT_DIFF=1` to test the project comparison with recorded Git fixture data without invoking Git.

Run `node qa-project-preview.mjs` on macOS to check approving and stopping a real local project server and opening an existing local server without running a command, and capturing the visible Browser page without sending it. Set `QA_PREVIEW_DETECTED=1` to discover and preview a real Vite fixture without a launch file. Pass the packaged executable to check attaching or discovery and saving in the packaged app.

Run `node qa-html-preview.mjs` to test a cited HTML file in Electron with local assets, script opt-in and network isolation. Pass the packaged executable to test the packaged app, or set `QA_PREVIEW_SSH=1` for the SSH chat UI.

Run `node qa-media-preview.mjs` to test inline image and video previews, playback and seeking, chat switching, and the existing Browser previews for PDF and video. Pass the packaged executable to run against the package, or set `QA_PREVIEW_SSH=1` for the SSH chat UI.

Run `node qa-mp3-drop.mjs` to test dropping an MP3 on the main conversation. The development check also exercises accepting and cancelling an SSH project copy. Pass the packaged executable to test MP3 drop in both modes.

Run `QA_PARALLEL=1 QA_BTW=1 QA_SWITCH=1 node qa-side-context.mjs [ssh-host]` to ask a side question while the primary chat is working and switch chats during setup. The test uses a real Claude Code CLI, disposable profiles and a loopback model. An SSH alias is optional and requires loopback reverse forwarding for the fixture. The test uses no model quota.

## Local processing and limits

- Claude Code runs with a separate profile. Existing terminal and OpenChamber chats are unchanged.
- Hover over a project heading or tab to its plus button to start an empty chat in that project. New chats use the current connection for new chats; the previous draft stays in its own chat.
- Hover or tab to a sent message to copy its text, view its recorded send time, or move its text into an empty composer for editing. This keeps the original history and does not send anything. Older messages without a saved time do not show one.
- Use the copy icon below an answer to copy its text. A saved SSH reply with a fork point also has a branch icon.
- Select a model, effort and permission mode in the composer footer. Manual mode asks before shell commands and code edits. The plus menu accepts files, project folders and clipboard images.
- In a macOS SSH chat, **Sandbox** keeps edits and shell commands automatic inside the trusted project; **Manual** asks on the Mac before a write or command; **Plan** (also `/plan`) allows file reading and search only. **Full access** is separate and requires confirmation: built-in file and shell tools run as your Mac user without the project sandbox, including access to the network. Model requests still use the verified SSH server. Enable it before a turn. Per-chat grants last until revoked or the app quits. In Settings, you can separately confirm Full access as the default for the configured SSH server; this default survives a restart and can be overridden in each chat. Revocation stops an active turn using the revoked grant. Connector grants and model questions still require separate interaction.
- In an SSH chat, use **+ → Add folder** to approve a separate folder for that chat. Remove it in the right panel to revoke access and stop any active turn using that grant. Removing access does not erase history or undo past edits.
- To attach a file from outside the working folders in an SSH chat, pick or drop a UTF-8 text file or PDF. The selected copy is sent with the message; this does not grant folder access. External text is capped at 512 KiB per message; PDFs and images share a 5 MiB limit.
- SSH chats can use the trusted project's root `CLAUDE.md` as instructions on the server. The first send that finds it asks once for that project and server; choose **Not now** to be asked later. Keep private network details and secrets out of the file. The app reads only this file (up to 64 KiB of UTF-8), not its imports, symbolic links, or settings. Changes apply on the next turn.
- Use the `CLAUDE.md` row in the chat's right panel to change that consent for the project and server. Turning it off stops active turns using these instructions, but does not change past messages.
- Use `/mcp` in an SSH chat to grant access to a configured HTTP connector or a supported stdio connector from an installed plugin. Stdio startup needs separate consent: it runs on your computer with your user rights, outside the project sandbox. The plugin needs an installed executable or a local entrypoint for Node.js, Bun or Python; package runners such as npx are not supported. You confirm each call. Plan mode disables connectors; forks require their own grants.
- Claude can ask a multiple-choice question in any SSH mode. The sidebar shows that it is waiting. Choose an option or type your own answer, then submit it from the card to continue the same turn.
- In a **Claudo** chat, prompts, attached images and tool output used as context go to [Claudo](https://claudo.ru/docs). Images larger than 5 MiB are resized when possible. The provider's 8 MiB cap still includes prior history and tool definitions. SSH chats send model requests through the configured SSH server instead.
- While the main chat is working, you can write or dictate another message. Sending adds it to that chat's queue. **Send now** stops the current response and puts the selected message next. Unsent queues stay in memory, and the app asks before discarding them when you quit. Use **Edit queued message** to change the text in place; the message keeps its attachments, settings, and position. Earlier messages can still run, but the selected one waits for the edit. If the editor is interrupted, the original text stays queued and requires an explicit send.
- Open **Context** with the ring beside the model controls, then click **Compact context** in an idle chat. Choose **With instructions** to tell Claude what the summary should keep without changing your chat draft. You can also type `/compact keep the checkpoints` in the composer. In either provider mode, a command sent while Claude is working waits in the same queue as messages. Compaction runs in the same Claude Code session and can use model tokens. Visible chat history stays intact. Use **Show summary** on a compaction marker with a saved boundary to read its summary without another model call. In an idle chat with an empty queue, **Up to an answer** compacts only the history through that answer, leaving later messages verbatim. It does not change project files. You can compact again from an answer still active in the model context. The picker checks the native transcript before showing available answers. Answers already replaced by an earlier summary remain visible in the chat but are not offered for compaction. If you switch away, the app notifies you when compaction succeeds or fails.
- In an idle chat, the **Context** panel shows Claude Code's estimated context breakdown and any reported overage without changing the transcript. Type `/context` or `/context all` to refresh the expanded category report. The panel also refreshes after new responses while open.
- If an SSH disconnection leaves the first turn's history unconfirmed, run `/context` to check the same server transcript before compacting or forking. This does not resend any message, including ones in the queue.
- With either provider, `/model sonnet` and `/effort high` set the same preferences as the model menu without sending a message. Use `/effort status` to see the selected level.
- Use `/resume` (or `/continue`) to find a saved chat in the same provider mode. Pass its exact name within the current project or its session ID to open it directly without sending a message.
- Rename a saved chat from its menu or with `/rename New name`. The app updates both the native transcript and the sidebar without sending a message or changing the chat's ID.
- After a new chat's first successful turn, Haiku can suggest a short sidebar title from the start of the first prompt. This is one separate request on that chat's provider; it can count toward usage. It sends no attachments or replies and never replaces a manual name.
- Use `/clear` (or `/reset` or `/new`) to start an empty chat in the same project and provider. Use `/clear Previous name` to name the chat you are leaving; it stays available through `/resume`.
- Use `/export` or **Export chat** to copy the conversation or save it as plain text. `/export notes.txt` opens the save dialog with that filename. The export includes messages and attachment names, not files or tool logs, and works without contacting the provider.
- Press **Ctrl+R** in the message field to find a previous request. **Ctrl+S** switches between the chat, project and all projects. **Enter** or **Tab** puts the selected text into the same draft without sending; **Esc** keeps the draft as it was. Attachments are not recalled or replaced.
- Use `/copy` to copy the last saved reply, or `/copy 2` for the one before it. If the reply contains code blocks or quotes, choose a fragment or the full reply. Press **W** on a choice to save it to a file. No request goes to the model.
- Choose **Create fork** from an idle chat's menu to open a separate copy of the conversation. `/branch Review notes` opens a named copy. `/fork` leaves the original chat open and adds the copy to the sidebar. With `/fork Review the tests`, the copy starts working on the prompt. While Claude is answering, these commands wait in the chat's queue. Creating the copy itself does not call the model. Both chats still use the same files on disk.
- While a fork is being created, use **Stop** or press **Escape** in the source chat to cancel. A fork that has already been saved and added to the index is kept. For a background SSH fork, clicking the macOS notification opens the new branch on success or the original chat on failure.
- In either mode, **Create fork after this answer** copies the conversation only through that answer. If the answer is still active after compaction, the fork carries its summary; otherwise the fork restores the historical conversation through that point. To find an earlier checkpoint without scrolling, choose **Fork from an answer** in the chat menu and search by question or answer. Both actions use checkpoints checked against the native transcript. Later messages and local file changes are not rewound.
- A new fork has an **Open source chat** action in its menu and a source link in the context panel. A fork from a selected answer opens the source at that answer.
- Use **Restore conversation**, `/rewind` (alias `/undo`), or **Esc** twice with the empty composer focused in an idle chat to continue from an earlier answer in the same session. Later messages are kept in a local backup and disappear from that chat; Mac files are not changed. If the outcome cannot be confirmed, run `/rewind` again to check it without repeating the operation. The picker checks the native transcript for earlier answers still active after compaction. If the current summary still applies after rewind, its existing **Show summary** action stays available. For an answer replaced by a summary, use **Fork from an answer** instead.
- SSH history actions (context inspection, compaction, and forking) work even if the Mac project disk is unavailable. The fork omits unavailable additional folder grants. Sending new messages still needs the primary project folder.
- Browse and install skills from the Claude Code plugin directory in **Plugins**. No folder is required. Existing local plugins can still be enabled or removed. Review the source before confirming installation: plugins can execute local code.
- In an SSH chat, use `/skill` to pick a text skill from `.claude/skills` in your project or an enabled plugin in the app profile. Run it as `/project:name` or `/plugin:name`, optionally followed by arguments. Only the selected `SKILL.md` text is added to the request after confirmation; plugin scripts and dynamic substitutions are not run during loading.
- Built-in and custom HTTPS MCP connectors authenticate in your browser through Claude Code, or directly in the Windows SSH client. Connecting only changes this app's isolated CLI profile. The listed Google services require an OAuth client; some services require an eligible account or administrator approval. Tool results can become part of a request to Claudo.
- Open **More** or the upper-right panel button to see Changes, Browser, Files, Terminal, Side chat, and iOS Simulator. Files and changes are scoped to the selected project. The browser has a separate storage partition. The terminal can stay open while another tool is visible. Simulator uses local Xcode iOS runtimes.
- Click **+** inside **Browser** or **Terminal** to open another tab. Browser tabs have separate navigation history and remember their pages while another tool is open. Terminal tabs run independent shells in the selected local project and keep running while you switch tools. Switching projects closes the previous project's terminals. Closing a tab only closes that tab.
- In **Browser → Project preview**, choose a configuration from the selected project's `.claude/launch.json`. If it does not exist, the app can suggest a launch for a direct Vite, Next.js, Astro or Nuxt script in the root `package.json`. You can run the suggestion without saving, or select **Save launch.json** to create the file. Existing launch files are never replaced. A `url`-only entry opens your already running local server. An entry with `runtimeExecutable` and `runtimeArgs`, or with `program` and `args`, starts the configured command after macOS shows what will run. Use **Stop** in the preview picker to stop it. Servers run on your Mac in both connection modes. Only loopback URLs can be configured here; external sites still open through the address bar. With `autoPort: true`, a busy default URL may use a nearby port if your dev server honors `PORT`.
- In **Browser**, **Capture to chat** adds a screenshot of the visible selected page to the message draft. It does not capture the rest of the desktop or send the image. Review or remove the attachment before submitting it.
- In **Files**, a local session can edit UTF-8 project files up to 384 KiB. Edits save automatically by default. Turn off **Auto save** to save with **Save** or **Cmd+S**. If the file changed on disk, keep your draft, discard it to reload the latest version, or explicitly overwrite the version that caused the conflict. Drafts stay in memory while you switch views. The app asks before discarding them on close or reload. SSH sessions, protected configuration files, links and files with mixed line endings remain read-only.
- In **Changes → Project (Git)**, compare your local working folder against the commit selected by `HEAD`, including new files that are not ignored. Expand a file for a text diff. In a saved main chat, you can comment on lines and submit those comments together or queue them behind a running turn. Pick **Session** to return to Claude’s recorded edits; project and session review drafts are kept separate. Refreshing changes elsewhere in the project does not invalidate notes on an unchanged file. The project view compares on-disk bytes, does not run Git filters, and never modifies the index or working tree. It requires a repository root with its own local `.git` and at least one commit; linked worktrees and alternate object stores are not supported. The open project view refreshes after tracked file edits from any chat in the same project and keeps unaffected diff rows open. Use **Refresh** for edits made outside the app or through a tool that does not report individual files.
- In **Changes**, expand a file. If Claude changed it more than once in this chat, choose an earlier version from the version selector. Click **+** beside a line in the selected version. Press **Enter** to add the comment. Click **Send comments** or press **Cmd+Enter** in the pane to send them together to the same chat. A running chat queues the review without stopping the current reply.
- Click a file reference in a reply to open it in **Files**, including its line and column when supplied. Links to websites ask which browser to use the first time. Change that choice in Settings, or use **Cmd-click** to open one link in your system browser.
- Click an HTML, PDF or supported video path without a line number to preview it in **Browser**, or choose **Preview in Browser** from the file menu. HTML can load supported CSS, image and font files from the project; JavaScript is off until you enable it in that tab. PDFs use Chromium’s built-in viewer. Videos in MP4, M4V, WebM or OGV containers play and seek if their codec is supported. External resources remain unavailable. A path with a line number still opens in **Files**.
- Right-click a file reference in a reply or a file in **Files** or **Changes**, or open the file preview's action menu, to attach it to the next prompt, show it in Finder, open it in your default text editor, or copy its path or name.
- Press **Cmd+;** or type `/btw` to open a side chat from an existing chat. Add a question after `/btw` to send it directly. The first question in a new side chat uses a native copy of the primary conversation on the same provider. If the primary chat is working, the copy stops at its latest confirmed answer. Side questions have no tools, and their messages stay out of the primary chat. An already open side chat continues its own conversation; older independent side chats keep their existing history.
- Right-click a chat or use the title menu to pin it, mark it unread or done, move it into a project section, nest it in another chat, or archive it. **More → Archive** opens archived chats. Chat status follows the CLI while you switch between conversations. The signed macOS app posts notifications when a turn succeeds or fails, if the system permits them. Clicking one while the app is running opens its chat.
- Anthropic subscription features such as Remote Control and Claude in Chrome require Anthropic authentication and are unavailable with a Claudo key. Interactive-only terminal commands are not all supported in CLI print mode.

## Local dictation

Click the microphone in the composer and allow microphone use when macOS asks. Click Stop to finish and keep the text in the draft, or click Send to finish recognition and send or queue it. Escape cancels the current recording without sending.

The app recognizes Russian locally with Whisper Large v3 Turbo and Silero VAD. On macOS, the app reuses models already installed under `~/Library/Application Support/Studio Local/workspace/dictation`. Alternatively, put both verified model files in the app profile's `dictation` folder or start the app with `CLAUDO_DICTATION_MODELS` pointing to their directory. The Mac bundle does not download the models automatically.

The Mac bundle includes a statically built Whisper worker and does not depend on Homebrew runtime libraries. Building it requires CMake and Xcode Command Line Tools.

The Windows ZIP includes the matching CPU Whisper worker and both verified models. The release builder uses CMake and a checksum-pinned LLVM-MinGW compiler on macOS or Linux. To package a Windows build, set `CLAUDO_DICTATION_MODELS` to the directory holding those models, unless building on the Mac that already has the Studio Local models. The worker imports only system DLLs on supported Windows; no separate Visual C++ Redistributable, WSL or model download is required. Microphone audio stays in memory on both systems.
