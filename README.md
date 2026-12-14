# Axion

Axion is a cross-platform terminal for Windows, macOS and Linux, built with Electron and xterm.js.

- **Tabs and split panes** for local shells (PowerShell, Command Prompt, Git Bash, WSL, bash, zsh, fish: whatever is installed). Drag the divider to resize.
- **SSH connection manager**: saved hosts with groups; sign in with a password, a private key file or your SSH agent. Host keys are checked and remembered, with a warning if one changes.
- **Snippets**: saved commands you can send to the active pane.
- **Command palette** to search snippets, hosts and actions.
- **Dark and light themes**, font size and default shell in Settings.

## Run it

Requires Node.js 20 or newer. No compiler toolchain is needed; the terminal backend ships prebuilt.

```bash
npm install
```

```bash
npm start
```

## Keyboard shortcuts

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Command palette | Ctrl+Shift+P | ⇧⌘P |
| New tab | Ctrl+Shift+T | ⌘T |
| Split right | Ctrl+Shift+D | ⌘D |
| Split down | Ctrl+Shift+E | ⇧⌘D |
| Close pane | Ctrl+Shift+W | ⌘W |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab | same |
| Next / previous pane | Ctrl+Shift+→ / ← | ⌥⌘→ / ← |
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

`.github/workflows/build.yml` builds all three on GitHub Actions when you push a `v*` tag or run it by hand, and attaches them to a draft release. The builds are unsigned; add code-signing certificates before distributing widely.

## Tests

```bash
npm test
```

This runs the command-line and SSH tests, then drives the real app with Playwright (`npm i -D playwright` if you don't have it). On Linux without a display, run it under `xvfb-run -a`.

## Where data lives

Hosts, snippets, settings and trusted host keys are saved in `data.json` in the app's user-data folder. Passwords and key passphrases are never saved; they are asked for when you connect.

## Layout

- `src/main/` — Electron main process: window, storage, local and SSH sessions
- `src/preload.js` — the narrow API the window is allowed to call
- `src/renderer/` — the UI
