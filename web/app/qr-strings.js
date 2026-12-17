// EN/RU/UK dictionaries for camera QR scanning, .fmsexch file intake and OS file associations.
// Verified by tools/locale-parity.py. House style: `..` and plain `-`, Russian `ё`.

import { getLoadedDomainStrings } from './locale-runtime.js';

const dictionaries = Object.freeze({
  en: Object.freeze({
    qrScanButton: 'Scan QR code',
    qrChooseImage: 'Choose image instead',
    qrCancel: 'Cancel',
    qrDialogTitleExchange: 'Scan connection QR code',
    qrDialogTitleBroadcast: 'Scan broadcast QR code',
    qrDialogHintExchange: 'Point the camera at a FastMediaSorter connection QR code, or choose a saved picture. Nothing connects until you review the details.',
    qrDialogHintBroadcast: 'Point the camera at a broadcast QR code, or choose a saved picture.',
    exchangeOpenFileButton: 'Open .fmsexch file',
    broadcasterChooseQrImage: 'Choose QR image',
    qrStatusStarting: 'Requesting camera access..',
    qrStatusScanning: 'Camera is active. Point it at a QR code.',
    qrCameraDenied: 'Camera access was denied. Choose a QR image instead or paste the code manually.',
    qrCameraMissing: 'No camera was found on this device. Choose a QR image instead or paste the code manually.',
    qrCameraBusy: 'The camera is busy in another app. Choose a QR image instead or paste the code manually.',
    qrCameraUnsupported: 'Camera scanning is unavailable in this browser. Choose a QR image instead or paste the code manually.',
    qrCameraFailed: 'The camera could not be started. Choose a QR image instead or paste the code manually.',
    qrNoCodeInImage: 'No QR code was found in that picture. Existing inputs were left unchanged.',
    qrImageReadFailed: 'That picture could not be read. Choose another picture or paste the code manually.',
    qrInvalidExchangeCode: 'No valid FastMediaSorter connection code was found. Existing inputs were left unchanged.',
    qrInvalidBroadcastCode: 'No valid FastMediaSorter broadcast code was found. Existing inputs were left unchanged.',
    qrNewerMajorCode: 'This code uses a newer format than this page supports. Update the app or ask for a compatible code.',
    accountFileTooLarge: 'This .fmsexch file is too large (at most 4 KiB). Existing inputs were left unchanged.',
    accountFileMultipleLines: 'This .fmsexch file contains more than one line, so nothing was read. Existing inputs were left unchanged.',
    accountFileUnreadable: 'The chosen .fmsexch file could not be read. Existing inputs were left unchanged.',
    accountFileInvalid: 'This file does not contain a valid FastMediaSorter connection code. Existing inputs were left unchanged.',
    fileAssocExchangeLabel: 'Open .fmsexch files from the file manager',
    fileAssocExchangeSupported: 'When installed as an app, opening a .fmsexch file from your file manager fills this form automatically.',
    fileAssocExchangeUnavailable: 'Opening .fmsexch files from the file manager is unavailable in this browser. Use Open .fmsexch file above instead.',
    fileAssocBroadcastLabel: 'Open .fmsbcast files from the file manager',
    fileAssocBroadcastSupported: 'When installed as an app, opening a .fmsbcast file from your file manager imports the broadcast here.',
    fileAssocBroadcastUnavailable: 'Opening .fmsbcast files from the file manager is unavailable in this browser. Use the .fmsbcast file picker above instead.',
  }),
  ru: Object.freeze({
    qrScanButton: 'Сканировать QR-код',
    qrChooseImage: 'Выбрать картинку',
    qrCancel: 'Отмена',
    qrDialogTitleExchange: 'Сканировать QR-код подключения',
    qrDialogTitleBroadcast: 'Сканировать QR-код трансляции',
    qrDialogHintExchange: 'Наведите камеру на QR-код подключения FastMediaSorter или выберите сохранённую картинку. Подключение не начнётся, пока вы не проверите данные.',
    qrDialogHintBroadcast: 'Наведите камеру на QR-код трансляции или выберите сохранённую картинку.',
    exchangeOpenFileButton: 'Открыть файл .fmsexch',
    broadcasterChooseQrImage: 'Выбрать картинку с QR',
    qrStatusStarting: 'Запрос доступа к камере..',
    qrStatusScanning: 'Камера включена. Наведите её на QR-код.',
    qrCameraDenied: 'Доступ к камере запрещён. Выберите картинку с QR-кодом или вставьте текст вручную.',
    qrCameraMissing: 'На этом устройстве не найдена камера. Выберите картинку с QR-кодом или вставьте текст вручную.',
    qrCameraBusy: 'Камера занята другим приложением. Выберите картинку с QR-кодом или вставьте текст вручную.',
    qrCameraUnsupported: 'Сканирование камерой недоступно в этом браузере. Выберите картинку с QR-кодом или вставьте текст вручную.',
    qrCameraFailed: 'Не удалось запустить камеру. Выберите картинку с QR-кодом или вставьте текст вручную.',
    qrNoCodeInImage: 'На этой картинке не найден QR-код. Введённые данные не изменены.',
    qrImageReadFailed: 'Не удалось прочитать картинку. Выберите другую или вставьте код вручную.',
    qrInvalidExchangeCode: 'Действительный код подключения FastMediaSorter не найден. Введённые данные не изменены.',
    qrInvalidBroadcastCode: 'Действительный код трансляции FastMediaSorter не найден. Введённые данные не изменены.',
    qrNewerMajorCode: 'Этот код использует более новую версию формата, чем поддерживает страница. Обновите приложение или попросите совместимый код.',
    accountFileTooLarge: 'Файл .fmsexch слишком велик (до 4 КиБ). Введённые данные не изменены.',
    accountFileMultipleLines: 'В файле .fmsexch больше одной строки, поэтому ничего не прочитано. Введённые данные не изменены.',
    accountFileUnreadable: 'Не удалось прочитать выбранный файл .fmsexch. Введённые данные не изменены.',
    accountFileInvalid: 'Этот файл не содержит действительный код подключения FastMediaSorter. Введённые данные не изменены.',
    fileAssocExchangeLabel: 'Открытие файлов .fmsexch из файлового менеджера',
    fileAssocExchangeSupported: 'В установленном приложении открытие файла .fmsexch из файлового менеджера автоматически заполняет эту форму.',
    fileAssocExchangeUnavailable: 'Открытие файлов .fmsexch из файлового менеджера недоступно в этом браузере. Используйте кнопку «Открыть файл .fmsexch» выше.',
    fileAssocBroadcastLabel: 'Открытие файлов .fmsbcast из файлового менеджера',
    fileAssocBroadcastSupported: 'В установленном приложении открытие файла .fmsbcast из файлового менеджера сразу добавляет трансляцию сюда.',
    fileAssocBroadcastUnavailable: 'Открытие файлов .fmsbcast из файлового менеджера недоступно в этом браузере. Используйте выбор файла .fmsbcast выше.',
  }),
  uk: Object.freeze({
    qrScanButton: 'Сканувати QR-код',
    qrChooseImage: 'Вибрати зображення',
    qrCancel: 'Скасувати',
    qrDialogTitleExchange: 'Сканувати QR-код підключення',
    qrDialogTitleBroadcast: 'Сканувати QR-код трансляції',
    qrDialogHintExchange: 'Наведіть камеру на QR-код підключення FastMediaSorter або виберіть збережене зображення. Підключення не почнеться, доки ви не перевірите дані.',
    qrDialogHintBroadcast: 'Наведіть камеру на QR-код трансляції або виберіть збережене зображення.',
    exchangeOpenFileButton: 'Відкрити файл .fmsexch',
    broadcasterChooseQrImage: 'Вибрати зображення з QR',
    qrStatusStarting: 'Запит доступу до камери..',
    qrStatusScanning: 'Камера увімкнена. Наведіть її на QR-код.',
    qrCameraDenied: 'Доступ до камери заборонено. Виберіть зображення з QR-кодом або вставте текст вручну.',
    qrCameraMissing: 'На цьому пристрої не знайдено камери. Виберіть зображення з QR-кодом або вставте текст вручну.',
    qrCameraBusy: 'Камера зайнята іншим застосунком. Виберіть зображення з QR-кодом або вставте текст вручну.',
    qrCameraUnsupported: 'Сканування камерою недоступне в цьому браузері. Виберіть зображення з QR-кодом або вставте текст вручну.',
    qrCameraFailed: 'Не вдалося запустити камеру. Виберіть зображення з QR-кодом або вставте текст вручну.',
    qrNoCodeInImage: 'На цьому зображенні не знайдено QR-коду. Введені дані не змінено.',
    qrImageReadFailed: 'Не вдалося прочитати зображення. Виберіть інше або вставте код вручну.',
    qrInvalidExchangeCode: 'Дійсний код підключення FastMediaSorter не знайдено. Введені дані не змінено.',
    qrInvalidBroadcastCode: 'Дійсний код трансляції FastMediaSorter не знайдено. Введені дані не змінено.',
    qrNewerMajorCode: 'Цей код використовує новішу версію формату, ніж підтримує сторінка. Оновіть застосунок або попросіть сумісний код.',
    accountFileTooLarge: 'Файл .fmsexch занадто великий (до 4 КіБ). Введені дані не змінено.',
    accountFileMultipleLines: 'У файлі .fmsexch більше одного рядка, тому нічого не прочитано. Введені дані не змінено.',
    accountFileUnreadable: 'Не вдалося прочитати вибраний файл .fmsexch. Введені дані не змінено.',
    accountFileInvalid: 'Цей файл не містить дійсного коду підключення FastMediaSorter. Введені дані не змінено.',
    fileAssocExchangeLabel: 'Відкриття файлів .fmsexch із файлового менеджера',
    fileAssocExchangeSupported: 'У встановленому застосунку відкриття файлу .fmsexch із файлового менеджера автоматично заповнює цю форму.',
    fileAssocExchangeUnavailable: 'Відкриття файлів .fmsexch із файлового менеджера недоступне в цьому браузері. Скористайтеся кнопкою «Відкрити файл .fmsexch» вище.',
    fileAssocBroadcastLabel: 'Відкриття файлів .fmsbcast із файлового менеджера',
    fileAssocBroadcastSupported: 'У встановленому застосунку відкриття файлу .fmsbcast із файлового менеджера одразу додає трансляцію сюди.',
    fileAssocBroadcastUnavailable: 'Відкриття файлів .fmsbcast із файлового менеджера недоступне в цьому браузері. Скористайтеся вибором файлу .fmsbcast вище.',
  }),
});

export function getQrStrings(language) {
  return getLoadedDomainStrings('qr', language, dictionaries);
}

export function missingQrKeys() {
  const reference = Object.keys(dictionaries.en);
  const missing = [];
  for (const [language, strings] of Object.entries(dictionaries)) {
    for (const key of reference) {
      if (typeof strings[key] !== 'string' || strings[key].trim() === '') missing.push(`${language}.${key}`);
    }
    for (const key of Object.keys(strings)) {
      if (!reference.includes(key)) missing.push(`${language}.${key} (extra)`);
    }
  }
  return missing;
}
