// The words of the account surface that the contract writes, as data, one language at a time and never
// reworded (DEVICE-EXCHANGE items CZ, CY, DA, DE; WEB-BINDING page-served-by-the-server 3; the
// amendment of 2026-10-17 for `format-unsupported`; the state rows of items DR and FB, the two `local`
// rows of WEB-BINDING clipboard 2, items EP and HB of 1.28 settings standard, and item HQ of 1.34). Read
// against DEVICE-EXCHANGE 1.34. The words of the steps are the ladder's (app/check-ladder.js); `walked`
// marks the three rows with no reason of their own on the wire.

import { routeOf, stepText, walkSteps } from './check-ladder.js';

const rows = Object.freeze({
  'bad-credentials': {
    step: 'credentials',
    en: 'The login or the password is wrong.',
    ru: 'Логин или пароль неверны.',
    uk: 'Логін або пароль неправильні.',
  },
  'bad-credentials-code': {
    code: 'bad-credentials',
    step: 'credentials',
    en: 'The login or the one-time code is wrong.',
    ru: 'Логин или одноразовый код неверны.',
    uk: 'Логін або одноразовий код неправильні.',
  },
  'device-revoked': {
    step: 'device-removed',
    en: 'This device was removed from the account.',
    ru: 'Это устройство удалено из аккаунта.',
    uk: 'Цей пристрій видалено з акаунта.',
  },
  'signed-out': {
    step: 'credentials',
    en: 'The password of this account was changed, so this device was signed out.',
    ru: 'Пароль этого аккаунта изменили, поэтому это устройство вышло из аккаунта.',
    uk: 'Пароль цього акаунта змінили, тому цей пристрій вийшов з акаунта.',
  },
  'session-replaced': {
    step: null,
    en: 'This device is connected from another copy of the program. Close the other copy to restore the connection here.',
    ru: 'Это устройство подключено из другой копии программы. Закройте другую копию, чтобы восстановить связь здесь.',
    uk: 'Цей пристрій підключено з іншої копії програми. Закройте іншу копію, щоб відновити зв\'язок тут.',
  },
  'version-unsupported': {
    step: 'operator',
    en: 'This program and the server speak different versions of the exchange.',
    ru: 'Эта программа и сервер работают по разным версиям обмена.',
    uk: 'Ця програма і сервер працюють за різними версіями обміну.',
  },
  'tls-required': {
    step: 'operator',
    en: 'The server accepts this only over a protected connection, and this one is not protected.',
    ru: 'Сервер принимает это только по защищённому соединению, а это соединение не защищено.',
    uk: 'Сервер приймає це лише через захищене з\'єднання, а це з\'єднання не захищене.',
  },
  'id-collision': {
    step: null,
    en: 'The server already knows another device under this device\'s number. Remove this server from the list and add it again.',
    ru: 'Сервер уже знает другое устройство под номером этого. Удалите этот сервер из списка и добавьте его снова.',
    uk: 'Сервер уже знає інший пристрій під таким самим номером. Видаліть цей сервер зі списку й додайте його знову.',
  },
  capacity: {
    step: 'operator',
    en: 'The server cannot take this: it has reached a limit of its own, or the item is too big to be listed.',
    ru: 'Сервер не может это принять: он достиг своего предела или объект слишком большой, чтобы показать его в списке.',
    uk: 'Сервер не може це прийняти: він досяг свого ліміту або об\'єкт завеликий, щоб показати його в списку.',
  },
  unavailable: {
    step: 'pc-asleep',
    en: 'The device or the server is not available right now.',
    ru: 'Сейчас устройство или сервер недоступны.',
    uk: 'Зараз пристрій або сервер недоступні.',
  },
  'rate-limited': {
    step: 'sign-in-rate',
    en: 'Too many attempts in a row.',
    ru: 'Слишком много попыток подряд.',
    uk: 'Забагато спроб поспіль.',
  },
  'invitation-invalid': {
    step: 'invitation',
    en: 'This invitation does not work.',
    ru: 'Это приглашение не подходит.',
    uk: 'Це запрошення не підходить.',
  },
  'login-taken': {
    step: null,
    en: 'This login is already taken. Choose another one.',
    ru: 'Этот логин уже занят. Выберите другой.',
    uk: 'Цей логін уже зайнятий. Виберіть інший.',
  },
  'password-policy': {
    step: null,
    en: 'The password is too simple. Use at least 10 characters, with capital and small Latin letters and digits.',
    ru: 'Пароль слишком простой. Нужно не меньше 10 знаков: заглавные и строчные латинские буквы и цифры.',
    uk: 'Пароль надто простий. Потрібно щонайменше 10 символів: великі й малі латинські літери та цифри.',
  },
  'limit-reached': {
    step: 'operator',
    en: 'A limit set on the server has been reached.',
    ru: 'На сервере достигнут установленный предел.',
    uk: 'На сервері досягнуто встановленого ліміту.',
  },
  'not-permitted': {
    step: null,
    en: 'A guest account cannot do this. If you need it, ask for an invitation of the kind "own device or family".',
    ru: 'Гостевой аккаунт не может это делать. Если это нужно, попросите приглашение «своё устройство или семья».',
    uk: 'Гостьовий акаунт не може цього робити. Якщо це потрібно, попросіть запрошення «свій пристрій або сім\'я».',
  },
  unreachable: {
    step: 'pc-asleep',
    walked: true,
    en: 'Cannot reach the server.',
    ru: 'Не удаётся связаться с сервером.',
    uk: 'Не вдається зв\'язатися із сервером.',
  },
  unanswered: {
    step: 'operator',
    walked: true,
    en: 'The server did not answer.',
    ru: 'Сервер не ответил.',
    uk: 'Сервер не відповів.',
  },
  'tls-failed': {
    step: 'device-clock',
    walked: true,
    en: 'A protected connection could not be set up.',
    ru: 'Не удалось установить защищённое соединение.',
    uk: 'Не вдалося встановити захищене з\'єднання.',
  },
  'certificate-not-named': {
    step: 'invitation',
    en: 'This is not the server the connection was made for.',
    ru: 'Это не тот сервер, для которого сделано это подключение.',
    uk: 'Це не той сервер, для якого створено це підключення.',
  },
  'empty-credential': {
    step: null,
    en: 'Enter the login and the password first.',
    ru: 'Сначала введите логин и пароль.',
    uk: 'Спочатку введіть логін і пароль.',
  },
  'format-unsupported': {
    step: null,
    en: 'This format is newer than this program supports. Nothing was imported. Use a compatible program.',
    ru: 'Этот формат новее, чем поддерживает программа. Ничего не импортировано. Используйте совместимую программу.',
    uk: 'Цей формат новіший, ніж підтримує програма. Нічого не імпортовано. Скористайтеся сумісною програмою.',
  },
  'limit-reached-clipboard': {
    code: 'limit-reached',
    step: null,
    en: 'This server does not take a clipboard of this size, or has the clipboard turned off. Send something smaller, or ask whoever runs the server.',
    ru: 'Этот сервер не принимает буфер такого размера или отключил буфер. Отправьте что-нибудь поменьше или обратитесь к тому, кто управляет сервером.',
    uk: 'Цей сервер не приймає буфер такого розміру або вимкнув буфер. Надішліть щось менше або зверніться до того, хто керує сервером.',
  },
  'e2e-missing': {
    step: null,
    en: 'This device cannot receive protected content yet, so nothing is sent to it through the server.',
    ru: 'Это устройство пока не умеет принимать защищённое содержимое, поэтому через сервер ему ничего не отправляется.',
    uk: 'Цей пристрій поки не вміє приймати захищений вміст, тому через сервер йому нічого не надсилається.',
  },
  'no-other-device': {
    step: null,
    en: 'You have no other device in this account yet. Sign in to it on another device first.',
    ru: 'В этом аккаунте пока нет других ваших устройств. Сначала войдите в него на другом устройстве.',
    uk: 'У цьому акаунті ще немає інших ваших пристроїв. Спочатку увійдіть у нього на іншому пристрої.',
  },
  'key-changed': {
    step: null,
    en: 'The protection key of this device has changed, so nothing is sent to it. Remove the device from the account and add it again.',
    ru: 'Ключ защиты этого устройства изменился, поэтому ему ничего не отправляется. Удалите устройство из аккаунта и добавьте его снова.',
    uk: 'Ключ захисту цього пристрою змінився, тому йому нічого не надсилається. Видаліть пристрій з акаунта й додайте його знову.',
  },
  'server-no-e2e': {
    step: 'operator',
    en: 'This server cannot carry protected content, so folders, broadcasts and the clipboard do not go through it.',
    ru: 'Этот сервер не умеет передавать защищённое содержимое, поэтому папки, трансляции и буфер через него не идут.',
    uk: 'Цей сервер не вміє передавати захищений вміст, тому папки, трансляції й буфер через нього не йдуть.',
  },
  'sealed-failed': {
    step: null,
    en: 'This could not be opened on this device. Try again from the other device.',
    ru: 'Это не удалось открыть на этом устройстве. Повторите с другого устройства.',
    uk: 'Це не вдалося відкрити на цьому пристрої. Повторіть з іншого пристрою.',
  },
  'e2e-missing-peer': {
    step: null,
    en: 'The device that has this content cannot send it protected yet, so nothing from it comes through the server.',
    ru: 'Устройство, на котором это содержимое, пока не умеет передавать его защищённым, поэтому через сервер от него ничего не приходит.',
    uk: 'Пристрій, на якому цей вміст, поки не вміє передавати його захищеним, тому через сервер від нього нічого не надходить.',
  },
  'clipboard-storage-insufficient': {
    step: null,
    en: 'This browser or device does not have enough storage space to receive this clipboard item. Free up storage and try again.',
    ru: 'В этом браузере или на устройстве недостаточно свободного места для получения этого содержимого буфера. Освободите место и повторите попытку.',
    uk: 'У цьому браузері або на пристрої недостатньо вільного місця для отримання цього вмісту буфера. Звільніть місце та спробуйте знову.',
  },
  'clipboard-read-refused': {
    step: null,
    en: 'This browser did not let this page read the clipboard. Allow clipboard access for this page in the browser\'s site settings, or paste into the box with Ctrl+V (Cmd+V on a Mac).',
    ru: 'Браузер не позволил этой странице прочитать буфер обмена. Разрешите странице доступ к буферу обмена в настройках сайта или вставьте содержимое в поле клавишами Ctrl+V (Cmd+V на Mac).',
    uk: 'Браузер не дозволив цій сторінці прочитати буфер обміну. Дозвольте сторінці доступ до буфера обміну в налаштуваннях сайту або вставте вміст у поле клавішами Ctrl+V (Cmd+V на Mac).',
  },
  'not-found': {
    step: null,
    en: 'No standard settings are saved on the server for this program yet. Save them first.',
    ru: 'На сервере пока не сохранены стандартные настройки для этой программы. Сначала сохраните их.',
    uk: 'На сервері ще не збережено стандартних налаштувань для цієї програми. Спочатку збережіть їх.',
  },
  'invalid-payload': {
    step: null,
    en: 'The server did not accept these settings: they are damaged or too large.',
    ru: 'Сервер не принял эти настройки: они повреждены или слишком велики.',
    uk: 'Сервер не прийняв ці налаштування: вони пошкоджені або завеликі.',
  },
  'app-id-mismatch': {
    step: 'operator',
    en: 'This server does not keep settings of this program for this account.',
    ru: 'Этот сервер не хранит настройки этой программы для этого аккаунта.',
    uk: 'Цей сервер не зберігає налаштування цієї програми для цього акаунта.',
  },
  'version-incompatible': {
    step: 'operator',
    en: 'The server does not support this version of the settings format.',
    ru: 'Сервер не поддерживает эту версию формата настроек.',
    uk: 'Сервер не підтримує цю версію формату налаштувань.',
  },
  'settings-not-addressed': {
    step: null,
    en: 'This device was added after the settings standard was saved, so it cannot open it. Save the settings standard again from a device that already has those settings.',
    ru: 'Это устройство добавили после сохранения стандартных настроек, поэтому оно не может их открыть. Сохраните стандартные настройки заново с устройства, на котором они уже есть.',
    uk: 'Цей пристрій додали після збереження стандартних налаштувань, тому він не може їх відкрити. Збережіть стандартні налаштування знову з пристрою, на якому вони вже є.',
  },
  refused: {
    step: 'operator',
    en: 'The server refused this.',
    ru: 'Сервер отказал в этом.',
    uk: 'Сервер відмовив у цьому.',
  },
});

// DEVICE-EXCHANGE 1.18 item GE (`REMOTE-COMMAND-2026-11-20.md`): Kind `command` rows, verbatim per
// language. Clear `not-permitted` (a guest account) uses the existing `not-permitted` guest row above;
// unknown `APP-COMMANDS` reason tokens fall back to the generic 7.10 refusal with the answer's `status`.
const commandRows = Object.freeze({
  unavailable: {
    step: 'pc-asleep',
    en: 'The other device is not available right now. A program can be asked only while it is running and online.',
    ru: 'Другое устройство сейчас недоступно. Программу можно попросить, только пока она запущена и в сети.',
    uk: 'Інший пристрій зараз недоступний. Програму можна попросити, лише поки вона запущена й у мережі.',
  },
  unsupported: {
    step: null,
    en: 'This program does not take commands from other devices.',
    ru: 'Эта программа не принимает команды с других устройств.',
    uk: 'Ця програма не приймає команди з інших пристроїв.',
  },
  'not-permitted': {
    step: null,
    en: 'This program does not accept this command from this device. Turn on listening and allow this device in that program\'s settings.',
    ru: 'Эта программа не принимает эту команду с этого устройства. Включите приём команд и разрешите это устройство в настройках той программы.',
    uk: 'Ця програма не приймає цю команду з цього пристрою. Увімкніть приймання команд і дозвольте цей пристрій у налаштуваннях тієї програми.',
  },
  declined: {
    step: null,
    en: 'The other device did not accept this command.',
    ru: 'Другое устройство не приняло эту команду.',
    uk: 'Інший пристрій не прийняв цю команду.',
  },
  expired: {
    step: null,
    en: 'The command arrived too late and was not run. Check the clock on both devices and send it again.',
    ru: 'Команда пришла слишком поздно и не выполнена. Проверьте часы на обоих устройствах и отправьте её снова.',
    uk: 'Команда надійшла надто пізно й не виконана. Перевірте годинник на обох пристроях і надішліть її знову.',
  },
  timeout: {
    step: null,
    en: 'The other device did not answer in time. If it is waiting for a confirmation, confirm it on that device.',
    ru: 'Другое устройство не ответило вовремя. Если оно ждёт подтверждения, подтвердите на том устройстве.',
    uk: 'Інший пристрій не відповів вчасно. Якщо він чекає підтвердження, підтвердіть на тому пристрої.',
  },
});

// DEVICE-EXCHANGE 1.15 item FU (`REMOTE-SCHEDULE-2026-11-15.md`): Kind `schedule` rows, verbatim per
// language. Clear `not-permitted` (a guest account) uses the existing `not-permitted` guest row above;
// unknown reason tokens fall back to the generic 7.10 refusal.
const scheduleRows = Object.freeze({
  unavailable: {
    step: 'pc-asleep',
    en: 'The other device is not available right now. A schedule can be asked of it only while it is online.',
    ru: 'Другое устройство сейчас недоступно. Расписание можно запросить у него, только пока оно в сети.',
    uk: 'Інший пристрій зараз недоступний. Розклад можна запросити в нього, лише поки він у мережі.',
  },
  'not-permitted': {
    step: null,
    en: 'The other device does not take schedules from other devices. Turn this on in its settings.',
    ru: 'Другое устройство не принимает расписания от других устройств. Включите это в его настройках.',
    uk: 'Інший пристрій не приймає розклади від інших пристроїв. Увімкніть це в його налаштуваннях.',
  },
  unsupported: {
    step: null,
    en: 'The other device cannot do this: it takes no schedules from other devices, or it does not run this kind of schedule.',
    ru: 'Другое устройство не может это сделать: оно не принимает расписания от других устройств или не выполняет такого вида расписания.',
    uk: 'Інший пристрій не може цього зробити: він не приймає розклади від інших пристроїв або не виконує такого виду раскладу.',
  },
  declined: {
    step: null,
    en: 'The other device did not accept this request.',
    ru: 'Другое устройство не приняло этот запрос.',
    uk: 'Інший пристрій не прийняв цей запит.',
  },
  'invalid-payload': {
    step: null,
    en: 'The other device could not use this schedule: a part of it is missing, out of range or not understood.',
    ru: 'Другое устройство не смогло использовать это расписание: какая-то его часть отсутствует, выходит за допустимые пределы или не понята.',
    uk: 'Інший пристрій не зміг використати цей розклад: якась його частина відсутня, виходить за допустимі межі або незрозуміла.',
  },
  'not-found': {
    step: null,
    en: 'The other device does not have this schedule or this folder.',
    ru: 'У другого устройства нет этого расписания или этой папки.',
    uk: 'В іншого пристрою немає цього розкладу або цієї папки.',
  },
  'pin-required': {
    step: null,
    en: 'A folder of this schedule is locked with a PIN that the other device does not keep. Open the folder on that device once and enter the PIN there.',
    ru: 'Папка из этого расписания закрыта PIN-кодом, которого нет у другого устройства. Откройте папку на том устройстве один раз и введите PIN-код там.',
    uk: 'Папка з цього розкладу закрита PIN-кодом, якого немає в іншого пристрою. Відкрийте папку на тому пристрої один раз і введіть PIN-код там.',
  },
  timeout: {
    step: null,
    en: 'The other device did not answer in time. If it is waiting for a confirmation, confirm it on that device.',
    ru: 'Другое устройство не ответило вовремя. Если оно ждёт подтверждения, подтвердите на том устройстве.',
    uk: 'Інший пристрій не відповів вчасно. Якщо він чекає підтвердження, підтвердіть на тому пристрої.',
  },
});

// DEVICE-EXCHANGE 1.20 item GN (`TICKET-CHANNEL-2026-11-23.md`): Kind `ticket` rows.
// `no-receiver` and `limit-reached` are verbatim; `capacity` adapts "your phone" -> "this device"
// as item CZ/GN permits; `not-permitted` uses the guest row; `duplicate` and `not-found` have no row.
const ticketRows = Object.freeze({
  'no-receiver': {
    step: null,
    en: 'None of your computers takes tickets through this account yet. Turn on receiving tickets in the program on the computer.',
    ru: 'Ни один из ваших компьютеров пока не принимает тикеты через этот аккаунт. Включите приём тикетов в программе на компьютере.',
    uk: 'Жоден із ваших комп\'ютерів поки не приймає тікети через цей обліковий запис. Увімкніть приймання тікетів у програмі на комп\'ютері.',
  },
  'limit-reached': {
    step: null,
    en: 'The server cannot hold this ticket: it is larger than its limit or the queue is full. Remove large files or try again later.',
    ru: 'Сервер не может принять этот тикет: он больше лимита или очередь заполнена. Уберите крупные файлы или повторите позже.',
    uk: 'Сервер не може прийняти цей тікет: він більший за ліміт або черга заповнена. Приберіть великі файли або повторіть пізніше.',
  },
  capacity: {
    step: null,
    en: 'The server is busy right now. The ticket stays on this device and can be sent again.',
    ru: 'Сервер сейчас занят. Тикет остаётся на этом устройстве и может быть отправлен снова.',
    uk: 'Сервер зараз зайнятий. Тікет залишається на цьому пристрої й може бути надіслано знову.',
  },
});

// Item DE's honest text and, beside it, the sentence for a page the server itself serves.
const honest = Object.freeze({
  en: 'The exchange server connects your devices, so it knows the names of your account, devices, folders and broadcasts, sees which devices are online, and how much is sent and when. It cannot open what goes through it: folders and their files, broadcasts and the clipboard are encrypted on your device and opened only on your other devices or by the people you gave access to. To look inside, whoever runs the server would have to add a device of their own to your account, and it would appear in your list of devices.',
  ru: 'Сервер обмена соединяет ваши устройства, поэтому знает имена вашего аккаунта, устройств, папок и трансляций, видит, какие устройства в сети, и сколько и когда передаётся. Открыть то, что идёт через него, он не может: папки и их файлы, трансляции и буфер шифруются на вашем устройстве и открываются только на других ваших устройствах или у тех, кому вы дали доступ. Чтобы заглянуть внутрь, тому, кто управляет сервером, пришлось бы добавить в ваш аккаунт своё устройство, и оно появилось бы в списке ваших устройств.',
  uk: 'Сервер обміну з\'єднує ваші пристрої, тому знає імена вашого акаунта, пристроїв, папок і трансляцій, бачить, які пристрої в мережі, і скільки й коли передається. Відкрити те, що йде через нього, він не може: папки та їхні файли, трансляції й буфер шифруються на вашому пристрої та відкриваються лише на інших ваших пристроях або в тих, кому ви дали доступ. Щоб зазирнути всередину, тому, хто керує сервером, довелося б додати до вашого акаунта свій пристрій, і він з\'явився б у списку ваших пристроїв.',
});

const servedPage = Object.freeze({
  en: 'This page is served by the exchange server itself, so whoever runs the server could change it to read what you send. Use it only on a server run by you or by someone you trust.',
  ru: 'Эту страницу отдаёт сам сервер обмена, поэтому тот, кто им управляет, мог бы изменить её так, чтобы читать то, что вы отправляете. Пользуйтесь ею только на сервере, которым управляете вы сами или человек, которому вы доверяете.',
  uk: 'Цю сторінку віддає сам сервер обміну, тому той, хто ним керує, міг би змінити її так, щоб читати те, що ви надсилаєте. Користуйтеся нею лише на сервері, яким керуєте ви самі або людина, якій ви довіряєте.',
});

// Item HB's honest disclosure for formatVersion 2 sealed settings standards.
const settingsStandardHonest = Object.freeze({
  en: 'Settings standards are encrypted on your device for your other devices running this program. Whoever runs the exchange server sees only when they were saved and their size, not the settings inside.',
  ru: 'Стандартные настройки шифруются на вашем устройстве для других ваших устройств с этой программой. Тот, кто управляет сервером обмена, видит только время сохранения и размер, но не сами настройки.',
  uk: 'Стандартні налаштування шифруються на вашому пристрої для інших ваших пристроїв із цією програмою. Той, хто керує сервером обміну, бачить лише час збереження й розмір, але не самі налаштування.',
});

const languages = ['en', 'ru', 'uk'];

function pick(entry, language) {
  return entry[languages.includes(language) ? language : 'en'];
}

// A failure: what happened, then what to try, and the code for the details line - never the headline
// (item DA). `steps` are the texts of the steps to offer one at a time (item CY): the walk for a walked row,
// the row's one step otherwise, none when the row carries its own advice; `advice` is the first of them.
// `host` is the server's `host:port`, which decides the steps that apply. `id` is a row of the table or a
// wire `refused.reason`; an unknown one is the generic refusal of 7.10 with the reason as its code.
export function accountMessage(id, language, host = '') {
  const known = Object.hasOwn(rows, id);
  const row = known ? rows[id] : rows.refused;
  const steps = walkSteps(row.step, { walked: row.walked === true, route: routeOf(host) }).map((step) => stepText(step, language));
  return Object.freeze({
    code: known ? (row.code ?? id) : String(id),
    what: pick(row, language),
    advice: steps[0] ?? '',
    steps: Object.freeze(steps),
  });
}

export function commandMessage(reason, language, { source = 'target', status = '', host = '' } = {}) {
  const normalizedReason = typeof reason === 'string' ? reason : '';
  const normalizedStatus = typeof status === 'string' ? status : '';
  if (source === 'server' && normalizedReason === 'not-permitted') {
    const guest = accountMessage('not-permitted', language, host);
    return Object.freeze({
      code: guest.code,
      what: guest.what,
      advice: guest.advice,
      steps: guest.steps,
      status: normalizedStatus || 'refused',
    });
  }
  const known = Object.hasOwn(commandRows, normalizedReason);
  const row = known ? commandRows[normalizedReason] : rows.refused;
  const steps = walkSteps(row.step, { walked: false, route: routeOf(host) }).map((step) => stepText(step, language));
  return Object.freeze({
    code: known ? normalizedReason : (normalizedReason || normalizedStatus || 'refused'),
    what: pick(row, language),
    advice: steps[0] ?? '',
    steps: Object.freeze(steps),
    status: normalizedStatus,
  });
}

export function scheduleMessage(reason, language, { source = 'target', member = '', host = '' } = {}) {
  const normalizedReason = typeof reason === 'string' ? reason : '';
  const normalizedMember = typeof member === 'string' ? member : '';
  if (source === 'server' && normalizedReason === 'not-permitted') {
    const guest = accountMessage('not-permitted', language, host);
    return Object.freeze({
      code: guest.code,
      what: guest.what,
      advice: guest.advice,
      steps: guest.steps,
      member: '',
    });
  }
  const known = Object.hasOwn(scheduleRows, normalizedReason);
  const row = known ? scheduleRows[normalizedReason] : rows.refused;
  const steps = walkSteps(row.step, { walked: false, route: routeOf(host) }).map((step) => stepText(step, language));
  return Object.freeze({
    code: known ? normalizedReason : (normalizedReason || 'refused'),
    what: pick(row, language),
    advice: steps[0] ?? '',
    steps: Object.freeze(steps),
    member: normalizedMember,
  });
}

export function ticketMessage(reason, language, { host = '' } = {}) {
  const normalizedReason = typeof reason === 'string' ? reason : '';
  if (normalizedReason === 'not-permitted') {
    const guest = accountMessage('not-permitted', language, host);
    return Object.freeze({
      code: guest.code,
      what: guest.what,
      advice: guest.advice,
      steps: guest.steps,
    });
  }
  const known = Object.hasOwn(ticketRows, normalizedReason);
  const row = known ? ticketRows[normalizedReason] : rows.refused;
  const steps = walkSteps(row.step, { walked: false, route: routeOf(host) }).map((step) => stepText(step, language));
  return Object.freeze({
    code: known ? normalizedReason : (normalizedReason || 'refused'),
    what: pick(row, language),
    advice: steps[0] ?? '',
    steps: Object.freeze(steps),
  });
}

export function honestText(language) {
  return Object.freeze({ honest: pick(honest, language), servedPage: pick(servedPage, language) });
}

export function settingsStandardHonestText(language) {
  return pick(settingsStandardHonest, language);
}

export const accountMessageIds = Object.freeze(Object.keys(rows));
export const commandMessageIds = Object.freeze(Object.keys(commandRows));
export const scheduleMessageIds = Object.freeze(Object.keys(scheduleRows));
export const ticketMessageIds = Object.freeze(Object.keys(ticketRows));
