import {
  dimClockHourModes,
  playbackOrders,
  stereoBalancePresets,
  subtitleColors,
  subtitleFonts,
  subtitleSizes,
  videoFrameFormats,
} from '../app/local-settings.js';
import { sleepPresetsMinutes } from '../app/sleep-timer.js';
import { projections, stereoEyes, stereoModes } from '../app/stereo-projection.js';
import { defaultTouchZoneMap, touchZoneActions } from '../app/touch-zones.js';
import { balancePresets } from '../data/audio-processor.js';
import { booleanRow, commandButton, element, markUnavailable } from './components.js';

// Collapsible player options panel (#player-extras, rows 69-72, 75-79, 157-159)
// rendered below the player control bar.

function selectField(id, labelText, options, current, onChange) {
  const select = element('select', { id, class: 'select-field' }, options.map(({ value, text, disabled }) => (
    element('option', { value, text, disabled: disabled ? true : null, selected: String(value) === String(current) })
  )));
  select.value = String(current);
  select.addEventListener('change', () => onChange(select.value));
  return element('div', { class: 'local-field' }, [element('label', { for: id, text: labelText }), select]);
}

function sliderField(id, labelText, { min, max, step, value, onInput }) {
  const num = element('span', { class: 'player-slider-val', text: String(value) });
  const input = element('input', { type: 'range', id, class: 'player-range', min: String(min), max: String(max), step: String(step), value: String(value) });
  input.addEventListener('input', () => {
    num.textContent = input.value;
    onInput(Number(input.value));
  });
  return element('div', { class: 'player-slider-row' }, [
    element('label', { for: id, text: labelText }),
    input,
    num,
  ]);
}

export function buildPlayerExtrasPanel({
  strings,
  captureStrings = null,
  toolsStrings = null,
  settings,
  audioTracks = [],
  activeAudioIndex = -1,
  canSwitchAudioNative = false,
  subtitleTracks = [],
  activeSubtitleIndex = -1,
  webAudioSupported = true,
  wakeLockStatus = 'off',
  vrSupport = { supported: false },
  brightnessDim = 0,
  hasFileOverride = false,
  onSelectAudioTrack,
  onSelectSubtitleTrack,
  onLoadSubtitleFile,
  onUpdateSettings,
  onStartSleepTimer,
  onCancelSleepTimer,
  onSetBrightnessDim,
  onSaveStereoOverride,
  onClearStereoOverride,
  onEnterVr,
}) {
  const panel = element('section', { id: 'player-extras', class: 'player-extras-panel', 'aria-label': strings.playerExtras });

  // 1. Audio & Subtitles (F069, F070)
  const audioOptions = audioTracks.length > 0
    ? audioTracks.map((t, idx) => ({
      value: String(idx),
      text: t.supported === false
        ? `${t.label} - ${strings.audioTrackUnsupported.replace('{codec}', t.codec)}`
        : t.label,
      disabled: t.supported === false,
    }))
    : [{ value: '-1', text: strings.audioTrackDefault }];
  const audioSelect = selectField('player-opt-audio', strings.audioTrack, audioOptions, String(activeAudioIndex), (v) => onSelectAudioTrack(Number(v)));
  if (!canSwitchAudioNative && audioTracks.every((t) => t.source !== 'sidecar')) {
    audioSelect.append(element('p', { class: 'local-note', text: strings.audioTrackNoNativeSwitch }));
  }

  const prefAudioInput = element('input', { id: 'player-opt-pref-audio', class: 'text-field', type: 'text', value: settings.preferredAudioLang, placeholder: 'en / ru / uk' });
  prefAudioInput.addEventListener('change', () => onUpdateSettings({ preferredAudioLang: prefAudioInput.value }));
  const prefSubInput = element('input', { id: 'player-opt-pref-sub', class: 'text-field', type: 'text', value: settings.preferredSubtitleLang, placeholder: 'en / ru / uk' });
  prefSubInput.addEventListener('change', () => onUpdateSettings({ preferredSubtitleLang: prefSubInput.value }));

  const subOptions = [{ value: '-1', text: strings.subtitleOff }, ...subtitleTracks.map((t, idx) => ({ value: String(idx), text: t.label }))];
  const subSelect = selectField('player-opt-sub', strings.subtitleTrack, subOptions, String(activeSubtitleIndex), (v) => onSelectSubtitleTrack(Number(v)));

  const subFileInput = element('input', { type: 'file', accept: '.srt,.vtt,.ass,.ssa', hidden: true });
  subFileInput.addEventListener('change', () => {
    const file = subFileInput.files?.[0];
    subFileInput.value = '';
    if (file) onLoadSubtitleFile(file);
  });
  const loadSubBtn = commandButton({ id: 'player.loadSubtitles', label: strings.subtitleLoadFile, onActivate: () => subFileInput.click() });

  const fontLabels = { sans: strings.subtitleFontSans, serif: strings.subtitleFontSerif, mono: strings.subtitleFontMono };
  const sizeLabels = { small: strings.subtitleSizeSmall, medium: strings.subtitleSizeMedium, large: strings.subtitleSizeLarge, xlarge: strings.subtitleSizeXlarge };
  const colorLabels = { white: strings.subtitleColorWhite, yellow: strings.subtitleColorYellow, cyan: strings.subtitleColorCyan, green: strings.subtitleColorGreen };

  // 2. Playback order, Sleep timer & Wake Lock (F071, F076)
  const orderLabels = { next: strings.orderNext, 'repeat-one': strings.orderRepeatOne, shuffle: strings.orderShuffle, stop: strings.orderStop };
  const orderSelect = selectField('player-opt-order', strings.playbackOrder, playbackOrders.map((v) => ({ value: v, text: orderLabels[v] })), settings.playbackOrder, (v) => onUpdateSettings({ playbackOrder: v }));

  const sleepSelect = selectField(
    'player-opt-sleep',
    strings.sleepTimer,
    [{ value: '0', text: strings.sleepTimerOff }, ...sleepPresetsMinutes.map((m) => ({ value: String(m), text: strings.sleepTimerMinutes.replace('{minutes}', String(m)) }))],
    '0',
    (v) => {
      const mins = Number(v);
      if (mins <= 0) onCancelSleepTimer();
      else onStartSleepTimer(mins);
    },
  );
  const customSleepInput = element('input', { id: 'player-opt-sleep-custom', class: 'text-field', type: 'number', min: '1', max: '180', placeholder: '1-180' });
  const customSleepBtn = commandButton({
    id: 'player.sleepCustomSet',
    label: strings.sleepTimerSet,
    onActivate: () => {
      const m = Number(customSleepInput.value);
      if (Number.isFinite(m) && m >= 1) onStartSleepTimer(m);
    },
  });
  const sleepFadeRow = booleanRow({
    id: 'player-opt-sleep-fade',
    label: strings.sleepFadeOut,
    checked: settings.sleepFadeOut,
    onChange: (checked) => onUpdateSettings({ sleepFadeOut: checked }),
  });
  const wakeNoteText = wakeLockStatus === 'unavailable' ? strings.wakeLockUnavailable : wakeLockStatus === 'held' ? strings.wakeLockActive : strings.wakeLockOff;
  const wakeLockRow = booleanRow({
    id: 'player-opt-wakelock',
    label: strings.keepScreenOnPlayback,
    explanation: `${wakeNoteText} - ${strings.mediaSessionHint}`,
    checked: settings.keepScreenOnPlayback,
    onChange: (checked) => onUpdateSettings({ keepScreenOnPlayback: checked }),
  });

  // 3. Mono / Balance & Video Hue / Brightness (F077, F157, F072)
  const monoRow = booleanRow({
    id: 'player-opt-mono',
    label: strings.audioMono,
    checked: settings.audioMono,
    onChange: (checked) => onUpdateSettings({ audioMono: checked }),
  });
  const balanceLabels = { center: strings.balanceCenter, left: strings.balanceLeft, right: strings.balanceRight, custom: strings.balanceCustom };
  const balanceSelect = selectField(
    'player-opt-balance-preset',
    strings.stereoBalance,
    stereoBalancePresets.map((p) => ({ value: p, text: balanceLabels[p] })),
    settings.stereoBalance,
    (preset) => {
      const val = preset === 'custom' ? settings.stereoBalanceValue : (balancePresets[preset] ?? 0);
      onUpdateSettings({ stereoBalance: preset, stereoBalanceValue: val });
    },
  );
  const balanceSlider = sliderField('player-opt-balance', strings.stereoBalance, {
    min: -1, max: 1, step: 0.05, value: settings.stereoBalanceValue,
    onInput: (v) => onUpdateSettings({ stereoBalance: 'custom', stereoBalanceValue: v }),
  });
  if (!webAudioSupported) {
    monoRow.querySelector('input').disabled = true;
    balanceSelect.querySelector('select').disabled = true;
    balanceSlider.querySelector('input').disabled = true;
  }

  const hueSlider = sliderField('player-opt-hue', strings.videoHue, {
    min: -180, max: 180, step: 5, value: settings.videoHue,
    onInput: (v) => onUpdateSettings({ videoHue: v }),
  });
  const brightSlider = sliderField('player-opt-bright', strings.videoBrightness, {
    min: -50, max: 50, step: 5, value: settings.videoBrightness,
    onInput: (v) => onUpdateSettings({ videoBrightness: v }),
  });
  const resetColorBtn = commandButton({
    id: 'player.resetColor',
    label: strings.videoColorReset,
    onActivate: () => onUpdateSettings({ videoHue: 0, videoBrightness: 0 }),
  });
  const dimSlider = sliderField('player-opt-dim', strings.pageBrightness, {
    min: 0, max: 85, step: 5, value: Math.round(brightnessDim * 100),
    onInput: (v) => onSetBrightnessDim(v / 100),
  });

  // 4. Stereo 3D / VR180 / 360 / WebXR (F079, F159)
  const stereoLabels = {
    auto: strings.stereoAuto, mono: strings.stereoMono, sbs: strings.stereoSbs,
    ou: strings.stereoOu, 'anaglyph-sbs': strings.stereoAnaglyphSbs, 'anaglyph-ou': strings.stereoAnaglyphOu,
  };
  const projLabels = { auto: strings.projAuto, flat: strings.projFlat, '360': strings.proj360, vr180: strings.projVr180 };
  const eyeLabels = { left: strings.stereoEyeLeft, right: strings.stereoEyeRight };
  const depthSlider = sliderField('player-opt-vr-depth', strings.vrDepth, {
    min: -0.05, max: 0.05, step: 0.005, value: settings.vrDepth,
    onInput: (v) => onUpdateSettings({ vrDepth: v }),
  });
  const vrFpsRow = booleanRow({
    id: 'player-opt-vr-fps',
    label: strings.vrFpsOverlay,
    checked: settings.vrFpsOverlay,
    onChange: (checked) => onUpdateSettings({ vrFpsOverlay: checked }),
  });
  let vrBtn = commandButton({ id: 'player.panelVr', label: strings.enterVr, glyphMeaning: 'media.play-vr', onActivate: onEnterVr });
  if (!vrSupport.supported) vrBtn = markUnavailable(vrBtn, strings.vrUnavailable);

  // 5. Configurable 3x3 Touch Zones (F072)
  const touchRow = booleanRow({
    id: 'player-opt-touch-zones',
    label: strings.touchZonesEnable,
    explanation: strings.touchZoneBrightnessNote,
    checked: settings.touchZonesEnabled,
    onChange: (checked) => onUpdateSettings({ touchZonesEnabled: checked }),
  });
  const zoneLabels = {
    none: strings.zoneActionNone, playPause: strings.zoneActionPlayPause, previous: strings.zoneActionPrevious,
    next: strings.zoneActionNext, seekBack10: strings.zoneActionSeekBack10, seekForward10: strings.zoneActionSeekForward10,
    mute: strings.zoneActionMute, toggleOverlay: strings.zoneActionOverlay, toggleBlackScreen: strings.zoneActionBlackScreen,
    fullscreen: strings.zoneActionFullscreen,
  };
  const zoneGrid = element('div', { class: 'touch-zone-grid', role: 'group', 'aria-label': strings.touchZoneGridLabel }, settings.touchZoneMap.map((act, idx) => {
    const sel = element('select', { class: 'select-field', 'aria-label': `${strings.touchZoneGridLabel} ${idx + 1}` }, touchZoneActions.map((a) => (
      element('option', { value: a, text: zoneLabels[a] || a, selected: a === act })
    )));
    sel.value = act;
    sel.addEventListener('change', () => {
      const nextMap = [...settings.touchZoneMap];
      nextMap[idx] = sel.value;
      onUpdateSettings({ touchZoneMap: nextMap });
    });
    return sel;
  }));
  const resetZonesBtn = commandButton({
    id: 'player.resetZones',
    label: strings.touchZoneReset,
    onActivate: () => onUpdateSettings({ touchZoneMap: [...defaultTouchZoneMap] }),
  });

  // 6. Opt-in online audio lookups (F158)
  const onlineRow = booleanRow({
    id: 'player-opt-online',
    label: strings.audioOnlineOptIn,
    checked: settings.allowOnlineAudioLookup,
    onChange: (checked) => onUpdateSettings({ allowOnlineAudioLookup: checked }),
  });

  // 7. Video frame capture options (F108)
  const frameFmtLabels = {
    jpg: captureStrings?.frameFormatJpg ?? 'JPG',
    png: captureStrings?.frameFormatPng ?? 'PNG',
  };
  const frameFormatSelect = captureStrings ? selectField(
    'player-opt-frame-format',
    captureStrings.frameFormatLabel,
    videoFrameFormats.map((v) => ({ value: v, text: frameFmtLabels[v] })),
    settings.videoFrameFormat || 'jpg',
    (v) => onUpdateSettings({ videoFrameFormat: v }),
  ) : null;
  const frameTimecodeRow = captureStrings ? booleanRow({
    id: 'player-opt-frame-timecode',
    label: captureStrings.frameIncludeTimecodeLabel,
    checked: settings.videoFrameIncludeTimecode !== false,
    onChange: (checked) => onUpdateSettings({ videoFrameIncludeTimecode: checked }),
  }) : null;

  // 8. Dim clock overlay options (F163)
  const dimHourLabels = {
    auto: toolsStrings?.dimClockHourAuto ?? 'Auto',
    '12h': toolsStrings?.dimClockHour12 ?? '12h',
    '24h': toolsStrings?.dimClockHour24 ?? '24h',
  };
  const dimClockFormatSelect = toolsStrings ? selectField(
    'player-opt-dim-hour',
    toolsStrings.dimClockHourMode,
    dimClockHourModes.map((v) => ({ value: v, text: dimHourLabels[v] })),
    settings.dimClockHour12 || 'auto',
    (v) => onUpdateSettings({ dimClockHour12: v }),
  ) : null;
  const dimClockSecondsRow = toolsStrings ? booleanRow({
    id: 'player-opt-dim-seconds',
    label: toolsStrings.dimClockShowSeconds,
    checked: settings.dimClockShowSeconds === true,
    onChange: (checked) => onUpdateSettings({ dimClockShowSeconds: checked }),
  }) : null;
  const dimClockBatteryRow = toolsStrings ? booleanRow({
    id: 'player-opt-dim-battery',
    label: toolsStrings.dimClockShowBattery,
    explanation: toolsStrings.dimClockDisclosure,
    checked: settings.dimClockShowBattery !== false,
    onChange: (checked) => onUpdateSettings({ dimClockShowBattery: checked }),
  }) : null;

  panel.append(
    element('div', { class: 'player-extras-grid' }, [
      audioSelect,
      element('div', { class: 'local-field' }, [element('label', { for: 'player-opt-pref-audio', text: strings.preferredAudioLang }), prefAudioInput]),
      subSelect,
      element('div', { class: 'local-field' }, [element('label', { for: 'player-opt-pref-sub', text: strings.preferredSubtitleLang }), prefSubInput]),
      loadSubBtn,
      subFileInput,
      selectField('player-opt-sub-font', strings.subtitleFont, subtitleFonts.map((v) => ({ value: v, text: fontLabels[v] })), settings.subtitleFont, (v) => onUpdateSettings({ subtitleFont: v })),
      selectField('player-opt-sub-size', strings.subtitleSize, subtitleSizes.map((v) => ({ value: v, text: sizeLabels[v] })), settings.subtitleSize, (v) => onUpdateSettings({ subtitleSize: v })),
      selectField('player-opt-sub-color', strings.subtitleColor, subtitleColors.map((v) => ({ value: v, text: colorLabels[v] })), settings.subtitleColor, (v) => onUpdateSettings({ subtitleColor: v })),
      orderSelect,
      sleepSelect,
      element('div', { class: 'local-field' }, [element('label', { for: 'player-opt-sleep-custom', text: strings.sleepTimerCustom }), customSleepInput]),
      customSleepBtn,
      frameFormatSelect,
      selectField('player-opt-stereo', strings.stereoMode, stereoModes.map((v) => ({ value: v, text: stereoLabels[v] })), settings.stereoMode, (v) => onUpdateSettings({ stereoMode: v })),
      selectField('player-opt-proj', strings.stereoProjection, projections.map((v) => ({ value: v, text: projLabels[v] })), settings.stereoProjection, (v) => onUpdateSettings({ stereoProjection: v })),
      selectField('player-opt-eye', strings.stereoEye, stereoEyes.map((v) => ({ value: v, text: eyeLabels[v] })), settings.stereoEye, (v) => onUpdateSettings({ stereoEye: v })),
      element('div', { class: 'command-row' }, [
        commandButton({ id: 'player.saveStereo', label: strings.stereoSaveOverride, onActivate: onSaveStereoOverride }),
        hasFileOverride ? commandButton({ id: 'player.clearStereo', label: strings.stereoClearOverride, onActivate: onClearStereoOverride }) : null,
        vrBtn,
      ]),
    ]),
    sleepFadeRow,
    wakeLockRow,
    monoRow,
    !webAudioSupported ? element('p', { class: 'local-note', text: strings.webAudioUnavailable }) : null,
    balanceSelect,
    balanceSlider,
    hueSlider,
    brightSlider,
    resetColorBtn,
    dimSlider,
    depthSlider,
    vrFpsRow,
    touchRow,
    zoneGrid,
    resetZonesBtn,
    onlineRow,
    frameTimecodeRow,
    dimClockFormatSelect,
    dimClockSecondsRow,
    dimClockBatteryRow,
  );
  return panel;
}
