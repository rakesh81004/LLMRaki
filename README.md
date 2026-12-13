# LLMRaki

A desktop code editor with a built-in AI chat assistant, built with Electron + React + Monaco. Runs on macOS and Windows from the same codebase.

## Features

- File explorer: open a folder, browse and lazy-load its tree
- Monaco editor with tabs, syntax highlighting, and Cmd/Ctrl+S to save
- AI chat panel powered by the OpenAI Chat Completions API (streaming), with an option to include the currently open file as context
- Settings panel to store your OpenAI API key (encrypted at rest via Electron's `safeStorage`, using your OS keychain) and pick a model

## Model and effort

Both the desktop app and the extension have a **model** menu and an **effort** menu next to the message box.

- **Effort**: Auto, Low, Medium (default), High or Max. These are LLMRaki's own levels. Each one is sent as the model's own setting only when the provider documents a value for that exact model. That's `thinkingLevel` for Gemini 3 and later, `reasoning_effort` for OpenAI, Groq and Mistral, and `think` for Ollama, which reports what each model accepts. Max means the model's highest documented level. When a model has no such setting, or the ID is an alias like `mistral-small-latest`, nothing is sent and the panel says *"Native effort control not available"*. Each option in the menu shows the exact value it will send. **Auto** picks a level per message from how complex the message looks.
- **Model**: lists only providers you've added a key for (plus Ollama). In the extension, **Auto model** keeps your default model unless it can't handle the message (for example, images on a text-only model), then uses the next configured model that can. It never ranks models by quality: there's no measured evaluation data for that yet. A choice made in the chat applies to that chat and becomes the default for new chats; older chats keep their own.
- **Every reply has a details line** showing the model you asked for, the model that answered, the effort requested, and the exact parameter that was sent (or why none was). It also shows whether a backup provider answered and why, token counts when the provider reports them, and how long the reply took. The model's hidden reasoning is never stored.
- If a provider rejects the effort setting, the reply stops with an error that says so. It doesn't move on to another provider, so the failure isn't hidden.
- Model details (the ⓘ button in the extension) show the exact model ID, what's been verified and when, and a link to the provider's documentation. Capabilities that haven't been verified are shown as *Not verified*. Pricing is never estimated.

**Effort levels map by name only.** Low, Medium, High, Extra High (`xhigh`) and Max (`max`) are sent only when the model documents a value with that name. Max is never quietly turned into another model's top level. In the menu, levels the chosen model doesn't support are greyed out. A level that isn't supported is refused before anything is sent, and the error lists the levels that are. Auto effort moves to the nearest level the model does support and says so in the reply details.

### Main model: Kimi K3.1 Pro on NVIDIA NIM (free)

LLMRaki's main model is **Kimi K3.1 Pro** from Moonshot AI. It's an open-weights model, served free through NVIDIA NIM. On the independent [Artificial Analysis Intelligence Index](https://artificialanalysis.ai/leaderboards/models) it's the top open-weights model: 46, against 33 for DeepSeek V4.1 Flash, 32 for GLM-5.3 and 29 for MiniMax M3.1-Flash. Proprietary models still score higher; Claude Opus 5.5 is at 59.

- **Getting a key:** sign in at [build.nvidia.com](https://build.nvidia.com) (no card needed), open **API Keys**, and create a key (`nvapi-…`). Paste it into Settings → NVIDIA NIM in either app. **Check key** sends one tiny request to confirm the key works and that the model accepts the effort setting.
- **Limits:** free use allows about 40 requests a minute across the account and is meant for development and testing.
- **Effort:** Kimi always reasons. Its effort levels are Low, High and Max (Moonshot documents no Medium). Its reasoning is never shown or saved; during multi-step tool use it is sent back to the model, as Moonshot requires.
- **Other models:** the same key also reaches GLM-5.3-Flash, Nemotron 3 Ultra, MiniMax M3.1-Flash and others, which are listed in the model menu.
- **Backup:** NVIDIA is first in the extension's list of free backups.
- **When Kimi is busy:** NVIDIA's free queue for Kimi fills up at busy times. Kimi then gets one quick retry, and if it's still busy, **MiniMax M3.1-Flash** answers instead, on the same free key. In a benchmark on 12 Dec 2026 MiniMax passed all six tasks and was never refused. Every reply MiniMax gives says so: in a note under the reply in the extension, a notice in the desktop app, and the reply's details in both. During a multi-step task, Kimi is skipped for a minute after it's found busy. If MiniMax is busy too, LLMRaki waits and retries for up to about a minute and a half, showing a countdown. No effort setting is sent to MiniMax on NVIDIA, because NVIDIA doesn't publish one. In the extension, turning off **Free backups** in Settings also turns off this switch.

To compare models on your own key, run `NVIDIA_API_KEY=nvapi-… npm run bench:models`. It runs six graded tasks on each model and prints the pass rate, total time and tokens: reasoning, code generation, bug fixing, tool use, data extraction and long-context recall. Generated code runs in a separate Node process with file, network and child-process access blocked.

### MiniMax and Qwen

- **MiniMax** (`MiniMax-M3.1-Flash`, `MiniMax-M3`): add an API key in Settings. M3.1-Flash supports all five effort levels and always thinks before answering. Its reasoning comes back separately and is never shown or saved. MiniMax's docs don't list effort values for M3, so none are sent for it.
- **Qwen3.8-27B** runs on your own OpenAI-compatible server, for example `vllm serve Qwen/Qwen3.8-27B` or SGLang. Hosted Qwen Cloud isn't available yet. In Settings, enter the server address (default `http://localhost:8000/v1`), an optional key, and the model ID. The model supports Low, Medium and Extra High effort, and only under its exact ID `Qwen/Qwen3.8-27B`. If the server returns the model's reasoning inside the answer, LLMRaki removes it before showing the reply. It's a 27B model, so it needs a capable GPU. Without one, use Groq's hosted `qwen/qwen3.8-27b` (free key).
- In the desktop app, Edit and Auto mode (the coding agent: search, read and edit files, run commands) now run on OpenAI, MiniMax and Qwen as well as Gemini. In the extension, every provider can use Edit and Auto on web pages. For Qwen, start your server with tool calling turned on.

The verified model list lives in `shared/modelCatalog.ts`. Each entry is checked against the provider's documentation and dated. Run `npm run test:models` for the unit tests.

## Screenshots

![Screenshot 1](https://drive.google.com/thumbnail?id=1EzA3xyCWtnzzAQlTsgkyzxB-BkxmM11S&sz=w1600)

![Screenshot 2](https://drive.google.com/thumbnail?id=1FexSyeuuP6sgnRFiW5lep5d-AKxjU2FC&sz=w1600)

![Screenshot 3](https://drive.google.com/thumbnail?id=1UGZ7UMcjpCef_QxgeWvISzBii6RgxCYa&sz=w1600)

## Getting started

```bash
npm install
npm run dev
```

This opens the app in development mode with hot reload.

1. Click the gear icon (Settings) in the activity bar and paste your OpenAI API key.
2. Click the files icon (Explorer) and open a folder to start browsing/editing code.
3. Click the chat icon to open the AI panel and start chatting — check "Include file as context" to send the currently open file along with your message.

## Building installers

```bash
npm run build:mac   # produces a .dmg / .zip in dist/
npm run build:win   # produces an NSIS installer in dist/ (run on Windows, or cross-build from macOS with Wine)
```

## Browser extension

`extension/` holds a Chrome extension (also works in Edge and other Chromium browsers) that brings LLMRaki's chat into a browser side panel. It runs on its own — the desktop app doesn't need to be open — and talks to OpenAI, Gemini, or a local Ollama model.

- Streaming chat with Markdown rendering, saved chat history, and a Stop button
- **Attach page**: sends your selected text, or the page's visible text if nothing is selected, along with the message. Off by default and resets after each message; the browser asks for permission the first time
- Open it with the toolbar icon or `Ctrl+Shift+L` (`Cmd+Shift+L` on macOS)
- **Scrape content** (top of the panel): copies the readable text of the page in the current tab to the clipboard as Markdown, ready to paste anywhere. That covers the title and address, then the page's main content with its headings, paragraphs, lists, tables and code blocks, then a short **Key links** list (at most 15) of the links that matter: sources cited in the text, downloads, links in headings, guides and docs. Menus, site headers and footers, sidebars, cookie banners, ads, share buttons and images are left out, and links in the text are kept as plain words. Embedded frames from the same site are included; ads and widgets from other sites are not. A scrape goes only to your clipboard and is never sent to the AI; if it contains sensitive data (a card number, a password…), the confirmation says so. Only what the page has already loaded is copied, so scroll first on pages that load more as you go. The first time, Chrome asks for permission to read pages
- **Automations**: repeatable tasks kept in `automations/<name>/` — an `AUTOMATION.md` (instructions, trigger word, mode) plus a `media/` folder of files used on every run, such as a résumé. They're bundled into the extension at build time; type the trigger word (e.g. `CODE COLDDM`) or press Run in Settings, and LLMRaki attaches the instructions and media automatically. When an automation needs your decision, LLMRaki asks it in the panel with one button per answer (plus a sound and a notification) and carries on after you answer. An `autoApprove` site list lets its send/submit clicks run without a prompt each time, but only after you've answered. Its trackers are kept as memory files you can view in Settings → Memory. See `automations/INDEX.md`. `media/` folders are git-ignored so personal files are never pushed
- **Attach files** with the paperclip, by dragging them onto the panel, or by pasting an image: PDF, Word (.docx), text, Markdown, CSV, JSON, HTML and code files are read as text; PNG, JPG, WebP and GIF images are sent for the model to look at. Up to 6 files per message
- Three modes, switched below the message box:
  - **Ask** — chat only; the page is never changed
  - **Edit** — reads the page and fills in text fields, dropdowns, checkboxes and rich text editors directly, each with an Undo button. Every click waits for you to allow it
  - **Auto** — fills in fields and clicks on its own, but still waits for you before any click that submits a form or sends, pays, buys, deletes or posts
- In Edit and Auto, LLMRaki can also open a website or switch to one of your open tabs, so you can start from the New Tab page or another Chrome page it can't change. Auto does this on its own; Edit asks first. Websites open in the current tab only when it's a Chrome page — otherwise in a new tab, so your page is kept
- **Pinned chats**: pin any chat with the pin button at the top. Everything you share in a pinned chat (messages, files, answers) is remembered and sent with every message in it. The built-in **Application Filler** (`CODE FILL`) has its own pinned chat: share your résumé and details there once, then paste an application link. It opens the form, fills every field, uploads your résumé into the upload field, and submits only after you say "Submit"
- When applying to jobs, each application that goes through gets its own chime (one note higher each time, with a short fanfare for the last) and its own notification — "Applied: Company — Role" and "Applied 3/10" — so you can count them as they happen
- In every mode, password, payment-card, PIN, one-time-code, ID-number and bank-account fields are never read out to the AI or filled in by it, and it asks you for missing details instead of making them up
- **Privacy filter**: everything LLMRaki sends to an AI provider passes through `extension/src/privacy.ts` first — attached pages, page snapshots in Edit and Auto, attached files, your messages and your profile. Passwords, PINs and card security codes, one-time codes, API keys and tokens, private keys, wallet recovery phrases, card numbers, bank account numbers and IBANs, and ID numbers (SSN, Aadhaar, PAN, passport…) are replaced with `[redacted: …]` before the request leaves the browser; card numbers, IBANs and Aadhaar numbers are checked against their check digits so ordinary numbers stay. The note under the reply says what was removed. Your saved chat keeps what you typed. Email addresses and phone numbers are not removed, since filling in forms with your details depends on them, and images are sent as they are. Run its tests with `npm run test:privacy`

```bash
npm run build:ext   # builds the extension into dist-extension/
npm run dev:ext     # rebuilds on every change
```

To install it: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `dist-extension` folder. After rebuilding, click the reload icon on the extension's card.

The extension uses Gemini by default. The first time it opens, it walks you through getting a free API key from [Google AI Studio](https://aistudio.google.com/apikey) and checks the key before saving it. Free tiers have rate limits, so Groq and Mistral (both free, both support page actions) can be added as backups: when the main provider hits its limit, requests carry on with the next provider that has a key — mid-task too — and LLMRaki only waits when all of them are limited. Keys come from [Google AI Studio](https://aistudio.google.com/apikey), the [Groq console](https://console.groq.com/keys) and the [Mistral console](https://console.mistral.ai/api-keys). OpenAI and Ollama can be picked in Settings instead. API keys are kept in the browser profile's extension storage, separate from the desktop app. To use Ollama from the extension, Ollama must accept requests from extensions: set the environment variable `OLLAMA_ORIGINS=chrome-extension://*` and restart Ollama.

## Notes

- The API key never leaves your machine except in direct requests to `api.openai.com`.
- If a model isn't available on your OpenAI plan, requests using it will fail — switch models in Settings.
