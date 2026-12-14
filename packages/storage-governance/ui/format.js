(function () {
  'use strict';
  var I = window.SGI18n;
  var UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  var countFormatter = new Intl.NumberFormat(I.locale);
  var dateFormatter = new Intl.DateTimeFormat(I.locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

  function bytes(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return null;
    var amount = value;
    var unit = 0;
    while (amount >= 1024 && unit < UNITS.length - 1) {
      amount = amount / 1024;
      unit += 1;
    }
    return { value: amount, unit: UNITS[unit] };
  }

  function bytesText(value) {
    var parsed = bytes(value);
    if (parsed === null) return I.t('format.unknown');
    var showFraction = parsed.value < 10 || ['GB', 'TB', 'PB'].includes(parsed.unit);
    var digits = parsed.unit === 'B' || !showFraction ? 0 : 1;
    return parsed.value.toFixed(digits) + ' ' + parsed.unit;
  }

  function countText(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return I.t('format.unknown');
    return countFormatter.format(value);
  }

  function percent(part, total) {
    if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return null;
    return Math.min(100, Math.max(0, (part / total) * 100));
  }

  function percentText(part, total) {
    var value = percent(part, total);
    if (value === null) return I.t('format.unknown');
    if (value > 0 && value < 1) return '<1%';
    return Math.round(value) + '%';
  }

  function dateText(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return I.t('format.unknown');
    return dateFormatter.format(new Date(value));
  }

  function durationText(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return I.t('format.unknown');
    var seconds = Math.max(0, Math.round(value / 1000));
    if (seconds < 1) return I.t('duration.underSecond');
    if (seconds < 60) return I.t('duration.seconds', seconds);
    var minutes = Math.floor(seconds / 60);
    var rest = seconds % 60;
    if (minutes < 60) return rest === 0 ? I.t('duration.minutes', minutes) : I.t('duration.minutesSeconds', minutes, rest);
    var hours = Math.floor(minutes / 60);
    var minuteRest = minutes % 60;
    return minuteRest === 0 ? I.t('duration.hours', hours) : I.t('duration.hoursMinutes', hours, minuteRest);
  }

  function stateText(state) {
    return I.label('state.', state, I.t('state.unknown'));
  }

  window.SGFormat = {
    bytes: bytes,
    bytesText: bytesText,
    countText: countText,
    percent: percent,
    percentText: percentText,
    dateText: dateText,
    durationText: durationText,
    stateText: stateText,
  };
})();
