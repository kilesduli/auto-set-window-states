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
import {
    ApplicationRule,
    PatternRule,
    RuleManager,
    Window,
    RestoreWindowOption,
    ChildWindowPolicy,
    WindowScope,
    PatternMatchTypes,
} from './rule.js';

const log = (msg) => {
    console.log(`[auto-set-window-states] ${msg}`);
};

function escapeMarkup(text) {
    return GLib.markup_escape_text(String(text ?? ''), -1);
}

function escapeRegex(text) {
    return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

function getDesktopInfoFromAppId(appId) {
    if (!appId)
        return null;
    const apps = Gio.app_info_get_all();
    return apps.find(app => app.get_id() === appId) ?? null;
}

function getAppIconImage(app) {
    const appIconString = app?.get_icon()?.to_string() ?? 'icon-missing';

    return new Gtk.Image({
        gicon: Gio.icon_new_for_string(appIconString),
        iconSize: Gtk.IconSize.LARGE,
    });
}

function callExtensionDbus(method, params, replyType) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            'org.gnome.Shell',
            '/org/gnome/Shell/Extensions/auto_set_window_states',
            'org.gnome.Shell.Extensions.auto_set_window_states',
            method,
            params,
            replyType,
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

function getWindowInfo(appid) {
    return callExtensionDbus(
        'getWindowInfo',
        GLib.Variant.new('(s)', [appid]),
        GLib.VariantType.new('(a{sv})')
    );
}

function getWindowInfoForPattern(rule) {
    return callExtensionDbus(
        'getWindowInfoForPattern',
        GLib.Variant.new('(suss)', [
            rule.appid ?? '',
            rule.window_scope ?? WindowScope.ANY,
            rule.type ?? 'wmclass',
            rule.pattern ?? '',
        ]),
        GLib.VariantType.new('(a{sv})')
    );
}

async function listOpenWindows() {
    const reply = await callExtensionDbus(
        'listWindows',
        null,
        GLib.VariantType.new('(aa{sv})')
    );
    const rawList = reply.get_child_value(0).deep_unpack();
    return rawList.map(item => ({
        id: item.id?.unpack() ?? '',
        appid: item.appid?.unpack() ?? '',
        parent_appid: item.parent_appid?.unpack() ?? '',
        effective_appid: item.effective_appid?.unpack() ?? '',
        is_window_backed: item.is_window_backed?.unpack() ?? false,
        title: item.title?.unpack() ?? '',
        wm_class: item.wm_class?.unpack() ?? '',
        wm_class_instance: item.wm_class_instance?.unpack() ?? '',
        role: item.role?.unpack() ?? '',
        tag: item.tag?.unpack() ?? '',
        window_type: item.window_type?.unpack() ?? 0,
        is_transient: item.is_transient?.unpack() ?? false,
        is_child: item.is_child?.unpack() ?? false,
        workspace: item.workspace?.unpack() ?? -1,
        x: item.x?.unpack() ?? 0,
        y: item.y?.unpack() ?? 0,
        width: item.width?.unpack() ?? -1,
        height: item.height?.unpack() ?? -1,
    }));
}

function computeChildPolicyLabel(policy) {
    switch (policy) {
    case ChildWindowPolicy.STATES_ONLY:
        return _('Child: States Only');
    case ChildWindowPolicy.FOLLOW_WORKSPACE:
        return _('Child: Follow Workspace');
    case ChildWindowPolicy.APPLY_ALL:
        return _('Child: Apply All');
    case ChildWindowPolicy.IGNORE:
    default:
        return _('Child: Ignore');
    }
}

function computeScopeLabel(scope) {
    switch (scope) {
    case WindowScope.CHILD_ONLY:
        return _('Child Only');
    case WindowScope.TRANSIENT_ONLY:
        return _('Dialogs Only');
    case WindowScope.MAIN_ONLY:
        return _('Main Only');
    case WindowScope.ANY:
    default:
        return _('Any');
    }
}

function computePatternTitle(rule) {
    const parts = [];
    if (rule.appid) {
        const app = getDesktopInfoFromAppId(rule.appid);
        parts.push(app ? app.get_display_name() : rule.appid);
    }
    if (rule.window_scope !== WindowScope.ANY)
        parts.push(`[${computeScopeLabel(rule.window_scope)}]`);
    if (rule.pattern)
        parts.push(`${rule.type}: ${rule.pattern}`);

    return escapeMarkup(parts.length > 0 ? parts.join(' · ') : _('Pattern Rule'));
}

function computeFlagsDescription(rule) {
    const flags = [];
    if (rule.sticky)
        flags.push(_('Sticky'));
    if (rule.above)
        flags.push(_('Above'));
    if (rule.restore_window_option && rule.restore_window_option !== RestoreWindowOption.DISABLE)
        flags.push(_('Restore'));
    if (rule instanceof ApplicationRule)
        flags.push(computeChildPolicyLabel(rule.child_window_policy));

    return escapeMarkup(`Rules -> ${flags.join(', ') || _('None')}`);
}

/**
 * Build a pre-filled PatternRule from a captured open window snapshot.
 * @param {Object} win
 * @returns {PatternRule}
 */
function createPatternRuleFromWindow(win) {
    let type = 'title';
    let pattern = '';

    if (win.tag) {
        type = 'tag';
        pattern = `^${escapeRegex(win.tag)}$`;
    } else if (win.role) {
        type = 'role';
        pattern = `^${escapeRegex(win.role)}$`;
    } else if (win.title) {
        type = 'title';
        pattern = escapeRegex(win.title);
    } else if (win.wm_class_instance) {
        type = 'wmclass_instance';
        pattern = `^${escapeRegex(win.wm_class_instance)}$`;
    } else if (win.wm_class) {
        type = 'wmclass';
        pattern = `^${escapeRegex(win.wm_class)}$`;
    }

    let scope = WindowScope.ANY;
    if (win.is_transient)
        scope = WindowScope.TRANSIENT_ONLY;
    else if (win.is_child)
        scope = WindowScope.CHILD_ONLY;
    else
        scope = WindowScope.MAIN_ONLY;

    const capturedWindow = new Window({
        workspace: win.workspace,
        x: win.x,
        y: win.y,
        width: win.width,
        height: win.height,
    });

    return new PatternRule({
        appid: win.effective_appid ?? '',
        window_scope: scope,
        type,
        pattern,
        sticky: false,
        above: false,
        restore_window_option: RestoreWindowOption.DISABLE,
        window: capturedWindow,
    });
}

const ApplicationPrefsWidget = GObject.registerClass({
    GTypeName: 'ApplicationPrefsWidget',
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/application_page.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        'application_group',
        'select_application',
    ],
}, class ApplicationPrefsWidget extends Adw.PreferencesPage {
    /** @param {Gio.Settings} settings */
    _init(settings, window) {
        super._init({});
        this._window = window;
        this.ruleManager = new RuleManager(settings, ApplicationRule);
        this.ruleManager.loadRulesFromSettings();

        this.ruleManager.rules.forEach((rule) => {
            const ruleTemplate = new RuleTemplate(rule, this._window);
            this._application_group.add(ruleTemplate);
            ruleTemplate.setupSignalUpdate(this.ruleManager);
            ruleTemplate.setupSignalRemove(this.ruleManager, this._application_group);
        });
        this._select_application.connect('clicked',
            () => this._on_select_application());
    }

    _on_select_application() {
        const selectable_apps = getSelectableApps();
        const appChooser = new AppChooserDialog(selectable_apps, this._window);

        appChooser.connect('app-selected', (_dialog, appId) => {
            if (this.ruleManager.checkApplicationRuleExists(appId)) {
                log(`Application rule for ${appId} already exists, not adding duplicate`);
                return;
            }

            const appRule = new ApplicationRule({
                appid: appId,
                sticky: false,
                above: false,
                restore_window_option: RestoreWindowOption.DISABLE,
                child_window_policy: ChildWindowPolicy.IGNORE,
                window: null,
            });

            this.ruleManager.add(appRule);

            const ruleTemplate = new RuleTemplate(appRule, this._window);
            this._application_group.add(ruleTemplate);
            this.ruleManager.saveRules();
            ruleTemplate.setupSignalUpdate(this.ruleManager);
            ruleTemplate.setupSignalRemove(this.ruleManager, this._application_group);
        });

        appChooser.present(this._window);
    }
});

const PatternPrefsWidget = GObject.registerClass({
    GTypeName: 'PatternPrefsWidget',
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/pattern_page.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        'pattern_group',
        'add_new_pattern',
        'pick_open_window',
    ],
}, class PatternPrefsWidget extends Adw.PreferencesPage {
    _init(settings, window) {
        super._init({});
        this._window = window;
        this.ruleManager = new RuleManager(settings, PatternRule);
        this.ruleManager.loadRulesFromSettings();

        this.ruleManager.rules.forEach((rule) => {
            const ruleTemplate = new RuleTemplate(rule, this._window);
            this._pattern_group.add(ruleTemplate);
            ruleTemplate.setupSignalUpdate(this.ruleManager);
            ruleTemplate.setupSignalRemove(this.ruleManager, this._pattern_group);
        });

        this._add_new_pattern.connect('clicked',
            () => this._on_add_new_pattern());
        this._pick_open_window.connect('clicked',
            () => this._on_pick_open_window());
    }

    _addRuleWidget(patternRule, expand = false) {
        this.ruleManager.add(patternRule);

        const ruleTemplate = new RuleTemplate(patternRule, this._window);
        if (expand)
            ruleTemplate.set_expanded(true);
        this._pattern_group.add(ruleTemplate);
        this.ruleManager.saveRules();

        ruleTemplate.setupSignalUpdate(this.ruleManager);
        ruleTemplate.setupSignalRemove(this.ruleManager, this._pattern_group);
    }

    _on_add_new_pattern() {
        const patternRule = new PatternRule({
            type: 'title',
            pattern: '',
            appid: '',
            window_scope: WindowScope.CHILD_ONLY,
            sticky: false,
            above: false,
        });
        this._addRuleWidget(patternRule, true);
    }

    _on_pick_open_window() {
        listOpenWindows().then((windows) => {
            const chooser = new WindowChooserDialog(windows, null, this._window);
            chooser.connect('window-selected', (_dialog, winInfo) => {
                const patternRule = createPatternRuleFromWindow(winInfo);
                this._addRuleWidget(patternRule, true);
            });
            chooser.present(this._window);
        }).catch((e) => {
            log(`Failed to list open windows via D-Bus: ${e}`);
            const chooser = new WindowChooserDialog([], e.message ?? String(e), this._window);
            chooser.present(this._window);
        });
    }
});

export default class AutoSetWindowStatesPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const appPrefsWidget = new ApplicationPrefsWidget(this.getSettings(), window);
        const patternPrefsWidget = new PatternPrefsWidget(this.getSettings(), window);
        window.add(appPrefsWidget);
        window.add(patternPrefsWidget);
    }
}

const AppChooserDialog = GObject.registerClass({
    GTypeName: 'AppChooserDialog',
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/appchooser.ui', GLib.UriFlags.NONE),
    Signals: {'app-selected': {param_types: [GObject.TYPE_STRING]}},
    InternalChildren: [
        'all_desktop_app_group',
    ],
}, class AppChooserDialog extends Adw.PreferencesDialog {
    _init(apps, parent) {
        super._init({});

        this.set_content_height(0.8 * parent.default_height);
        this.set_content_width(0.8 * parent.default_width);
        apps.forEach((app) => this._add_app_row(app));
    }

    _add_app_row(app) {
        const row = new Adw.ActionRow({
            title: escapeMarkup(app.get_display_name()),
            subtitle: escapeMarkup(app.get_description() ?? app.get_id()),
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

const WindowChooserDialog = GObject.registerClass({
    GTypeName: 'WindowChooserDialog',
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/windowchooser.ui', GLib.UriFlags.NONE),
    Signals: {'window-selected': {param_types: [GObject.TYPE_JSOBJECT]}},
    InternalChildren: [
        'open_windows_group',
    ],
}, class WindowChooserDialog extends Adw.PreferencesDialog {
    _init(windows, errorMsg, parent) {
        super._init({});

        this.set_content_height(0.8 * parent.default_height);
        this.set_content_width(0.8 * parent.default_width);

        if (errorMsg) {
            const errRow = new Adw.ActionRow({
                title: _('Could not query open windows'),
                subtitle: escapeMarkup(errorMsg),
            });
            this._open_windows_group.add(errRow);
            return;
        }

        if (!windows || windows.length === 0) {
            const emptyRow = new Adw.ActionRow({
                title: _('No open windows found'),
                subtitle: _('Open the target application or child window first, then try again.'),
            });
            this._open_windows_group.add(emptyRow);
            return;
        }

        // Show child/dialog windows first since that is the primary use case for picking
        const sorted = [...windows].sort((a, b) => Number(b.is_child) - Number(a.is_child));
        sorted.forEach(win => this._addWindowRow(win));
    }

    _addWindowRow(win) {
        const badge = win.is_transient
            ? _('Dialog')
            : (win.is_child ? _('Child') : _('Main'));
        const displayTitle = win.title || win.wm_class || _('Untitled Window');

        const details = [];
        if (win.effective_appid)
            details.push(`app=${win.effective_appid}`);
        else if (win.is_window_backed)
            details.push('window-backed');
        if (win.wm_class)
            details.push(`class=${win.wm_class}`);
        if (win.wm_class_instance && win.wm_class_instance !== win.wm_class)
            details.push(`instance=${win.wm_class_instance}`);
        if (win.tag)
            details.push(`tag=${win.tag}`);
        if (win.role)
            details.push(`role=${win.role}`);
        details.push(`${win.width}x${win.height}`);

        const row = new Adw.ActionRow({
            title: escapeMarkup(`[${badge}] ${displayTitle}`),
            subtitle: escapeMarkup(details.join(' · ')),
            activatable: true,
        });

        const app = getDesktopInfoFromAppId(win.effective_appid);
        row.add_prefix(getAppIconImage(app));

        this._open_windows_group.add(row);
        row.connect('activated', () => {
            this.emit('window-selected', win);
            this.close();
        });
    }
});

const RuleTemplate = GObject.registerClass({
    GTypeName: 'RuleTemplate',
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/rule_template.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        'remove_button',
        'child_policy_row',
        'parent_app_row',
        'parent_app_entry',
        'pick_parent_app_button',
        'scope_row',
        'pattern_row',
        'pattern_entry',
        'type_row',
        'sticky_row',
        'above_row',
        'restore_chooser_row',
    ],
    Signals: {
        'rule-updated': {},
        'rule-removed': {param_types: [GObject.TYPE_JSOBJECT]},
    },
}, class RuleTemplate extends Adw.ExpanderRow {
    _init(rule, parentWindow) {
        this._rule = rule;
        this._parentWindow = parentWindow;

        if (rule instanceof ApplicationRule) {
            const app = getDesktopInfoFromAppId(rule.appid);
            super._init({
                title: escapeMarkup(app ? app.get_display_name() : (rule.appid || _('Application'))),
                subtitle: computeFlagsDescription(rule),
            });
            this.add_prefix(getAppIconImage(app));

            this._child_policy_row.set_visible(true);
            this._parent_app_row.set_visible(false);
            this._scope_row.set_visible(false);
            this._pattern_row.set_visible(false);
            this._type_row.set_visible(false);

            this._child_policy_row.set_selected(rule.child_window_policy ?? ChildWindowPolicy.IGNORE);
            this._sticky_row.set_active(rule.sticky);
            this._above_row.set_active(rule.above);
            this._restore_chooser_row.init_selected(rule.restore_window_option ?? RestoreWindowOption.DISABLE);
        } else if (rule instanceof PatternRule) {
            super._init({
                title: computePatternTitle(rule),
                subtitle: computeFlagsDescription(rule),
            });

            this._child_policy_row.set_visible(false);
            this._parent_app_row.set_visible(true);
            this._scope_row.set_visible(true);
            this._pattern_row.set_visible(true);
            this._type_row.set_visible(true);
            this._restore_chooser_row.set_visible(true);

            this._parent_app_entry.set_text(rule.appid ?? '');
            this._scope_row.set_selected(rule.window_scope ?? WindowScope.ANY);
            this._pattern_entry.set_text(rule.pattern ?? '');
            const typeIndex = PatternMatchTypes.indexOf(rule.type);
            this._type_row.set_selected(typeIndex >= 0 ? typeIndex : 0);
            this._sticky_row.set_active(rule.sticky);
            this._above_row.set_active(rule.above);
            this._restore_chooser_row.init_selected(rule.restore_window_option ?? RestoreWindowOption.DISABLE);
        }

        this.connect('notify::expanded', () => {
            this._remove_button.set_visible(this.expanded);
        });

        this._remove_button.connect('clicked', () => {
            this.emit('rule-removed', rule);
        });

        this._child_policy_row.connect('notify::selected', () => {
            if (rule instanceof ApplicationRule) {
                rule.child_window_policy = this._child_policy_row.get_selected();
                this.set_subtitle(computeFlagsDescription(rule));
                this.emit('rule-updated');
            }
        });

        this._parent_app_entry.connect('changed', () => {
            if (rule instanceof PatternRule) {
                rule.appid = this._parent_app_entry.get_text().trim();
                this.set_title(computePatternTitle(rule));
                this.emit('rule-updated');
            }
        });

        this._pick_parent_app_button.connect('clicked', () => {
            if (!(rule instanceof PatternRule) || !this._parentWindow)
                return;
            const appChooser = new AppChooserDialog(getSelectableApps(), this._parentWindow);
            appChooser.connect('app-selected', (_dialog, appId) => {
                this._parent_app_entry.set_text(appId);
            });
            appChooser.present(this._parentWindow);
        });

        this._scope_row.connect('notify::selected', () => {
            if (rule instanceof PatternRule) {
                rule.window_scope = this._scope_row.get_selected();
                this.set_title(computePatternTitle(rule));
                this.emit('rule-updated');
            }
        });

        this._pattern_entry.connect('changed', () => {
            if (rule instanceof PatternRule) {
                rule.pattern = this._pattern_entry.get_text();
                this.set_title(computePatternTitle(rule));
                this.emit('rule-updated');
            }
        });

        this._type_row.connect('notify::selected', () => {
            if (rule instanceof PatternRule) {
                const idx = this._type_row.get_selected();
                rule.type = PatternMatchTypes[idx] ?? 'wmclass';
                this.set_title(computePatternTitle(rule));
                this.emit('rule-updated');
            }
        });

        this._sticky_row.connect('notify::active', () => {
            rule.sticky = this._sticky_row.get_active();
            this.set_subtitle(computeFlagsDescription(rule));
            this.emit('rule-updated');
        });

        this._above_row.connect('notify::active', () => {
            rule.above = this._above_row.get_active();
            this.set_subtitle(computeFlagsDescription(rule));
            this.emit('rule-updated');
        });

        this._restore_chooser_row.connect('rule-option-updated', (_row, selected_index) => {
            rule.restore_window_option = selected_index;
            this.set_subtitle(computeFlagsDescription(rule));
            this.emit('rule-updated');
        });

        this._restore_chooser_row.connect('save_button_clicked', (_row, selected_index) => {
            this._windowInfo(rule).then((window) => {
                if (!window)
                    throw new Error('No matching window information found');

                log(`Fetched window information: ${JSON.stringify(window)}`);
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
                log(`Saved window information: ${JSON.stringify(rule.window)}`);
                this.emit('rule-updated');
            }).catch((e) => {
                log(`Save window info failed: ${e}`);
            });
        });
    }

    _windowInfo(rule) {
        const callPromise = rule instanceof PatternRule
            ? getWindowInfoForPattern(rule)
            : getWindowInfo(rule.appid);

        return callPromise.then((reply) => {
            const value = reply.get_child_value(0).deep_unpack();
            return Window.GlibVariantToWindow(value);
        }).catch((e) => {
            throw new Error(`DBus call failed: ${e}`);
        });
    }

    setupSignalUpdate(ruleManager) {
        this.connect('rule-updated', () => {
            ruleManager.saveRules();
        });
    }

    setupSignalRemove(ruleManager, group) {
        this.connect('rule-removed', (_template, rule) => {
            if (ruleManager.remove(rule)) {
                ruleManager.saveRules();
                group.remove(this);
            }
        });
    }
});

const RestoreChooserRow = GObject.registerClass({
    GTypeName: 'RestoreChooserRow',
    Template: GLib.uri_resolve_relative(import.meta.url, './ui/restore_chooser_row.ui', GLib.UriFlags.NONE),
    InternalChildren: [
        'restore_option_choose',
        'restore_option',
        'save_window_info_button',
    ],
    Signals: {
        'rule-option-updated': {param_types: [GObject.TYPE_UINT]},
        'save_button_clicked': {param_types: [GObject.TYPE_UINT]},
    },
}, class RestoreChooserRow extends Adw.ActionRow {
    _init() {
        super._init({});
        this._restore_option_choose.connect('notify::selected', () => {
            const selected_index = this._restore_option_choose.get_selected();
            this.emit('rule-option-updated', selected_index);
        });
        this._save_window_info_button.connect('clicked', () => {
            const selected_index = this._restore_option_choose.get_selected();
            this.emit('save_button_clicked', selected_index);
        });
    }

    init_selected(index) {
        this._restore_option_choose.set_selected(index);
    }
});
