import { choiceGroup, commandButton, element, markUnavailable, openNativeDialog } from './components.js';
import { fill, formatSize, formatTime, messageBlock, section } from './account-parts.js';
import { qrPicture } from './qr-svg.js';
import { clipboardSection } from './clipboard-view.js';
import { devicesSection } from './devices-view.js';
import { broadcastSection } from './broadcast-view.js';
import { folderConfirm, folderPrompt, folderSection } from './folder-view.js';
import { createScheduleUiState, scheduleSection } from './schedule-view.js';
import { createTicketUiState, ticketSection } from './ticket-view.js';
import { settingsStandardSection } from './settings-standard-view.js';
import { honestText } from '../app/account-messages.js';
import { validateExchangeQrValues } from '../app/qr-scanner.js';
import { getQrStrings } from '../app/qr-strings.js';
import { fileHandlingSupport } from '../data/browser-facts.js';
import { saveBytes } from '../data/file-download.js';
import { log } from '../data/log.js';
import { openQrScannerDialog } from './qr-scanner-dialog.js';

const serverFileName = 'exchange-server.fmsexch';

async function defaultCopyText(text) {
  try {
    if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') return false;
    await globalThis.navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    log.info(`clipboard write refused (${error && error.name})`);
    return false;
  }
}

async function defaultShareText({ text, title }) {
  if (typeof globalThis.navigator?.share !== 'function') return { ok: false, unsupported: true };
  try {
    await globalThis.navigator.share({ title, text });
    return { ok: true };
  } catch (error) {
    if (error && error.name === 'AbortError') return { ok: false, cancelled: true };
    log.info(`web share refused (${error && error.name})`);
    return { ok: false };
  }
}

// The exchange account block (feature matrix rows 1-11, 16-19 and 21-23) drawn from the sessions' state. DOM
// only: every operation is a method of app/account-session.js, app/directory.js, app/clipboard-session.js or
// app/broadcast-player.js. The view is rebuilt on each state change; typed field values and the focus are
// carried across by element id, a password field is emptied the moment its value is handed to the session,
// and the broadcast's media element is the same node in every rebuild.

function textField({ id, label, hint, type = 'text', autocomplete = 'off', value = '', maxlength, dir = null }) {
  const hintId = hint ? `${id}-hint` : null;
  const inputClass = type === 'password' ? 'text-field uk-input uk-password' : 'text-field uk-input';
  return element('div', { class: 'local-field account-field' }, [
    element('label', { for: id, text: label }),
    element('input', { id, type, class: inputClass, dir, autocomplete, spellcheck: 'false', autocapitalize: 'off', value, maxlength, 'aria-describedby': hintId }),
    hint ? element('p', { class: 'explanation', id: hintId, text: hint }) : null,
  ]);
}

export function createAccountView({
  session,
  directory,
  clipboard,
  settingsStandard = null,
  schedule = null,
  scheduleStrings = null,
  ticket = null,
  ticketStrings = null,
  broadcast,
  broadcastMedia,
  folder,
  strings,
  host,
  language,
  copyText = defaultCopyText,
  shareText = defaultShareText,
  canShare = typeof globalThis.navigator?.share === 'function',
  shortcutInfo = () => ({ supported: true, standalone: false, reason: null, canInstall: false }),
  fileHandlingInfo = () => fileHandlingSupport(globalThis.window),
  installApp = null,
  qrReader = null,
  openCamera = undefined,
  stopStream = undefined,
}) {
  const root = element('div', { class: 'account' });
  const state = session.state;
  const uiStrings = { ...getQrStrings(language), ...strings };
  let secretKind = 'password';
  let invitationKind = 'code';
  let fieldError = null;
  let shareOpen = false;
  let pairingCopyNote = '';
  let shareActionNote = '';
  let activeScanner = null;
  const scheduleUiState = createScheduleUiState();
  const ticketUiState = createTicketUiState();

  function value(id) {
    return root.querySelector(`#${id}`)?.value ?? '';
  }

  function clear(...ids) {
    for (const id of ids) {
      const node = root.querySelector(`#${id}`);
      if (node) node.value = '';
    }
  }

  function run(promise) {
    Promise.resolve(promise).catch((error) => log.error(`account action failed (${error && error.name})`));
  }

  function requireFields(...ids) {
    for (const id of ids) {
      if (value(id).trim()) continue;
      fieldError = { id, key: 'accountRequired' };
      update();
      root.querySelector(`#${id}`)?.focus();
      return false;
    }
    return true;
  }

  function sameTwice(first, second) {
    if (value(first) === value(second)) return true;
    fieldError = { id: second, key: 'accountPasswordsDiffer' };
    update();
    root.querySelector(`#${second}`)?.focus();
    return false;
  }

  // A modal confirmation naming the consequence; Escape and Cancel keep everything.
  function confirmAction({ text, confirmLabel, onConfirm }) {
    let closeDialog = () => {};
    const confirm = commandButton({
      id: 'account.confirm',
      label: confirmLabel,
      rank: 'destructive',
      onActivate: () => {
        closeDialog();
        onConfirm();
      },
    });
    const cancel = commandButton({ id: 'account.cancel', label: strings.accountCancel, rank: 'secondary', onActivate: () => closeDialog() });
    const handle = openNativeDialog({
      root,
      className: 'account-dialog',
      titleId: 'account-dialog-text',
      width: 'narrow',
      initialFocus: cancel,
      onClose: () => update(),
      body: [element('p', { id: 'account-dialog-text', text })],
      answers: [cancel, confirm],
    });
    closeDialog = handle.close;
  }

  function destinationView() {
    return element('p', { class: 'account-destination', id: 'account-destination' }, [
      element('span', { class: 'account-caption', text: `${strings.accountDestination}: ` }),
      element('strong', { dir: 'ltr', class: 'ltr-token', text: host }),
    ]);
  }

  // Item DE verbatim and, beside it, the sentence for a page the server itself serves - before any
  // field that asks for a password (WEB-BINDING normative resolution 4).
  function honestView() {
    const text = honestText(language);
    return section('account-honest', strings.accountHonestTitle, [
      element('p', { text: text.honest }),
      element('p', { text: text.servedPage }),
    ]);
  }

  // What happened, then what to try one step at a time; the code only on the details line (items CY, DA).
  function messageView() {
    const holder = element('div', { class: 'account-notice', id: 'account-notice', role: 'status' });
    const shown = state.message;
    if (shown) {
      holder.append(messageBlock(shown, strings, language, { host, command: 'account.nextStep' }));
    } else if (state.notice?.kind === 'done') {
      holder.append(element('p', { text: fill(strings[state.notice.key], state.notice.values) }));
    } else if (state.busy) {
      holder.append(element('p', { text: strings.accountWorking }));
    }
    return holder;
  }

  function intakeView() {
    const filePicker = element('input', {
      id: 'account-fmsexch-file',
      type: 'file',
      accept: '.fmsexch,application/x-fmsexch,text/plain',
      hidden: true,
    });
    filePicker.addEventListener('change', () => {
      const picked = filePicker.files?.[0] ?? null;
      filePicker.value = '';
      if (picked) run(session.readFile(picked));
    });
    const form = element('form', { class: 'account-form', id: 'account-intake-form', novalidate: true }, [
      textField({ id: 'account-string', label: strings.accountString, hint: strings.accountStringHint, dir: 'ltr' }),
      filePicker,
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'account.readString', label: strings.accountStringRead, attributes: { type: 'submit' } }),
        commandButton({
          id: 'account.scanQr',
          label: uiStrings.qrScanButton,
          onActivate: () => {
            activeScanner?.close();
            activeScanner = openQrScannerDialog({
              root,
              title: uiStrings.qrDialogTitleExchange,
              hint: uiStrings.qrDialogHintExchange,
              strings: uiStrings,
              invalidMessage: uiStrings.qrInvalidExchangeCode,
              reader: qrReader,
              openCamera,
              stopStream,
              onCandidate: (values) => {
                const validated = validateExchangeQrValues(values);
                if (!validated.ok) return { accepted: false, reason: validated.reason };
                session.readString(validated.text);
                return { accepted: true };
              },
              onClose: () => {
                activeScanner = null;
                update();
              },
            });
          },
        }),
        commandButton({
          id: 'account.openFile',
          label: uiStrings.exchangeOpenFileButton,
          onActivate: () => filePicker.click(),
        }),
      ]),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!requireFields('account-string')) return;
      const text = value('account-string');
      clear('account-string');
      session.readString(text);
    });
    const intake = state.intake;
    const facts = [];
    if (intake?.otherServer) {
      facts.push(
        element('p', { text: fill(strings.accountOtherServer, { x: intake.x }) }),
        element('p', {}, [element('a', { href: intake.link, rel: 'noreferrer', text: fill(strings.accountOpenOther, { x: intake.x }) })]),
      );
    } else if (intake) {
      if (intake.name) facts.push(element('p', { class: 'explanation', text: fill(strings.accountStringName, { name: intake.name }) }));
      if (intake.fpHex) {
        facts.push(
          element('p', { class: 'explanation', text: strings.accountFingerprintHint }),
          element('details', { class: 'account-message-details account-fingerprint' }, [
            element('summary', { text: strings.accountFingerprint }),
            element('code', { dir: 'ltr', class: 'ltr-token', text: intake.fpHex }),
          ]),
        );
      }
    }
    const fh = typeof fileHandlingInfo === 'function' ? fileHandlingInfo() : fileHandlingInfo;
    if (fh?.supported) {
      facts.push(element('p', { class: 'explanation', text: uiStrings.fileAssocExchangeSupported }));
    } else if (fh) {
      const fhMarker = commandButton({ id: 'account.fileAssoc', label: uiStrings.fileAssocExchangeLabel, rank: 'secondary', attributes: { id: 'account-fh-capability' } });
      facts.push(markUnavailable(fhMarker, uiStrings.fileAssocExchangeUnavailable));
    }
    return section('account-intake', strings.accountIntakeTitle, [form, ...facts]);
  }

  function choice(id, legend, current, options, onPick) {
    return choiceGroup({
      id,
      legend,
      value: current,
      options,
      onChange: (picked) => {
        onPick(picked);
        update();
      },
    });
  }

  function deviceNameField() {
    return textField({ id: 'account-device-name', label: strings.accountDeviceName, value: state.deviceName, maxlength: 64 });
  }

  function signInView() {
    const signedOut = state.phase === 'signed-out';
    const login = signedOut ? state.entry.login : state.proposedLogin;
    const form = element('form', { class: 'account-form', id: 'account-signin-form', novalidate: true }, [
      textField({ id: 'account-login', label: strings.accountLogin, autocomplete: 'username', value: login }),
      choice('account-secret', strings.accountSecretKind, secretKind, [
        { value: 'password', label: strings.accountWithPassword },
        { value: 'code', label: strings.accountWithCode },
      ], (picked) => {
        secretKind = picked;
      }),
      secretKind === 'code'
        ? textField({ id: 'account-code', label: strings.accountCode, hint: strings.accountCodeHint, maxlength: 64 })
        : textField({ id: 'account-password', label: strings.accountPassword, type: 'password', autocomplete: 'current-password' }),
      signedOut ? null : deviceNameField(),
      element('p', { class: 'explanation', text: strings.accountStorageNote }),
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'account.signIn', label: strings.accountSignIn, rank: 'primary', attributes: { type: 'submit', 'aria-disabled': state.busy ? 'true' : null } }),
        signedOut ? null : commandButton({ id: 'account.showRegister', label: strings.accountShowRegister, onActivate: () => session.showForm('register') }),
        signedOut ? commandButton({ id: 'account.forget', label: strings.accountForget, rank: 'secondary', onActivate: () => run(session.signOut()) }) : null,
      ]),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const secretId = secretKind === 'code' ? 'account-code' : 'account-password';
      if (state.busy || !requireFields('account-login', secretId)) return;
      const secret = value(secretId);
      clear(secretId);
      run(session.signIn({
        login: value('account-login').trim(),
        password: secretKind === 'code' ? '' : secret,
        pairingCode: secretKind === 'code' ? secret : '',
        deviceName: value('account-device-name'),
      }));
    });
    const children = [];
    if (signedOut) children.push(element('p', { text: fill(strings.accountSignedOutLine, { login }) }));
    children.push(form);
    return section('account-signin', strings.accountSignInTitle, children);
  }

  function invitationView() {
    if (state.intake?.invitation) {
      return element('div', { class: 'account-invitation' }, [
        element('p', { text: strings.accountInvitationFilled }),
        element('div', { class: 'command-row' }, [
          commandButton({ id: 'account.otherInvitation', label: strings.accountInvitationOther, rank: 'secondary', onActivate: () => session.clearInvitation() }),
        ]),
      ]);
    }
    return element('div', { class: 'account-invitation' }, [
      choice('account-invitation-kind', strings.accountInvitationKind, invitationKind, [
        { value: 'code', label: strings.accountInvitationCodeOption },
        { value: 'password', label: strings.accountInvitationPasswordOption },
      ], (picked) => {
        invitationKind = picked;
      }),
      invitationKind === 'password'
        ? textField({ id: 'account-invitation-password', label: strings.accountInvitationPassword, type: 'password', autocomplete: 'off' })
        : textField({ id: 'account-invitation-code', label: strings.accountInvitationCode, hint: strings.accountInvitationCodeHint, maxlength: 64 }),
    ]);
  }

  function registerView() {
    const filled = Boolean(state.intake?.invitation);
    const form = element('form', { class: 'account-form', id: 'account-register-form', novalidate: true }, [
      invitationView(),
      textField({ id: 'account-login', label: strings.accountLogin, hint: strings.accountLoginHint, autocomplete: 'username', value: state.proposedLogin, maxlength: 64 }),
      textField({ id: 'account-password', label: strings.accountPassword, hint: strings.accountPasswordHint, type: 'password', autocomplete: 'new-password' }),
      textField({ id: 'account-password-again', label: strings.accountPasswordAgain, type: 'password', autocomplete: 'new-password' }),
      deviceNameField(),
      element('p', { class: 'explanation', text: strings.accountStorageNote }),
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'account.register', label: strings.accountRegister, rank: 'primary', attributes: { type: 'submit', 'aria-disabled': state.busy ? 'true' : null } }),
        commandButton({ id: 'account.showSignIn', label: strings.accountShowSignIn, onActivate: () => session.showForm('sign-in') }),
      ]),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const invitationId = filled ? null : (invitationKind === 'password' ? 'account-invitation-password' : 'account-invitation-code');
      const needed = ['account-login', 'account-password', 'account-password-again'];
      if (invitationId) needed.unshift(invitationId);
      if (state.busy || !requireFields(...needed) || !sameTwice('account-password', 'account-password-again')) return;
      const password = value('account-password');
      const typedInvitation = invitationId ? value(invitationId) : '';
      clear('account-password', 'account-password-again', 'account-invitation-password', 'account-invitation-code');
      run(session.register({
        login: value('account-login').trim(),
        password,
        invitationCode: invitationKind === 'code' ? typedInvitation : '',
        invitationPassword: invitationKind === 'password' ? typedInvitation : '',
        deviceName: value('account-device-name'),
      }));
    });
    return section('account-register', strings.accountRegisterTitle, [form]);
  }

  async function copyInto(text, targetId, setter) {
    const ok = await copyText(text);
    const note = ok ? strings.accountCopied : strings.accountCopyFailed;
    setter(note);
    const node = root.querySelector(`#${targetId}`);
    if (node) node.textContent = note;
  }

  async function shareServerText(text) {
    const outcome = await shareText({ text, title: strings.accountShareTitle });
    if (outcome?.ok) shareActionNote = strings.accountShareSent;
    else if (outcome?.cancelled) shareActionNote = '';
    else shareActionNote = strings.accountShareFailed;
    const node = root.querySelector('#account-share-status');
    if (node) node.textContent = shareActionNote;
  }

  function pairingPanel() {
    const issued = state.pairingCode;
    if (!issued) return null;
    const expiry = formatTime(issued.expiresAt, language);
    const intro = expiry
      ? fill(strings.accountPairingCodeText, { time: expiry })
      : strings.accountPairingCodeNoExpiry;
    return element('div', { class: 'account-panel', id: 'account-pairing-panel', role: 'region', 'aria-labelledby': 'account-pairing-title' }, [
      element('h3', { id: 'account-pairing-title', text: strings.accountPairingTitle }),
      element('p', { class: 'explanation', text: intro }),
      element('p', { class: 'account-secret' }, [
        element('span', { class: 'account-caption', text: `${strings.accountPairingCodeLabel}: ` }),
        element('code', { id: 'account-pairing-code', dir: 'ltr', class: 'ltr-token', text: issued.code }),
      ]),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'account.copyPairingCode',
          label: strings.accountPairingCopy,
          onActivate: () => run(copyInto(issued.code, 'account-pairing-status', (note) => { pairingCopyNote = note; })),
        }),
        commandButton({
          id: 'account.dismissPairingCode',
          label: strings.accountDone,
          rank: 'primary',
          onActivate: () => {
            pairingCopyNote = '';
            session.dismissPairingCode();
          },
        }),
      ]),
      element('p', { id: 'account-pairing-status', role: 'status', text: pairingCopyNote }),
    ]);
  }

  function shareServerPanel(handOn) {
    if (!shareOpen || !handOn.ok) return null;
    const shareButton = commandButton({
      id: 'account.shareServerNative',
      label: strings.accountShareSend,
      onActivate: () => run(shareServerText(handOn.text)),
    });
    const shareControl = canShare ? shareButton : markUnavailable(shareButton, strings.accountShareNoWebShare);
    return element('div', { class: 'account-panel', id: 'account-share-panel', role: 'region', 'aria-labelledby': 'account-share-title' }, [
      element('h3', { id: 'account-share-title', text: strings.accountShareTitle }),
      element('p', { class: 'explanation', text: strings.accountShareMessage }),
      element('p', { class: 'account-secret' }, [
        element('span', { class: 'account-caption', text: `${strings.accountString}: ` }),
        element('code', { id: 'account-share-string', class: 'account-wrap ltr-token', dir: 'ltr', text: handOn.text }),
      ]),
      element('p', { class: 'account-secret' }, [
        element('span', { class: 'account-caption', text: `${strings.accountShareLinkLabel}: ` }),
        element('code', { id: 'account-share-link', class: 'account-wrap ltr-token', dir: 'ltr', text: handOn.link }),
      ]),
      qrPicture(handOn.text, strings.accountShareQrLabel, 'account-qr') ?? element('p', { text: strings.accountShareQrTooLong }),
      element('div', { class: 'command-row' }, [
        commandButton({
          id: 'account.copyServerString',
          label: strings.accountShareCopyString,
          onActivate: () => run(copyInto(handOn.text, 'account-share-status', (note) => { shareActionNote = note; })),
        }),
        commandButton({
          id: 'account.copyServerLink',
          label: strings.accountShareCopyLink,
          onActivate: () => run(copyInto(handOn.link, 'account-share-status', (note) => { shareActionNote = note; })),
        }),
        shareControl,
        commandButton({
          id: 'account.saveServerFile',
          label: strings.accountShareSaveFile,
          onActivate: () => {
            saveBytes(serverFileName, new TextEncoder().encode(handOn.text), 'application/x-fmsexch');
            shareActionNote = strings.accountShareSaved;
            const node = root.querySelector('#account-share-status');
            if (node) node.textContent = shareActionNote;
          },
        }),
        commandButton({
          id: 'account.closeShareServer',
          label: strings.accountDone,
          rank: 'primary',
          onActivate: () => {
            shareOpen = false;
            shareActionNote = '';
            update();
          },
        }),
      ]),
      element('p', { id: 'account-share-status', role: 'status', text: shareActionNote }),
    ]);
  }

  function statusView() {
    const x = host;
    const entry = state.entry;
    const line = state.phase === 'online' ? strings.accountOnline : state.phase === 'connecting' ? strings.accountConnecting : strings.accountOffline;
    const pairing = typeof session.pairingAvailability === 'function' ? session.pairingAvailability() : { available: false, reason: 'offline' };
    const handOn = typeof session.handOnServer === 'function' ? session.handOnServer() : { ok: false, reason: 'offline' };
    if (!handOn.ok) shareOpen = false;

    const pairingButton = commandButton({
      id: 'account.issuePairingCode',
      label: strings.accountPairingIssue,
      rank: 'secondary',
      attributes: { 'aria-disabled': state.busy ? 'true' : null },
      onActivate: () => {
        if (state.busy) return;
        pairingCopyNote = '';
        run(session.issuePairingCode());
      },
    });
    const pairingControl = pairing.available
      ? pairingButton
      : markUnavailable(pairingButton, pairing.reason === 'not-offered' ? strings.accountPairingNotOffered : strings.accountPairingOffline);

    const shareButton = commandButton({
      id: 'account.shareServer',
      label: strings.accountShareServer,
      rank: 'secondary',
      attributes: { 'aria-expanded': shareOpen && handOn.ok ? 'true' : 'false' },
      onActivate: () => {
        shareOpen = !shareOpen;
        shareActionNote = '';
        update();
      },
    });
    const shareControl = handOn.ok
      ? shareButton
      : markUnavailable(shareButton, handOn.reason === 'offline' ? strings.accountShareOffline : strings.accountShareUnavailable);

    return section('account-status', strings.accountStatusTitle, [
      element('div', { class: 'account-status-text' }, [
        element('p', { text: fill(line, { login: entry.login, x }) }),
        element('p', { text: entry.accountKind === 'guest' ? strings.accountKindGuest : strings.accountKindMember }),
        element('p', { text: fill(strings.accountThisDevice, { name: entry.deviceName }) }),
        state.storageKept === false ? element('p', { class: 'explanation', text: strings.accountStorageWarning }) : null,
      ]),
      element('div', { class: 'command-row' }, [
        state.phase === 'offline' ? commandButton({ id: 'account.connect', label: strings.accountConnect, rank: 'primary', onActivate: () => run(session.resume()) }) : null,
        pairingControl,
        shareControl,
        commandButton({
          id: 'account.signOut',
          label: strings.accountSignOut,
          rank: 'secondary',
          onActivate: () => confirmAction({ text: strings.accountSignOutText, confirmLabel: strings.accountSignOutRemove, onConfirm: () => run(session.signOut()) }),
        }),
      ]),
      pairingPanel(),
      shareServerPanel(handOn),
    ]);
  }

  function passwordView() {
    const form = element('form', { class: 'account-form', id: 'account-password-form', novalidate: true }, [
      element('p', { class: 'explanation', text: strings.accountChangeHint }),
      textField({ id: 'account-old-password', label: strings.accountOldPassword, type: 'password', autocomplete: 'current-password' }),
      textField({ id: 'account-new-password', label: strings.accountNewPassword, hint: strings.accountPasswordHint, type: 'password', autocomplete: 'new-password' }),
      textField({ id: 'account-new-password-again', label: strings.accountNewPasswordAgain, type: 'password', autocomplete: 'new-password' }),
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'account.changePassword', label: strings.accountChange, attributes: { type: 'submit', 'aria-disabled': state.busy ? 'true' : null } }),
      ]),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (state.busy || !requireFields('account-old-password', 'account-new-password', 'account-new-password-again')
        || !sameTwice('account-new-password', 'account-new-password-again')) return;
      const oldPassword = value('account-old-password');
      const newPassword = value('account-new-password');
      clear('account-old-password', 'account-new-password', 'account-new-password-again');
      run(session.changePassword(oldPassword, newPassword));
    });
    return section('account-password-change', strings.accountChangeTitle, [form]);
  }

  // Item AU: what the server erases, that its log is not rewritten, then the password and a confirmation.
  function deleteView() {
    const form = element('form', { class: 'account-form', id: 'account-delete-form', novalidate: true }, [
      element('p', { text: strings.accountDeleteIntro }),
      element('p', { text: strings.accountDeleteLog }),
      element('p', { text: strings.accountDeleteBrowser }),
      textField({ id: 'account-delete-password', label: strings.accountDeletePassword, type: 'password', autocomplete: 'current-password' }),
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'account.delete', label: strings.accountDelete, rank: 'destructive', attributes: { type: 'submit', 'aria-disabled': state.busy ? 'true' : null } }),
      ]),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (state.busy || !requireFields('account-delete-password')) return;
      confirmAction({
        text: fill(strings.accountDeleteConfirm, { login: state.entry.login }),
        confirmLabel: strings.accountConfirm,
        onConfirm: () => {
          const password = value('account-delete-password');
          clear('account-delete-password');
          run(session.deleteAccount(password));
        },
      });
    });
    return section('account-delete', strings.accountDeleteTitle, [form]);
  }

  function body() {
    const parts = [destinationView(), honestView(), messageView()];
    if (state.phase === 'none') {
      parts.push(intakeView(), state.form === 'register' ? registerView() : signInView());
    } else if (state.phase === 'signed-out') {
      parts.push(signInView());
    } else {
      parts.push(statusView());
      const playing = broadcastView();
      if (playing) parts.push(playing);
      parts.push(devicesView());
      const openedFolder = folderView();
      if (openedFolder) parts.push(openedFolder);
      const schedules = scheduleView();
      if (schedules) parts.push(schedules);
      const tickets = ticketView();
      if (tickets) parts.push(tickets);
      parts.push(clipboardView());
      const stdView = settingsStandardView();
      if (stdView) parts.push(stdView);
      parts.push(passwordView(), deleteView());
    }
    return parts;
  }

  // "Now playing" sits above the device list, so a long list never pushes the picture away.
  function broadcastView() {
    return broadcastSection({
      state: broadcast.state,
      media: broadcastMedia,
      strings,
      language,
      handlers: {
        stop: () => broadcast.stop(),
        reconnect: () => broadcast.reconnect(),
        startSound: () => broadcast.startSound(),
        toggleMute: () => broadcast.toggleMute(),
        submitPassword: (password) => broadcast.submitPassword(password),
        fullScreenFailed: (error) => log.info(`broadcast full screen refused (${error && error.name})`),
      },
    });
  }

  function devicesView() {
    return devicesSection({
      state: directory.state,
      connected: state.phase === 'online',
      strings,
      language,
      onRevoke: (device) => confirmAction({
        text: fill(strings.devicesRevokeConfirm, { name: device.deviceName }),
        confirmLabel: strings.devicesRevoke,
        onConfirm: () => directory.revoke(device.deviceId),
      }),
      playability: (broadcastId) => broadcast.availability(broadcastId),
      onPlay: (broadcastId) => broadcast.play(broadcastId),
      onOpenFolder: (resourceId) => run(folder.open(resourceId)),
      onToggleAutoAttach: (enabled) => directory.setAutoAttach?.(enabled),
      onAttachFolder: (resourceId) => directory.attach?.(resourceId),
      onDetachFolder: (resourceId) => directory.detach?.(resourceId),
      isAttached: (resourceId) => Boolean(directory.isAttached?.(resourceId)),
    });
  }

  // The folder consumer of FMSWEB-0018: its section sits right under the devices it opens from.
  // Delete and move ask first, and the question names the file and the device.
  function folderView() {
    return folderSection({
      state: folder.state,
      strings,
      language,
      format: { size: formatSize },
      handlers: {
        reopen: () => folder.state.resource && run(folder.open(folder.state.resource.resourceId)),
        submitPin: (pin) => run(folder.submitPin(pin)),
        cancelPin: () => folder.cancelPin(),
        enter: (entry) => run(folder.enter(entry.name)),
        goUp: () => run(folder.goUp()),
        refresh: () => run(folder.refresh()),
        close: () => run(folder.close()),
        download: (entry) => run(folder.download(entry)),
        upload: (files) => run(folder.upload(files)),
        mkdir: () => folderPrompt(root, {
          label: strings.folderNewName,
          submitLabel: strings.folderCreate,
          strings,
          onSubmit: (name) => run(folder.mkdir(name)),
          onClose: update,
        }),
        copy: (entry) => folderPrompt(root, {
          label: fill(strings.folderCopyTo, { name: entry.name }),
          value: entry.name,
          submitLabel: strings.folderCopyConfirm,
          strings,
          onSubmit: (target) => run(folder.copy(entry, target)),
          onClose: update,
        }),
        move: (entry) => folderPrompt(root, {
          label: fill(strings.folderMoveTo, { name: entry.name, device: folder.state.resource?.deviceName ?? '' }),
          value: entry.name,
          submitLabel: strings.folderMoveNext,
          strings,
          onSubmit: (target) => folderConfirm(root, {
            text: fill(strings.folderMoveConfirmText, {
              name: entry.name,
              target,
              device: folder.state.resource?.deviceName ?? '',
            }),
            confirmLabel: strings.folderMoveConfirm,
            strings,
            onConfirm: () => run(folder.move(entry, target)),
            onClose: update,
          }),
          onClose: update,
        }),
        delete: (entry) => folderConfirm(root, {
          text: fill(entry.isDir ? strings.folderDeleteDirText : strings.folderDeleteText, {
            name: entry.name,
            device: folder.state.resource?.deviceName ?? '',
          }),
          confirmLabel: strings.folderDeleteAction,
          strings,
          onConfirm: () => run(entry.isDir ? folder.removeDir(entry) : folder.remove(entry)),
          onClose: update,
        }),
      },
    });
  }

  function scheduleView() {
    if (!schedule || !scheduleStrings) return null;
    return scheduleSection({
      state: schedule.state,
      strings,
      scheduleStrings,
      language,
      host,
      root,
      uiState: scheduleUiState,
      handlers: {
        selectDevice: (deviceId) => schedule.selectDevice(deviceId),
        refresh: (deviceId) => schedule.refreshDevice(deviceId),
        save: (deviceId, payload) => schedule.saveSchedule(deviceId, payload),
        remove: (deviceId, operationId) => schedule.deleteSchedule(deviceId, operationId),
        run: (deviceId, operationId) => schedule.runSchedule(deviceId, operationId),
        history: (deviceId, operationId) => schedule.loadHistory(deviceId, operationId),
        redraw: () => update(),
      },
    });
  }

  function ticketView() {
    if (!ticket || !ticketStrings) return null;
    return ticketSection({
      state: ticket.state,
      strings,
      ticketStrings,
      language,
      host,
      uiState: ticketUiState,
      handlers: {
        refreshProjects: () => run(ticket.refreshProjects()),
        send: (input) => ticket.sendTicket(input),
        retry: () => run(ticket.retryPending()),
        clearRetry: () => ticket.clearRetry(),
        checkStates: () => run(ticket.checkStates()),
        redraw: () => update(),
      },
    });
  }

  function clipboardView() {
    return clipboardSection({
      state: clipboard.state,
      strings,
      language,
      host,
      canCopyPicture: clipboard.canCopyPicture(),
      shortcutInfo: typeof shortcutInfo === 'function' ? shortcutInfo() : shortcutInfo,
      handlers: {
        send: () => run(clipboard.sendSystemClipboard()),
        sendFiles: (files) => run(clipboard.sendFiles(files)),
        paste: (pasted) => run(clipboard.sendPasted(pasted)),
        get: () => run(clipboard.get()),
        copy: () => run(clipboard.copyReceived()),
        save: () => clipboard.saveReceived(),
        discard: () => clipboard.discardReceived(),
        closePaste: () => clipboard.closePaste(),
        installApp,
      },
    });
  }

  function settingsStandardView() {
    if (!settingsStandard) return null;
    return settingsStandardSection({
      state: settingsStandard.state,
      strings,
      language,
      host,
      root,
      handlers: {
        save: (selectedGroups) => run(settingsStandard.save(selectedGroups)),
        read: (selectedGroups) => run(settingsStandard.read(selectedGroups)),
        onDialogClose: () => update(),
      },
    });
  }

  function update() {
    if (root.querySelector('dialog[open]')) return;
    const values = new Map([...root.querySelectorAll('input[id]')]
      .filter((node) => node.type !== 'radio' && node.type !== 'file')
      .map((node) => [node.id, node.value]));
    const focused = document.activeElement && root.contains(document.activeElement) ? (document.activeElement.id || document.activeElement.dataset.command) : null;
    root.replaceChildren(...body());
    for (const [id, text] of values) {
      const node = root.querySelector(`#${CSS.escape(id)}`);
      if (node) node.value = text;
    }
    if (fieldError) {
      const field = root.querySelector(`#${CSS.escape(fieldError.id)}`);
      if (field) {
        field.setAttribute('aria-invalid', 'true');
        field.closest('.account-field')?.append(element('p', { class: 'field-error', role: 'alert', text: strings[fieldError.key] }));
      }
    }
    fieldError = null;
    if (focused) {
      const target = root.querySelector(`#${CSS.escape(focused)}`) ?? root.querySelector(`[data-command="${CSS.escape(focused)}"]`);
      target?.focus();
    }
  }

  update();
  return Object.freeze({
    root,
    update,
    dispose() {
      activeScanner?.close();
      activeScanner = null;
    },
  });
}
