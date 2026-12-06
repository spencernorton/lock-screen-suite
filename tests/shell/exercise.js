import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {UnlockDialog} from 'resource:///org/gnome/shell/ui/unlockDialog.js';

let dialog = null;
let originalInit = null;
let originalBackground = null;
let originalShowPrompt = null;
let originalContinueDeactivate = null;

export async function exercise(extension, {wait, expect, phase}) {
    expect(extension._customizer, 'LockScreenCustomizer did not initialise');
    originalInit = extension._customizer._origInit;
    originalBackground = extension._customizer._origCreateBackground;
    originalShowPrompt = extension._customizer._transitions?._origShowPrompt;
    originalContinueDeactivate = extension._customizer._transitions?._origContinueDeactivate;

    expect(UnlockDialog.prototype._init !== originalInit, 'Enabling did not patch UnlockDialog._init');
    expect(UnlockDialog.prototype._showPrompt !== originalShowPrompt, 'Enabling did not patch UnlockDialog._showPrompt');

    dialog = new UnlockDialog(Main.uiGroup);
    dialog.show();
    await wait(500);
    expect(dialog._lssCustomized && dialog._lssClock?.get_parent(), 'The real UnlockDialog did not load the custom clock');
    expect(dialog._lssAvatarWrap?.get_parent() && dialog._lssAvatarWrap.visible, 'The real UnlockDialog did not attach the resting profile picture badge');
    expect(dialog._lssAtmosphere?.get_parent(), 'The real UnlockDialog did not attach its atmosphere');
    expect(extension._customizer._liveDialogs.has(dialog), 'The dialog was not registered for lifecycle cleanup');
    expect(dialog._notificationsBox?.visible === false, 'Lock-screen notificationsBox was not hidden by default');
    const bg = dialog._backgroundGroup?.get_first_child?.();
    const blur = bg?.get_effect?.('blur');
    expect(blur && blur._failed === false, 'Pyramid LockBlurEffect did not stay active without fallback');
    expect(blur._pyramidValid === true, 'LockBlurEffect did not paint and cache its downsample pyramid');

    // Exercise Clock + Avatar -> Password prompt transition and verify non-overlapping
    // clock exit, hero avatar handoff, and backdrop focus-pull.
    const radiusBefore = blur.radius;
    dialog._ensureAuthPrompt();
    dialog._setTransitionProgress(0.35);
    await wait(80);
    expect(dialog._lssClock.opacity === 0, 'Clock did not fully clear by p=0.35 before password prompt content');
    expect(dialog._lssAvatarWrap.opacity === 0, 'Resting avatar badge did not hand off cleanly to AuthPrompt avatar');

    dialog._setTransitionProgress(1);
    await wait(150);
    expect(dialog._promptBox.visible, 'Password prompt did not become visible at progress=1');
    expect(blur.radius >= radiusBefore, 'Prompt backdrop focus-pull did not preserve/deepen blur');
    expect(blur._pyramidValid === true, 'Prompt blur radius change unexpectedly invalidated the cached downsample pyramid');
    dialog._setTransitionProgress(0);
    await wait(100);
    expect(dialog._lssAvatarWrap.opacity === 255, 'Resting avatar badge did not return cleanly at progress=0');

    if (phase === 'reenabled') {
        dialog.destroy();
        dialog = null;
    }
}

export async function disabled({expect}) {
    expect(UnlockDialog.prototype._init === originalInit, 'Disabling did not restore the upstream dialog constructor');
    expect(UnlockDialog.prototype._createBackground === originalBackground, 'Disabling did not restore the upstream background method');
    expect(UnlockDialog.prototype._showPrompt === originalShowPrompt, 'Disabling did not restore the upstream prompt transition');
    if (originalContinueDeactivate && Main.screenShield) {
        expect(
            Object.getPrototypeOf(Main.screenShield)._continueDeactivate === originalContinueDeactivate,
            'Disabling did not restore ScreenShield._continueDeactivate'
        );
    }
    expect(!dialog._lssCustomized && !dialog._lssClock && !dialog._lssAvatarWrap, 'Disabling did not remove widgets from the live dialog');
    expect(!dialog._promptBox.has_style_class_name('lss-prompt-styled'), 'Disabling did not remove prompt style class');
    expect(!dialog._notificationsBox?._lssPatched, 'Disabling did not restore notificationsBox hooks');
    expect(!Main.messageTray?._bannerBlocked, 'Disabling left MessageTray banners blocked');
    dialog.destroy();
    dialog = null;
}
