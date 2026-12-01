import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {
    ChildWindowPolicy,
    RestoreWindowOption,
    WindowScope,
} from './rule.js';

const STARTUP_MATCH_WINDOW_MS = 10000;
const APP_STARTING_WINDOW_MS = 10000;

const IGNORED_WINDOW_TYPES = new Set([
    Meta.WindowType.DESKTOP,
    Meta.WindowType.DOCK,
    Meta.WindowType.MENU,
    Meta.WindowType.DROPDOWN_MENU,
    Meta.WindowType.POPUP_MENU,
    Meta.WindowType.TOOLTIP,
    Meta.WindowType.NOTIFICATION,
    Meta.WindowType.COMBO,
    Meta.WindowType.DND,
    Meta.WindowType.OVERRIDE_OTHER,
]);

/**
 * Unescape systemd unit escaped hex sequences like \x2d -> '-'.
 * @param {string} str
 * @returns {string}
 */
function unescapeSystemdName(str) {
    return str.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))
    );
}

/**
 * Extract a .desktop application ID from /proc/<pid>/cgroup content when launched
 * inside a GNOME or Flatpak systemd scope.
 * Examples:
 *   0::/.../app-gnome-org.mozilla.firefox-12345.scope -> org.mozilla.firefox.desktop
 *   0::/.../app-flatpak-org.telegram.desktop-12345.scope -> org.telegram.desktop.desktop
 * @param {string} cgroupText
 * @returns {string}
 */
export function parseCgroupAppId(cgroupText) {
    if (!cgroupText)
        return '';

    const match = cgroupText.match(/app-(?:gnome|flatpak)-([^\s/]+?)(?:-\d+|@[0-9a-fA-F]+)?\.scope/);
    if (!match)
        return '';

    let rawId = unescapeSystemdName(match[1]);
    // Strip trailing random/pid segment if systemd appended a second suffix
    if (!rawId.endsWith('.desktop'))
        rawId = `${rawId}.desktop`;

    return rawId;
}

/**
 * Read /proc/<pid>/cgroup safely and parse the GNOME/Flatpak scope app ID.
 * @param {number} pid
 * @returns {string}
 */
function readAppIdFromPidCgroup(pid) {
    if (!pid || pid <= 0)
        return '';

    try {
        const file = Gio.File.new_for_path(`/proc/${pid}/cgroup`);
        const [ok, bytes] = file.load_contents(null);
        if (!ok)
            return '';
        const text = new TextDecoder('utf-8').decode(bytes);
        return parseCgroupAppId(text);
    } catch {
        return '';
    }
}

/**
 * Match a PatternRule against a classified WindowContext.
 * @param {Object} context
 * @param {import('./rule.js').PatternRule} rule
 * @returns {boolean}
 */
export function matchPatternRule(context, rule) {
    // 1. Optional parent/app filter
    if (rule.appid) {
        const target = rule.appid;
        if (context.appId !== target && context.parentAppId !== target && context.effectiveAppId !== target)
            return false;
    }

    // 2. Window scope filter
    switch (rule.window_scope) {
    case WindowScope.CHILD_ONLY:
        if (!context.isChildWindow)
            return false;
        break;
    case WindowScope.TRANSIENT_ONLY:
        if (!context.isTransient)
            return false;
        break;
    case WindowScope.MAIN_ONLY:
        if (!context.isMainWindow)
            return false;
        break;
    case WindowScope.ANY:
    default:
        break;
    }

    // 3. Regex pattern match (may be empty ONLY if appid + specific window_scope are set)
    const pattern = (rule.pattern ?? '').trim();
    if (pattern === '') {
        return Boolean(rule.appid) && rule.window_scope !== WindowScope.ANY;
    }

    let value = '';
    switch (rule.type) {
    case 'wmclass':
        value = context.wmClass ?? '';
        break;
    case 'wmclass_instance':
        value = context.wmClassInstance ?? '';
        break;
    case 'title':
        value = context.title ?? '';
        break;
    case 'role':
        value = context.role ?? '';
        break;
    case 'tag':
        value = context.tag ?? '';
        break;
    default:
        value = context.wmClass ?? '';
        break;
    }

    if (value === '')
        return false;

    try {
        const regexp = new RegExp(pattern, 'i');
        return regexp.test(value);
    } catch {
        return false;
    }
}

/**
 * Resolve which action plan should apply to a classified window.
 * Priority:
 *   1. App-scoped PatternRule (highest specificity: bound to parent app + child/pattern)
 *   2. Global PatternRule (appid === "")
 *   3. ApplicationRule (full rule for main/GNOME-launched windows; child_window_policy for child windows)
 *
 * @param {Object} context
 * @param {Array<import('./rule.js').ApplicationRule>} appRules
 * @param {Array<import('./rule.js').PatternRule>} patternRules
 * @returns {Object|null} Action plan: { source, label, sticky, above, restoreOption, window, followParentWorkspace }
 */
export function resolveActionForContext(context, appRules, patternRules) {
    if (!context || context.origin === 'ignored')
        return null;

    // 1. App-bound PatternRules first (sub-window rules attached to a parent .desktop app)
    const appBoundPatterns = patternRules.filter(r => Boolean(r.appid));
    for (const rule of appBoundPatterns) {
        if (matchPatternRule(context, rule)) {
            return {
                source: 'app-pattern-rule',
                label: `sub-rule(${rule.appid}:${rule.type}=${rule.pattern || '*'})`,
                sticky: rule.sticky,
                above: rule.above,
                restoreOption: rule.restore_window_option ?? RestoreWindowOption.DISABLE,
                window: rule.window ?? null,
                followParentWorkspace: false,
            };
        }
    }

    // 2. Global PatternRules
    const globalPatterns = patternRules.filter(r => !r.appid);
    for (const rule of globalPatterns) {
        if (matchPatternRule(context, rule)) {
            return {
                source: 'pattern-rule',
                label: `pattern(${rule.type}=${rule.pattern})`,
                sticky: rule.sticky,
                above: rule.above,
                restoreOption: rule.restore_window_option ?? RestoreWindowOption.DISABLE,
                window: rule.window ?? null,
                followParentWorkspace: false,
            };
        }
    }

    // 3. ApplicationRule (.desktop matched)
    const appRule = appRules.find(
        r => r.appid && (r.appid === context.appId || r.appid === context.effectiveAppId)
    );
    if (!appRule)
        return null;

    if (context.isMainWindow) {
        return {
            source: 'application-rule',
            label: `appid=${appRule.appid} (${context.origin})`,
            sticky: appRule.sticky,
            above: appRule.above,
            restoreOption: appRule.restore_window_option ?? RestoreWindowOption.DISABLE,
            window: appRule.window ?? null,
            followParentWorkspace: false,
        };
    }

    // Child / subsequent window under an ApplicationRule -> obey child_window_policy
    switch (appRule.child_window_policy) {
    case ChildWindowPolicy.STATES_ONLY:
        return {
            source: 'application-child-policy',
            label: `appid=${appRule.appid} (${context.origin}, states_only)`,
            sticky: appRule.sticky,
            above: appRule.above,
            restoreOption: RestoreWindowOption.DISABLE,
            window: null,
            followParentWorkspace: false,
        };
    case ChildWindowPolicy.FOLLOW_WORKSPACE:
        return {
            source: 'application-child-policy',
            label: `appid=${appRule.appid} (${context.origin}, follow_workspace)`,
            sticky: false,
            above: false,
            restoreOption: RestoreWindowOption.DISABLE,
            window: appRule.window ?? null,
            followParentWorkspace: true,
        };
    case ChildWindowPolicy.APPLY_ALL:
        return {
            source: 'application-child-policy',
            label: `appid=${appRule.appid} (${context.origin}, apply_all)`,
            sticky: appRule.sticky,
            above: appRule.above,
            restoreOption: appRule.restore_window_option ?? RestoreWindowOption.DISABLE,
            window: appRule.window ?? null,
            followParentWorkspace: false,
        };
    case ChildWindowPolicy.IGNORE:
    default:
        return null;
    }
}

/**
 * Classifies Meta.Window instances into GNOME-launched main windows vs
 * runtime child/subsequent/transient windows and traces parent .desktop apps.
 */
export class WindowClassifier {
    constructor() {
        this._tracker = Shell.WindowTracker.get_default();
        this._appSystem = Shell.AppSystem.get_default();
        this._startupNotification = global.display.get_startup_notification();

        /** @type {Map<string, {id: string, appId: string, wmClass: string, timestamp: number, consumed: boolean}>} */
        this._recentStartups = new Map();

        /** @type {Map<string, number>} appId -> monotonic ms when app entered STARTING */
        this._recentAppStarting = new Map();

        /** @type {Map<number, string>} pid -> cached cgroup appId */
        this._pidCgroupCache = new Map();

        /** @type {WeakMap<Meta.Window, Object>} */
        this._cachedOrigins = new WeakMap();

        this._signalIds = [];
    }

    enable() {
        // Seed existing active startup sequences
        this._syncStartupSequences();

        if (this._startupNotification) {
            const id = this._startupNotification.connect('changed', (_sn, sequence) => {
                this._recordStartupSequence(sequence);
            });
            this._signalIds.push({obj: this._startupNotification, id});
        }

        const trackerSeqId = this._tracker.connect('startup-sequence-changed', (_tracker, sequence) => {
            this._recordStartupSequence(sequence);
        });
        this._signalIds.push({obj: this._tracker, id: trackerSeqId});

        const appStateId = this._appSystem.connect('app-state-changed', (_sys, app) => {
            if (!app)
                return;
            const appId = app.get_id();
            if (!appId)
                return;
            if (app.get_state() === Shell.AppState.STARTING) {
                this._recentAppStarting.set(appId, GLib.get_monotonic_time() / 1000);
            }
        });
        this._signalIds.push({obj: this._appSystem, id: appStateId});
    }

    disable() {
        for (const {obj, id} of this._signalIds) {
            try {
                obj.disconnect(id);
            } catch {
                // Ignore if already disconnected
            }
        }
        this._signalIds = [];
        this._recentStartups.clear();
        this._recentAppStarting.clear();
        this._pidCgroupCache.clear();
    }

    _nowMs() {
        return GLib.get_monotonic_time() / 1000;
    }

    _pruneExpired() {
        const now = this._nowMs();
        for (const [id, entry] of this._recentStartups.entries()) {
            if (now - entry.timestamp > STARTUP_MATCH_WINDOW_MS)
                this._recentStartups.delete(id);
        }
        for (const [appId, ts] of this._recentAppStarting.entries()) {
            if (now - ts > APP_STARTING_WINDOW_MS)
                this._recentAppStarting.delete(appId);
        }
        if (this._pidCgroupCache.size > 256)
            this._pidCgroupCache.clear();
    }

    _syncStartupSequences() {
        const sequences = this._tracker.get_startup_sequences?.() ?? [];
        for (const seq of sequences)
            this._recordStartupSequence(seq);
    }

    _recordStartupSequence(sequence) {
        if (!sequence)
            return;
        const id = sequence.get_id?.();
        if (!id)
            return;
        const existing = this._recentStartups.get(id);
        if (existing) {
            // Keep consumed flag and update appId/wmClass if newly available
            if (!existing.appId)
                existing.appId = sequence.get_application_id?.() ?? '';
            if (!existing.wmClass)
                existing.wmClass = sequence.get_wmclass?.() ?? '';
            return;
        }
        this._recentStartups.set(id, {
            id,
            appId: sequence.get_application_id?.() ?? '',
            wmClass: sequence.get_wmclass?.() ?? '',
            timestamp: this._nowMs(),
            consumed: false,
        });
    }

    /**
     * Try to consume a GNOME-initiated StartupSequence or STARTING state for this window.
     * @param {Meta.Window} window
     * @param {string} effectiveAppId
     * @param {string} wmClass
     * @returns {boolean}
     */
    _consumeGnomeLaunch(window, effectiveAppId, wmClass) {
        this._pruneExpired();

        const startupId = window.get_startup_id?.() ?? '';
        if (startupId) {
            const entry = this._recentStartups.get(startupId);
            if (entry && !entry.consumed) {
                entry.consumed = true;
                return true;
            }
            // Even if we didn't see the sequence before enable, a matching active sequence counts
            const activeSeqs = this._tracker.get_startup_sequences?.() ?? [];
            if (activeSeqs.some(s => s.get_id?.() === startupId))
                return true;
        }

        // Match by appId / wmClass against unconsumed recent GNOME startup sequences
        const lowerWmClass = (wmClass ?? '').toLowerCase();
        for (const entry of this._recentStartups.values()) {
            if (entry.consumed)
                continue;
            const appMatch = effectiveAppId && entry.appId && entry.appId === effectiveAppId;
            const wmMatch = lowerWmClass && entry.wmClass && entry.wmClass.toLowerCase() === lowerWmClass;
            if (appMatch || wmMatch) {
                entry.consumed = true;
                return true;
            }
        }

        // Fallback: Shell.App recently transitioned into STARTING (GNOME launch)
        if (effectiveAppId && this._recentAppStarting.has(effectiveAppId)) {
            this._recentAppStarting.delete(effectiveAppId);
            return true;
        }

        return false;
    }

    /**
     * Resolve own appId and traced parent .desktop appId for a window.
     * @param {Meta.Window} window
     * @returns {{appId: string, parentAppId: string, effectiveAppId: string, isWindowBacked: boolean}}
     */
    resolveAppIds(window) {
        const app = this._tracker.get_window_app(window);
        const isWindowBacked = app ? app.is_window_backed() : true;
        const appId = (app && !isWindowBacked) ? (app.get_id() ?? '') : '';

        let parentAppId = '';

        // 1. Trace via transient parent / root ancestor
        const transientFor = window.get_transient_for?.() ?? null;
        if (transientFor) {
            const root = window.find_root_ancestor?.() ?? transientFor;
            if (root && root !== window) {
                const rootApp = this._tracker.get_window_app(root);
                if (rootApp && !rootApp.is_window_backed())
                    parentAppId = rootApp.get_id() ?? '';
            }
        }

        // 2. If window is window-backed / missing desktop appId, try same-PID sibling or systemd cgroup
        if (!appId && !parentAppId) {
            const pid = window.get_pid?.() ?? 0;
            if (pid > 0) {
                // Check existing windows with same PID
                const allWindows = global.display.list_all_windows?.() ??
                    global.get_window_actors().map(a => a.meta_window);
                for (const other of allWindows) {
                    if (other === window)
                        continue;
                    if (other.get_pid?.() === pid) {
                        const otherApp = this._tracker.get_window_app(other);
                        if (otherApp && !otherApp.is_window_backed()) {
                            parentAppId = otherApp.get_id() ?? '';
                            break;
                        }
                    }
                }

                // Fallback to /proc/<pid>/cgroup systemd scope
                if (!parentAppId) {
                    if (this._pidCgroupCache.has(pid)) {
                        parentAppId = this._pidCgroupCache.get(pid);
                    } else {
                        parentAppId = readAppIdFromPidCgroup(pid);
                        this._pidCgroupCache.set(pid, parentAppId);
                    }
                }
            }
        }

        const effectiveAppId = appId || parentAppId;
        return {appId, parentAppId, effectiveAppId, isWindowBacked};
    }

    /**
     * Check whether a window is a manageable top-level main window candidate.
     * @param {Meta.Window} window
     * @returns {boolean}
     */
    isTopLevelMainCandidate(window) {
        if (!window || window.is_override_redirect?.())
            return false;
        const windowType = window.get_window_type?.();
        if (windowType !== Meta.WindowType.NORMAL)
            return false;
        if (window.get_transient_for?.() !== null)
            return false;
        if (window.is_skip_taskbar?.())
            return false;
        return true;
    }

    /**
     * Count other already-existing main top-level windows belonging to effectiveAppId.
     * @param {Meta.Window} excludeWindow
     * @param {string} effectiveAppId
     * @returns {Meta.Window[]}
     */
    getExistingMainWindows(excludeWindow, effectiveAppId) {
        if (!effectiveAppId)
            return [];

        const allWindows = global.display.list_all_windows?.() ??
            global.get_window_actors().map(a => a.meta_window);

        const result = [];
        for (const w of allWindows) {
            if (!w || w === excludeWindow)
                continue;
            if (!this.isTopLevelMainCandidate(w))
                continue;
            const otherApp = this._tracker.get_window_app(w);
            if (otherApp && !otherApp.is_window_backed() && otherApp.get_id() === effectiveAppId)
                result.push(w);
        }
        return result;
    }

    /**
     * Classify a window (for live rule evaluation or inspection).
     * When `consumeLaunch` is true (first evaluation of a newly created window),
     * it locks in the window's origin so later notify::title re-checks stay consistent.
     *
     * @param {Meta.Window} window
     * @param {boolean} [consumeLaunch=true]
     * @returns {Object} WindowContext
     */
    classify(window, consumeLaunch = true) {
        const windowType = window.get_window_type?.() ?? Meta.WindowType.NORMAL;
        const isOverrideRedirect = window.is_override_redirect?.() ?? false;
        const transientFor = window.get_transient_for?.() ?? null;
        const isSkipTaskbar = window.is_skip_taskbar?.() ?? false;

        const {appId, parentAppId, effectiveAppId, isWindowBacked} = this.resolveAppIds(window);
        const wmClass = window.get_wm_class?.() ?? '';
        const wmClassInstance = window.get_wm_class_instance?.() ?? '';
        const title = window.get_title?.() ?? '';
        const role = window.get_role?.() ?? '';
        const tag = window.get_tag?.() ?? '';
        const pid = window.get_pid?.() ?? 0;
        const clientType = window.get_client_type?.() ?? Meta.WindowClientType.WAYLAND;

        const isIgnored = isOverrideRedirect || IGNORED_WINDOW_TYPES.has(windowType);
        const isTransient = !isIgnored && (
            transientFor !== null ||
            windowType !== Meta.WindowType.NORMAL ||
            isSkipTaskbar
        );

        let origin;
        const cached = this._cachedOrigins.get(window);

        if (cached && !consumeLaunch) {
            origin = cached.origin;
        } else if (isIgnored) {
            origin = 'ignored';
        } else if (isTransient) {
            origin = 'app-transient-window';
        } else {
            const existingMains = this.getExistingMainWindows(window, effectiveAppId);
            const hasExistingMain = existingMains.length > 0;
            const matchedGnomeLaunch = consumeLaunch
                ? this._consumeGnomeLaunch(window, effectiveAppId, wmClass)
                : false;

            if (!hasExistingMain) {
                origin = 'gnome-launch';
            } else if (matchedGnomeLaunch) {
                origin = 'gnome-new-window';
            } else {
                origin = 'app-subsequent-window';
            }
        }

        const isMainWindow = origin === 'gnome-launch' || origin === 'gnome-new-window';
        const isChildWindow = origin === 'app-transient-window' || origin === 'app-subsequent-window';

        const context = {
            origin,
            appId,
            parentAppId,
            effectiveAppId,
            isWindowBacked,
            isMainWindow,
            isChildWindow,
            isTransient,
            transientFor,
            windowType,
            wmClass,
            wmClassInstance,
            title,
            role,
            tag,
            pid,
            clientType,
        };

        if (consumeLaunch)
            this._cachedOrigins.set(window, context);

        return context;
    }

    /**
     * Find the parent or main window's workspace for FOLLOW_WORKSPACE policy.
     * @param {Meta.Window} window
     * @param {Object} context
     * @returns {Meta.Workspace|null}
     */
    findParentWorkspace(window, context) {
        if (context.transientFor) {
            const ws = context.transientFor.get_workspace?.();
            if (ws)
                return ws;
        }
        const existingMains = this.getExistingMainWindows(window, context.effectiveAppId);
        if (existingMains.length > 0) {
            return existingMains[0].get_workspace?.() ?? null;
        }
        return null;
    }

    /**
     * Build a serializable snapshot of all currently open manageable windows
     * for the D-Bus `listWindows` API (used by the Preferences window picker).
     * @returns {Array<Object>}
     */
    listOpenWindowsInfo() {
        const allWindows = global.display.list_all_windows?.() ??
            global.get_window_actors().map(a => a.meta_window);

        // Sort by stable sequence so the oldest main window of an app is identifiable
        const sorted = [...allWindows].sort((a, b) =>
            (a.get_stable_sequence?.() ?? 0) - (b.get_stable_sequence?.() ?? 0)
        );

        const seenMainByApp = new Set();
        const items = [];

        for (const w of sorted) {
            if (!w || w.is_override_redirect?.())
                continue;
            const windowType = w.get_window_type?.() ?? Meta.WindowType.NORMAL;
            if (IGNORED_WINDOW_TYPES.has(windowType))
                continue;

            const {appId, parentAppId, effectiveAppId, isWindowBacked} = this.resolveAppIds(w);
            const isTransient = (w.get_transient_for?.() !== null) ||
                windowType !== Meta.WindowType.NORMAL ||
                Boolean(w.is_skip_taskbar?.());

            let isChild = isTransient;
            if (!isTransient && effectiveAppId) {
                if (seenMainByApp.has(effectiveAppId)) {
                    isChild = true;
                } else {
                    seenMainByApp.add(effectiveAppId);
                }
            }

            const rect = w.get_frame_rect();
            let workspace = w.get_workspace?.()?.index?.() ?? -1;
            if (w.is_on_all_workspaces?.())
                workspace = -1;

            items.push({
                id: w.get_id?.() ?? 0,
                appid: appId,
                parent_appid: parentAppId,
                effective_appid: effectiveAppId,
                is_window_backed: isWindowBacked,
                title: w.get_title?.() ?? '',
                wm_class: w.get_wm_class?.() ?? '',
                wm_class_instance: w.get_wm_class_instance?.() ?? '',
                role: w.get_role?.() ?? '',
                tag: w.get_tag?.() ?? '',
                window_type: windowType,
                is_transient: isTransient,
                is_child: isChild,
                workspace,
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
            });
        }

        return items;
    }
}
