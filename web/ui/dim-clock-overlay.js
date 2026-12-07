import { createDimClockController } from '../app/dim-clock.js';
import { commandButton, element } from './components.js';

// In-player dimmed digital clock and status overlay UI (DIM-CLOCK-OVERLAY 0.1 §2.4, F163).

export function createDimClockOverlay({
  wakeLock = null,
  getBattery = null,
  toolsStrings,
  getStatusMeta = () => ({ title: '', paused: false, sleepRemainingSec: 0 }),
  getOptions = () => ({ locale: 'en', hour12: 'auto', showSeconds: false, showBattery: true }),
  onStateChange = () => {},
} = {}) {
  const timeEl = element('div', { class: 'dim-clock-time' });
  const dateEl = element('div', { class: 'dim-clock-date' });
  const chipsEl = element('div', { class: 'dim-clock-chips' });
  const batteryEl = element('p', { class: 'dim-clock-note' });
  const wakeEl = element('p', { class: 'dim-clock-note', hidden: true });
  const disclosureEl = element('p', { class: 'dim-clock-disclosure', text: toolsStrings.dimClockDisclosure });
  const exitBtn = commandButton({
    id: 'player.dimClockExit',
    label: toolsStrings.dimClockExit,
    rank: 'secondary',
    onActivate: () => controller.close(),
  });

  const content = element('div', { class: 'dim-clock-content' }, [
    timeEl,
    dateEl,
    chipsEl,
    batteryEl,
    wakeEl,
    disclosureEl,
    element('div', { class: 'command-row' }, [exitBtn]),
  ]);

  const root = element('div', {
    class: 'player-dim-clock',
    role: 'dialog',
    'aria-label': toolsStrings.dimClockTitle,
    tabindex: '-1',
    hidden: true,
  }, [content]);

  function fill(text, values) {
    return String(text ?? '').replace(/\{(\w+)\}/gu, (m, k) => (k in values ? String(values[k]) : m));
  }

  function render(state) {
    root.hidden = !state.active;
    if (!state.active) {
      onStateChange(state);
      return;
    }
    content.style.opacity = String(state.opacity);
    content.style.transform = `translate(${state.shiftOffset.x}px, ${state.shiftOffset.y}px)`;
    timeEl.textContent = state.timeText;
    dateEl.textContent = state.dateText;

    const meta = getStatusMeta();
    const chipNodes = [];
    if (meta.title) chipNodes.push(element('span', { class: 'dim-clock-chip', text: meta.title }));
    chipNodes.push(element('span', {
      class: 'dim-clock-chip',
      text: meta.paused ? toolsStrings.dimClockPausedChip : toolsStrings.dimClockPlayingChip,
    }));
    if (meta.sleepRemainingSec > 0) {
      const mins = Math.ceil(meta.sleepRemainingSec / 60);
      chipNodes.push(element('span', { class: 'dim-clock-chip', text: `${mins}m` }));
    }
    chipsEl.replaceChildren(...chipNodes);

    if (!state.options.showBattery) {
      batteryEl.hidden = true;
    } else if (state.battery.status === 'ok') {
      batteryEl.hidden = false;
      batteryEl.textContent = fill(toolsStrings.dimClockBatteryValue, {
        level: state.battery.level,
        charging: state.battery.charging ? toolsStrings.dimClockBatteryCharging : '',
      });
    } else if (state.battery.status === 'unavailable') {
      batteryEl.hidden = false;
      batteryEl.textContent = toolsStrings.dimClockBatteryUnavailable;
    } else {
      batteryEl.hidden = true;
    }

    const wakeLost = state.wakeLockStatus === 'unavailable'
      || state.wakeLockStatus === 'denied'
      || state.wakeLockStatus === 'released';
    wakeEl.hidden = !wakeLost;
    if (wakeLost) wakeEl.textContent = toolsStrings.dimClockWakeLockUnavailable;
    onStateChange(state);
  }

  const controller = createDimClockController({
    wakeLock,
    getBattery,
    onChange: render,
  });

  root.addEventListener('pointerdown', (event) => {
    if (event.target instanceof HTMLElement && event.target.closest('button')) return;
    controller.recordActivity();
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      controller.close();
      return;
    }
    controller.recordActivity();
  });

  return {
    node: root,
    get isActive() {
      return controller.state.active;
    },
    open() {
      controller.open(getOptions());
      root.focus();
    },
    close() {
      controller.close();
    },
    refreshMeta() {
      if (controller.state.active) render(controller.state);
    },
    updateOptions() {
      if (controller.state.active) controller.updateOptions(getOptions());
    },
    onVisibilityChange(visible) {
      controller.onVisibilityChange(visible);
    },
    dispose() {
      controller.close();
    },
  };
}
