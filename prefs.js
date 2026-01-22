
/* prefs.js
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

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { ApplicationRule, PatternRule, RuleManager, Window, RestoreWindowOption } from './rule.js';

const log = (msg) => {
    console.log(`[auto-set-window-states] ${msg}`);
}

function getSelectableApps() {
    const all_desktop_apps = Gio.app_info_get_all();
    const selectable_apps = all_desktop_apps.filter((app) => {
        if (!app.get_id()) return false;
        else if (!app.should_show()) return false;
        return true;
    }).sort((a, b) => a.get_id().localeCompare(b.get_id()));

    return selectable_apps;
}

const ApplicationPrefsWidget = GObject.registerClass({
    GTypeName: "ApplicationPrefsWidget",
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/application_page.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        'application_group',
        'select_application'
    ],
}, class ApplicationPrefsWidget extends Adw.PreferencesPage {
    /** @param {Gio.Settings} settings */
    _init(settings, window) {
        super._init({});
        this.ruleManager = new RuleManager(settings, ApplicationRule);
        this.ruleManager.loadRulesFromSettings();

        this.ruleManager.rules.forEach((rule) => {
            const ruleTemplate = new RuleTemplate(rule);
            this._application_group.add(ruleTemplate);
            ruleTemplate.setupSignalUpdate(this.ruleManager);
            ruleTemplate.setupSignalRemove(this.ruleManager, this._application_group);
        });
        this._window = window;
        this._select_application.connect('clicked',
            () => this._on_select_application());
    }

    _on_select_application() {
        const selectable_apps = getSelectableApps();
        const appChooser = new AppChooserDialog(selectable_apps, this._window);

        appChooser.connect('app-selected', (dialog, appId) => {
            if (this.ruleManager.checkApplicationRuleExists(appId)) {
                // FIXME: Show a toast for duplicate application rule
                log(`Application rule for ${appId} already exists, not adding duplicate`);
                return;
            }

            const appRule = new ApplicationRule({
                appid: appId,
                sticky: false,
                above: false,
                restore_window_last_quit_position: false,
                window: null,
            })

            this.ruleManager.add(appRule);

            const ruleTemplate = new RuleTemplate(appRule);
            this._application_group.add(ruleTemplate);
            this.ruleManager.saveRules();
            ruleTemplate.setupSignalUpdate(this.ruleManager);
            ruleTemplate.setupSignalRemove(this.ruleManager, this._application_group);
        });

        appChooser.present(this._window);
    }
});


const PatternPrefsWidget = GObject.registerClass({
    GTypeName: "PatternPrefsWidget",
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/pattern_page.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        'pattern_group',
        'add_new_pattern'
    ],
}, class PatternPrefsWidget extends Adw.PreferencesPage {
    _init(settings, window) {
        super._init({});
        this.ruleManager = new RuleManager(settings, PatternRule);
        this.ruleManager.loadRulesFromSettings();

        this.ruleManager.rules.forEach((rule) => {
            const ruleTemplate = new RuleTemplate(rule);
            this._pattern_group.add(ruleTemplate);
            ruleTemplate.setupSignalUpdate(this.ruleManager);
            ruleTemplate.setupSignalRemove(this.ruleManager, this._pattern_group);
        });

        this._window = window;
        this._add_new_pattern.connect('clicked',
            () => this._on_add_new_pattern());
    }

    _on_add_new_pattern() {
        const patternRule = new PatternRule({
            type: "wmclass",
            pattern: "",
            sticky: false,
            above: false,
        });

        this.ruleManager.add(patternRule);

        const ruleTemplate = new RuleTemplate(patternRule);
        this._pattern_group.add(ruleTemplate);
        this.ruleManager.saveRules();

        ruleTemplate.setupSignalUpdate(this.ruleManager);
        ruleTemplate.setupSignalRemove(this.ruleManager, this._pattern_group);
    }
});

function getAppIconImage(app) {
  const appIconString = app?.get_icon()?.to_string() ?? "icon-missing";

  return new Gtk.Image({
    gicon: Gio.icon_new_for_string(appIconString),
    iconSize: Gtk.IconSize.LARGE,
  });
}

export default class AutoSetWindowStatesPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const appPrefsWidget = new ApplicationPrefsWidget(this.getSettings(), window);
        const patternPrefsWidget = new PatternPrefsWidget(this.getSettings(), window);
        window.add(appPrefsWidget);
        window.add(patternPrefsWidget);
    }
}


const AppChooserDialog = GObject.registerClass({
    GTypeName: "AppChooserDialog",
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/appchooser.ui', GLib.UriFlags.NONE),
    Signals: { "app-selected": { param_types: [GObject.TYPE_STRING] } },
    InternalChildren: [
        'all_desktop_app_group'
    ]
}, class AppChooserDialog extends Adw.PreferencesDialog {
    _init(apps, parent){
        super._init({});

        this.set_content_height(0.8 * parent.default_height);
        this.set_content_width(0.8 * parent.default_width);
        apps.forEach((app) => this._add_app_row(app));
    }

    _add_app_row(app) {
        const row = new Adw.ActionRow({
            title: app.get_display_name(),
            subtitle: app.get_description(),
            activatable: true,
        });

        row.add_prefix(getAppIconImage(app));

        this._all_desktop_app_group.add(row);
        row.connect('activated', () => {
            this.emit('app-selected', app.get_id());
            this.close();
        });
    }
});

function getDesktopInfoFromAppId(appId) {
    const apps = getSelectableApps();
    return apps.find(app => app.get_id() === appId);
}

function computeFlagsDescription(rule) {
    const flags = [];
    if (rule.sticky) flags.push(_("Sticky"));
    if (rule.above) flags.push(_("Above"));
    if (rule.restore_window_last_quit_position) flags.push(_("Restore Last Quit Position"));
    return `Rules -> ${flags.join(", ") || _("None")}`;
}

function getWindowInfo(appid) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            'org.gnome.Shell',
            '/org/gnome/Shell/Extensions/auto_set_window_states',
            'org.gnome.Shell.Extensions.auto_set_window_states',
            'getWindowInfo',
            GLib.Variant.new('(s)', [appid]),
            GLib.VariantType.new('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (connection, result) => {
                try {
                    const reply = connection.call_finish(result);
                    resolve(reply);
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

const RuleTemplate = GObject.registerClass({
    GTypeName: "RuleTemplate",
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/rule_template.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        "remove_button",
        'pattern_row',
        'pattern_entry',
        'type_row',
        'sticky_row',
        'above_row',
        "restore_chooser_row",
    ],
    Signals: { 
        "rule-updated": {},
        "rule-removed": { param_types: [GObject.TYPE_JSOBJECT] }
    }
}, class RuleTemplate extends Adw.ExpanderRow {
    _init(rule) {
        this._rule = rule;

        if (rule instanceof ApplicationRule) {
            let app = getDesktopInfoFromAppId(rule.appid);
            super._init({
                title: app ? app.get_display_name() : _("Application"),
                subtitle: computeFlagsDescription(rule),
            });
            this.add_prefix(getAppIconImage(app));

            this._pattern_row.set_visible(false);
            this._type_row.set_visible(false);

            this._sticky_row.set_active(rule.sticky);
            this._above_row.set_active(rule.above);
            this._restore_chooser_row.init_selected(rule.restore_window_option);
            // this._restore_window_last_quit_position_row.set_active(rule.restore_window_last_quit_position);
        } else if (rule instanceof PatternRule) {
            super._init({
                title: rule.pattern ? rule.pattern : _("Pattern Rule"),
                subtitle: computeFlagsDescription(rule),
            });
            this._restore_chooser_row.set_visible(false);

            this._pattern_entry.set_text(rule.pattern ?? "");
            this._type_row.set_selected(rule.type === "wmclass" ? 0 : 1);
        }

        this.connect('notify::expanded', () => {
            this._remove_button.set_visible(this.expanded);
        });

        this._remove_button.connect('clicked', () => {
            this.emit("rule-removed", rule);
        });

        this._pattern_entry.connect("changed", () => {
            rule.pattern = this._pattern_entry.get_text();
            this.set_title(rule.pattern || _("Pattern Rule"));
            this.emit("rule-updated");
        });
        this._type_row.connect("notify::selected", () => {
            rule.type = this._type_row.get_selected() === 0 ? "wmclass" : "title";
            this.emit("rule-updated");
        });
        this._sticky_row.connect("notify::active", () => {
            rule.sticky = this._sticky_row.get_active();
            this.set_subtitle(computeFlagsDescription(rule));
            this.emit("rule-updated");
        });
        this._above_row.connect("notify::active", () => {
            rule.above = this._above_row.get_active();
            this.set_subtitle(computeFlagsDescription(rule));
            this.emit("rule-updated");
        });
        this._restore_chooser_row.connect("rule-option-updated", (row, selected_index) => {
            rule.restore_window_option = selected_index;
            this.emit("rule-updated");
        });
        this._restore_chooser_row.connect("save_button_clicked", (row, selected_index) => {
            this._windowInfo(rule).then((window) => {
                if (!window) {
                    throw new Error(`No window information`);
                }
                log(`Fetched window information for appid=${rule.appid}: ${JSON.stringify(window)}`);
                log(`original window information: ${JSON.stringify(rule.window)}`);
                const original_window = rule.window;
                if (original_window) {
                    switch (selected_index) {
                        case RestoreWindowOption.DISABLE:
                        case RestoreWindowOption.BOTH:
                            break;
                        case RestoreWindowOption.WINDOW_POSITION:
                            window = new Window({
                                ...window,
                                workspace: original_window.workspace,
                            });
                            break;
                        case RestoreWindowOption.WORKSPACE:
                            window = new Window({
                                ...original_window,
                                workspace: window.workspace,
                            });
                            break;
                        default:
                            throw new Error(`Invalid restore option index: ${selected_index}`);
                    }
                }
                rule.window = window;
                log(`Saved window information for appid=${rule.appid}: ${JSON.stringify(rule.window)}`);
                this.emit("rule-updated");
            }).catch((e) => {
                log(`Save window for appid=${rule.appid} failed: ${e}`);
            });
        });
    }

    _windowInfo(rule) {
        if (rule instanceof PatternRule) {
            return;
        }

        return getWindowInfo(rule.appid).then((reply) => {
            const value = reply.get_child_value(0).deep_unpack();
            const window = Window.GlibVariantToWindow(value);
            return window;
        }).catch((e) => {
            throw new Error(`DBus call failed: ${e}`);
        });
    }

    setupSignalUpdate(ruleManager) {
        this.connect("rule-updated", () => {
            ruleManager.saveRules();
        });
    }

    setupSignalRemove(ruleManager, group) {
        this.connect("rule-removed", (template, rule) => {
            if (ruleManager.remove(rule)) {
                ruleManager.saveRules();
                group.remove(template);
            }
        });
    }
});

const RestorechooserRow = GObject.registerClass({
    GTypeName: "RestoreChooserRow",
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/restore_chooser_row.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        'restore_option_choose',
        'restore_option',
        'save_window_info_button',
    ],
    Signals: {
        "rule-option-updated": { param_types: [GObject.TYPE_UINT] },
        "save_button_clicked": { param_types: [GObject.TYPE_UINT] }
    }
}, class RestoreChooserRow extends Adw.ActionRow {
    _init() {
        super._init({});
        /**
         * @type {Gtk.DropDown}
         */
        this._restore_option_choose.connect("notify::selected", () => {
            const selected_index = this._restore_option_choose.get_selected();
            this.emit("rule-option-updated", selected_index);
        });
        this._save_window_info_button.connect("clicked", () => {
            const selected_index = this._restore_option_choose.get_selected();
            this.emit("save_button_clicked", selected_index);
        });
    }

    init_selected(index) {
        this._restore_option_choose.set_selected(index);
    }
});
