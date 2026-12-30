import { execFile } from 'node:child_process';

export type Rect = { x: number; y: number; width: number; height: number };

export type PlaceWindowResult = 'placed' | 'no-permission' | 'window-not-found' | 'not-placed';

/** The part of Electron's BrowserWindow that is used here. Electron itself is not a dependency of this plugin. */
type ObsidianWindow = {
  isFullScreen(): boolean;
  setFullScreen(flag: boolean): void;
  once(event: 'leave-full-screen', listener: () => void): void;
  getBounds(): Rect;
  setBounds(bounds: Rect): void;
  moveTop(): void;
  setVisibleOnAllWorkspaces(visible: boolean, options: { skipTransformProcessType: boolean }): void;
};

type ElectronRemote = {
  getCurrentWindow(): ObsidianWindow;
  screen: { getDisplayMatching(rect: Rect): { workArea: Rect } };
  systemPreferences: { isTrustedAccessibilityClient(prompt: boolean): boolean };
};

/** Obsidian adds `remote` to the electron module it hands to plugins. */
export function getElectronRemote(): ElectronRemote {
  return (require('electron') as { remote: ElectronRemote }).remote;
}

export function splitInHalves(area: Rect): { left: Rect; right: Rect } {
  const leftWidth = Math.floor(area.width / 2);
  return {
    left: { ...area, width: leftWidth },
    right: { ...area, x: area.x + leftWidth, width: area.width - leftWidth }
  };
}

/** A native full-screen window has its own Space and cannot share a desktop, so it has to leave that mode first. */
export function leaveFullScreen(win: ObsidianWindow): Promise<void> {
  if (!win.isFullScreen()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    win.once('leave-full-screen', resolve);
    win.setFullScreen(false);
  });
}

/**
 * JavaScript for Automation, run by osascript. It calls the Accessibility API directly instead of scripting
 * System Events: that would need the Automation permission as well, and Obsidian is signed without the
 * entitlement for it (com.apple.security.automation.apple-events).
 *
 * Only the focused VS Code window is considered, because VS Code focuses the window it opens a folder in,
 * and only if its title contains the folder name as a whole segment ("file — folder — profile").
 */
const PLACE_WINDOW_SCRIPT = `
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

/** Waits for the VS Code window that shows the folder and moves it to the given rectangle. */
export function placeVSCodeWindow(bundleId: string, folderName: string, rect: Rect): Promise<PlaceWindowResult> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', PLACE_WINDOW_SCRIPT, JSON.stringify({ bundleId, folderName, rect })],
      { timeout: 40_000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim() as PlaceWindowResult))
    );
  });
}
