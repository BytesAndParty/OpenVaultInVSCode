import { FileSystemAdapter, Notice, Plugin } from 'obsidian';
import { spawn } from 'node:child_process';
import { loadSettings, saveSettings } from './data';
import { OpenVaultInVSCodeSettingsTab } from './SettingsTab';
import { getElectronRemote, leaveFullScreen, placeVSCodeWindow, splitInHalves, type PlaceWindowResult } from './sideBySide';
import { DEFAULT_SETTINGS, type OpenVaultInVSCodeSettings } from './types';

const OPEN_COMMAND_ID = 'open-vault-root-in-vscode';
const OPEN_COMMAND_NAME = 'Open vault root in VS Code';
const SIDE_BY_SIDE_COMMAND_ID = 'open-vault-root-in-vscode-side-by-side';
const SIDE_BY_SIDE_COMMAND_NAME = 'Open vault root in VS Code next to Obsidian';
const LOG_PREFIX = '[Open Vault in VS Code]';

/** A launcher that is still running after this time is the app itself, not a CLI that exits. */
const STARTED_AFTER_MS = 250;
/** macOS: `code` and `open` exit on their own. If one hangs, stop waiting instead of blocking the command forever. */
const MACOS_EXIT_TIMEOUT_MS = 10_000;

const PERMISSION_NOTICE =
  'VS Code was opened, but Obsidian is not allowed to arrange its window. Turn on Obsidian in System Settings → Privacy & Security → Accessibility, then run the command again.';

const PLACE_FAILURE_NOTICES: Record<Exclude<PlaceWindowResult, 'placed'>, string> = {
  'no-permission': PERMISSION_NOTICE,
  'window-not-found': 'VS Code was started, but its window for this vault was not found, so the windows were not arranged.',
  'not-placed': 'VS Code was opened, but its window could not be moved to the right half of the screen.'
};

type Launcher = {
  command: string;
  /** Built only when the launcher runs, so the vscode:// URI is not computed before a successful code start. */
  args: () => string[];
  /** Windows only: pass args without Node's quoting. cmd.exe does not understand the \" escapes Node adds. */
  verbatimArgs?: boolean;
  /** The exit code is meaningless: explorer.exe exits with 1 even after it opened the URI. */
  ignoreExitCode?: boolean;
};

type LaunchResult = { ok: true } | { ok: false; reason: string };

/**
 * Builds a vscode://file link for a Windows path (drive or UNC). Not pathToFileURL: it leaves `,` `=` `;`
 * unencoded, which explorer.exe treats as separators, and aborts the process on WebDAV UNC paths
 * (\\host@SSL\...). Each segment is fully percent-encoded, including `!'()*`, so the link contains only
 * [A-Za-z0-9-._~%/] plus the drive colon. Throws URIError for unpaired surrogates.
 */
function toVSCodeUri(windowsPath: string): string {
  const isUnc = /^[\\/]{2}[^\\/]/.test(windowsPath);
  const segments = windowsPath.replace(/^[\\/]+/, '').split(/[\\/]/);
  const encoded = segments.map((segment, index) =>
    index === 0 && !isUnc && /^[A-Za-z]:$/.test(segment)
      ? segment
      : encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  );
  return `vscode://file${isUnc ? '//' : '/'}${encoded.join('/')}`;
}

/** macOS bundle ID of the app a launcher command starts. The `open` fallback always starts the stable VS Code. */
function getBundleId(command: string): string {
  if (/codium/i.test(command)) {
    return 'com.vscodium';
  }
  return /insiders/i.test(command) ? 'com.microsoft.VSCodeInsiders' : 'com.microsoft.VSCode';
}

export default class OpenVaultInVSCodePlugin extends Plugin {
  settings: OpenVaultInVSCodeSettings = DEFAULT_SETTINGS;

  async onload() {
    this.settings = await loadSettings(this);

    this.addCommand({
      id: OPEN_COMMAND_ID,
      name: OPEN_COMMAND_NAME,
      callback: () => this.openVaultRootInVSCode()
    });
    this.addCommand({
      id: SIDE_BY_SIDE_COMMAND_ID,
      name: SIDE_BY_SIDE_COMMAND_NAME,
      callback: () => this.openVaultRootSideBySide()
    });

    this.addRibbonIcon('code-2', OPEN_COMMAND_NAME, () => this.openVaultRootInVSCode());
    this.addRibbonIcon('columns', SIDE_BY_SIDE_COMMAND_NAME, () => this.openVaultRootSideBySide());

    this.addSettingTab(new OpenVaultInVSCodeSettingsTab(this.app, this));
  }

  async saveSettings() {
    await saveSettings(this, this.settings);
  }

  private getVaultBasePath(): string | null {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return null;
  }

  private getLaunchers(vaultPath: string): Launcher[] {
    const configured: unknown = this.settings.codeExecutable;
    const codeExecutable = (typeof configured === 'string' && configured.trim()) || DEFAULT_SETTINGS.codeExecutable;

    const codeLauncher: Launcher = { command: codeExecutable, args: () => [vaultPath] };

    if (this.settings.preferredLauncher === 'code-cli') {
      return [codeLauncher];
    }

    if (process.platform === 'darwin') {
      return [
        codeLauncher,
        { command: 'open', args: () => ['-a', 'Visual Studio Code', vaultPath] }
      ];
    }

    if (process.platform === 'win32') {
      return [
        codeLauncher,
        { command: 'explorer.exe', args: () => [toVSCodeUri(vaultPath)], ignoreExitCode: true },
        // Same quoting as Node's shell mode: /s strips the outer quotes. The URI has no raw `"`, so it
        // cannot leave its quotes; /v:off keeps `!` from being expanded. Known limit: cmd still expands
        // `%name%`, e.g. `%CD%` from U+0340-U+037F (UTF-8 0xCD), which garbles the link (no injection).
        {
          command: 'cmd.exe',
          args: () => ['/d', '/v:off', '/s', '/c', `"start "" "${toVSCodeUri(vaultPath)}""`],
          verbatimArgs: true
        }
      ];
    }

    return [codeLauncher];
  }

  private runLauncher(launcher: Launcher): Promise<LaunchResult> {
    // Batch files (code.cmd) only run through cmd.exe, which would re-parse the vault path
    // (CVE-2024-27980). Current Node versions refuse them, older Electron builds do not.
    if (process.platform === 'win32' && /\.(bat|cmd)[\s.]*$/i.test(launcher.command)) {
      return Promise.resolve({ ok: false, reason: `${launcher.command}: batch files are not supported, use the path to Code.exe` });
    }

    return new Promise((resolve) => {
      let settled = false;
      const settle = (result: LaunchResult) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(result);
      };

      try {
        const child = spawn(launcher.command, launcher.args(), {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: launcher.verbatimArgs === true
        });

        child.once('error', (error) => settle({ ok: false, reason: `${launcher.command}: ${error.message}` }));
        child.once('spawn', () => {
          if (launcher.ignoreExitCode) {
            child.unref();
            settle({ ok: true });
            return;
          }

          // On macOS a late failure must still reach the next launcher, so wait for the exit code. Only the app
          // binary itself (.app/Contents/MacOS/Code) keeps running when VS Code was not open before.
          const waitForExit = process.platform === 'darwin' && !/\.app\/Contents\/MacOS\/[^/]+$/.test(launcher.command);
          const settleTimer = setTimeout(() => {
            child.unref();
            settle({ ok: true });
          }, waitForExit ? MACOS_EXIT_TIMEOUT_MS : STARTED_AFTER_MS);

          child.once('exit', (code, signal) => {
            clearTimeout(settleTimer);
            if (code !== 0) {
              settle({ ok: false, reason: `${launcher.command} exited with ${code === null ? `signal ${signal}` : `code ${code}`}` });
              return;
            }

            child.unref();
            settle({ ok: true });
          });
        });
      } catch (error) {
        settle({ ok: false, reason: `${launcher.command}: ${error instanceof Error ? error.message : String(error)}` });
      }
    });
  }

  /** Returns the launcher that started VS Code, or null after telling the user why nothing was opened. */
  private async openVaultRootInVSCode(): Promise<Launcher | null> {
    const vaultPath = this.getVaultBasePath();

    if (!vaultPath) {
      new Notice('Vault path is not available on this platform.');
      return null;
    }

    const failures: string[] = [];
    for (const launcher of this.getLaunchers(vaultPath)) {
      const result = await this.runLauncher(launcher);
      if (result.ok) {
        return launcher;
      }
      failures.push(result.reason);
    }

    console.error(`${LOG_PREFIX} Failed to launch VS Code:`, failures);
    new Notice('Failed to launch VS Code. Check plugin settings and CLI installation.');
    return null;
  }

  /** Opens the vault in VS Code with Obsidian on the left and VS Code on the right half of Obsidian's screen. */
  private async openVaultRootSideBySide(): Promise<void> {
    if (process.platform !== 'darwin') {
      new Notice('Arranging the windows side by side only works on macOS. Opening VS Code without it.');
      await this.openVaultRootInVSCode();
      return;
    }

    const remote = getElectronRemote();
    // `true` lets macOS show its own permission dialog, which also adds Obsidian to the list in System Settings.
    if (!remote.systemPreferences.isTrustedAccessibilityClient(true)) {
      if (await this.openVaultRootInVSCode()) {
        new Notice(PERMISSION_NOTICE, 0);
      }
      return;
    }

    const obsidianWindow = remote.getCurrentWindow();
    await leaveFullScreen(obsidianWindow);
    const { left, right } = splitInHalves(remote.screen.getDisplayMatching(obsidianWindow.getBounds()).workArea);

    // If the vault is already open in VS Code on another desktop, macOS switches there. Being visible on all
    // desktops during that time lets Obsidian come along; afterwards it stays on the desktop shown last.
    obsidianWindow.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
    try {
      const launcher = await this.openVaultRootInVSCode();
      if (!launcher) {
        return;
      }

      const result = await placeVSCodeWindow(getBundleId(launcher.command), this.app.vault.getName(), right);
      if (result !== 'placed') {
        new Notice(PLACE_FAILURE_NOTICES[result], 0);
        return;
      }
      obsidianWindow.setBounds(left);
      obsidianWindow.moveTop();
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to arrange the windows:`, error);
      new Notice(PLACE_FAILURE_NOTICES['not-placed'], 0);
    } finally {
      obsidianWindow.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true });
    }
  }
}
