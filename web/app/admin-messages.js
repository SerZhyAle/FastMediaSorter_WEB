// The words of the administration surface that the contract writes, as data, one language at a
// time and never reworded (DEVICE-EXCHANGE items CZ, CY, DA and BR):
//   - the item CZ rows an administration sign-in and session meet, with the rows of items EU and EV
//     (RECOMMENDATIONS-2026-11-12) and the generic refusal of 7.10;
//   - the item CY steps those rows name, in the ladder's words (app/check-ladder.js); `walked` marks the
//     rows with no reason of their own on the wire;
//   - the ten reply codes of REMOTE-ADMIN `administration-reply-codes`, which are no rows of item CZ.
// Read against DEVICE-EXCHANGE 1.12; the ladder against 1.17.

import { honestText } from './account-messages.js';
import { routeOf, stepText, walkSteps } from './check-ladder.js';

const rows = Object.freeze({
  'admin-disabled': {
    code: 'admin-disabled',
    step: null,
    en: 'Remote administration is turned off on this server. Turn it on in the server\'s settings, on the server machine.',
    ru: 'Удалённое администрирование на этом сервере выключено. Включите его в настройках сервера на самом компьютере сервера.',
    uk: 'Віддалене адміністрування на цьому сервері вимкнено. Увімкніть його в налаштуваннях сервера на самому комп\'ютері сервера.',
  },
  'admin-bad-credentials': {
    code: 'bad-credentials',
    step: null,
    en: 'The administrator password is wrong. Type it again - it is set on the server machine.',
    ru: 'Пароль администратора неверен. Введите его ещё раз - он задан на компьютере сервера.',
    uk: 'Пароль адміністратора неправильний. Введіть його ще раз - він заданий на комп\'ютері сервера.',
  },
  'admin-session-ended': {
    code: 'admin-session-ended',
    step: null,
    en: 'The administration session has ended. Sign in again to continue.',
    ru: 'Сеанс администрирования завершён. Войдите снова, чтобы продолжить.',
    uk: 'Сеанс адміністрування завершено. Увійдіть знову, щоб продовжити.',
  },
  'rate-limited': {
    code: 'rate-limited',
    step: 'sign-in-rate',
    en: 'Too many attempts in a row.',
    ru: 'Слишком много попыток подряд.',
    uk: 'Забагато спроб поспіль.',
  },
  capacity: {
    code: 'capacity',
    step: 'operator',
    en: 'The server cannot take this: it has reached a limit of its own, or the item is too big to be listed.',
    ru: 'Сервер не может это принять: он достиг своего предела или объект слишком большой, чтобы показать его в списке.',
    uk: 'Сервер не може це прийняти: він досяг свого ліміту або об\'єкт завеликий, щоб показати його в списку.',
  },
  'tls-required': {
    code: 'tls-required',
    step: 'operator',
    en: 'The server accepts this only over a protected connection, and this one is not protected.',
    ru: 'Сервер принимает это только по защищённому соединению, а это соединение не защищено.',
    uk: 'Сервер приймає це лише через захищене з\'єднання, а це з\'єднання не захищене.',
  },
  'version-unsupported': {
    code: 'version-unsupported',
    step: 'operator',
    en: 'This program and the server speak different versions of the exchange.',
    ru: 'Эта программа и сервер работают по разным версиям обмена.',
    uk: 'Ця програма і сервер працюють за різними версіями обміну.',
  },
  unanswered: {
    code: 'unanswered',
    step: 'operator',
    walked: true,
    en: 'The server did not answer.',
    ru: 'Сервер не ответил.',
    uk: 'Сервер не відповів.',
  },
  unreachable: {
    code: 'unreachable',
    step: 'pc-asleep',
    walked: true,
    en: 'Cannot reach the server.',
    ru: 'Не удаётся связаться с сервером.',
    uk: 'Не вдається зв\'язатися із сервером.',
  },
  generic: {
    code: 'refused',
    step: 'operator',
    en: 'The server refused this.',
    ru: 'Сервер отказал в этом.',
    uk: 'Сервер відмовив у цьому.',
  },
});

const replyCodes = Object.freeze({
  'bad-request': {
    en: 'The server did not accept this request. Check what was entered and try again.',
    ru: 'Сервер не принял этот запрос. Проверьте введённое и повторите.',
    uk: 'Сервер не прийняв цей запит. Перевірте введене й повторіть.',
  },
  'no-account': {
    en: 'There is no such account.',
    ru: 'Такого аккаунта нет.',
    uk: 'Такого акаунта немає.',
  },
  exists: {
    en: 'This already exists on the server.',
    ru: 'Это уже есть на сервере.',
    uk: 'Це вже є на сервері.',
  },
  'bad-login': {
    en: 'The login is not allowed: 3 to 64 characters - lower-case Latin letters, digits, dot, underscore and hyphen.',
    ru: 'Логин не принят: от 3 до 64 символов - строчные латинские буквы, цифры, точка, подчёркивание и дефис.',
    uk: 'Логін не прийнято: від 3 до 64 символів - малі латинські літери, цифри, крапка, підкреслення й дефіс.',
  },
  'weak-password': {
    en: 'The password was not accepted: use at least 10 characters, with capital and small Latin letters and digits.',
    ru: 'Пароль не принят: нужно не меньше 10 знаков - заглавные и строчные латинские буквы и цифры.',
    uk: 'Пароль не прийнято: потрібно щонайменше 10 символів - великі й малі латинські літери та цифри.',
  },
  'not-found': {
    en: 'It was not found on the server. It may have been removed already.',
    ru: 'Этого нет на сервере. Возможно, оно уже удалено.',
    uk: 'Цього немає на сервері. Можливо, воно вже видалене.',
  },
  capacity: {
    en: 'The server cannot take this now: a limit of its own is reached. Try again later.',
    ru: 'Сервер сейчас не может это принять: достигнут его предел. Повторите позже.',
    uk: 'Сервер зараз не може це прийняти: досягнуто його ліміту. Повторіть пізніше.',
  },
  'bad-kind': {
    en: 'An account is either "own device or family" or "guest".',
    ru: 'Учётная запись бывает либо «своё устройство или семья», либо «гость».',
    uk: 'Обліковий запис буває або «свій пристрій або сім\'я», або «гість».',
  },
  'bad-limit': {
    en: 'A limit is not allowed: it must be a whole number inside the range the server accepts.',
    ru: 'Предел не принят: нужно целое число в границах, которые принимает сервер.',
    uk: 'Ліміт не прийнято: потрібне ціле число в межах, які приймає сервер.',
  },
  internal: {
    en: 'The server could not do this. Details are in the server\'s log.',
    ru: 'Серверу не удалось это сделать. Подробности - в журнале сервера.',
    uk: 'Серверу не вдалося це зробити. Подробності - в журналі сервера.',
  },
});

const languages = ['en', 'ru', 'uk'];

function pick(entry, language) {
  return entry[languages.includes(language) ? language : 'en'];
}

// A sign-in or session row: what happened, then what to try, and the code for the details line - never
// the headline (item DA). `steps` are the texts to offer one at a time (item CY): the walk for a walked row,
// the row's one step otherwise, none when the row carries its own advice; `advice` is the first of them.
// `host` is the server's `host:port`, which decides the steps that apply. `id` is a key of the rows above
// or a wire `refused.reason`; an unknown one is the generic refusal.
export function rowMessage(id, language, host = '') {
  const row = rows[id] ?? rows.generic;
  const steps = walkSteps(row.step, { walked: row.walked === true, route: routeOf(host) }).map((step) => stepText(step, language));
  return Object.freeze({
    code: rows[id] ? row.code : id,
    what: pick(row, language),
    advice: steps[0] ?? '',
    steps: Object.freeze(steps),
  });
}

// The words of a failed `admin-reply` code; a code with no row shows the row of `internal`.
export function replyMessage(code, language) {
  const known = Object.hasOwn(replyCodes, code);
  return Object.freeze({ code, what: pick(replyCodes[known ? code : 'internal'], language), advice: '', steps: Object.freeze([]) });
}

// The id of the row for a refusal of `admin-auth` itself (item EU): a wrong password has its own row.
export function signInRowId(reason) {
  return reason === 'bad-credentials' ? 'admin-bad-credentials' : reason;
}

// The operator visibility statement of DEVICE-EXCHANGE 7.9 (for a server that does not advertise
// `sealed`) and the log-retention note shared by both sealed and unsealed servers. When the server
// advertises `sealed`, item DE's honest text from app/account-messages.js is shown verbatim instead.
const unsealedStatementPoints = Object.freeze({
  en: Object.freeze([
    'A broadcast sent through this exchange server can be seen by the operator of this server: the connection ends at the server, so the server handles the broadcast in the clear. It is never written to disk and never kept in memory for longer than about two seconds.',
    'A live broadcast reached through a tunnel is plain RTSP or HTTP inside the connection to this server, so the operator can see its bytes while they pass.',
    'The access details of a shared folder (its address, user name and password) are held in memory while the device that shares it is online, and the operator can read them there. They are never written to disk and never logged.',
    'A shared folder reached through a tunnel stays protected by its own SSH connection: the server carries bytes it cannot read.',
    'On a server that hosts other people\'s accounts, the operator can see what the points above describe.',
    'Every device of an account trusts every other device of that account fully: any device can remove another, ask for pairing codes and read the access details of every shared folder of the account. A device can always remove itself.',
    'The last value sent to a clipboard of this server - a text, a picture or one file, within the account\'s size limit - sits in this server\'s memory and nowhere else: never written to disk, never logged, and lost when the server restarts. While it sits there the operator can read it in the clear. One account holds one value, the newest that arrived whole.',
  ]),
  ru: Object.freeze([
    'Трансляция, идущая через сервер обмена, видна оператору сервера: соединение заканчивается на сервере, и он обрабатывает трансляцию в открытом виде. На диск она не пишется и в памяти держится не дольше пары секунд.',
    'Прямая трансляция через туннель - это обычный RTSP или HTTP внутри соединения с этим сервером, поэтому оператор видит её байты, пока они проходят.',
    'Данные доступа к общей папке (адрес, имя пользователя и пароль) хранятся в памяти, пока устройство, которое её раздаёт, в сети, и оператор может их прочитать. На диск они не пишутся и в журнал не попадают.',
    'Общая папка, к которой подключаются через туннель, остаётся защищённой собственным SSH-соединением: сервер переносит байты, которые не может прочитать.',
    'На сервере, где живут чужие учётные записи, оператор видит то, что описано выше.',
    'Каждое устройство учётной записи полностью доверяет каждому другому устройству этой записи: любое устройство может удалить другое, запросить коды сопряжения и прочитать данные доступа всех общих папок записи. Удалить себя может любое устройство.',
    'Последнее значение, отправленное в буфер этого сервера, - текст, картинка или один файл в пределах размера, установленного для аккаунта, - лежит в памяти этого сервера и нигде больше: на диск не пишется, в журнал не попадает и теряется при перезапуске сервера. Пока оно там, оператор может прочитать его в открытом виде. У аккаунта одно значение - последнее, пришедшее целиком.',
  ]),
  uk: Object.freeze([
    'Трансляція, що йде через сервер обміну, видна оператору сервера: з\'єднання закінчується на сервері, і він обробляє трансляцію у відкритому вигляді. На диск вона не пишеться й у пам\'яті тримається не довше пари секунд.',
    'Пряма трансляція через тунель - це звичайний RTSP або HTTP усередині з\'єднання з цим сервером, тому оператор бачить її байти, поки вони проходять.',
    'Дані доступу до спільної папки (адреса, ім\'я користувача й пароль) зберігаються в пам\'яті, поки пристрій, що її роздає, у мережі, і оператор може їх прочитати. На диск вони не пишуться й до журналу не потрапляють.',
    'Спільна папка, до якої підключаються через тунель, залишається захищеною власним SSH-з\'єднанням: сервер переносить байти, які не може прочитати.',
    'На сервері, де живуть чужі облікові записи, оператор бачить те, що описано вище.',
    'Кожен пристрій облікового запису повністю довіряє кожному іншому пристрою цього запису: будь-який пристрій може видалити інший, запросити коди сполучення й прочитати дані доступу всіх спільних папок запису. Видалити себе може будь-який пристрій.',
    'Останнє значення, надіслане в буфер обміну цього сервера, - текст, картинка або один файл у межах розміру, встановленого для акаунта, - лежить у пам\'яті цього сервера і ніде більше: на диск не пишеться, у журнал не потрапляє і втрачається під час перезапуску сервера. Поки воно там, оператор може прочитати його у відкритому вигляді. В акаунта одне значення - останнє, що прийшло ціліком.',
  ]),
});

const retentionWithDays = Object.freeze({
  en: 'Logs are kept for {days} days. Files follow UTC days and are cleaned daily.',
  ru: 'Журналы хранятся {days} дней. Файлы создаются по дням UTC и очищаются ежедневно.',
  uk: 'Журнали зберігаються {days} днів. Файли створюються за днями UTC й очищаються щодня.',
});

const retentionDefault = Object.freeze({
  en: 'Logs follow the server\'s configured retention period. Files follow UTC days and are cleaned daily.',
  ru: 'Журналы хранятся в соответствии с настройкой сервера. Файлы создаются по дням UTC и очищаются ежедневно.',
  uk: 'Журнали зберігаються відповідно до налаштування сервера. Файли створюються за днями UTC й очищаються щодня.',
});

export function operatorStatement(status, language) {
  const sealed = Boolean(status?.sealed);
  const { honest, servedPage } = honestText(language);
  const paragraphs = sealed ? [honest, servedPage] : [...pick(unsealedStatementPoints, language), servedPage];
  const days = Number(status?.logRetentionDays);
  const retention = Number.isFinite(days) && days > 0
    ? pick(retentionWithDays, language).replace('{days}', String(Math.floor(days)))
    : pick(retentionDefault, language);
  return Object.freeze({ sealed, paragraphs: Object.freeze(paragraphs), retention });
}

export const messageIds = Object.freeze(Object.keys(rows));
export const replyCodeIds = Object.freeze(Object.keys(replyCodes));
