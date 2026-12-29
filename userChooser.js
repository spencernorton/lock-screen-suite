// Profile chooser between the lock-screen clock and the password prompt.
// Shown only when GNOME itself allows switching to another user.

import Clutter from 'gi://Clutter';
import Gdm from 'gi://Gdm';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as UserWidget from 'resource:///org/gnome/shell/ui/userWidget.js';

const IDLE_TIMEOUT_MS = 2 * 60 * 1000;

// Whether the sign-in screen may show who has an account here. It has its own
// settings profile, which is where administrators hide the list. Until that has
// been read, and where it cannot be, nobody is listed.
const LOGIN_SCREEN = 'org.gnome.login-screen';
let listed = false;

export function readUserListPolicy() {
    listed = false;
    try {
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
        });
        launcher.setenv('DCONF_PROFILE', 'gdm', true);
        launcher.spawnv(['gsettings', 'get', LOGIN_SCREEN, 'disable-user-list'])
            .communicate_utf8_async(null, null, (process, result) => {
                try {
                    listed = process.communicate_utf8_finish(result)[1].trim() === 'false';
                } catch {}
            });
    } catch {}
}

function mayListUsers() {
    return listed && !new Gio.Settings({schema_id: LOGIN_SCREEN}).get_boolean('disable-user-list');
}

// GNOME keeps this button's visibility in step with the number of users
// and the switching and lockdown settings.
export function canChooseUser(dialog) {
    return Boolean(dialog._otherUserButton?.visible) && mayListUsers();
}

// Typing on the lock screen goes to the current user's password, so a
// printable key never opens the chooser.
export function isTypedCharacter(event = Clutter.get_current_event()) {
    return event?.type() === Clutter.EventType.KEY_PRESS &&
        GLib.unichar_isgraph(event.get_key_unicode());
}

export function openUserChooser(dialog, {duration, onSelf, onCancel}) {
    const self = dialog._userName;
    const users = dialog._userManager.list_users()
        .filter(u => u.get_user_name() !== self && !u.is_system_account() && !u.locked)
        .sort((a, b) => a.collate(b));

    // shortcut: one row, about nine profiles fit on a 1080p display;
    // wrap it when a machine has more.
    const box = new St.BoxLayout({
        style_class: 'lss-chooser',
        accessible_name: 'Choose a profile',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.START,
        reactive: true,
        opacity: 0,
    });
    for (const user of [dialog._user, ...users]) {
        const widget = new UserWidget.UserWidget(user, Clutter.Orientation.VERTICAL);
        const button = new St.Button({
            style_class: 'lss-chooser-user',
            child: widget,
            label_actor: widget.label_actor,
            can_focus: true,
        });
        button.connect('clicked', () => {
            if (user === dialog._user)
                onSelf();
            else if (canChooseUser(dialog))
                switchUser(onCancel);
            else
                onCancel();
        });
        box.add_child(button);
    }
    box.connect('key-press-event', (_box, event) => {
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
            onCancel();
            return Clutter.EVENT_STOP;
        }
        // The lock screen's grab keeps keys from reaching the stage, where
        // Shell normally moves the focus.
        return global.focus_manager.navigate_from_event(event);
    });

    // Like the password prompt, go back to the clock when left alone.
    const idleMonitor = global.backend.get_core_idle_monitor();
    const idleId = idleMonitor.add_idle_watch(IDLE_TIMEOUT_MS, onCancel);
    box.connect('destroy', () => idleMonitor.remove_watch(idleId));

    dialog._stack.add_child(box);
    global.focus_manager.add_group(box);
    box.get_first_child().grab_key_focus();
    box.ease({opacity: 255, duration, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    return box;
}

// Only GDM can authenticate another user, so hand over to its sign-in
// screen as GNOME's own switch-user button does.
function switchUser(onCancel) {
    try {
        Gdm.goto_login_session_sync(null);
    } catch (e) {
        console.error(`[lock-screen-suite] could not open the sign-in screen: ${e}`);
    }
    onCancel();
}
