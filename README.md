# Axion

Axion is a cross-platform terminal for Windows, macOS and Linux, built with Electron and xterm.js.

## Features

**Terminal**
- Tabs and split panes for local shells (PowerShell, Command Prompt, Git Bash, WSL, bash, zsh, fish: whatever is installed). Drag dividers to resize, drag tabs to reorder, double-click a tab to rename it.
- Tabs, splits, names and folders come back after a restart.
- Find in scrollback, GPU rendering, dark and light themes, your choice of font and size.
- Profiles: named setups with their own shell, start folder, font and tab colour.
- Command palette, and keyboard shortcuts you can change (Settings > Keyboard shortcuts).
- Broadcast input: type once into every pane of a tab.
- Asks before closing a pane that is still running something.

**Command tracking** (bash and zsh, through shell integration)
- A mark beside each command, red when it failed.
- Jump to the previous or next command, and copy the output of the last one.
- New splits open in the folder of the pane you split.

**SSH**
- Saved hosts with groups; sign in with a password, a private key file or your SSH agent.
- Passwords and passphrases can be remembered in the system keychain.
- Import hosts from `~/.ssh/config`.
- Jump hosts ("Connect through") and port forwards (`L 8080 localhost:80`, `R 9000 localhost:3000`).
- Remote file browser (SFTP): browse, upload, download, create and delete.
- Splitting an SSH pane opens another shell on the same connection, with no second sign-in.
- Host keys are checked and remembered, with a warning if one changes.

**Snippets**
- Saved commands you can send to the active pane. `{{name}}` placeholders are asked for each time.

**Sync**
- Settings > Sync shares hosts, snippets, profiles and settings through a folder you choose, for example one inside a cloud drive. Passwords, trusted host keys and window layout stay on each machine.

## Run it

Requires Node.js 20 or newer. No compiler toolchain is needed; the terminal backend ships prebuilt.

```bash
npm install
```

```bash
npm start
```

## Keyboard shortcuts

These are the defaults; all can be changed in Settings.

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Command palette | Ctrl+Shift+P | ⇧⌘P |
| New tab | Ctrl+Shift+T | ⌘T |
| Split right / down | Ctrl+Shift+D / Ctrl+Shift+E | ⌘D / ⇧⌘D |
| Close pane | Ctrl+Shift+W | ⌘W |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab | same |
| Next / previous pane | Ctrl+Shift+→ / ← | ⌥⌘→ / ← |
| Find | Ctrl+Shift+F | ⌘F |
| Previous / next command | Ctrl+Shift+↑ / ↓ | ⌘↑ / ↓ |
| Copy output of last command | Ctrl+Shift+O | ⇧⌘O |
| Broadcast input | Ctrl+Shift+B | ⇧⌘B |
| Copy / paste | Ctrl+Shift+C / V | ⌘C / ⌘V |

Plain Ctrl shortcuts are left alone so they reach the shell.

## Command line and default terminal

Axion runs as a single window. Launching it again opens a new tab in the window that is already running.

```bash
axion --working-directory ~/projects/api
```

```bash
axion -e htop
```

It also accepts a folder, a script file or an `ssh://user@host` link as an argument.

- **Linux:** the `.deb` registers Axion as an `x-terminal-emulator` choice without changing your current default. Settings > System > "Make Axion the default terminal" sets it for GNOME, Cinnamon, KDE and apps that use `xdg-terminal-exec`. To switch `x-terminal-emulator` itself, run `sudo update-alternatives --set x-terminal-emulator /usr/bin/axion`.
- **macOS:** there is no system-wide default terminal. Axion can open folders dropped on its Dock icon, shell scripts (`.command`, `.sh`, `.tool`: choose Axion under Get Info > Open with) and `ssh://` links.
- **Windows:** Settings > System > "Add \"Open in Axion\" to folder menus" adds a right-click entry for folders. Axion cannot yet be chosen as Windows' "Default terminal application".
- **All systems:** Settings > System > "Open ssh:// links with Axion".

## Build installers

Each platform's installer has to be built on that platform, because the terminal backend is a native module.

```bash
npm run dist
```

`.github/workflows/build.yml` builds Windows, macOS (Apple Silicon and Intel) and Linux on GitHub Actions when you push a `v*` tag or run it by hand, and attaches the installers to a draft release.

### Code signing

Builds are unsigned until you add these repository secrets (Settings > Secrets and variables > Actions). The workflow uses whichever are present.

| Secret | What it is |
| --- | --- |
| `WINDOWS_CERTIFICATE_PFX_BASE64`, `WINDOWS_CERTIFICATE_PASSWORD` | Windows code-signing certificate (.pfx, base64-encoded) and its password |
| `MAC_CERTIFICATE_P12_BASE64`, `MAC_CERTIFICATE_PASSWORD` | Apple "Developer ID Application" certificate (.p12, base64-encoded) and its password |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Apple account details used to notarize the macOS build |

### Updates

Packaged builds check this repository's GitHub releases for a newer version on start. This only works once releases are downloadable without signing in (a public repository), and on macOS only for signed builds. On Linux it applies to the AppImage, not the `.deb`.

## Tests

```bash
npm test
```

This runs the command-line, SSH and shell-integration tests, then drives the real app with Playwright (`npm i -D playwright` if you don't have it). The SSH tests that need a real server use a local `sshd` and skip themselves when it is not installed. On Linux without a display, run it under `xvfb-run -a`.

## Where data lives

Hosts, snippets, profiles, settings, window layout and trusted host keys are saved in `data.json` in the app's user-data folder. Saved passwords are stored there encrypted by the operating system's keychain; where no keychain is available, Axion does not offer to save them.

## Layout

- `src/main/` — Electron main process: window, storage, local and SSH sessions, SFTP, sync, system integration
- `src/shell/` — shell integration scripts for bash and zsh
- `src/preload.js` — the narrow API the window is allowed to call
- `src/renderer/` — the UI
