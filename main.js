"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  default: () => OpenVaultInVSCodePlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian2 = require("obsidian");
var import_node_child_process2 = require("node:child_process");

// src/types.ts
var DEFAULT_SETTINGS = {
  preferredLauncher: "auto",
  codeExecutable: "code"
};

// src/data.ts
async function loadSettings(plugin) {
  const raw = await plugin.loadData();
  return Object.assign({}, DEFAULT_SETTINGS, raw);
}
async function saveSettings(plugin, settings) {
  await plugin.saveData(settings);
}

// src/SettingsTab.ts
var import_obsidian = require("obsidian");
var OpenVaultInVSCodeSettingsTab = class extends import_obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    new import_obsidian.Setting(containerEl).setName("Preferred launcher").setDesc("Choose whether to prefer the code CLI only or use automatic fallback on macOS and Windows.").addDropdown(
      (dropdown) => dropdown.addOption("auto", "Auto (recommended)").addOption("code-cli", "code CLI only").setValue(this.plugin.settings.preferredLauncher).onChange(async (value) => {
        this.plugin.settings.preferredLauncher = value;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Code executable").setDesc("Executable used to launch VS Code. Default: code").addText(
      (text) => text.setPlaceholder("code").setValue(this.plugin.settings.codeExecutable).onChange(async (value) => {
        this.plugin.settings.codeExecutable = value.trim() || "code";
        await this.plugin.saveSettings();
      })
    );
    containerEl.createDiv({
      cls: "open-vault-in-vscode-settings-note",
      text: "Command ID: open-vault-root-in-vscode"
    });
  }
};

// src/sideBySide.ts
var import_node_child_process = require("node:child_process");
function getElectronRemote() {
  return require("electron").remote;
}
function splitInHalves(area) {
  const leftWidth = Math.floor(area.width / 2);
  return {
    left: { ...area, width: leftWidth },
    right: { ...area, x: area.x + leftWidth, width: area.width - leftWidth }
  };
}
function leaveFullScreen(win) {
  if (!win.isFullScreen()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    win.once("leave-full-screen", resolve);
    win.setFullScreen(false);
  });
}
var PLACE_WINDOW_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id *']]);
ObjC.bindFunction('AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]);
ObjC.bindFunction('AXValueCreate', ['id', ['int', 'void *']]);

const SEPARATOR = ' \\u2014 ';
const POLL_SECONDS = 0.2;
const FIND_TIMEOUT_MS = 20000;
const PLACE_TIMEOUT_MS = 5000;

function getAttribute(element, name) {
  const ref = Ref();
  return $.AXUIElementCopyAttributeValue(element, $(name), ref) === 0 ? ref[0] : null;
}

function toAXValue(type, nsValue) {
  const data = $.NSMutableData.dataWithLength(16);
  nsValue.getValue(data.mutableBytes);
  return $.AXValueCreate(type, data.bytes);
}

function findWindow(bundleId, folderName) {
  const apps = ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId));
  for (const app of apps) {
    const window = getAttribute($.AXUIElementCreateApplication(app.processIdentifier), 'AXFocusedWindow');
    const title = window && ObjC.unwrap(getAttribute(window, 'AXTitle'));
    if (title && (SEPARATOR + title.normalize() + SEPARATOR).includes(SEPARATOR + folderName.normalize() + SEPARATOR)) {
      return window;
    }
  }
  return null;
}

function run(argv) {
  const { bundleId, folderName, rect } = JSON.parse(argv[0]);
  if (!$.AXIsProcessTrusted()) {
    return 'no-permission';
  }

  const findDeadline = Date.now() + FIND_TIMEOUT_MS;
  let window = findWindow(bundleId, folderName);
  while (!window) {
    if (Date.now() > findDeadline) {
      return 'window-not-found';
    }
    delay(POLL_SECONDS);
    window = findWindow(bundleId, folderName);
  }

  if (ObjC.unwrap(getAttribute(window, 'AXFullScreen'))) {
    $.AXUIElementSetAttributeValue(window, $('AXFullScreen'), $.NSNumber.numberWithBool(false));
  }

  // The frame is overwritten while VS Code still restores its window or leaves full screen,
  // so it has to match in two consecutive checks.
  const position = toAXValue(1, $.NSValue.valueWithPoint($.NSMakePoint(rect.x, rect.y)));
  const size = toAXValue(2, $.NSValue.valueWithSize($.NSMakeSize(rect.width, rect.height)));
  const placeDeadline = Date.now() + PLACE_TIMEOUT_MS;
  let matches = 0;
  while (matches < 2) {
    if (Date.now() > placeDeadline) {
      return 'not-placed';
    }
    if (position.isEqual(getAttribute(window, 'AXPosition')) && size.isEqual(getAttribute(window, 'AXSize'))) {
      matches++;
    } else {
      matches = 0;
      // Size first and last: macOS limits the size to the screen the window is on at that moment.
      $.AXUIElementSetAttributeValue(window, $('AXSize'), size);
      $.AXUIElementSetAttributeValue(window, $('AXPosition'), position);
      $.AXUIElementSetAttributeValue(window, $('AXSize'), size);
    }
    delay(POLL_SECONDS);
  }
  return 'placed';
}
`;
function placeVSCodeWindow(bundleId, folderName, rect) {
  return new Promise((resolve, reject) => {
    (0, import_node_child_process.execFile)(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", PLACE_WINDOW_SCRIPT, JSON.stringify({ bundleId, folderName, rect })],
      { timeout: 4e4 },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim())
    );
  });
}

// src/main.ts
var OPEN_COMMAND_ID = "open-vault-root-in-vscode";
var OPEN_COMMAND_NAME = "Open vault root in VS Code";
var SIDE_BY_SIDE_COMMAND_ID = "open-vault-root-in-vscode-side-by-side";
var SIDE_BY_SIDE_COMMAND_NAME = "Open vault root in VS Code next to Obsidian";
var LOG_PREFIX = "[Open Vault in VS Code]";
var STARTED_AFTER_MS = 250;
var MACOS_EXIT_TIMEOUT_MS = 1e4;
var PERMISSION_NOTICE = "VS Code was opened, but Obsidian is not allowed to arrange its window. Turn on Obsidian in System Settings \u2192 Privacy & Security \u2192 Accessibility, then run the command again.";
var PLACE_FAILURE_NOTICES = {
  "no-permission": PERMISSION_NOTICE,
  "window-not-found": "VS Code was started, but its window for this vault was not found, so the windows were not arranged.",
  "not-placed": "VS Code was opened, but its window could not be moved to the right half of the screen."
};
function toVSCodeUri(windowsPath) {
  const isUnc = /^[\\/]{2}[^\\/]/.test(windowsPath);
  const segments = windowsPath.replace(/^[\\/]+/, "").split(/[\\/]/);
  const encoded = segments.map(
    (segment, index) => index === 0 && !isUnc && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  );
  return `vscode://file${isUnc ? "//" : "/"}${encoded.join("/")}`;
}
function getBundleId(command) {
  if (/codium/i.test(command)) {
    return "com.vscodium";
  }
  return /insiders/i.test(command) ? "com.microsoft.VSCodeInsiders" : "com.microsoft.VSCode";
}
var OpenVaultInVSCodePlugin = class extends import_obsidian2.Plugin {
  constructor() {
    super(...arguments);
    this.settings = DEFAULT_SETTINGS;
  }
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
    this.addRibbonIcon("code-2", OPEN_COMMAND_NAME, () => this.openVaultRootInVSCode());
    this.addRibbonIcon("columns", SIDE_BY_SIDE_COMMAND_NAME, () => this.openVaultRootSideBySide());
    this.addSettingTab(new OpenVaultInVSCodeSettingsTab(this.app, this));
  }
  async saveSettings() {
    await saveSettings(this, this.settings);
  }
  getVaultBasePath() {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof import_obsidian2.FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return null;
  }
  getLaunchers(vaultPath) {
    const configured = this.settings.codeExecutable;
    const codeExecutable = typeof configured === "string" && configured.trim() || DEFAULT_SETTINGS.codeExecutable;
    const codeLauncher = { command: codeExecutable, args: () => [vaultPath] };
    if (this.settings.preferredLauncher === "code-cli") {
      return [codeLauncher];
    }
    if (process.platform === "darwin") {
      return [
        codeLauncher,
        { command: "open", args: () => ["-a", "Visual Studio Code", vaultPath] }
      ];
    }
    if (process.platform === "win32") {
      return [
        codeLauncher,
        { command: "explorer.exe", args: () => [toVSCodeUri(vaultPath)], ignoreExitCode: true },
        // Same quoting as Node's shell mode: /s strips the outer quotes. The URI has no raw `"`, so it
        // cannot leave its quotes; /v:off keeps `!` from being expanded. Known limit: cmd still expands
        // `%name%`, e.g. `%CD%` from U+0340-U+037F (UTF-8 0xCD), which garbles the link (no injection).
        {
          command: "cmd.exe",
          args: () => ["/d", "/v:off", "/s", "/c", `"start "" "${toVSCodeUri(vaultPath)}""`],
          verbatimArgs: true
        }
      ];
    }
    return [codeLauncher];
  }
  runLauncher(launcher) {
    if (process.platform === "win32" && /\.(bat|cmd)[\s.]*$/i.test(launcher.command)) {
      return Promise.resolve({ ok: false, reason: `${launcher.command}: batch files are not supported, use the path to Code.exe` });
    }
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(result);
      };
      try {
        const child = (0, import_node_child_process2.spawn)(launcher.command, launcher.args(), {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          windowsVerbatimArguments: launcher.verbatimArgs === true
        });
        child.once("error", (error) => settle({ ok: false, reason: `${launcher.command}: ${error.message}` }));
        child.once("spawn", () => {
          if (launcher.ignoreExitCode) {
            child.unref();
            settle({ ok: true });
            return;
          }
          const waitForExit = process.platform === "darwin" && !/\.app\/Contents\/MacOS\/[^/]+$/.test(launcher.command);
          const settleTimer = setTimeout(() => {
            child.unref();
            settle({ ok: true });
          }, waitForExit ? MACOS_EXIT_TIMEOUT_MS : STARTED_AFTER_MS);
          child.once("exit", (code, signal) => {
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
  async openVaultRootInVSCode() {
    const vaultPath = this.getVaultBasePath();
    if (!vaultPath) {
      new import_obsidian2.Notice("Vault path is not available on this platform.");
      return null;
    }
    const failures = [];
    for (const launcher of this.getLaunchers(vaultPath)) {
      const result = await this.runLauncher(launcher);
      if (result.ok) {
        return launcher;
      }
      failures.push(result.reason);
    }
    console.error(`${LOG_PREFIX} Failed to launch VS Code:`, failures);
    new import_obsidian2.Notice("Failed to launch VS Code. Check plugin settings and CLI installation.");
    return null;
  }
  /** Opens the vault in VS Code with Obsidian on the left and VS Code on the right half of Obsidian's screen. */
  async openVaultRootSideBySide() {
    if (process.platform !== "darwin") {
      new import_obsidian2.Notice("Arranging the windows side by side only works on macOS. Opening VS Code without it.");
      await this.openVaultRootInVSCode();
      return;
    }
    const remote = getElectronRemote();
    if (!remote.systemPreferences.isTrustedAccessibilityClient(true)) {
      if (await this.openVaultRootInVSCode()) {
        new import_obsidian2.Notice(PERMISSION_NOTICE, 0);
      }
      return;
    }
    const obsidianWindow = remote.getCurrentWindow();
    await leaveFullScreen(obsidianWindow);
    const { left, right } = splitInHalves(remote.screen.getDisplayMatching(obsidianWindow.getBounds()).workArea);
    obsidianWindow.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
    try {
      const launcher = await this.openVaultRootInVSCode();
      if (!launcher) {
        return;
      }
      const result = await placeVSCodeWindow(getBundleId(launcher.command), this.app.vault.getName(), right);
      if (result !== "placed") {
        new import_obsidian2.Notice(PLACE_FAILURE_NOTICES[result], 0);
        return;
      }
      obsidianWindow.setBounds(left);
      obsidianWindow.moveTop();
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to arrange the windows:`, error);
      new import_obsidian2.Notice(PLACE_FAILURE_NOTICES["not-placed"], 0);
    } finally {
      obsidianWindow.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true });
    }
  }
};
