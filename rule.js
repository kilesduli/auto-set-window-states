import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const log = (msg) => {
    console.log(`[auto-set-window-states] ${msg}`);
};

/**
 * @abstract
 */
class RuleBase {
    /**
     * @param {Object} options
     * @param {boolean} [options.sticky=false]
     * @param {boolean} [options.above=false]
     * @param {number} [options.restore_window_option=RestoreWindowOption.DISABLE]
     * @param {Window|null} [options.window=null]
     */
    constructor({
        sticky = false,
        above = false,
        restore_window_option = RestoreWindowOption.DISABLE,
        window = null,
    } = {}) {
        /** @type {boolean} */
        this.sticky = sticky;

        /** @type {boolean} */
        this.above = above;

        /** @type {number} */
        this.restore_window_option = restore_window_option;

        /** @type {Window|null} */
        this.window = (window && Object.keys(window).length > 0) ? window : null;
    }
}

/**
 * How to restore saved window geometry/workspace.
 * @readonly
 * @enum {number}
 */
const RestoreWindowOption = {
    DISABLE: 0,
    WINDOW_POSITION: 1,
    WORKSPACE: 2,
    BOTH: 3,
};

/**
 * How an ApplicationRule handles child/subsequent windows spawned by a running app.
 * @readonly
 * @enum {number}
 */
const ChildWindowPolicy = {
    IGNORE: 0,
    STATES_ONLY: 1,
    FOLLOW_WORKSPACE: 2,
    APPLY_ALL: 3,
};

/**
 * Which window roles a PatternRule applies to.
 * @readonly
 * @enum {number}
 */
const WindowScope = {
    ANY: 0,
    CHILD_ONLY: 1,
    TRANSIENT_ONLY: 2,
    MAIN_ONLY: 3,
};

/**
 * Supported match target types for PatternRule.
 */
const PatternMatchTypes = [
    'wmclass',
    'title',
    'wmclass_instance',
    'role',
    'tag',
];

/**
 * @extends RuleBase
 */
class ApplicationRule extends RuleBase {
    /**
     * @param {Object} options
     * @param {string} [options.appid=""]
     * @param {boolean} [options.sticky=false]
     * @param {boolean} [options.above=false]
     * @param {number} [options.restore_window_option=RestoreWindowOption.DISABLE]
     * @param {Window|null} [options.window=null]
     * @param {number} [options.child_window_policy=ChildWindowPolicy.IGNORE]
     */
    constructor({
        appid = '',
        sticky = false,
        above = false,
        restore_window_option = RestoreWindowOption.DISABLE,
        window = null,
        child_window_policy = ChildWindowPolicy.IGNORE,
    } = {}) {
        super({sticky, above, restore_window_option, window});

        /** @type {string} */
        this.appid = appid;

        /** @type {number} */
        this.child_window_policy = child_window_policy;
    }

    /**
     * @static
     * @readonly
     * @returns {string}
     */
    static get ruleKey() {
        return 'application-rules';
    }

    /**
     * @static
     * @param {Object} variant
     * @returns {ApplicationRule}
     */
    static GlibVariantToRule(variant) {
        const windowVariant = variant.window?.deep_unpack() ?? {};
        return new ApplicationRule({
            appid: variant.appid?.unpack() ?? '',
            sticky: variant.sticky?.unpack() ?? false,
            above: variant.above?.unpack() ?? false,
            restore_window_option: variant.restore_window_option?.unpack() ?? RestoreWindowOption.DISABLE,
            window: Window.GlibVariantToWindow(windowVariant),
            child_window_policy: variant.child_window_policy?.unpack() ?? ChildWindowPolicy.IGNORE,
        });
    }

    /**
     * @returns {Object}
     */
    toGlibVariant() {
        return {
            'appid': GLib.Variant.new_string(this.appid),
            'sticky': GLib.Variant.new_boolean(this.sticky),
            'above': GLib.Variant.new_boolean(this.above),
            'restore_window_option': GLib.Variant.new_uint32(this.restore_window_option),
            'child_window_policy': GLib.Variant.new_uint32(this.child_window_policy),
            'window': this.window === null
                ? new GLib.Variant('a{sv}', {})
                : new GLib.Variant('a{sv}', this.window.toGlibVariant()),
        };
    }
}

/**
 * @extends RuleBase
 */
class PatternRule extends RuleBase {
    /**
     * @param {Object} options
     * @param {string} [options.type="wmclass"]
     * @param {string} [options.pattern=""]
     * @param {string} [options.appid=""] Optional parent desktop appid filter (empty = any app)
     * @param {number} [options.window_scope=WindowScope.ANY]
     * @param {boolean} [options.sticky=false]
     * @param {boolean} [options.above=false]
     * @param {number} [options.restore_window_option=RestoreWindowOption.DISABLE]
     * @param {Window|null} [options.window=null]
     */
    constructor({
        type = 'wmclass',
        pattern = '',
        appid = '',
        window_scope = WindowScope.ANY,
        sticky = false,
        above = false,
        restore_window_option = RestoreWindowOption.DISABLE,
        window = null,
    } = {}) {
        super({sticky, above, restore_window_option, window});

        /** @type {string} */
        this.type = PatternMatchTypes.includes(type) ? type : 'wmclass';

        /** @type {string} */
        this.pattern = pattern;

        /** @type {string} */
        this.appid = appid;

        /** @type {number} */
        this.window_scope = window_scope;
    }

    /**
     * @static
     * @readonly
     * @returns {string}
     */
    static get ruleKey() {
        return 'pattern-rules';
    }

    /**
     * @static
     * @param {Object} variant
     * @returns {PatternRule}
     */
    static GlibVariantToRule(variant) {
        const windowVariant = variant.window?.deep_unpack() ?? {};
        return new PatternRule({
            type: variant.type?.unpack() ?? 'wmclass',
            pattern: variant.pattern?.unpack() ?? '',
            appid: variant.appid?.unpack() ?? '',
            window_scope: variant.window_scope?.unpack() ?? WindowScope.ANY,
            sticky: variant.sticky?.unpack() ?? false,
            above: variant.above?.unpack() ?? false,
            restore_window_option: variant.restore_window_option?.unpack() ?? RestoreWindowOption.DISABLE,
            window: Window.GlibVariantToWindow(windowVariant),
        });
    }

    /**
     * @returns {Object}
     */
    toGlibVariant() {
        return {
            'type': GLib.Variant.new_string(this.type),
            'pattern': GLib.Variant.new_string(this.pattern),
            'appid': GLib.Variant.new_string(this.appid),
            'window_scope': GLib.Variant.new_uint32(this.window_scope),
            'sticky': GLib.Variant.new_boolean(this.sticky),
            'above': GLib.Variant.new_boolean(this.above),
            'restore_window_option': GLib.Variant.new_uint32(this.restore_window_option),
            'window': this.window === null
                ? new GLib.Variant('a{sv}', {})
                : new GLib.Variant('a{sv}', this.window.toGlibVariant()),
        };
    }
}

/**
 * @class
 */
class RuleManager {
    /**
     * @private
     * @type {Array}
     */
    #rules = [];

    /**
     * @param {Gio.Settings} settings
     * @param {typeof ApplicationRule|typeof PatternRule} ruleClass
     */
    constructor(settings, ruleClass) {
        /**
         * @private
         * @type {Gio.Settings}
         */
        this._settings = settings;

        /**
         * @private
         * @type {typeof ApplicationRule|typeof PatternRule}
         */
        this._ruleClass = ruleClass;
    }

    /**
     * @returns {void}
     */
    loadRulesFromSettings() {
        const rawRules = this._settings.get_value(this._ruleClass.ruleKey).deep_unpack();
        this.#rules = rawRules.map(ruleVariant => this._ruleClass.GlibVariantToRule(ruleVariant));
    }

    checkApplicationRuleExists(appid) {
        return this.#rules.some(rule => rule instanceof ApplicationRule && rule.appid === appid);
    }

    /**
     * @param {ApplicationRule|PatternRule} rule
     * @returns {void}
     */
    add(rule) {
        this.#rules.push(rule);
    }

    remove(rule) {
        const index = this.#rules.indexOf(rule);
        if (index > -1) {
            this.#rules.splice(index, 1);
            return true;
        }
        return false;
    }

    /**
     * @returns {void}
     */
    saveRules() {
        const variantRules = this.#rules.map(rule => rule.toGlibVariant());
        const gvariant = new GLib.Variant('aa{sv}', variantRules);
        this._settings.set_value(this._ruleClass.ruleKey, gvariant);
        log(`Saved ${this._ruleClass.ruleKey}: ${variantRules.length} rules`);
    }

    /**
     * @readonly
     * @returns {Array}
     */
    get rules() {
        return this.#rules;
    }
}

/**
 * @typedef {Object} Window
 * @property {number} workspace
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 */
class Window {
    /**
     * @param {Object} options
     * @param {number} [options.workspace=-1]
     * @param {number} [options.x=0]
     * @param {number} [options.y=0]
     * @param {number} [options.width=-1]
     * @param {number} [options.height=-1]
     */
    constructor({workspace = -1, x = 0, y = 0, width = -1, height = -1} = {}) {
        this.workspace = workspace;
        this.x = x;
        this.y = y;
        this.width = width;
        this.height = height;
    }

    /**
     * @returns {Object}
     */
    toGlibVariant() {
        return {
            'workspace': GLib.Variant.new_int32(this.workspace),
            'x': GLib.Variant.new_int32(this.x),
            'y': GLib.Variant.new_int32(this.y),
            'width': GLib.Variant.new_int32(this.width),
            'height': GLib.Variant.new_int32(this.height),
        };
    }

    static GlibVariantToWindow(variant) {
        if (!variant || Object.keys(variant).length === 0) {
            return null;
        }
        return new Window({
            workspace: variant.workspace?.unpack() ?? -1,
            x: variant.x?.unpack() ?? 0,
            y: variant.y?.unpack() ?? 0,
            width: variant.width?.unpack() ?? -1,
            height: variant.height?.unpack() ?? -1,
        });
    }
}

export {
    ApplicationRule,
    PatternRule,
    RuleManager,
    Window,
    RestoreWindowOption,
    ChildWindowPolicy,
    WindowScope,
    PatternMatchTypes,
};
