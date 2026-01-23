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
import Shell from 'gi://Shell';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import { ApplicationRule, PatternRule, RuleManager, RestoreWindowOption } from './rule.js';

const WindowTracker = Shell.WindowTracker.get_default();

const DbusInterfaceXml = `
<node>
  <interface name="org.gnome.Shell.Extensions.auto_set_window_states">
    <method name="getWindowInfo">
      <arg type="s" name="appid" direction="in"/>
      <arg type="a{sv}" name="position_and_size" direction="out"/>
    </method>
  </interface>
</node>`;

class DbusService {
    getWindowInfo(appid) {
        const windows = global.get_window_actors().map(w => w.meta_window);
        const targetWindow = windows.find(w => WindowTracker.get_window_app(w)?.get_id() === appid);

        if (!targetWindow) {
            log(`No window found for appid=${appid}`);
            return new GLib.Variant('(a{sv})', [{}]);
        }

        let geometry = targetWindow.get_frame_rect();

        let workspace_index = targetWindow.get_workspace().index();
        if (targetWindow.is_on_all_workspaces()) {
            workspace_index = -1;
        }

        return new GLib.Variant('(a{sv})', [{
            workspace: GLib.Variant.new_int32(workspace_index),
            x: GLib.Variant.new_int32(geometry.x),
            y: GLib.Variant.new_int32(geometry.y),
            width: GLib.Variant.new_int32(geometry.width),
            height: GLib.Variant.new_int32(geometry.height)
        }]);
    }
}

const log = (msg) => {
    console.log(`[auto-set-window-states] ${msg}`);
}

function isDynamicWorkspaceEnabled() {
   return Meta.prefs_get_dynamic_workspaces()
}

export default class AutoSetWindowStatesExtension extends Extension {
    enable() {
        this._settings = this.getSettings();

        this.appRuleManager = new RuleManager(this._settings, ApplicationRule);
        this.patternRuleManager = new RuleManager(this._settings, PatternRule);
        this.appRuleManager.loadRulesFromSettings();
        this.patternRuleManager.loadRulesFromSettings();

        this._signalIds = {};
        this._signalIds.settingsChanged = this._settings.connect('changed', () => {
            this.appRuleManager.loadRulesFromSettings();
            this.patternRuleManager.loadRulesFromSettings();
            log(`Settings changed, reloaded rules. ${this.appRuleManager.rules.length} app rules loaded, ${this.patternRuleManager.rules.length} pattern rules loaded`);
        });

        this._signalIds.windowCreated = global.display.connect('window-created', (display, window) => {
            // we only apply once when the window is created
            this.appRuleManager.rules.forEach(rule => {
                const appid = WindowTracker.get_window_app(window)?.get_id() ?? "";
                if (rule.appid === appid) {
                    log(`Matched ApplicationRule for appid=${appid}`);
                    this._applyRuleToWindow(`appid=${appid}`, window, rule);
                }
            });

            this.patternRuleManager.rules.forEach(rule => {
                const { type, pattern } = rule;
                const regexp = new RegExp(pattern, 'i');
                let value, label;

                if (type === "wmclass") {
                    value = window.get_wm_class() ?? "";
                    label = "wmclass";
                } else if (type === "title") {
                    value = window.get_title() ?? "";
                    label = "title";
                }

                if (value !== "" && regexp.test(value)) {
                    log(`Matched PatternRule (${label}) for pattern=${pattern}, ${label}=${value}`);
                    this._applyRuleToWindow(`${label}=${value}`, window, rule);
                }
            });
        });

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DbusInterfaceXml, new DbusService());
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
        this.appRuleManager = null;
        this.patternRuleManager = null;
        this._signalIds.settingsChanged && this._settings.disconnect(this._signalIds.settingsChanged);
        this._signalIds.windowCreated && global.display.disconnect(this._signalIds.windowCreated);
        this._signalIds = {};
        this._settings = null;

        if(this._dbus) {
            Gio.bus_unown_name(this._dbus_owner_id);
            this._dbus.unexport();
            this._dbus = null;
        }
    }


    _applyRuleToWindow(identifier, window, rule) {
        const configure = window.connect("configure", (self, window_config) => {
            rule.sticky && self.stick();
            rule.above && self.make_above();
            if (rule.window !== null) {
                switch (rule.restore_window_option) {
                    case RestoreWindowOption.DISABLE:
                        break;
                    case RestoreWindowOption.WINDOW_POSITION:
                        window_config.set_position(rule.window.x, rule.window.y);
                        window_config.set_size(rule.window.width, rule.window.height);
                        break;
                    case RestoreWindowOption.WORKSPACE:
                        change_workspace(self, rule.window.workspace);
                        break;
                    case RestoreWindowOption.BOTH:
                        window_config.set_position(rule.window.x, rule.window.y);
                        window_config.set_size(rule.window.width, rule.window.height);
                        change_workspace(self, rule.window.workspace);
                        break;
                }
            }
            log(`Applying ApplicationRule to window of ${identifier}: sticky=${window.is_on_all_workspaces()}, above=${window.is_above()}`);
            window.disconnect(configure);
        });
    };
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
