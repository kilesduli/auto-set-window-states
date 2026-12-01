/* extension.js
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import Meta from 'gi://Meta';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    ApplicationRule,
    PatternRule,
    RuleManager,
    RestoreWindowOption,
} from './rule.js';
import {
    WindowClassifier,
    matchPatternRule,
    resolveActionForContext,
} from './windowClassifier.js';

const TITLE_WATCH_TIMEOUT_MS = 2500;

const DbusInterfaceXml = `
<node>
  <interface name="org.gnome.Shell.Extensions.auto_set_window_states">
    <method name="getWindowInfo">
      <arg type="s" name="appid" direction="in"/>
      <arg type="a{sv}" name="position_and_size" direction="out"/>
    </method>
    <method name="getWindowInfoForPattern">
      <arg type="s" name="appid" direction="in"/>
      <arg type="u" name="window_scope" direction="in"/>
      <arg type="s" name="match_type" direction="in"/>
      <arg type="s" name="pattern" direction="in"/>
      <arg type="a{sv}" name="position_and_size" direction="out"/>
    </method>
    <method name="listWindows">
      <arg type="aa{sv}" name="windows" direction="out"/>
    </method>
  </interface>
</node>`;

const log = (msg) => {
    console.log(`[auto-set-window-states] ${msg}`);
};

function isDynamicWorkspaceEnabled() {
    return Meta.prefs_get_dynamic_workspaces();
}

function packGeometryVariant(targetWindow) {
    if (!targetWindow)
        return new GLib.Variant('(a{sv})', [{}]);

    const geometry = targetWindow.get_frame_rect();
    let workspaceIndex = targetWindow.get_workspace?.()?.index?.() ?? -1;
    if (targetWindow.is_on_all_workspaces?.())
        workspaceIndex = -1;

    return new GLib.Variant('(a{sv})', [{
        workspace: GLib.Variant.new_int32(workspaceIndex),
        x: GLib.Variant.new_int32(geometry.x),
        y: GLib.Variant.new_int32(geometry.y),
        width: GLib.Variant.new_int32(geometry.width),
        height: GLib.Variant.new_int32(geometry.height),
    }]);
}

class DbusService {
    /**
     * @param {WindowClassifier} classifier
     */
    constructor(classifier) {
        this._classifier = classifier;
    }

    getWindowInfo(appid) {
        const windows = global.display.list_all_windows?.() ??
            global.get_window_actors().map(w => w.meta_window);

        // Prefer a top-level main window over a transient dialog/sub-window
        let fallbackWindow = null;
        let mainWindow = null;

        for (const w of windows) {
            const {appId, effectiveAppId} = this._classifier.resolveAppIds(w);
            if (appId !== appid && effectiveAppId !== appid)
                continue;

            if (!fallbackWindow)
                fallbackWindow = w;

            if (this._classifier.isTopLevelMainCandidate(w)) {
                mainWindow = w;
                break;
            }
        }

        const targetWindow = mainWindow ?? fallbackWindow;
        if (!targetWindow) {
            log(`No window found for appid=${appid}`);
            return new GLib.Variant('(a{sv})', [{}]);
        }

        return packGeometryVariant(targetWindow);
    }

    getWindowInfoForPattern(appid, windowScope, matchType, pattern) {
        const probeRule = new PatternRule({
            appid,
            window_scope: windowScope,
            type: matchType,
            pattern,
        });

        const openWindows = this._classifier.listOpenWindowsInfo();
        const allMetaWindows = global.display.list_all_windows?.() ??
            global.get_window_actors().map(w => w.meta_window);

        // Reverse order so recently created child windows are preferred over older main windows
        for (let i = openWindows.length - 1; i >= 0; i--) {
            const info = openWindows[i];
            const pseudoContext = {
                appId: info.appid,
                parentAppId: info.parent_appid,
                effectiveAppId: info.effective_appid,
                isMainWindow: !info.is_child,
                isChildWindow: info.is_child,
                isTransient: info.is_transient,
                wmClass: info.wm_class,
                wmClassInstance: info.wm_class_instance,
                title: info.title,
                role: info.role,
                tag: info.tag,
            };
            if (matchPatternRule(pseudoContext, probeRule)) {
                const targetWindow = allMetaWindows.find(w => (w.get_id?.() ?? 0) === info.id);
                if (targetWindow)
                    return packGeometryVariant(targetWindow);
            }
        }

        log(`No window matched pattern rule (appid=${appid}, scope=${windowScope}, ${matchType}=${pattern})`);
        return new GLib.Variant('(a{sv})', [{}]);
    }

    listWindows() {
        const items = this._classifier.listOpenWindowsInfo();
        const packed = items.map(info => ({
            id: GLib.Variant.new_string(String(info.id)),
            appid: GLib.Variant.new_string(info.appid),
            parent_appid: GLib.Variant.new_string(info.parent_appid),
            effective_appid: GLib.Variant.new_string(info.effective_appid),
            is_window_backed: GLib.Variant.new_boolean(info.is_window_backed),
            title: GLib.Variant.new_string(info.title),
            wm_class: GLib.Variant.new_string(info.wm_class),
            wm_class_instance: GLib.Variant.new_string(info.wm_class_instance),
            role: GLib.Variant.new_string(info.role),
            tag: GLib.Variant.new_string(info.tag),
            window_type: GLib.Variant.new_int32(info.window_type),
            is_transient: GLib.Variant.new_boolean(info.is_transient),
            is_child: GLib.Variant.new_boolean(info.is_child),
            workspace: GLib.Variant.new_int32(info.workspace),
            x: GLib.Variant.new_int32(info.x),
            y: GLib.Variant.new_int32(info.y),
            width: GLib.Variant.new_int32(info.width),
            height: GLib.Variant.new_int32(info.height),
        }));

        return new GLib.Variant('(aa{sv})', [packed]);
    }
}

export default class AutoSetWindowStatesExtension extends Extension {
    enable() {
        this._settings = this.getSettings();

        this.appRuleManager = new RuleManager(this._settings, ApplicationRule);
        this.patternRuleManager = new RuleManager(this._settings, PatternRule);
        this.appRuleManager.loadRulesFromSettings();
        this.patternRuleManager.loadRulesFromSettings();

        this._classifier = new WindowClassifier();
        this._classifier.enable();

        /** @type {Map<Meta.Window, {evaluated: boolean, appliedSource: string|null, signals: Array<{obj: any, id: number}>, titleTimeoutId: number|null}>} */
        this._trackedWindows = new Map();

        this._signalIds = {};
        this._signalIds.settingsChanged = this._settings.connect('changed', () => {
            this.appRuleManager.loadRulesFromSettings();
            this.patternRuleManager.loadRulesFromSettings();
            log(`Settings changed, reloaded rules. ${this.appRuleManager.rules.length} app rules loaded, ${this.patternRuleManager.rules.length} pattern rules loaded`);
        });

        this._signalIds.windowCreated = global.display.connect('window-created', (_display, window) => {
            this._onWindowCreated(window);
        });

        this._signalIds.windowMapped = global.window_manager.connect('map', (_wm, actor) => {
            const window = actor?.meta_window;
            if (!window)
                return;
            const state = this._trackedWindows.get(window);
            if (state && !state.evaluated)
                this._evaluateAndApply(window, null);
        });

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DbusInterfaceXml, new DbusService(this._classifier));
        this._dbus_owner_id = Gio.bus_own_name(
            Gio.BusType.SESSION,
            'org.gnome.Shell',
            Gio.BusNameOwnerFlags.NONE,
            null,
            null,
            null
        );
        this._dbus.export(Gio.DBus.session, '/org/gnome/Shell/Extensions/auto_set_window_states');
    }

    disable() {
        for (const window of [...this._trackedWindows.keys()])
            this._cleanupWindow(window);
        this._trackedWindows.clear();

        if (this._classifier) {
            this._classifier.disable();
            this._classifier = null;
        }

        this.appRuleManager = null;
        this.patternRuleManager = null;
        if (this._signalIds.settingsChanged)
            this._settings.disconnect(this._signalIds.settingsChanged);
        if (this._signalIds.windowCreated)
            global.display.disconnect(this._signalIds.windowCreated);
        if (this._signalIds.windowMapped)
            global.window_manager.disconnect(this._signalIds.windowMapped);
        this._signalIds = {};
        this._settings = null;

        if (this._dbus) {
            Gio.bus_unown_name(this._dbus_owner_id);
            this._dbus.unexport();
            this._dbus = null;
        }
    }

    _onWindowCreated(window) {
        if (!window || window.is_override_redirect?.())
            return;

        const state = {
            evaluated: false,
            appliedSource: null,
            signals: [],
            titleTimeoutId: null,
        };
        this._trackedWindows.set(window, state);

        const unmanagedId = window.connect('unmanaged', () => {
            this._cleanupWindow(window);
        });
        state.signals.push({obj: window, id: unmanagedId});

        // Wayland windows emit `configure` with Meta.WindowConfig before first frame
        const configureId = window.connect('configure', (self, windowConfig) => {
            const isInitial = windowConfig?.get_is_initial ? windowConfig.get_is_initial() : true;
            if (!isInitial && state.evaluated)
                return;

            if (!state.evaluated)
                this._evaluateAndApply(self, windowConfig);

            // Disconnect configure after initial evaluation
            this._disconnectSignal(state, window, configureId);
        });
        state.signals.push({obj: window, id: configureId});
    }

    _evaluateAndApply(window, windowConfig) {
        const state = this._trackedWindows.get(window);
        if (!state || state.evaluated)
            return;

        state.evaluated = true;

        const context = this._classifier.classify(window, true);
        if (context.origin === 'ignored') {
            this._cleanupWindow(window);
            return;
        }

        const action = resolveActionForContext(
            context,
            this.appRuleManager.rules,
            this.patternRuleManager.rules
        );

        if (action) {
            this._applyAction(window, windowConfig, action, context, false);
            state.appliedSource = action.source;
        } else {
            log(`No rule applied for ${context.effectiveAppId || context.wmClass || 'unknown'} (origin=${context.origin}, transient=${context.isTransient})`);
        }

        // If no PatternRule matched yet and there are title-based PatternRules,
        // watch notify::title briefly for late-titled child windows (e.g. PiP, Electron/web dialogs).
        const alreadyMatchedPattern =
            state.appliedSource === 'app-pattern-rule' ||
            state.appliedSource === 'pattern-rule';

        const hasTitlePatternRules = this.patternRuleManager.rules.some(
            r => r.type === 'title' && (r.pattern ?? '').trim() !== ''
        );

        if (!alreadyMatchedPattern && hasTitlePatternRules) {
            this._watchLateTitle(window, state);
        } else {
            this._cleanupWindow(window);
        }
    }

    _watchLateTitle(window, state) {
        const titleSigId = window.connect('notify::title', () => {
            const context = this._classifier.classify(window, false);
            const patternAction = resolveActionForContext(
                context,
                [],
                this.patternRuleManager.rules
            );
            if (!patternAction)
                return;

            const isOverride = state.appliedSource !== null;
            log(`Late title match triggered (${patternAction.label}) for title="${context.title}"`);
            this._applyAction(window, null, patternAction, context, isOverride);
            state.appliedSource = patternAction.source;
            this._cleanupWindow(window);
        });
        state.signals.push({obj: window, id: titleSigId});

        state.titleTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TITLE_WATCH_TIMEOUT_MS, () => {
            state.titleTimeoutId = null;
            this._cleanupWindow(window);
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyAction(window, windowConfig, action, context, isOverride) {
        if (action.sticky)
            window.stick();
        else if (isOverride && window.is_on_all_workspaces?.())
            window.unstick();

        if (action.above)
            window.make_above();
        else if (isOverride && window.is_above?.())
            window.unmake_above();

        if (action.followParentWorkspace) {
            const parentWs = this._classifier.findParentWorkspace(window, context);
            if (parentWs) {
                window.change_workspace(parentWs);
            } else if (action.window !== null) {
                change_workspace(window, action.window.workspace);
            }
        } else if (action.window !== null) {
            const applyGeometry = () => {
                if (windowConfig) {
                    windowConfig.set_position(action.window.x, action.window.y);
                    if (action.window.width > 0 && action.window.height > 0)
                        windowConfig.set_size(action.window.width, action.window.height);
                } else {
                    const rect = window.get_frame_rect();
                    const w = action.window.width > 0 ? action.window.width : rect.width;
                    const h = action.window.height > 0 ? action.window.height : rect.height;
                    window.move_resize_frame(true, action.window.x, action.window.y, w, h);
                }
            };

            switch (action.restoreOption) {
            case RestoreWindowOption.DISABLE:
                break;
            case RestoreWindowOption.WINDOW_POSITION:
                applyGeometry();
                break;
            case RestoreWindowOption.WORKSPACE:
                change_workspace(window, action.window.workspace);
                break;
            case RestoreWindowOption.BOTH:
                applyGeometry();
                change_workspace(window, action.window.workspace);
                break;
            }
        }

        log(`Applied ${action.source} [${action.label}] to window (origin=${context.origin}): sticky=${window.is_on_all_workspaces()}, above=${window.is_above()}`);
    }

    _disconnectSignal(state, obj, id) {
        const idx = state.signals.findIndex(s => s.obj === obj && s.id === id);
        if (idx !== -1)
            state.signals.splice(idx, 1);
        try {
            obj.disconnect(id);
        } catch {
            // Ignore if already disconnected
        }
    }

    _cleanupWindow(window) {
        const state = this._trackedWindows.get(window);
        if (!state)
            return;
        this._trackedWindows.delete(window);

        if (state.titleTimeoutId !== null) {
            GLib.Source.remove(state.titleTimeoutId);
            state.titleTimeoutId = null;
        }
        for (const {obj, id} of state.signals) {
            try {
                obj.disconnect(id);
            } catch {
                // Ignore if object already disposed
            }
        }
        state.signals = [];
    }
}

function change_workspace(window, workspace) {
    if (isDynamicWorkspaceEnabled() || workspace !== -1) {
        const targetWorkspace = global.workspace_manager.get_workspace_by_index(
            workspace === -1 ? global.workspace_manager.n_workspaces - 1 : workspace
        );
        if (targetWorkspace) {
            window.change_workspace(targetWorkspace);
        } else {
            log(`No such workspace index: ${workspace}`);
        }
    }
}
