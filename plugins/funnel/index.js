/*
 * pt-funnel: an example plugin. It draws with plain HTML and CSS and only
 * uses what the platform gives every component: its attributes, its data,
 * the shared helpers (toNumber, kind, format), interface text and the theme colors.
 */
(function () {
  'use strict';

  var platform = window.platform;
  if (!platform) return;

  var STYLE = [
    '.pt-funnel { display: flex; flex-direction: column; gap: 6px; }',
    '.pt-funnel-row { display: grid; grid-template-columns: minmax(90px, 160px) minmax(0, 1fr) auto; gap: 12px; align-items: center; }',
    '.pt-funnel-stage { font-size: 13px; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.pt-funnel-track { position: relative; height: 26px; display: flex; justify-content: center; }',
    '.pt-funnel-bar { height: 100%; border-radius: 2px; min-width: 2px; }',
    '.pt-funnel-value { font-variant-numeric: tabular-nums; font-weight: 600; text-align: right; min-width: 64px; }',
    '.pt-funnel-rate { grid-column: 2 / 4; font-size: 12px; color: var(--muted); text-align: center; margin: -2px 0 2px; }',
    '@media (max-width: 520px) { .pt-funnel-row { grid-template-columns: minmax(0, 1fr) auto; } .pt-funnel-track { grid-column: 1 / 3; order: 3; } .pt-funnel-rate { grid-column: 1 / 3; } }',
  ].join('\n');

  /*
   * The plugin's own text, by language. ctx.t looks a key up in the platform's
   * text first and falls back to what the plugin passes.
   */
  var TEXT = {
    en: { 'funnel.rates': '↓ {previous} of previous · {first} of first' },
    es: { 'funnel.rates': '↓ {previous} de la anterior · {first} de la primera' },
  };

  function text(ctx, key, vars) {
    var table = TEXT[String(ctx.locale).split('-')[0]] || TEXT.en;
    return ctx.t(key, vars, table[key] || TEXT.en[key]);
  }

  function ensureStyle() {
    if (document.getElementById('pt-funnel-style')) return;
    var style = document.createElement('style');
    style.id = 'pt-funnel-style';
    style.textContent = STYLE;
    document.head.appendChild(style);
  }

  platform.defineComponent('pt-funnel', {
    render: function (ctx) {
      ensureStyle();
      var table = ctx.data();
      var stage = ctx.attr('stage');
      var valueCol = ctx.attr('value');
      var format = ctx.attr('format') || 'num';
      var rates = ctx.bool('rates', true);
      // Stages that are dates read as dates, not as 2026-11-01.
      var stageKind = ctx.kind(stage);
      var stageFormat = stageKind === 'date' || stageKind === 'datetime' ? stageKind : undefined;

      var title = ctx.attr('title');
      if (title) {
        var h = document.createElement('div');
        h.className = 'pt-component-title';
        h.textContent = title;
        ctx.el.appendChild(h);
      }
      if (!table.rows.length) {
        var e = document.createElement('div');
        e.className = 'pt-empty';
        e.textContent = ctx.t('data.empty');
        ctx.el.appendChild(e);
        return;
      }

      var values = table.rows.map(function (r) { return ctx.toNumber(r[valueCol]) || 0; });
      var max = Math.max.apply(null, values.concat([1]));
      var first = values[0] || 0;
      var list = document.createElement('div');
      list.className = 'pt-funnel';
      list.setAttribute('role', 'list');

      table.rows.forEach(function (r, i) {
        var value = values[i];
        if (rates && i > 0) {
          var rate = document.createElement('div');
          rate.className = 'pt-funnel-rate';
          var prev = values[i - 1];
          rate.textContent = text(ctx, 'funnel.rates', {
            previous: prev ? ctx.format(value / prev, 'ratio') : '–',
            first: first ? ctx.format(value / first, 'ratio') : '–',
          });
          list.appendChild(rate);
        }
        var row = document.createElement('div');
        row.className = 'pt-funnel-row';
        row.setAttribute('role', 'listitem');
        var name = document.createElement('div');
        name.className = 'pt-funnel-stage';
        var stageValue = r[stage];
        name.textContent = stageFormat
          ? ctx.format(stageValue, stageFormat)
          : stageValue === null || stageValue === undefined || stageValue === '' ? '–' : String(stageValue);
        name.title = name.textContent;
        var track = document.createElement('div');
        track.className = 'pt-funnel-track';
        var bar = document.createElement('div');
        bar.className = 'pt-funnel-bar';
        bar.style.width = Math.max(0.5, (value / max) * 100) + '%';
        bar.style.background = ctx.theme.series[0];
        track.appendChild(bar);
        var label = document.createElement('div');
        label.className = 'pt-funnel-value';
        label.textContent = ctx.format(value, format, r);
        row.appendChild(name);
        row.appendChild(track);
        row.appendChild(label);
        list.appendChild(row);
      });
      ctx.el.appendChild(list);
      // The data source was cut off: later stages are missing.
      if (table.truncated) {
        var cut = document.createElement('div');
        cut.className = 'pt-truncated';
        cut.setAttribute('role', 'note');
        cut.textContent = ctx.t('data.truncated', { n: ctx.format(table.rows.length, 'int') });
        ctx.el.appendChild(cut);
      }
    },
  });
})();
