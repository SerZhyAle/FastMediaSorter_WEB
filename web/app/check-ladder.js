// The check ladder of a connection that does not work (DEVICE-EXCHANGE item CY, read against 1.17): fifteen
// steps with fixed ids, a fixed order and the programs' words, one language at a time and never reworded.
// `applies` says where a step makes sense: `network` - the server is on the person's own network,
// `internet` - it is reached from outside, `any` - both.
//
// A failure with no reason of its own on the wire (`unreachable`, `unanswered`, `tls-failed` of item CZ) is
// walked from the step its row names to the end of the steps that apply; any other row offers its one step.
// A page reads nothing that could reorder the walk - no VPN state, no address family, no certificate time
// (WEB-BINDING failure-mapping 1) - so every step is offered in the ladder's order. The page only ever talks
// to a server, so the Windows step applies wherever the own network does.

const ladder = Object.freeze([
  Object.freeze({
    id: 'pc-asleep',
    applies: 'any',
    en: 'Switch on and wake the device that runs the server or the sharing service, and keep it from going to sleep.',
    ru: 'Включите и разбудите устройство, на котором работает сервер или сервис шаринга, и не давайте ему засыпать.',
    uk: 'Увімкніть і розбудіть пристрій, на якому працює сервер або сервіс шарингу, і не давайте йому засинати.',
  }),
  Object.freeze({
    id: 'address-lan',
    applies: 'network',
    en: 'Check the address, and make sure both devices are on the same Wi-Fi or home network.',
    ru: 'Проверьте адрес и убедитесь, что оба устройства в одной сети Wi-Fi или в одной домашней сети.',
    uk: 'Перевірте адресу й переконайтеся, що обидва пристрої в одній мережі Wi-Fi або в одній домашній мережі.',
  }),
  Object.freeze({
    id: 'guest-network',
    applies: 'network',
    en: 'Join the main Wi-Fi network, not the router\'s guest network: in a guest network devices often cannot see each other.',
    ru: 'Подключитесь к основной сети Wi-Fi, а не к гостевой сети роутера: в гостевой сети устройства часто не видят друг друга.',
    uk: 'Підключіться до основної мережі Wi-Fi, а не до гостьової мережі роутера: у гостьовій мережі пристрої часто не бачать одне одного.',
  }),
  Object.freeze({
    id: 'vpn',
    applies: 'any',
    en: 'Turn the VPN off on this device for a moment and try again.',
    ru: 'Ненадолго выключите VPN на этом устройстве и попробуйте ещё раз.',
    uk: 'На хвилину вимкніть VPN на цьому пристрої й спробуйте ще раз.',
  }),
  Object.freeze({
    id: 'windows-public-network',
    applies: 'network',
    en: 'On the Windows computer, set this network to private: Windows keeps other devices out of a public network.',
    ru: 'На компьютере с Windows переключите эту сеть на «Частная»: из общедоступной сети Windows не пускает другие устройства.',
    uk: 'На комп\'ютері з Windows перемкніть цю мережу на «Приватна»: до загальнодоступної мережі Windows не пускає інші пристрої.',
  }),
  Object.freeze({
    id: 'ip-family',
    applies: 'any',
    en: 'Try another network, for example mobile data: the server may be reachable only by a kind of address (IPv4 or IPv6) that this network does not give you.',
    ru: 'Попробуйте другую сеть, например мобильный интернет: возможно, сервер доступен только по такому виду адреса (IPv4 или IPv6), которого эта сеть вам не даёт.',
    uk: 'Спробуйте іншу мережу, наприклад мобільний інтернет: можливо, сервер доступний лише за таким видом адреси (IPv4 або IPv6), якого ця мережа вам не дає.',
  }),
  Object.freeze({
    id: 'server-internet',
    applies: 'internet',
    en: 'From another network, for example mobile data, check that the server answers from the internet.',
    ru: 'Из другой сети, например через мобильный интернет, проверьте, отвечает ли сервер из интернета.',
    uk: 'З іншої мережі, наприклад через мобільний інтернет, перевірте, чи відповідає сервер з інтернету.',
  }),
  Object.freeze({
    id: 'port-forward',
    applies: 'internet',
    en: 'In the router\'s settings, forward the server\'s port to the computer that runs it.',
    ru: 'В настройках роутера пробросьте порт сервера на компьютер, на котором он работает.',
    uk: 'У налаштуваннях роутера пробросіть порт сервера на комп\'ютер, на якому він працює.',
  }),
  Object.freeze({
    id: 'device-clock',
    applies: 'any',
    en: 'Set the right date and time on this device, or turn on automatic time, and try again.',
    ru: 'Установите на этом устройстве правильные дату и время или включите автоматическую настройку времени и попробуйте ещё раз.',
    uk: 'Встановіть на цьому пристрої правильні дату й час або ввімкніть автоматичне налаштування часу й спробуйте ще раз.',
  }),
  Object.freeze({
    id: 'certificate',
    applies: 'any',
    en: 'If you did not expect this, do not go on: ask whoever runs the server. If the server was reinstalled, confirm its new fingerprint.',
    ru: 'Если вы этого не ждали, не продолжайте: спросите того, кто управляет сервером. Если сервер переустановили, подтвердите его новый отпечаток.',
    uk: 'Якщо ви цього не чекали, не продовжуйте: запитайте того, хто керує сервером. Якщо сервер перевстановили, підтвердьте його новий відбиток.',
  }),
  Object.freeze({
    id: 'credentials',
    applies: 'any',
    en: 'Check the login and type the password again. If you used a one-time code, ask for a new one.',
    ru: 'Проверьте логин и введите пароль ещё раз. Если вы вводили одноразовый код, попросите новый.',
    uk: 'Перевірте логін і введіть пароль ще раз. Якщо ви вводили одноразовий код, попросіть новий.',
  }),
  Object.freeze({
    id: 'sign-in-rate',
    applies: 'any',
    en: 'Wait a few seconds and try again: the server takes about one attempt per second.',
    ru: 'Подождите несколько секунд и попробуйте снова: сервер принимает не больше одной попытки в секунду.',
    uk: 'Зачекайте кілька секунд і спробуйте знову: сервер приймає не більше однієї спроби на секунду.',
  }),
  Object.freeze({
    id: 'invitation',
    applies: 'any',
    en: 'Check the invitation or ask for a new one: each works once, and this one may be wrong, used or withdrawn.',
    ru: 'Проверьте приглашение или попросите новое: каждое работает один раз, а это может быть неверным, уже использованным или отозванным.',
    uk: 'Перевірте запрошення або попросіть нове: кожне працює один раз, а це може бути неправильним, уже використаним або відкликаним.',
  }),
  Object.freeze({
    id: 'device-removed',
    applies: 'any',
    en: 'Sign in to the account again to add this device back.',
    ru: 'Войдите в аккаунт заново, чтобы снова добавить это устройство.',
    uk: 'Увійдіть в акаунт знову, щоб додати цей пристрій назад.',
  }),
  Object.freeze({
    id: 'operator',
    applies: 'any',
    en: 'Ask whoever runs the server: this can be fixed only on the server\'s side.',
    ru: 'Обратитесь к тому, кто управляет сервером: исправить это можно только на стороне сервера.',
    uk: 'Зверніться до того, хто керує сервером: виправити це можна лише на боці сервера.',
  }),
]);

const languages = ['en', 'ru', 'uk'];
const localSuffixes = ['.local', '.lan', '.home', '.internal', '.home.arpa'];

// The host without its port, brackets or zone: `name:port`, `v4:port`, `[v6]:port` or a bare name or address.
function bareHost(host) {
  const text = String(host ?? '').trim().toLowerCase();
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    return (end > 0 ? text.slice(1, end) : text.slice(1)).split('%')[0];
  }
  const colons = text.split(':').length - 1;
  return (colons === 1 ? text.slice(0, text.indexOf(':')) : text).split('%')[0];
}

function ownIPv4(text) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return null;
  const [a, b] = match.slice(1, 3).map(Number);
  if (match.slice(1).some((part) => Number(part) > 255)) return null;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

function ownIPv6(text) {
  if (!text.includes(':') || !/^[0-9a-f:.]+$/.test(text)) return null;
  if (text === '::1') return true;
  const first = text.startsWith('::') ? 0 : Number.parseInt(text.split(':')[0], 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

// `network` for a loopback, private, link-local, carrier-grade NAT or unique-local address and for a name with
// no dot or with a local suffix; `internet` for every other host.
export function routeOf(host) {
  const bare = bareHost(host);
  const literal = ownIPv4(bare) ?? ownIPv6(bare);
  if (literal !== null) return literal ? 'network' : 'internet';
  if (bare === 'localhost' || !bare.includes('.') || localSuffixes.some((suffix) => bare.endsWith(suffix))) return 'network';
  return 'internet';
}

// The ids of the steps to offer, in order: from `step` to the end for a walked row, `step` alone otherwise,
// a step that does not fit the route skipped and never shown as passed. No step, or an unknown one, is none.
export function walkSteps(step, { walked = false, route = 'internet' } = {}) {
  const start = ladder.findIndex((entry) => entry.id === step);
  if (start < 0) return [];
  const candidates = walked ? ladder.slice(start) : [ladder[start]];
  return candidates.filter((entry) => entry.applies === 'any' || entry.applies === route).map((entry) => entry.id);
}

export function stepText(id, language) {
  const entry = ladder.find((candidate) => candidate.id === id);
  if (!entry) return '';
  return entry[languages.includes(language) ? language : 'en'];
}

export const ladderStepIds = Object.freeze(ladder.map((entry) => entry.id));
