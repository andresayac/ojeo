/*
 * Core components: pt-kpi, pt-bar-chart, pt-line-chart, pt-table, pt-tree,
 * pt-combo-chart, pt-sparkline, pt-progress, pt-pivot, pt-treemap, pt-sankey,
 * pt-scatter, pt-histogram, pt-heatmap, pt-calendar, pt-timeline and pt-profile.
 * Runs inside the sandboxed dashboard frame and uses the same plugin
 * contract as any other plugin: window.platform.defineComponent(tag, { render(ctx) }).
 */
(function () {
  'use strict';

  var platform = window.platform;
  if (!platform) return;

  var lastId = 0;

  /** The component's title, with an id a table can be labelled by. */
  function addTitle(ctx) {
    var text = ctx.attr('title');
    if (!text) return null;
    var h = document.createElement('div');
    h.className = 'pt-component-title';
    h.id = 'pt-title-' + ++lastId;
    h.textContent = text;
    ctx.el.appendChild(h);
    return h;
  }

  function reducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  /** A money format may read each row's currency; older frames only know plain formats. */
  function fixFormat(ctx, format, rows) {
    return ctx.resolveFormat ? ctx.resolveFormat(format, rows) : format;
  }

  function currenciesOf(ctx, format, rows) {
    return ctx.currencies ? ctx.currencies(format, rows) : [];
  }

  /** Amounts in several currencies are never drawn on one scale. */
  function mixedCurrencies(ctx) {
    var box = document.createElement('div');
    box.className = 'pt-error';
    box.textContent = ctx.t('money.mixedChart');
    ctx.el.appendChild(box);
  }

  function empty(ctx, message) {
    var p = document.createElement('div');
    p.className = 'pt-empty';
    p.textContent = message || ctx.t('data.empty');
    ctx.el.appendChild(p);
  }

  /**
   * The data source was cut off. Shown rows say how many they are; figures that
   * combine rows (sums, averages, counts) say they are computed from part of the data.
   * The style sheet puts a warning sign before it, so it is never colour alone.
   */
  function truncatedNote(ctx, table, combines, tag) {
    if (!table || !table.truncated) return null;
    var p = document.createElement(tag || 'div');
    p.className = 'pt-truncated';
    p.setAttribute('role', 'note');
    p.textContent = ctx.t(combines ? 'data.truncatedTotal' : 'data.truncated', { n: ctx.format(table.rows.length, 'int') });
    if (!tag) ctx.el.appendChild(p);
    return p;
  }

  /**
   * Text attributes (formats, choices, ratios, compare…) are only checked for
   * length before saving: a wrong column or format there is said clearly here,
   * and the frame shows it in the component's error box, instead of a blank.
   */
  function fail(ctx, key, vars) {
    throw new Error(ctx.t(key, vars));
  }

  function columnSet(table) {
    var set = new Set();
    table.columns.forEach(function (c) { set.add(c.name); });
    return set;
  }

  function checkColumn(ctx, known, attribute, column) {
    if (!known.has(column)) fail(ctx, 'attr.column', { attribute: attribute, column: column });
  }

  /** A format the platform knows, whose currency column (money:currency) is in the data. */
  function checkFormat(ctx, known, attribute, format) {
    if (!ctx.isFormat(format)) fail(ctx, 'attr.format', { attribute: attribute, format: format });
    var m = /^money0?\s*:\s*([^:]+)$/.exec(format);
    if (m && !/^[A-Z]+$/.test(m[1].trim())) checkColumn(ctx, known, attribute, m[1].trim().split('.').pop());
  }

  /** "a:b, c:d" -> [["a","b"],["c","d"]]; a lone "a" pairs with itself. */
  function pairs(list) {
    return list.map(function (item) {
      var i = item.indexOf(':');
      return i > 0 ? [item.slice(0, i).trim(), item.slice(i + 1).trim()] : [item.trim(), item.trim()];
    });
  }

  /** Makes an element open a detail list on click or with the keyboard. */
  function drillable(ctx, el, open) {
    el.classList.add('pt-drill');
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.title = ctx.t('drill.hint');
    el.addEventListener('click', function (e) {
      e.stopPropagation();
      open();
    });
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  }

  /**
   * Change against the previous period. The arrow follows the change; the
   * colour says whether it is better (better="up" or "down"), and so does a
   * sign after it (✓ better, ⚠ worse), for whoever cannot tell the colours
   * apart; changes under 5 %, or with better="none", stay grey. Screen readers
   * hear it in words: "Up 12.0 % vs previous period, worse".
   */
  function delta(ctx, current, previous, better, format, rows, versus) {
    var cur = ctx.toNumber(current);
    var prev = ctx.toNumber(previous);
    if (cur === null || prev === null || prev === 0) return null;
    // What the change is against: the previous period, or (a trend) its first point.
    var against = versus || ctx.t('kpi.previous');
    var change = (cur - prev) / Math.abs(prev);
    var tone = 'flat';
    if ((better === 'up' || better === 'down') && Math.abs(change) >= 0.05) tone = (change > 0) === (better === 'up') ? 'good' : 'bad';
    var pct = ctx.format(Math.abs(change), 'ratio');
    var span = document.createElement('span');
    span.className = 'pt-delta ' + tone;
    span.textContent = (change > 0 ? '▲ ' : change < 0 ? '▼ ' : '') + pct + (tone === 'good' ? ' ✓' : tone === 'bad' ? ' ⚠︎' : '');
    var said = change > 0 ? ctx.t('delta.up', { value: pct }) : change < 0 ? ctx.t('delta.down', { value: pct }) : ctx.t('delta.same');
    said += ' ' + against;
    if (tone !== 'flat') said += ', ' + ctx.t(tone === 'good' ? 'delta.better' : 'delta.worse');
    span.setAttribute('role', 'img');
    span.setAttribute('aria-label', said);
    span.title = against + ': ' + ctx.format(prev, format, rows);
    return span;
  }

  /** A date or date-time as written (2026-11-05, 2026-11-05 14:30:00), read as UTC so it is shown as written. */
  function parseDate(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(value));
    if (!m) return null;
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  var YEAR_MS = 365 * 86400000;

  /**
   * Labels for a date axis, chosen from its values: day and month; the time when
   * date-times are not all at midnight; a short year when the values cover a
   * year or more; month and year when every value is the first of a month.
   * Null when the column does not hold dates.
   */
  function dateLabels(ctx, column, values) {
    var kind = ctx.kind(column);
    if (kind !== 'date' && kind !== 'datetime') return null;
    var min = Infinity;
    var max = -Infinity;
    var distinct = new Set();
    var withTime = false;
    var firsts = true;
    values.forEach(function (v) {
      var d = parseDate(v);
      if (!d) return;
      var t = d.getTime();
      if (t < min) min = t;
      if (t > max) max = t;
      distinct.add(t);
      if (d.getUTCHours() || d.getUTCMinutes()) withTime = true;
      if (d.getUTCDate() !== 1) firsts = false;
    });
    if (!distinct.size) return null;
    withTime = withTime && kind === 'datetime';
    var monthly = !withTime && firsts && distinct.size > 1;
    var options = monthly ? { month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' };
    if (!monthly && max - min >= YEAR_MS) options.year = '2-digit';
    if (withTime) {
      options.hour = '2-digit';
      options.minute = '2-digit';
    }
    options.timeZone = 'UTC';
    var f = new Intl.DateTimeFormat(ctx.locale, options);
    return function (value) {
      var d = parseDate(value);
      return d ? f.format(d) : String(value);
    };
  }

  /** Axis labels: compact for plain numbers, the chosen format for money and percentages. */
  function axisFormat(ctx, format) {
    var keep = /^(pct|ratio|money0?|eur|usd)(:|$)/.test(format || '');
    // Axis labels of money in whole units.
    var axis = keep ? (format || '').replace(/^money(?=:|$)/, 'money0').replace(/^eur$/, 'eur0') : 'compact';
    return function (v) { return ctx.format(v, axis); };
  }

  function baseOption(ctx) {
    var c = ctx.theme.color;
    return {
      animation: !reducedMotion(),
      animationDuration: 300,
      color: ctx.theme.series,
      textStyle: { fontFamily: ctx.theme.font, color: c.muted, fontSize: 12 },
      grid: { left: 4, right: 16, top: 16, bottom: 4, containLabel: true },
      tooltip: {
        backgroundColor: c.surface,
        borderColor: c.line,
        borderWidth: 1,
        padding: [8, 10],
        textStyle: { color: c.ink, fontFamily: ctx.theme.font, fontSize: 12 },
        extraCssText: 'border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.14);',
      },
    };
  }

  function legend(ctx) {
    return {
      type: 'scroll',
      top: 0,
      left: 0,
      icon: 'roundRect',
      itemWidth: 10,
      itemHeight: 10,
      itemGap: 14,
      textStyle: { color: ctx.theme.color.ink, fontSize: 12 },
    };
  }

  /** Tells the frame which data point is under the pointer, so a person can select a bar or a day. */
  function pointsOnHover(ctx, chart, axis, pointAt) {
    if (!ctx.hover) return;
    chart.off('updateAxisPointer');
    chart.off('globalout');
    chart.on('updateAxisPointer', function (e) {
      var info = (e.axesInfo || []).filter(function (a) { return a.axisDim === axis; })[0];
      ctx.hover(info && typeof info.value === 'number' ? pointAt(info.value) : null);
    });
    chart.on('globalout', function () { ctx.hover(null); });
  }

  /**
   * A text from the data, as ECharts gets it. ECharts measures texts with a cache
   * kept in a plain object keyed by the text: "__proto__" writes into every object
   * of the frame, and "constructor" or "toString" corrupt the cache, so that
   * every chart after it fails. Such a text gets an invisible word joiner: it
   * reads the same and is just another key.
   */
  function chartText(text) {
    var s = String(text);
    return Object.prototype.hasOwnProperty.call(Object.prototype, s) ? s + '⁠' : s;
  }

  function startChart(ctx, height) {
    var echarts = ctx.libs.echarts;
    if (!echarts) {
      ctx.showError(ctx.t('chart.unavailable'));
      return null;
    }
    var host = document.createElement('div');
    host.className = 'pt-chart';
    host.style.height = ctx.number('height', height || 280) + 'px';
    // A drawing says nothing to a screen reader: the chart is one image with a description (see describe).
    host.setAttribute('role', 'img');
    ctx.el.appendChild(host);
    var chart = echarts.init(host, null, { renderer: 'svg' });
    ctx.onResize(function () { chart.resize(); });
    return chart;
  }

  /**
   * The chart in words, for screen readers: what it is, its title, its extent and,
   * for each series (up to 8), its first, last, lowest and highest values.
   */
  function describe(ctx, chart, kind, labels, lines, format) {
    var title = ctx.attr('title');
    var parts = [ctx.t(kind) + (title ? ': ' + title : '')];
    if (labels.length === 1) {
      parts.push(ctx.t(kind === 'chart.line' ? 'chart.onePoint' : 'chart.oneCategory', { at: labels[0] }));
    } else if (labels.length) {
      parts.push(ctx.t(kind === 'chart.line' ? 'chart.points' : 'chart.categories', {
        n: ctx.format(labels.length, 'int'),
        from: labels[0],
        to: labels[labels.length - 1],
      }));
    }
    lines.slice(0, MAX_LINES).forEach(function (line) {
      var first = -1;
      var last = -1;
      var min = -1;
      var max = -1;
      line.data.forEach(function (v, i) {
        if (v === null || v === undefined) return;
        if (first < 0) first = i;
        last = i;
        if (min < 0 || v < line.data[min]) min = i;
        if (max < 0 || v > line.data[max]) max = i;
      });
      if (first < 0) return;
      // A series may be measured its own way (the lines of a combined chart, on their axis).
      var fmt = line.format || format;
      var at = function (i) { return ctx.format(line.data[i], fmt); };
      parts.push(ctx.t('chart.series', { name: line.name, first: at(first), last: at(last), min: at(min), minAt: labels[min], max: at(max), maxAt: labels[max] }));
    });
    chart.getDom().setAttribute('aria-label', parts.join('. ') + '.');
  }

  // ---- pt-kpi -------------------------------------------------------------

  platform.defineComponent('pt-kpi', {
    render: function (ctx) {
      var table = ctx.data();
      var column = ctx.attr('value');
      var agg = ctx.attr('aggregate') || 'first';
      var value = table ? ctx.aggregate(table.rows.map(function (r) { return r[column]; }), agg) : null;
      // The rows the figure covers: their currency, when the format reads it from a column.
      var covered = !table ? [] : agg === 'first' ? table.rows.slice(0, 1) : agg === 'last' ? table.rows.slice(-1) : table.rows;
      var card = document.createElement('div');
      card.className = 'kpi';
      var label = document.createElement('span');
      label.className = 'kpi-label';
      label.textContent = ctx.attr('label') || '';
      var number = document.createElement('span');
      var tone = ctx.attr('tone');
      number.className = 'kpi-value' + (tone === 'good' || tone === 'bad' || tone === 'warn' ? ' ' + tone : '');
      number.textContent = ctx.format(value, ctx.attr('format'), covered);
      card.appendChild(label);
      card.appendChild(number);
      var drill = ctx.attr('drill');
      if (drill) {
        var set = Object.create(null);
        pairs(ctx.list('drill-set')).forEach(function (p) { set[p[0]] = p[1]; });
        drillable(ctx, number, function () { ctx.drill(drill, set, ctx.attr('label') || ''); });
      }
      var compareCol = ctx.attr('compare');
      var compareFormat = ctx.attr('compare-format') || ctx.attr('format');
      // A change between amounts that add up several currencies means nothing: none is shown.
      var mixed = currenciesOf(ctx, ctx.attr('format'), covered).length > 1 || currenciesOf(ctx, compareFormat, covered).length > 1;
      if (compareCol && table && !mixed) {
        var previous = ctx.aggregate(table.rows.map(function (r) { return r[compareCol]; }), agg);
        var cmpCol = ctx.attr('compare-value');
        var current = cmpCol ? ctx.aggregate(table.rows.map(function (r) { return r[cmpCol]; }), agg) : value;
        var d = delta(ctx, current, previous, ctx.attr('better') || 'none', compareFormat, covered);
        if (d) {
          var line = document.createElement('span');
          line.className = 'kpi-compare';
          line.appendChild(d);
          var vs = document.createElement('span');
          vs.textContent = ' ' + ctx.t('kpi.previous');
          // The change already says it in words.
          vs.setAttribute('aria-hidden', 'true');
          line.appendChild(vs);
          card.appendChild(line);
        }
      }
      var noteText = ctx.attr('note');
      if (noteText) {
        var note = document.createElement('span');
        note.className = 'kpi-note';
        note.textContent = noteText;
        card.appendChild(note);
      }
      // A sum (or average, count…) over a cut-off data source is not the whole figure.
      if (agg !== 'first') {
        var cut = truncatedNote(ctx, table, true, 'span');
        if (cut) card.appendChild(cut);
      }
      ctx.el.appendChild(card);
    },
  });

  // ---- pt-bar-chart --------------------------------------------------------

  /** Categories a bar chart draws when the page sets no limit. */
  var BAR_LIMIT = 50;

  platform.defineComponent('pt-bar-chart', {
    render: function (ctx) {
      var table = ctx.data();
      var x = ctx.attr('x');
      var ys = ctx.list('y');
      var labels = ctx.list('labels');
      var format = ctx.attr('format');
      var horizontal = ctx.attr('orientation') === 'horizontal';
      // percent: each category's bars as shares of the category, stacked to 100 %.
      var percent = ctx.bool('percent', false) && ys.length > 1;
      var stacked = ctx.bool('stacked', false) || percent;
      addTitle(ctx);
      var rows = table.rows.slice();
      var sort = ctx.attr('sort');
      if (sort === 'asc' || sort === 'desc') {
        rows.sort(function (a, b) {
          var d = (ctx.toNumber(a[ys[0]]) || 0) - (ctx.toNumber(b[ys[0]]) || 0);
          return sort === 'asc' ? d : -d;
        });
      }
      // Without a limit, a chart of thousands of categories would draw none legibly (and slowly).
      var limit = ctx.number('limit', 0);
      var allCategories = rows.length;
      var limited = limit <= 0 && rows.length > BAR_LIMIT;
      if (limit > 0) rows = rows.slice(0, limit);
      else if (limited) rows = rows.slice(0, BAR_LIMIT);
      if (!rows.length) return empty(ctx);
      format = fixFormat(ctx, format, rows);
      if (format === null) return mixedCurrencies(ctx);
      var chart = startChart(ctx);
      if (!chart) return;
      var c = ctx.theme.color;
      var dateLabel = dateLabels(ctx, x, rows.map(function (r) { return r[x]; }));
      var categories = rows.map(function (r) {
        var v = r[x];
        if (v === null || v === undefined || v === '') return '–';
        return dateLabel ? dateLabel(v) : String(v);
      });
      var showLabels = horizontal && ys.length === 1 && categories.length <= 15;
      var radius = horizontal ? [0, 2, 2, 0] : [2, 2, 0, 0];
      var totals = percent
        ? rows.map(function (r) { return ys.reduce(function (acc, col) { return acc + Math.abs(ctx.toNumber(r[col]) || 0); }, 0); })
        : null;
      var series = ys.map(function (col, i) {
        var last = i === ys.length - 1;
        return {
          name: chartText(labels[i] || col),
          type: 'bar',
          stack: stacked ? 'total' : undefined,
          barMaxWidth: horizontal ? 22 : 28,
          barGap: '12%',
          barCategoryGap: '38%',
          data: rows.map(function (r, ri) {
            var v = ctx.toNumber(r[col]);
            return totals ? (totals[ri] ? (v || 0) / totals[ri] : null) : v;
          }),
          itemStyle: {
            borderRadius: stacked && !last ? 0 : radius,
            borderColor: stacked ? c.surface : undefined,
            borderWidth: stacked ? 1 : 0,
          },
          label: showLabels
            ? { show: true, position: 'right', color: c.ink, fontSize: 11, formatter: function (p) { return ctx.format(p.value, format); } }
            : { show: false },
          emphasis: { focus: 'series' },
        };
      });
      var option = baseOption(ctx);
      if (series.length === 1) option.color = [ctx.theme.single || ctx.theme.series[0]];
      var valueAxis = {
        type: 'value',
        max: percent ? 1 : undefined,
        axisLabel: { formatter: percent ? function (v) { return ctx.format(v, 'ratio'); } : axisFormat(ctx, format), color: c.muted, hideOverlap: true },
        splitLine: { lineStyle: { color: c.line } },
      };
      var categoryAxis = {
        type: 'category',
        data: categories.map(chartText),
        inverse: horizontal,
        axisLine: { lineStyle: { color: c.line } },
        axisTick: { show: false },
        axisLabel: { color: c.muted, hideOverlap: true, width: horizontal ? 140 : undefined, overflow: horizontal ? 'truncate' : undefined },
      };
      option.xAxis = horizontal ? valueAxis : categoryAxis;
      option.yAxis = horizontal ? categoryAxis : valueAxis;
      option.series = series;
      option.tooltip.trigger = 'axis';
      option.tooltip.axisPointer = { type: 'shadow', shadowStyle: { color: c.line, opacity: 0.35 } };
      option.tooltip.valueFormatter = function (v) { return ctx.format(v, format); };
      if (percent) {
        // Each share with the amount it stands for.
        option.tooltip.valueFormatter = undefined;
        option.tooltip.formatter = function (ps) {
          var i = ps[0].dataIndex;
          return esc(categories[i]) + ps.map(function (p) {
            var raw = rows[i][ys[p.seriesIndex]];
            return '<br>' + p.marker + esc(p.seriesName) + ': ' + esc(ctx.format(p.value, 'ratio')) + ' · ' + esc(ctx.format(raw, format, rows[i]));
          }).join('');
        };
      }
      if (series.length > 1) {
        option.legend = legend(ctx);
        option.grid.top = 36;
      }
      if (showLabels) option.grid.right = 56;
      chart.setOption(option);
      describe(ctx, chart, 'chart.bar', categories, ys.map(function (col, i) { return { name: labels[i] || col, data: series[i].data }; }), percent ? 'ratio' : format);
      pointsOnHover(ctx, chart, horizontal ? 'y' : 'x', function (i) {
        return rows[i] ? { label: categories[i], column: ys.join(','), row: rows[i] } : null;
      });
      if (limited) {
        var more = document.createElement('div');
        more.className = 'pt-chart-note';
        more.textContent = ctx.t('chart.limited', { n: ctx.format(rows.length, 'int'), total: ctx.format(allCategories, 'int') });
        ctx.el.appendChild(more);
      }
      truncatedNote(ctx, table);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-line-chart -------------------------------------------------------

  var MAX_LINES = 8;
  /** The measure each chart shows, so drawing it again (to print it light) keeps the person's choice. */
  var chosenMeasure = new WeakMap();

  platform.defineComponent('pt-line-chart', {
    render: function (ctx) {
      var table = ctx.data();
      var x = ctx.attr('x');
      var ys = ctx.list('y');
      var split = ctx.attr('series');
      var labels = ctx.list('labels');
      var format = ctx.attr('format');
      // choices="spend:Spend:eur, clicks:Clicks:int": a switch picks which column is drawn.
      var known = columnSet(table);
      var choices = ctx.list('choices').map(function (item) {
        var parts = item.split(':');
        var choice = { column: parts[0].trim(), label: (parts[1] || parts[0]).trim(), format: parts.slice(2).join(':').trim() || format };
        checkColumn(ctx, known, 'choices', choice.column);
        if (choice.format) checkFormat(ctx, known, 'choices', choice.format);
        return choice;
      });
      addTitle(ctx);
      if (!table.rows.length) return empty(ctx);
      var current = null;
      if (choices.length) {
        var wanted = chosenMeasure.get(ctx.el) || ys[0];
        current = choices.filter(function (c) { return c.column === wanted; })[0] || choices[0];
        var bar = document.createElement('div');
        bar.className = 'pt-switch';
        bar.setAttribute('role', 'group');
        choices.forEach(function (choice) {
          var b = document.createElement('button');
          b.type = 'button';
          b.textContent = choice.label;
          b.setAttribute('aria-pressed', String(choice === current));
          b.addEventListener('click', function () {
            if (choice === current) return;
            current = choice;
            chosenMeasure.set(ctx.el, choice.column);
            Array.prototype.forEach.call(bar.children, function (child) { child.setAttribute('aria-pressed', String(child === b)); });
            draw();
          });
          bar.appendChild(b);
        });
        ctx.el.appendChild(bar);
      }
      var chart = startChart(ctx);
      if (!chart) return;
      function draw() {
        if (current) {
          ys = [current.column];
          format = current.format;
          labels = [current.label];
        }
        drawLines();
      }
      var mixedNote = null;
      function drawLines() {
      var c = ctx.theme.color;
      // A measure in several currencies is not drawn on one scale.
      var fixed = fixFormat(ctx, format, table.rows);
      if (mixedNote) mixedNote.remove();
      mixedNote = null;
      if (fixed === null) {
        chart.clear();
        mixedNote = document.createElement('div');
        mixedNote.className = 'pt-error';
        mixedNote.textContent = ctx.t('money.mixedChart');
        ctx.el.appendChild(mixedNote);
        describe(ctx, chart, 'chart.line', [], [], format);
        return;
      }
      format = fixed;
      // Keyed by data values: Maps, so a category called "constructor" or "__proto__" is just a category.
      var categories = [];
      var index = new Map();
      table.rows.forEach(function (r) {
        var key = String(r[x]);
        if (!index.has(key)) {
          index.set(key, categories.length);
          categories.push(key);
        }
      });
      var lines = [];
      if (split) {
        var y = ys[0];
        var totals = new Map();
        var values = new Map();
        table.rows.forEach(function (r) {
          var name = r[split] === null || r[split] === undefined || r[split] === '' ? '–' : String(r[split]);
          var line = values.get(name);
          if (!line) {
            line = categories.map(function () { return null; });
            values.set(name, line);
            totals.set(name, 0);
          }
          var v = ctx.toNumber(r[y]);
          var i = index.get(String(r[x]));
          line[i] = (line[i] || 0) + (v || 0);
          totals.set(name, totals.get(name) + (v || 0));
        });
        var names = Array.from(values.keys()).sort(function (a, b) { return totals.get(b) - totals.get(a); });
        var keep = names.length > MAX_LINES ? names.slice(0, MAX_LINES - 1) : names;
        keep.forEach(function (name) { lines.push({ name: name, data: values.get(name) }); });
        if (names.length > keep.length) {
          var other = categories.map(function () { return 0; });
          names.slice(keep.length).forEach(function (name) {
            values.get(name).forEach(function (v, i) { other[i] += v || 0; });
          });
          lines.push({ name: ctx.t('chart.other'), data: other });
        }
      } else {
        ys.forEach(function (col, n) {
          var data = categories.map(function () { return null; });
          table.rows.forEach(function (r) { data[index.get(String(r[x]))] = ctx.toNumber(r[col]); });
          lines.push({ name: labels[n] || col, data: data });
        });
      }
      var direct = lines.length >= 2 && lines.length <= 4;
      var area = ctx.bool('area', false) && lines.length === 1;
      var dateLabel = dateLabels(ctx, x, categories);
      var labelAt = function (i) { return dateLabel ? dateLabel(categories[i]) : categories[i]; };
      var option = baseOption(ctx);
      if (lines.length === 1) option.color = [ctx.theme.single || ctx.theme.series[0]];
      option.xAxis = {
        type: 'category',
        data: categories.map(chartText),
        boundaryGap: false,
        axisLine: { lineStyle: { color: c.line } },
        axisTick: { show: false },
        axisLabel: { color: c.muted, hideOverlap: true, formatter: dateLabel || undefined },
      };
      if (dateLabel) option.xAxis.axisPointer = { label: { formatter: function (p) { return dateLabel(p.value); } } };
      option.yAxis = {
        type: 'value',
        axisLabel: { formatter: axisFormat(ctx, format), color: c.muted, hideOverlap: true },
        splitLine: { lineStyle: { color: c.line } },
      };
      option.series = lines.map(function (line) {
        // A line needs two points: a lone point is drawn as a dot, or nothing would show.
        var points = line.data.filter(function (v) { return v !== null && v !== undefined; }).length;
        return {
          name: chartText(line.name),
          type: 'line',
          data: line.data,
          showSymbol: points < 2,
          symbolSize: 8,
          lineStyle: { width: 2 },
          emphasis: { focus: 'series' },
          areaStyle: area ? { opacity: 0.12 } : undefined,
          endLabel: direct ? { show: true, formatter: '{a}', color: c.ink, fontSize: 11 } : undefined,
          labelLayout: direct ? { moveOverlap: 'shiftY' } : undefined,
        };
      });
      option.tooltip.trigger = 'axis';
      option.tooltip.axisPointer = { type: 'line', lineStyle: { color: c.muted, type: 'dashed' } };
      option.tooltip.valueFormatter = function (v) { return ctx.format(v, format); };
      if (lines.length > 1) {
        option.legend = legend(ctx);
        option.grid.top = 36;
      }
      if (direct) option.grid.right = 96;
      chart.setOption(option, true);
      describe(ctx, chart, 'chart.line', categories.map(function (_, i) { return labelAt(i); }), lines, format);
      var byCategory = new Map();
      if (!split) table.rows.forEach(function (r) { if (!byCategory.has(String(r[x]))) byCategory.set(String(r[x]), r); });
      pointsOnHover(ctx, chart, 'x', function (i) {
        var key = categories[i];
        if (key === undefined) return null;
        return { label: labelAt(i), column: ys.join(','), row: byCategory.get(key) };
      });
      }
      draw();
      truncatedNote(ctx, table);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-table ------------------------------------------------------------

  /** Rows added by each "Show more". */
  var TABLE_PAGE = 200;
  /** Rows a table shows at most; the CSV download has the rest. */
  var TABLE_CAP = 1000;
  /** Milliseconds the search waits for typing to pause. */
  var SEARCH_DELAY = 150;

  platform.defineComponent('pt-table', {
    render: function (ctx) {
      var table = ctx.data();
      var columns = ctx.list('columns');
      if (!columns.length) columns = table.columns.map(function (col) { return col.name; });
      var headers = ctx.list('headers');
      var known = columnSet(table);
      /** "col:rest" pairs of a text attribute, each checked: the column must be in the data. */
      function columnPairs(attribute, example) {
        return ctx.list(attribute).map(function (pair) {
          var i = pair.indexOf(':');
          if (i <= 0) fail(ctx, 'attr.pair', { attribute: attribute, item: pair, example: example });
          return [pair.slice(0, i).trim(), pair.slice(i + 1).trim()];
        });
      }
      // Keyed by column names, which come from the data: no inherited keys.
      var formats = Object.create(null);
      columnPairs('formats', 'revenue:money').forEach(function (p) {
        checkFormat(ctx, known, 'formats', p[1]);
        formats[p[0]] = p[1];
      });
      var numeric = Object.create(null);
      columns.forEach(function (col) {
        var f = formats[col];
        numeric[col] = ctx.kind(col) === 'number' || Boolean(f && f !== 'text' && f !== 'date' && f !== 'datetime' && f !== 'month');
      });
      var maxRows = ctx.number('max-rows', 50);
      // Rows are added a page at a time, up to a cap; past it the CSV has them all.
      var cap = Math.max(TABLE_CAP, maxRows);
      var state = { sort: null, dir: 1, query: '', limit: maxRows };
      var details = Object.create(null);
      columnPairs('details', 'campaign:campaign_id').forEach(function (p) {
        checkColumn(ctx, known, 'details', p[0]);
        checkColumn(ctx, known, 'details', p[1]);
        details[p[0]] = p[1];
      });
      var chips = Object.create(null);
      ctx.list('chips').forEach(function (col) { chips[col] = true; });
      // bars: a bar in each cell, as long as its value against the largest shown.
      var bars = Object.create(null);
      ctx.list('bars').forEach(function (col) { bars[col] = true; });
      // lights="margin:up:0.3:0.15": a status by thresholds, with a word and a shape, not only a colour.
      var lights = Object.create(null);
      ctx.list('lights').forEach(function (item) {
        var parts = item.split(':').map(function (s) { return s.trim(); });
        var good = Number(parts[2]);
        var warn = Number(parts[3]);
        if (parts.length !== 4 || (parts[1] !== 'up' && parts[1] !== 'down') || parts[2] === '' || parts[3] === '' || !Number.isFinite(good) || !Number.isFinite(warn)) {
          fail(ctx, 'attr.lights', { item: item });
        }
        checkColumn(ctx, known, 'lights', parts[0]);
        lights[parts[0]] = { up: parts[1] === 'up', good: good, warn: warn };
      });
      function lightOf(rule, value) {
        var v = ctx.toNumber(value);
        if (v === null) return null;
        if (rule.up) return v >= rule.good ? 'good' : v >= rule.warn ? 'warn' : 'bad';
        return v <= rule.good ? 'good' : v <= rule.warn ? 'warn' : 'bad';
      }
      var highlight = ctx.attr('highlight');
      // Detail lists: drill-cells says which columns open it and with which value.
      var drill = ctx.attr('drill');
      var drillRow = pairs(ctx.list('drill-row'));
      drillRow.forEach(function (p) { checkColumn(ctx, known, 'drill-row', p[1]); });
      var drillCells = Object.create(null);
      pairs(ctx.list('drill-cells')).forEach(function (p) {
        checkColumn(ctx, known, 'drill-cells', p[0]);
        drillCells[p[0]] = p[1];
      });
      var drillParam = ctx.attr('drill-param') || 'figure';
      // where: rows to show; total-row: rows shown at the bottom as totals, never sorted or searched.
      var where = ctx.attr('where');
      var totalRow = ctx.attr('total-row');
      var visible = where ? table.rows.filter(function (r) { return ctx.test(where, r); }) : table.rows;
      var totals = totalRow ? visible.filter(function (r) { return ctx.test(totalRow, r); }) : [];
      var bodyRows = totalRow ? visible.filter(function (r) { return !ctx.test(totalRow, r); }) : visible;
      // totals: columns added up in a total row over the rows shown (after search); ratios: derived from those sums.
      var sumCols = ctx.list('totals');
      // A ratio divides sums from totals (or ratios before it): anything else would stay blank.
      var summed = new Set(sumCols);
      var ratioDefs = ctx.list('ratios').map(function (item) {
        var m = /^([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*\/\s*([A-Za-z_]\w*)(?:\s*\*\s*([0-9]+(?:\.[0-9]+)?))?$/.exec(item);
        if (!m || !summed.has(m[2]) || !summed.has(m[3])) fail(ctx, 'attr.ratio', { item: item });
        summed.add(m[1]);
        return { name: m[1], num: m[2], den: m[3], factor: m[4] ? Number(m[4]) : 1 };
      });
      // A format for a column the data does not have formats nothing, and is left alone: pages often give
      // several tables one list of formats. A shown column the data lacks is refused when the page is saved.
      function totalOf(rows) {
        var t = Object.create(null);
        sumCols.forEach(function (c) {
          t[c] = rows.reduce(function (acc, r) { return acc + (ctx.toNumber(r[c]) || 0); }, 0);
        });
        // A column of money in several currencies has no total; one in a single currency keeps it.
        var mixed = Object.create(null);
        sumCols.forEach(function (c) {
          var spec = formats[c] && formats[c].split(':');
          var codes = currenciesOf(ctx, formats[c], rows);
          if (codes.length > 1) {
            mixed[c] = true;
            t[c] = ctx.t('money.mixed');
          } else if (spec && spec.length === 2 && !/^[A-Z]{3}$/.test(spec[1]) && codes[0]) {
            t[spec[1]] = codes[0];
          }
        });
        ratioDefs.forEach(function (d) {
          var den = ctx.toNumber(t[d.den]);
          t[d.name] = mixed[d.num] || mixed[d.den] ? null : den ? (ctx.toNumber(t[d.num]) || 0) / den * d.factor : null;
        });
        t[columns[0]] = (ctx.attr('totals-label') || ctx.t('table.total')).replace('{n}', ctx.format(rows.length, 'int'));
        return t;
      }
      // compare="spend:spend_prev:none, cpc:cpc_prev:down": change against the previous period.
      var compares = Object.create(null);
      ctx.list('compare').forEach(function (item) {
        var parts = item.split(':').map(function (s) { return s.trim(); });
        var better = parts[2] || 'none';
        if (parts.length < 2 || parts.length > 3 || ['up', 'down', 'none'].indexOf(better) < 0) fail(ctx, 'attr.compare', { item: item });
        checkColumn(ctx, known, 'compare', parts[0]);
        checkColumn(ctx, known, 'compare', parts[1]);
        compares[parts[0]] = { previous: parts[1], better: better };
      });

      var titleEl = addTitle(ctx);
      var wrap = document.createElement('div');
      wrap.className = ctx.bool('dense', false) ? 'pt-table pt-dense' : 'pt-table';
      ctx.el.appendChild(wrap);

      var searchTimer = 0;
      var withSearch = ctx.bool('search', false);
      var withDownload = ctx.bool('download', false);
      if (withSearch || withDownload) {
        var tools = document.createElement('div');
        tools.className = 'pt-table-tools';
        if (withSearch) {
          var input = document.createElement('input');
          input.type = 'search';
          input.placeholder = ctx.t('table.search');
          input.setAttribute('aria-label', ctx.t('table.searchLabel'));
          // Typing redraws once it pauses, not on every key.
          input.addEventListener('input', function () {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(function () {
              var query = input.value.trim().toLowerCase();
              if (query === state.query) return;
              state.query = query;
              state.limit = maxRows;
              draw();
            }, SEARCH_DELAY);
          });
          tools.appendChild(input);
        }
        if (withDownload) {
          var dl = document.createElement('button');
          dl.type = 'button';
          dl.className = 'pt-link';
          dl.textContent = ctx.t('table.download');
          dl.addEventListener('click', function () { ctx.download(ctx.attr('data')); });
          tools.appendChild(dl);
        }
        wrap.appendChild(tools);
      }
      var el = document.createElement('table');
      if (titleEl) el.setAttribute('aria-labelledby', titleEl.id);
      var thead = document.createElement('thead');
      var tbody = document.createElement('tbody');
      var tfoot = document.createElement('tfoot');
      el.appendChild(thead);
      el.appendChild(tbody);
      el.appendChild(tfoot);
      wrap.appendChild(el);
      // Under the table: how many rows are shown, and either more of them or the CSV.
      var paging = document.createElement('div');
      paging.className = 'pt-table-paging';
      var pagingText = document.createElement('span');
      var more = document.createElement('button');
      more.type = 'button';
      more.className = 'pt-table-more';
      var csv = document.createElement('button');
      csv.type = 'button';
      csv.className = 'pt-link';
      csv.textContent = ctx.t('table.download');
      csv.addEventListener('click', function () { ctx.download(ctx.attr('data')); });
      paging.appendChild(pagingText);
      paging.appendChild(more);
      paging.appendChild(csv);
      more.addEventListener('click', function () {
        state.limit = Math.min(state.limit + TABLE_PAGE, cap);
        draw();
        // At the cap the button goes away: the CSV takes the focus.
        if (more.hidden && csv.isConnected) csv.focus();
      });
      function showPaging(total, shown) {
        if (total <= shown) {
          paging.remove();
          return;
        }
        var int = function (n) { return ctx.format(n, 'int'); };
        var capped = shown >= cap;
        pagingText.textContent = ctx.t(capped ? 'table.capped' : 'table.shown', { shown: int(shown), total: int(total) });
        more.hidden = capped;
        more.textContent = ctx.t('table.showMore', { n: int(Math.min(TABLE_PAGE, total - shown, cap - shown)) });
        csv.hidden = !capped;
        if (!paging.isConnected) wrap.appendChild(paging);
      }

      // The header is built once: sorting updates it in place, so the button
      // the person pressed keeps the keyboard focus.
      var headerCells = [];
      var headerRow = document.createElement('tr');
      columns.forEach(function (col, i) {
        var th = document.createElement('th');
        if (numeric[col]) th.className = 'num';
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = headers[i] || col;
        var mark = document.createElement('span');
        mark.className = 'pt-sort';
        mark.setAttribute('aria-hidden', 'true');
        b.appendChild(mark);
        b.addEventListener('click', function () {
          if (state.sort === col) state.dir = -state.dir;
          else {
            state.sort = col;
            state.dir = numeric[col] ? -1 : 1;
          }
          header();
          draw();
        });
        th.appendChild(b);
        headerRow.appendChild(th);
        headerCells.push({ th: th, mark: mark, col: col });
      });
      thead.appendChild(headerRow);

      function header() {
        headerCells.forEach(function (cell) {
          var on = state.sort === cell.col;
          cell.th.setAttribute('aria-sort', on ? (state.dir > 0 ? 'ascending' : 'descending') : 'none');
          cell.mark.textContent = on ? (state.dir > 0 ? '▲' : '▼') : '';
        });
      }

      function draw() {
        var rows = bodyRows;
        if (state.query) {
          rows = rows.filter(function (r) {
            return columns.concat(Object.keys(details).map(function (k) { return details[k]; })).some(function (col) {
              return String(r[col] === null || r[col] === undefined ? '' : r[col]).toLowerCase().indexOf(state.query) >= 0;
            });
          });
        }
        if (state.sort) {
          var col = state.sort;
          rows = rows.slice().sort(function (a, b) {
            var x = a[col];
            var y = b[col];
            if (numeric[col]) return ((ctx.toNumber(x) || 0) - (ctx.toNumber(y) || 0)) * state.dir;
            return String(x === null || x === undefined ? '' : x).localeCompare(String(y === null || y === undefined ? '' : y), ctx.locale) * state.dir;
          });
        }
        var shown = rows.slice(0, state.limit);
        // The longest bar of each column is its largest value shown.
        var barMax = Object.create(null);
        Object.keys(bars).forEach(function (col) {
          barMax[col] = shown.reduce(function (acc, r) { return Math.max(acc, Math.abs(ctx.toNumber(r[col]) || 0)); }, 0);
        });
        tbody.textContent = '';
        tfoot.textContent = '';
        shown.forEach(function (r) { tbody.appendChild(rowOf(r)); });
        totals.forEach(function (r) {
          var tr = rowOf(r);
          tr.classList.add('pt-total');
          tfoot.appendChild(tr);
        });
        if (sumCols.length && rows.length) {
          var sum = rowOf(totalOf(rows), true);
          sum.classList.add('pt-total');
          tfoot.appendChild(sum);
        }
        function rowOf(r, computed) {
          var tr = document.createElement('tr');
          if (highlight && ctx.test(highlight, r)) tr.className = 'pt-highlight';
          columns.forEach(function (col, ci) {
            var td = document.createElement('td');
            if (numeric[col]) td.className = 'num';
            if (ctx.mark) ctx.mark(td, { column: col, label: headers[ci] || col, row: r });
            if (computed && !(col in r)) {
              tr.appendChild(td);
              return;
            }
            var text = ci === 0 && computed ? String(r[col]) : ctx.format(r[col], formats[col], r);
            if (chips[col] && r[col] !== null && r[col] !== undefined && r[col] !== '') {
              var chip = document.createElement('span');
              chip.className = 'chip';
              chip.textContent = text;
              td.appendChild(chip);
            } else if (drill && !computed && col in drillCells && ctx.toNumber(r[col])) {
              var link = document.createElement('span');
              link.textContent = text;
              var inputs = Object.create(null);
              drillRow.forEach(function (p) { inputs[p[0]] = r[p[1]]; });
              inputs[drillParam] = drillCells[col];
              var rowLabel = columns.filter(function (c) { return !numeric[c]; }).map(function (c) { return r[c]; }).filter(Boolean).join(' · ');
              drillable(ctx, link, function () { ctx.drill(drill, inputs, (headers[ci] || col) + (rowLabel ? ' · ' + rowLabel : '')); });
              td.appendChild(link);
            } else {
              td.textContent = text;
            }
            var cmp = compares[col];
            if (cmp) {
              var d = delta(ctx, r[col], r[cmp.previous], cmp.better, formats[col], r);
              if (d) {
                td.appendChild(document.createElement('br'));
                td.appendChild(d);
              }
            }
            var sub = details[col];
            if (sub && r[sub] !== null && r[sub] !== undefined && r[sub] !== '') {
              var small = document.createElement('span');
              small.className = 'pt-cell-sub';
              small.textContent = String(r[sub]);
              td.appendChild(small);
            }
            var rule = lights[col];
            var status = rule && !computed ? lightOf(rule, r[col]) : null;
            if (status) {
              var light = document.createElement('span');
              light.className = 'pt-light ' + status;
              light.setAttribute('role', 'img');
              light.setAttribute('aria-label', ctx.t('light.' + status));
              light.title = ctx.t('light.' + status);
              light.textContent = status === 'good' ? '●' : status === 'warn' ? '▲' : '■';
              td.insertBefore(light, td.firstChild);
            }
            var n = bars[col] && !computed ? ctx.toNumber(r[col]) : null;
            if (n !== null && barMax[col]) {
              // The value and its bar side by side; the bar says nothing to a screen reader the number does not.
              var cell = document.createElement('div');
              cell.className = 'pt-bar-cell';
              var track = document.createElement('span');
              track.className = 'pt-cell-bar' + (n < 0 ? ' neg' : '');
              track.setAttribute('aria-hidden', 'true');
              var fill = document.createElement('span');
              fill.style.width = Math.round((Math.abs(n) / barMax[col]) * 100) + '%';
              track.appendChild(fill);
              var value = document.createElement('span');
              value.className = 'pt-bar-value';
              while (td.firstChild) value.appendChild(td.firstChild);
              cell.appendChild(track);
              cell.appendChild(value);
              td.appendChild(cell);
            }
            tr.appendChild(td);
          });
          return tr;
        }
        if (!shown.length) {
          var tr = document.createElement('tr');
          var td = document.createElement('td');
          td.colSpan = columns.length;
          td.className = 'pt-empty';
          td.textContent = state.query ? ctx.t('table.noMatch') : ctx.t('data.empty');
          tr.appendChild(td);
          tbody.appendChild(tr);
        }
        showPaging(rows.length, shown.length);
      }

      header();
      draw();
      truncatedNote(ctx, table);
      return function () { clearTimeout(searchTimer); };
    },
  });

  // ---- pt-tree -------------------------------------------------------------

  platform.defineComponent('pt-tree', {
    render: function (ctx) {
      var table = ctx.data();
      var levels = ctx.list('levels');
      var valueCol = ctx.attr('value');
      var format = ctx.attr('format') || 'num';
      var rootLabel = ctx.attr('root');
      var headers = ctx.list('headers');
      var openLevels = ctx.number('open-levels', 99);
      var drill = ctx.attr('drill');
      /** The values of each level from the top down to a node: the inputs of its detail list. */
      function pathOf(node) {
        var inputs = Object.create(null);
        // Each node knows its level's column: a row that skips a level (empty value) does not shift the others.
        for (var n = node; n && n.depth > 0; n = n.parent) inputs[n.level] = n.label;
        return inputs;
      }

      // Build the tree in the order rows arrive. Children are found by their label in a Map:
      // a value such as "constructor" or "__proto__" is a label like any other.
      var root = { label: rootLabel || '', value: 0, children: [], index: new Map(), depth: 0, key: 'root', rows: [] };
      table.rows.forEach(function (r) {
        var v = ctx.toNumber(r[valueCol]) || 0;
        var node = root;
        node.value += v;
        node.rows.push(r);
        levels.forEach(function (col) {
          var label = r[col];
          if (label === null || label === undefined || label === '') return;
          label = String(label);
          // A value of one level is not the same node as the same value of another (after a skipped level).
          var id = col + '\u0001' + label;
          var child = node.index.get(id);
          if (!child) {
            child = { label: label, level: col, value: 0, children: [], index: new Map(), depth: node.depth + 1, key: node.key + '\u0002' + id, parent: node, rows: [] };
            node.index.set(id, child);
            node.children.push(child);
          }
          child.value += v;
          child.rows.push(r);
          node = child;
        });
      });

      // Bars take the color of their branch: the first level that splits into several groups.
      var palette = ctx.theme.series;
      var branchDepth = root.children.length > 1 ? 1 : 2;
      var branches = new Map();
      var nextColor = 0;
      function colorOf(node) {
        if (node.depth < branchDepth) return ctx.theme.color.accent;
        var b = node;
        while (b.depth > branchDepth) b = b.parent;
        if (!branches.has(b.key)) branches.set(b.key, palette[nextColor++ % palette.length]);
        return branches.get(b.key);
      }

      var collapsed = new Set();
      function setDefault(node) {
        if (node.depth >= openLevels && node.children.length) collapsed.add(node.key);
        node.children.forEach(setDefault);
      }
      setDefault(root);

      var titleEl = addTitle(ctx);
      if (!table.rows.length) return empty(ctx);

      var wrap = document.createElement('div');
      wrap.className = 'pt-tree';
      var tools = document.createElement('div');
      tools.className = 'pt-tree-tools';
      var openAll = document.createElement('button');
      openAll.type = 'button';
      openAll.textContent = ctx.t('tree.expandAll');
      var closeAll = document.createElement('button');
      closeAll.type = 'button';
      closeAll.textContent = ctx.t('tree.collapseAll');
      tools.appendChild(openAll);
      tools.appendChild(closeAll);
      wrap.appendChild(tools);
      var el = document.createElement('table');
      if (titleEl) el.setAttribute('aria-labelledby', titleEl.id);
      var thead = document.createElement('thead');
      var hr = document.createElement('tr');
      [headers[0] || ctx.t('tree.level'), headers[1] || ctx.t('tree.value'), headers[2] || ctx.t('tree.pctTotal'), headers[3] || ctx.t('tree.pctParent'), ''].forEach(function (text, i) {
        var th = document.createElement('th');
        th.textContent = text;
        if (i > 0 && i < 4) th.className = 'num';
        hr.appendChild(th);
      });
      thead.appendChild(hr);
      el.appendChild(thead);
      var tbody = document.createElement('tbody');
      el.appendChild(tbody);
      wrap.appendChild(el);
      ctx.el.appendChild(wrap);

      var total = root.value;
      var max = Math.max(total, 1);
      var mixedCache = new Map();
      function isMixed(node) {
        if (!mixedCache.has(node.key)) mixedCache.set(node.key, currenciesOf(ctx, format, node.rows).length > 1);
        return mixedCache.get(node.key);
      }
      // The rows are drawn again on every fold: the branch's button is found again
      // by its node, so the keyboard focus stays where the person left it.
      var toggles = new Map();
      function toggle(key) {
        if (collapsed.has(key)) collapsed.delete(key);
        else collapsed.add(key);
        draw();
        var again = toggles.get(key);
        if (again) again.focus();
      }
      function draw() {
        tbody.textContent = '';
        toggles.clear();
        function addRow(node, depth) {
          var tr = document.createElement('tr');
          tr.className = 'pt-depth-' + depth + (node.children.length ? ' pt-parent' : '');
          var td = document.createElement('td');
          var label = document.createElement('div');
          label.className = 'pt-tree-label';
          label.style.paddingLeft = (depth * 16) + 'px';
          if (node.children.length) {
            var b = document.createElement('button');
            b.type = 'button';
            var isOpen = !collapsed.has(node.key);
            b.textContent = isOpen ? '▾' : '▸';
            b.setAttribute('aria-expanded', String(isOpen));
            b.setAttribute('aria-label', ctx.t(isOpen ? 'tree.collapse' : 'tree.expand', { label: node.label }));
            b.addEventListener('click', function () { toggle(node.key); });
            toggles.set(node.key, b);
            label.appendChild(b);
          } else {
            var sp = document.createElement('span');
            sp.className = 'pt-tree-spacer';
            label.appendChild(sp);
          }
          // A plain table has no row levels: the level is read out before the label instead.
          if (depth > 0) {
            var level = document.createElement('span');
            level.className = 'pt-sr-only';
            level.textContent = ctx.t('tree.rowLevel', { n: depth + 1 }) + ', ';
            label.appendChild(level);
          }
          var text = document.createElement('span');
          text.textContent = node.label;
          label.appendChild(text);
          td.appendChild(label);
          tr.appendChild(td);
          // Shares of a total that mixes currencies mean nothing: they show as –.
          var parentValue = node.parent && !isMixed(node.parent) ? node.parent.value : null;
          var shareOfAll = total && !isMixed(root) && !isMixed(node);
          [ctx.format(node.value, format, node.rows),
           shareOfAll ? ctx.format(node.value / total, 'ratio') : '–',
           node.parent && node.parent !== root || (node.parent === root && rootLabel) ? (parentValue && !isMixed(node) ? ctx.format(node.value / parentValue, 'ratio') : '–') : ''
          ].forEach(function (value, i) {
            var c = document.createElement('td');
            c.className = 'num';
            if (i === 0 && drill && node.value) {
              var link = document.createElement('span');
              link.textContent = value;
              drillable(ctx, link, function () { ctx.drill(drill, pathOf(node), node.label); });
              c.appendChild(link);
            } else {
              c.textContent = value;
            }
            tr.appendChild(c);
          });
          var barCell = document.createElement('td');
          barCell.className = 'pt-tree-bar';
          var track = document.createElement('div');
          track.className = 'pt-tree-track';
          var fill = document.createElement('div');
          fill.className = 'pt-tree-fill';
          fill.style.width = Math.max(0, (node.value / max) * 100) + '%';
          fill.style.background = colorOf(node);
          // Below its branch a bar is lighter. By the node's level, as its color is: the rows' indent
          // starts one level later when there is no root row.
          if (node.depth > branchDepth) fill.style.opacity = '0.65';
          track.appendChild(fill);
          // Bars of amounts in different currencies cannot share a scale.
          if (!isMixed(root)) barCell.appendChild(track);
          tr.appendChild(barCell);
          tbody.appendChild(tr);
          if (!collapsed.has(node.key)) node.children.forEach(function (child) { addRow(child, depth + 1); });
        }
        if (rootLabel) addRow(root, 0);
        else root.children.forEach(function (child) { addRow(child, 0); });
      }
      openAll.addEventListener('click', function () {
        collapsed.clear();
        draw();
      });
      closeAll.addEventListener('click', function () {
        function close(node) {
          if (node.children.length && node !== root) collapsed.add(node.key);
          node.children.forEach(close);
        }
        collapsed.clear();
        close(root);
        draw();
      });
      draw();
      // Every level adds up rows: over a cut-off data source the totals are partial.
      truncatedNote(ctx, table, true);
    },
  });

  // ---- shared by the components below -------------------------------------

  /** Category labels of an x column: dates in the page's words, a dash for an empty value. */
  function categoryLabels(ctx, x, rows) {
    var dateLabel = dateLabels(ctx, x, rows.map(function (r) { return r[x]; }));
    return rows.map(function (r) {
      var v = r[x];
      if (v === null || v === undefined || v === '') return '–';
      return dateLabel ? dateLabel(v) : String(v);
    });
  }

  /**
   * Colours of a chart's series, in order. When the first series stands alone
   * (one bar measure under its lines) it takes the page's accent and the others
   * the rest of the palette, so no two series share a colour.
   */
  function seriesColors(ctx, n, accentFirst) {
    var palette = ctx.theme.series;
    var first = accentFirst ? ctx.theme.single || palette[0] : null;
    var rest = palette.filter(function (col) { return col !== first; });
    var out = [];
    for (var i = 0; i < n; i++) out.push(i === 0 && first ? first : rest[(first ? i - 1 : i) % rest.length]);
    return out;
  }

  /** Rows in the order of their x column when it holds dates or numbers; otherwise as they come. */
  function inOrder(ctx, x, rows) {
    var kind = ctx.kind(x);
    if (kind !== 'date' && kind !== 'datetime' && kind !== 'number') return rows.slice();
    var key = function (r) {
      if (kind === 'number') return ctx.toNumber(r[x]);
      var d = parseDate(r[x]);
      return d ? d.getTime() : null;
    };
    return rows
      .map(function (r, i) { return { r: r, k: key(r), i: i }; })
      .sort(function (a, b) {
        // Rows without a value go last, in the order they came.
        if (a.k === null || b.k === null) return a.k === null ? (b.k === null ? a.i - b.i : 1) : -1;
        return a.k - b.k || a.i - b.i;
      })
      .map(function (e) { return e.r; });
  }

  // ---- pt-combo-chart ------------------------------------------------------

  platform.defineComponent('pt-combo-chart', {
    render: function (ctx) {
      var table = ctx.data();
      var x = ctx.attr('x');
      var bars = ctx.list('bars');
      var lines = ctx.list('lines');
      var barLabels = ctx.list('bar-labels');
      var lineLabels = ctx.list('line-labels');
      addTitle(ctx);
      var rows = table.rows.slice();
      var limit = ctx.number('limit', 0);
      var allCategories = rows.length;
      var limited = limit <= 0 && rows.length > BAR_LIMIT;
      if (limit > 0) rows = rows.slice(0, limit);
      else if (limited) rows = rows.slice(0, BAR_LIMIT);
      if (!rows.length) return empty(ctx);
      var format = fixFormat(ctx, ctx.attr('format'), rows);
      // Lines measured another way (a rate over amounts) get their own axis, at the right.
      var lineFormatAttr = ctx.attr('line-format');
      var dual = Boolean(lineFormatAttr) && lineFormatAttr !== ctx.attr('format');
      var lineFormat = dual ? fixFormat(ctx, lineFormatAttr, rows) : format;
      if (format === null || lineFormat === null) return mixedCurrencies(ctx);
      var chart = startChart(ctx);
      if (!chart) return;
      var c = ctx.theme.color;
      var categories = categoryLabels(ctx, x, rows);
      var colors = seriesColors(ctx, bars.length + lines.length, bars.length === 1);
      var described = [];
      var series = [];
      bars.forEach(function (col, i) {
        var data = rows.map(function (r) { return ctx.toNumber(r[col]); });
        described.push({ name: barLabels[i] || col, data: data, format: format });
        series.push({
          name: chartText(barLabels[i] || col),
          type: 'bar',
          yAxisIndex: 0,
          color: colors[i],
          barMaxWidth: 28,
          barGap: '12%',
          barCategoryGap: '38%',
          data: data,
          itemStyle: { borderRadius: [2, 2, 0, 0] },
          emphasis: { focus: 'series' },
          tooltip: { valueFormatter: function (v) { return ctx.format(v, format); } },
        });
      });
      lines.forEach(function (col, i) {
        var data = rows.map(function (r) { return ctx.toNumber(r[col]); });
        described.push({ name: lineLabels[i] || col, data: data, format: lineFormat });
        series.push({
          name: chartText(lineLabels[i] || col),
          type: 'line',
          yAxisIndex: dual ? 1 : 0,
          color: colors[bars.length + i],
          data: data,
          symbol: 'circle',
          symbolSize: 6,
          showSymbol: rows.length <= 31,
          lineStyle: { width: 2 },
          z: 3,
          emphasis: { focus: 'series' },
          tooltip: { valueFormatter: function (v) { return ctx.format(v, lineFormat); } },
        });
      });
      var axis = function (fmt, position, grid) {
        return {
          type: 'value',
          position: position,
          axisLabel: { formatter: axisFormat(ctx, fmt), color: c.muted, hideOverlap: true },
          splitLine: { show: grid, lineStyle: { color: c.line } },
        };
      };
      var option = baseOption(ctx);
      option.xAxis = {
        type: 'category',
        data: categories.map(chartText),
        axisLine: { lineStyle: { color: c.line } },
        axisTick: { show: false },
        axisLabel: { color: c.muted, hideOverlap: true },
      };
      // The right axis draws no grid of its own: two grids on one chart read as one wrong scale.
      option.yAxis = dual ? [axis(format, 'left', true), axis(lineFormat, 'right', false)] : axis(format, 'left', true);
      option.series = series;
      option.legend = legend(ctx);
      option.grid.top = 36;
      option.tooltip.trigger = 'axis';
      option.tooltip.axisPointer = { type: 'shadow', shadowStyle: { color: c.line, opacity: 0.35 } };
      chart.setOption(option);
      describe(ctx, chart, 'chart.combo', categories, described, format);
      pointsOnHover(ctx, chart, 'x', function (i) {
        return rows[i] ? { label: categories[i], column: bars.concat(lines).join(','), row: rows[i] } : null;
      });
      if (limited) {
        var more = document.createElement('div');
        more.className = 'pt-chart-note';
        more.textContent = ctx.t('chart.limited', { n: ctx.format(rows.length, 'int'), total: ctx.format(allCategories, 'int') });
        ctx.el.appendChild(more);
      }
      truncatedNote(ctx, table);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-sparkline --------------------------------------------------------

  var SVG = 'http://www.w3.org/2000/svg';

  /** Draws a trend line (and its area) to fit width × height, with its last point marked. */
  function drawSpark(svg, points, slots, width, height, color, area) {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    var pad = 3;
    var min = Infinity;
    var max = -Infinity;
    points.forEach(function (p) {
      if (p.v < min) min = p.v;
      if (p.v > max) max = p.v;
    });
    var step = slots > 1 ? (width - pad * 2) / (slots - 1) : 0;
    var xy = points.map(function (p) {
      // A line that never moves is drawn through the middle.
      var y = max === min ? height / 2 : pad + (height - pad * 2) * (1 - (p.v - min) / (max - min));
      return [pad + p.i * step, y];
    });
    var d = xy.map(function (q, i) { return (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1); }).join(' ');
    if (area) {
      var fill = document.createElementNS(SVG, 'path');
      var bottom = (height - pad).toFixed(1);
      fill.setAttribute('d', d + ' L' + xy[xy.length - 1][0].toFixed(1) + ' ' + bottom + ' L' + xy[0][0].toFixed(1) + ' ' + bottom + ' Z');
      fill.setAttribute('fill', color);
      fill.setAttribute('fill-opacity', '0.12');
      svg.appendChild(fill);
    }
    var line = document.createElementNS(SVG, 'path');
    line.setAttribute('d', d);
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', '1.75');
    line.setAttribute('stroke-linejoin', 'round');
    line.setAttribute('stroke-linecap', 'round');
    svg.appendChild(line);
    var end = xy[xy.length - 1];
    var dot = document.createElementNS(SVG, 'circle');
    dot.setAttribute('cx', end[0].toFixed(1));
    dot.setAttribute('cy', end[1].toFixed(1));
    dot.setAttribute('r', '2.75');
    dot.setAttribute('fill', color);
    svg.appendChild(dot);
  }

  platform.defineComponent('pt-sparkline', {
    render: function (ctx) {
      var table = ctx.data();
      var x = ctx.attr('x');
      var y = ctx.attr('y');
      var agg = ctx.attr('aggregate') || 'last';
      var format = ctx.attr('format');
      var rows = inOrder(ctx, x, table.rows);
      var points = [];
      rows.forEach(function (r, i) {
        var v = ctx.toNumber(r[y]);
        if (v !== null) points.push({ i: i, v: v, row: r });
      });
      var value = ctx.aggregate(rows.map(function (r) { return r[y]; }), agg);
      var covered = agg === 'first' ? rows.slice(0, 1) : agg === 'last' ? rows.slice(-1) : rows;
      var card = document.createElement('div');
      card.className = 'kpi pt-spark';
      var label = document.createElement('span');
      label.className = 'kpi-label';
      label.textContent = ctx.attr('label') || '';
      var number = document.createElement('span');
      number.className = 'kpi-value';
      number.textContent = ctx.format(value, format, covered);
      card.appendChild(label);
      card.appendChild(number);
      // A trend of amounts in several currencies means nothing: the figure says so and no line is drawn.
      var mixed = currenciesOf(ctx, format, rows).length > 1;
      var svg = null;
      if (points.length >= 2 && !mixed) {
        var first = points[0];
        var last = points[points.length - 1];
        var dateLabel = dateLabels(ctx, x, rows.map(function (r) { return r[x]; }));
        var from = first.row[x] === null || first.row[x] === undefined ? '–' : dateLabel ? dateLabel(first.row[x]) : String(first.row[x]);
        var since = ctx.t('spark.since', { from: from });
        var d = delta(ctx, last.v, first.v, ctx.attr('better') || 'none', format, [last.row], since);
        if (d) {
          var compare = document.createElement('span');
          compare.className = 'kpi-compare';
          compare.appendChild(d);
          var vs = document.createElement('span');
          vs.textContent = ' ' + since;
          // The change already says it in words.
          vs.setAttribute('aria-hidden', 'true');
          compare.appendChild(vs);
          card.appendChild(compare);
        }
        svg = document.createElementNS(SVG, 'svg');
        svg.setAttribute('class', 'pt-spark-line');
        var height = Math.max(20, Math.min(ctx.number('height', 40), 160));
        svg.setAttribute('height', String(height));
        svg.setAttribute('preserveAspectRatio', 'none');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', ctx.t('spark.aria', {
          label: ctx.attr('label') || y,
          n: ctx.format(points.length, 'int'),
          first: ctx.format(first.v, format, [first.row]),
          last: ctx.format(last.v, format, [last.row]),
        }));
        card.appendChild(svg);
        var color = ctx.theme.single || ctx.theme.series[0];
        var area = ctx.bool('area', false);
        var draw = function () {
          // Drawn at its real width, so the line keeps its thickness and the last point stays round.
          var width = Math.max(40, Math.round(svg.getBoundingClientRect().width || card.clientWidth || 160));
          drawSpark(svg, points, rows.length, width, height, color, area);
        };
        ctx.onResize(draw);
        // Drawn once the card is on the page, where it has a width.
        ctx.el.appendChild(card);
        draw();
      } else {
        ctx.el.appendChild(card);
      }
      // A sum or an average over a cut-off data source, or a trend of part of it, is not the whole.
      var cut = truncatedNote(ctx, table, agg !== 'first' && agg !== 'last', 'span');
      if (cut) card.appendChild(cut);
      if (ctx.mark && covered.length) ctx.mark(card, { label: ctx.attr('label') || y, column: y, row: covered[covered.length - 1] });
    },
  });

  // ---- pt-progress ---------------------------------------------------------

  /** Bars a progress list shows at most. */
  var PROGRESS_LIMIT = 30;

  /** One bar of progress: a group's value against its goal, or against a limit it should stay under. */
  function progressItem(ctx, group, o) {
    var rows = group.rows;
    var item = document.createElement('div');
    item.className = 'pt-progress-item';
    var head = document.createElement('div');
    head.className = 'pt-progress-head';
    var name = document.createElement('span');
    name.className = 'pt-progress-label';
    name.textContent = group.label;
    var figure = document.createElement('span');
    figure.className = 'pt-progress-figure';
    head.appendChild(name);
    head.appendChild(figure);
    item.appendChild(head);
    var v = ctx.toNumber(ctx.aggregate(rows.map(function (r) { return r[o.value]; }), o.agg));
    var g = o.goal ? ctx.toNumber(ctx.aggregate(rows.map(function (r) { return r[o.goal]; }), o.goalAgg)) : o.target;
    var show = function (n) { return ctx.format(n, o.format, rows); };
    // Amounts in several currencies are not added up, so there is no progress to show.
    if (currenciesOf(ctx, o.format, rows).length > 1) {
      figure.textContent = ctx.t('money.mixed');
      return item;
    }
    if (v === null || !(g > 0)) {
      figure.textContent = v === null ? '–' : show(v);
      var none = document.createElement('div');
      none.className = 'pt-progress-foot';
      none.textContent = ctx.t('progress.noGoalValue');
      item.appendChild(none);
      return item;
    }
    figure.textContent = ctx.t('progress.of', { value: show(v), goal: show(g) });
    var ratio = v / g;
    var pct = ctx.format(ratio, 'ratio');
    var track = document.createElement('div');
    track.className = 'pt-progress-track';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(Math.round(Math.max(0, Math.min(ratio, 1)) * 100)));
    track.setAttribute('aria-valuetext', ctx.t('progress.aria', { pct: pct }));
    track.setAttribute('aria-label', group.label || o.value);
    var fill = document.createElement('div');
    fill.className = 'pt-progress-fill';
    fill.style.width = Math.max(0, Math.min(ratio, 1)) * 100 + '%';
    var overLimit = o.limit && ratio > 1;
    if (overLimit) fill.classList.add('bad');
    track.appendChild(fill);
    item.appendChild(track);
    var foot = document.createElement('div');
    foot.className = 'pt-progress-foot';
    var share = document.createElement('strong');
    share.textContent = pct;
    var status = document.createElement('span');
    // Each state has its sign as well as its colour.
    if (o.limit) {
      status.textContent = overLimit ? '⚠︎ ' + ctx.t('progress.limitOver', { value: show(v - g) }) : ctx.t('progress.limitLeft', { value: show(g - v) });
      if (overLimit) status.className = 'bad';
    } else if (ratio >= 1) {
      status.textContent = '✓ ' + ctx.t('progress.reached') + (ratio > 1 ? ' · ' + ctx.t('progress.over', { value: show(v - g) }) : '');
      status.className = 'good';
    } else {
      status.textContent = ctx.t('progress.left', { value: show(g - v) });
    }
    foot.appendChild(share);
    // A space as well as the gap of the layout, so the share and the state read apart when copied or spoken.
    foot.appendChild(document.createTextNode(' '));
    foot.appendChild(status);
    item.appendChild(foot);
    if (ctx.mark) ctx.mark(item, { label: group.label || o.value, column: o.value, row: rows[0] });
    return item;
  }

  platform.defineComponent('pt-progress', {
    render: function (ctx) {
      var table = ctx.data();
      var target = ctx.number('target', NaN);
      var o = {
        value: ctx.attr('value'),
        goal: ctx.attr('goal'),
        target: target,
        agg: ctx.attr('aggregate') || 'sum',
        goalAgg: ctx.attr('goal-aggregate') || 'first',
        format: ctx.attr('format'),
        limit: ctx.attr('better') === 'down',
      };
      if (!o.goal && !(target > 0)) fail(ctx, 'progress.noGoal');
      addTitle(ctx);
      if (!table.rows.length) return empty(ctx);
      var by = ctx.attr('by');
      var groups = [];
      if (by) {
        var index = new Map();
        table.rows.forEach(function (r) {
          var key = r[by] === null || r[by] === undefined || r[by] === '' ? '–' : String(r[by]);
          var group = index.get(key);
          if (!group) {
            group = { label: key, rows: [] };
            index.set(key, group);
            groups.push(group);
          }
          group.rows.push(r);
        });
      } else {
        groups.push({ label: ctx.attr('label') || '', rows: table.rows });
      }
      var list = document.createElement('div');
      list.className = 'pt-progress-list';
      groups.slice(0, PROGRESS_LIMIT).forEach(function (group) { list.appendChild(progressItem(ctx, group, o)); });
      ctx.el.appendChild(list);
      if (groups.length > PROGRESS_LIMIT) {
        var more = document.createElement('div');
        more.className = 'pt-chart-note';
        more.textContent = ctx.t('progress.limited', { n: ctx.format(PROGRESS_LIMIT, 'int'), total: ctx.format(groups.length, 'int') });
        ctx.el.appendChild(more);
      }
      truncatedNote(ctx, table, true);
    },
  });

  // ---- pt-pivot ------------------------------------------------------------

  /** Rows a pivot table shows at most. */
  var PIVOT_ROWS = 500;

  /** A theme colour (#rrggbb or #rgb) made see-through: the shade of a cell over any background. */
  function tint(color, alpha) {
    var hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color).trim());
    if (!hex) return '';
    var h = hex[1].length === 3 ? hex[1].replace(/./g, '$&$&') : hex[1];
    var n = parseInt(h, 16);
    return 'rgba(' + (n >> 16) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + alpha.toFixed(3) + ')';
  }

  platform.defineComponent('pt-pivot', {
    render: function (ctx) {
      var table = ctx.data();
      var rowCols = ctx.list('rows');
      var colCol = ctx.attr('columns');
      var valueCol = ctx.attr('value');
      var agg = ctx.attr('aggregate') || 'sum';
      var format = ctx.attr('format');
      var showTotals = ctx.bool('totals', true);
      var heat = ctx.bool('heat', false);
      var maxCols = Math.max(1, ctx.number('max-columns', 24));
      var sort = ctx.attr('sort') || 'none';
      // subtotals: with two or more row columns, a row after each value of the first that adds it up.
      var subtotals = ctx.bool('subtotals', false) && rowCols.length > 1;
      var headers = ctx.list('headers');
      var titleEl = addTitle(ctx);
      if (!table.rows.length) return empty(ctx);
      var name = function (v) { return v === null || v === undefined || v === '' ? '–' : String(v); };
      var valuesOf = function (rows) { return ctx.aggregate(rows.map(function (r) { return r[valueCol]; }), agg); };
      // Columns in the order of the dates or numbers they hold, or as they come.
      var colKeys = [];
      var seen = new Set();
      inOrder(ctx, colCol, table.rows).forEach(function (r) {
        var k = name(r[colCol]);
        if (!seen.has(k)) {
          seen.add(k);
          colKeys.push(k);
        }
      });
      var kept = colKeys.slice(0, maxCols);
      var keptSet = new Set(kept);
      var dateLabel = dateLabels(ctx, colCol, kept);
      var colLabel = function (k) { return dateLabel && k !== '–' ? dateLabel(k) : k; };
      // One row per combination of the row columns; each cell keeps the rows it combines.
      var groups = [];
      var byKey = new Map();
      var colRows = new Map();
      table.rows.forEach(function (r) {
        var parts = rowCols.map(function (c) { return name(r[c]); });
        var key = JSON.stringify(parts);
        var group = byKey.get(key);
        if (!group) {
          group = { parts: parts, cells: new Map(), rows: [] };
          byKey.set(key, group);
          groups.push(group);
        }
        group.rows.push(r);
        var ck = name(r[colCol]);
        if (!colRows.has(ck)) colRows.set(ck, []);
        colRows.get(ck).push(r);
        if (!keptSet.has(ck)) return;
        if (!group.cells.has(ck)) group.cells.set(ck, []);
        group.cells.get(ck).push(r);
      });
      // Totals count every row of the data, also those of columns left out.
      groups.forEach(function (group) { group.total = valuesOf(group.rows); });
      if (sort === 'total') {
        groups.sort(function (a, b) { return (ctx.toNumber(b.total) || 0) - (ctx.toNumber(a.total) || 0); });
      } else if (sort === 'label') {
        groups.sort(function (a, b) { return a.parts.join(' ').localeCompare(b.parts.join(' '), ctx.locale, { numeric: true }); });
      }
      // With subtotals, the rows of each first value together, in the order they were sorted to
      // (by its total, when sorted by total); each block ends with its subtotal.
      var blocks = null;
      if (subtotals) {
        var byFirst = new Map();
        groups.forEach(function (group) {
          var k = group.parts[0];
          if (!byFirst.has(k)) byFirst.set(k, { key: k, groups: [], rows: [] });
          var block = byFirst.get(k);
          block.groups.push(group);
          block.rows = block.rows.concat(group.rows);
        });
        blocks = Array.from(byFirst.values());
        blocks.forEach(function (b) { b.total = valuesOf(b.rows); });
        if (sort === 'total') blocks.sort(function (a, b) { return (ctx.toNumber(b.total) || 0) - (ctx.toNumber(a.total) || 0); });
        groups = blocks.reduce(function (acc, b) { return acc.concat(b.groups); }, []);
      }
      var shown = groups.slice(0, PIVOT_ROWS);
      var cellValue = function (rows) { return rows ? valuesOf(rows) : null; };
      // Heat: cells shaded from the smallest to the largest of them, so close values still read apart;
      // empty cells and totals stay plain.
      var low = Infinity;
      var high = -Infinity;
      if (heat) {
        shown.forEach(function (group) {
          kept.forEach(function (k) {
            var rows = group.cells.get(k);
            var n = rows ? ctx.toNumber(cellValue(rows)) : null;
            if (n === null) return;
            if (n < low) low = n;
            if (n > high) high = n;
          });
        });
      }
      var accent = ctx.theme.color.accent;
      var wrap = document.createElement('div');
      wrap.className = 'pt-table pt-pivot';
      var tableEl = document.createElement('table');
      if (titleEl) tableEl.setAttribute('aria-labelledby', titleEl.id);
      var thead = document.createElement('thead');
      var headRow = document.createElement('tr');
      var th = function (text, cls, scope) {
        var cell = document.createElement('th');
        cell.textContent = text;
        if (cls) cell.className = cls;
        cell.setAttribute('scope', scope || 'col');
        return cell;
      };
      rowCols.forEach(function (c, i) { headRow.appendChild(th(headers[i] || c)); });
      kept.forEach(function (k) { headRow.appendChild(th(colLabel(k), 'num')); });
      if (showTotals) headRow.appendChild(th(ctx.t('pivot.total'), 'num pt-pivot-total'));
      thead.appendChild(headRow);
      tableEl.appendChild(thead);
      var tbody = document.createElement('tbody');
      var shownSet = new Set(shown);
      /** The subtotal row of a block: every row of its first value, also those not shown. */
      var subtotalRow = function (block) {
        var tr = document.createElement('tr');
        tr.className = 'pt-pivot-subtotal';
        var label = th(ctx.t('pivot.subtotal', { name: block.key }), '', 'row');
        label.colSpan = rowCols.length;
        tr.appendChild(label);
        kept.forEach(function (k) {
          var rows = block.rows.filter(function (r) { return name(r[colCol]) === k; });
          var td = document.createElement('td');
          td.className = 'num';
          if (rows.length) td.textContent = ctx.format(valuesOf(rows), format, rows);
          tr.appendChild(td);
        });
        if (showTotals) {
          var total = document.createElement('td');
          total.className = 'num pt-pivot-total';
          total.textContent = ctx.format(block.total, format, block.rows);
          tr.appendChild(total);
        }
        return tr;
      };
      var lastOf = new Map();
      if (blocks) blocks.forEach(function (b) { lastOf.set(b.groups[b.groups.length - 1], b); });
      shown.forEach(function (group) {
        var tr = document.createElement('tr');
        group.parts.forEach(function (part, i) {
          if (i === 0) tr.appendChild(th(part, '', 'row'));
          else {
            var td = document.createElement('td');
            td.textContent = part;
            tr.appendChild(td);
          }
        });
        kept.forEach(function (k) {
          var td = document.createElement('td');
          td.className = 'num';
          var rows = group.cells.get(k);
          if (rows) {
            var v = cellValue(rows);
            td.textContent = ctx.format(v, format, rows);
            var n = ctx.toNumber(v);
            if (heat && n !== null && high > -Infinity) {
              // All cells alike: one middle shade.
              var share = high > low ? (n - low) / (high - low) : 0.5;
              td.style.backgroundColor = tint(accent, 0.06 + share * 0.3);
            }
            if (ctx.mark) ctx.mark(td, { label: group.parts.join(' · ') + ' · ' + colLabel(k), column: valueCol, row: rows[0] });
          }
          tr.appendChild(td);
        });
        if (showTotals) {
          var total = document.createElement('td');
          total.className = 'num pt-pivot-total';
          total.textContent = ctx.format(group.total, format, group.rows);
          tr.appendChild(total);
        }
        tbody.appendChild(tr);
        var block = lastOf.get(group);
        if (block) tbody.appendChild(subtotalRow(block));
      });
      // A block cut by the row limit still ends with its subtotal.
      if (blocks && shown.length) {
        var lastBlock = blocks.filter(function (b) { return b.groups.some(function (g) { return shownSet.has(g); }); }).pop();
        if (lastBlock && !shownSet.has(lastBlock.groups[lastBlock.groups.length - 1])) tbody.appendChild(subtotalRow(lastBlock));
      }
      tableEl.appendChild(tbody);
      if (showTotals) {
        var tfoot = document.createElement('tfoot');
        var footRow = document.createElement('tr');
        var label = th(ctx.t('pivot.total'), '', 'row');
        if (rowCols.length > 1) label.colSpan = rowCols.length;
        footRow.appendChild(label);
        kept.forEach(function (k) {
          var td = document.createElement('td');
          td.className = 'num';
          var rows = colRows.get(k) || [];
          td.textContent = ctx.format(valuesOf(rows), format, rows);
          footRow.appendChild(td);
        });
        var grand = document.createElement('td');
        grand.className = 'num pt-pivot-total';
        grand.textContent = ctx.format(valuesOf(table.rows), format, table.rows);
        footRow.appendChild(grand);
        tfoot.appendChild(footRow);
        tableEl.appendChild(tfoot);
      }
      wrap.appendChild(tableEl);
      ctx.el.appendChild(wrap);
      if (colKeys.length > kept.length) {
        var cols = document.createElement('div');
        cols.className = 'pt-chart-note';
        cols.textContent = ctx.t('pivot.columnsLimited', { n: ctx.format(kept.length, 'int'), total: ctx.format(colKeys.length, 'int') });
        ctx.el.appendChild(cols);
      }
      if (groups.length > shown.length) {
        var more = document.createElement('div');
        more.className = 'pt-chart-note';
        more.textContent = ctx.t('pivot.rowsLimited', { n: ctx.format(shown.length, 'int'), total: ctx.format(groups.length, 'int') });
        ctx.el.appendChild(more);
      }
      truncatedNote(ctx, table, true);
    },
  });
  // ---- shared by the charts below -------------------------------------------

  /** A value as a category name: a dash for an empty one. */
  function nameOf(v) {
    return v === null || v === undefined || v === '' ? '–' : String(v);
  }

  /** Text for a tooltip, which ECharts reads as HTML: whatever the data says is shown as text. */
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /** Dark or light text, whichever reads better on a colour (#rrggbb). */
  function textOn(color) {
    var hex = /^#([0-9a-f]{6})$/i.exec(String(color).trim());
    if (!hex) return '#15171b';
    var n = parseInt(hex[1], 16);
    var lin = function (c) {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    var l = 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
    // Contrast against near-black and white: the larger wins.
    return (l + 0.05) / 0.0526 >= 1.05 / (l + 0.05) ? '#15171b' : '#ffffff';
  }

  /** The chart in words for a screen reader. */
  function said(chart, text) {
    chart.getDom().setAttribute('aria-label', text);
  }

  /** A note under a chart (what it leaves out). */
  function note(ctx, text) {
    var p = document.createElement('div');
    p.className = 'pt-chart-note';
    p.textContent = text;
    ctx.el.appendChild(p);
  }

  /**
   * A scale of shades from the page's soft accent to its accent, with its two
   * ends in numbers under the chart: the value of a cell is also in its
   * tooltip, and in the cell itself when there are few.
   */
  function shadeScale(ctx, min, max, format) {
    var c = ctx.theme.color;
    var fmt = axisFormat(ctx, format);
    return {
      type: 'continuous',
      min: min,
      max: max > min ? max : min + 1,
      // Its two ends in numbers, beside the bar of shades.
      text: [fmt(max), fmt(min)],
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemWidth: 10,
      itemHeight: 140,
      inRange: { color: [c.accentSoft, c.accent] },
      textStyle: { color: c.muted, fontSize: 11 },
      formatter: function (v) { return fmt(v); },
    };
  }

  /** The share of the way from min to max, 0 to 1. */
  function shareOf(v, min, max) {
    return max > min ? (v - min) / (max - min) : 0.5;
  }

  /** A round step near a size: 1, 2 or 5 times a power of ten. */
  function niceStep(size) {
    if (!(size > 0)) return 1;
    var power = Math.pow(10, Math.floor(Math.log10(size)));
    var f = size / power;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * power;
  }

  /** The first rows, and "Other" with the sum of the rest, past a limit. */
  function keepLargest(ctx, items, limit) {
    if (items.length <= limit) return items;
    var kept = items.slice(0, limit - 1);
    var rest = items.slice(limit - 1).reduce(function (acc, item) { return acc + item.value; }, 0);
    kept.push({ name: ctx.t('chart.other'), value: rest, other: true });
    return kept;
  }

  // ---- pt-treemap ------------------------------------------------------------

  var TREEMAP_LIMIT = 30;

  platform.defineComponent('pt-treemap', {
    render: function (ctx) {
      var table = ctx.data();
      var groupCol = ctx.attr('group');
      var parentCol = ctx.attr('parent');
      var valueCol = ctx.attr('value');
      var format = ctx.attr('format');
      var limit = ctx.number('limit', TREEMAP_LIMIT);
      addTitle(ctx);
      // Areas show positive amounts: zeros and negatives have no area to draw.
      var rows = table.rows.filter(function (r) { return (ctx.toNumber(r[valueCol]) || 0) > 0; });
      if (!rows.length) return empty(ctx);
      format = fixFormat(ctx, format, rows);
      if (format === null) return mixedCurrencies(ctx);
      var byValue = function (a, b) { return b.value - a.value; };
      var groupsOf = function (list) {
        var sums = new Map();
        list.forEach(function (r) {
          var k = nameOf(r[groupCol]);
          sums.set(k, (sums.get(k) || 0) + ctx.toNumber(r[valueCol]));
        });
        return Array.from(sums, function (e) { return { name: e[0], value: e[1] }; }).sort(byValue);
      };
      var nodes;
      if (parentCol) {
        var parents = new Map();
        rows.forEach(function (r) {
          var p = nameOf(r[parentCol]);
          if (!parents.has(p)) parents.set(p, []);
          parents.get(p).push(r);
        });
        nodes = Array.from(parents, function (e) {
          var children = keepLargest(ctx, groupsOf(e[1]), limit);
          return { name: e[0], value: children.reduce(function (acc, c) { return acc + c.value; }, 0), children: children };
        }).sort(byValue);
        nodes = nodes.slice(0, limit);
      } else {
        nodes = keepLargest(ctx, groupsOf(rows), limit);
      }
      var total = nodes.reduce(function (acc, n) { return acc + n.value; }, 0);
      var colors = seriesColors(ctx, nodes.length);
      var c = ctx.theme.color;
      var paint = function (node, color) {
        var fill = node.other ? ctx.theme.color.muted : color;
        return {
          name: chartText(node.name),
          value: node.value,
          itemStyle: { color: fill },
          label: { color: textOn(fill), opacity: 1 },
          children: node.children ? node.children.map(function (child) { return paint(child, color); }) : undefined,
        };
      };
      var chart = startChart(ctx);
      if (!chart) return;
      var option = baseOption(ctx);
      option.series = [
        {
          type: 'treemap',
          data: nodes.map(function (n, i) { return paint(n, colors[i]); }),
          // Its labels fade in on their own animation, which a drawing for paper (or a quick resize)
          // can catch at its first frame, all but invisible: the treemap never animates.
          animation: false,
          animationDurationUpdate: 0,
          roam: false,
          nodeClick: false,
          breadcrumb: { show: false },
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          label: {
            show: true,
            position: 'insideTopLeft',
            distance: 6,
            fontSize: 12,
            lineHeight: 16,
            overflow: 'truncate',
            textBorderWidth: 0,
            textShadowBlur: 0,
            formatter: function (p) { return p.name + '\n' + ctx.format(p.value, format); },
          },
          upperLabel: parentCol ? { show: true, height: 22, fontSize: 12, fontWeight: 600, color: c.ink, textBorderWidth: 0, textShadowBlur: 0 } : { show: false },
          itemStyle: { borderColor: c.surface, borderWidth: 2, gapWidth: 2, borderRadius: 2 },
          levels: parentCol ? [{ itemStyle: { borderColor: c.surface, borderWidth: 3, gapWidth: 3 } }, { itemStyle: { borderWidth: 1, gapWidth: 1 } }] : undefined,
        },
      ];
      option.tooltip.trigger = 'item';
      option.tooltip.formatter = function (p) {
        var path = (p.treePathInfo || []).slice(1).map(function (n) { return esc(n.name); }).join(' · ') || esc(p.name);
        return path + '<br>' + esc(ctx.format(p.value, format)) + ' · ' + esc(ctx.format(total ? p.value / total : 0, 'ratio'));
      };
      chart.setOption(option);
      var title = ctx.attr('title');
      said(chart, ctx.t('chart.treemap') + (title ? ': ' + title : '') + '. ' + ctx.t('chart.largest', {
        n: ctx.format(nodes.length, 'int'),
        list: nodes.slice(0, 5).map(function (n) { return n.name + ' ' + ctx.format(n.value, format) + ' (' + ctx.format(total ? n.value / total : 0, 'ratio') + ')'; }).join(', '),
      }) + '.');
      truncatedNote(ctx, table, true);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-sankey -------------------------------------------------------------

  var SANKEY_NODES = 60;

  platform.defineComponent('pt-sankey', {
    render: function (ctx) {
      var table = ctx.data();
      var fromCol = ctx.attr('from');
      var toCol = ctx.attr('to');
      var valueCol = ctx.attr('value');
      var format = ctx.attr('format');
      addTitle(ctx);
      // One link per pair of stages; a stage that flows into itself is not a flow.
      var links = new Map();
      var names = [];
      var known = new Set();
      var add = function (n) {
        if (!known.has(n)) {
          known.add(n);
          names.push(n);
        }
      };
      table.rows.forEach(function (r) {
        var v = ctx.toNumber(r[valueCol]) || 0;
        var a = nameOf(r[fromCol]);
        var b = nameOf(r[toCol]);
        if (v <= 0 || a === b) return;
        add(a);
        add(b);
        var key = JSON.stringify([a, b]);
        var link = links.get(key);
        if (!link) links.set(key, { source: a, target: b, value: v });
        else link.value += v;
      });
      if (!links.size) return empty(ctx);
      format = fixFormat(ctx, format, table.rows);
      if (format === null) return mixedCurrencies(ctx);
      if (names.length > SANKEY_NODES) fail(ctx, 'sankey.tooMany', { n: ctx.format(names.length, 'int'), max: SANKEY_NODES });
      // Stages in order: a flow back to an earlier stage has no place to go.
      var into = new Map(names.map(function (n) { return [n, 0]; }));
      var out = new Map(names.map(function (n) { return [n, []]; }));
      links.forEach(function (l) {
        into.set(l.target, into.get(l.target) + 1);
        out.get(l.source).push(l);
      });
      var ready = names.filter(function (n) { return into.get(n) === 0; });
      var placed = 0;
      while (ready.length) {
        var n = ready.shift();
        placed++;
        out.get(n).forEach(function (l) {
          into.set(l.target, into.get(l.target) - 1);
          if (into.get(l.target) === 0) ready.push(l.target);
        });
      }
      if (placed < names.length) {
        var back = Array.from(links.values()).filter(function (l) { return into.get(l.target) > 0 && into.get(l.source) > 0; })[0] || links.values().next().value;
        fail(ctx, 'sankey.loop', { from: back.source, to: back.target });
      }
      var chart = startChart(ctx, 320);
      if (!chart) return;
      var c = ctx.theme.color;
      var colors = seriesColors(ctx, names.length);
      var option = baseOption(ctx);
      option.series = [
        {
          type: 'sankey',
          data: names.map(function (n, i) { return { name: chartText(n), itemStyle: { color: colors[i], borderWidth: 0 } }; }),
          links: Array.from(links.values()).map(function (l) { return { source: chartText(l.source), target: chartText(l.target), value: l.value }; }),
          nodeAlign: 'justify',
          nodeWidth: 14,
          nodeGap: 12,
          left: 4,
          right: '14%',
          top: 8,
          bottom: 8,
          emphasis: { focus: 'adjacency' },
          lineStyle: { color: 'gradient', opacity: 0.32, curveness: 0.5 },
          label: { color: c.ink, fontSize: 12 },
        },
      ];
      option.tooltip.trigger = 'item';
      option.tooltip.formatter = function (p) {
        if (p.dataType === 'edge') return esc(p.data.source) + ' → ' + esc(p.data.target) + ': ' + esc(ctx.format(p.data.value, format));
        return esc(p.name) + ': ' + esc(ctx.format(p.value, format));
      };
      chart.setOption(option);
      var title = ctx.attr('title');
      var biggest = Array.from(links.values()).sort(function (a, b) { return b.value - a.value; }).slice(0, 5);
      said(chart, ctx.t('chart.sankey') + (title ? ': ' + title : '') + '. ' + ctx.t('sankey.aria', {
        n: ctx.format(names.length, 'int'),
        list: biggest.map(function (l) { return l.source + ' → ' + l.target + ' ' + ctx.format(l.value, format); }).join(', '),
      }) + '.');
      truncatedNote(ctx, table, true);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-scatter ------------------------------------------------------------

  platform.defineComponent('pt-scatter', {
    render: function (ctx) {
      var table = ctx.data();
      var x = ctx.attr('x');
      var y = ctx.attr('y');
      var labelCol = ctx.attr('label');
      var split = ctx.attr('series');
      var sizeCol = ctx.attr('size');
      var format = ctx.attr('format');
      var xFormat = ctx.attr('x-format') || format;
      addTitle(ctx);
      var rows = table.rows.filter(function (r) { return ctx.toNumber(r[x]) !== null && ctx.toNumber(r[y]) !== null; });
      if (!rows.length) return empty(ctx);
      format = fixFormat(ctx, format, rows);
      xFormat = fixFormat(ctx, xFormat, rows);
      if (format === null || xFormat === null) return mixedCurrencies(ctx);
      var maxSize = 0;
      if (sizeCol) rows.forEach(function (r) { maxSize = Math.max(maxSize, Math.abs(ctx.toNumber(r[sizeCol]) || 0)); });
      // Groups by the series column, the largest first; past eight, the rest together.
      var groups = new Map();
      rows.forEach(function (r) {
        var k = split ? nameOf(r[split]) : '';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      });
      var names = Array.from(groups.keys()).sort(function (a, b) { return groups.get(b).length - groups.get(a).length; });
      var kept = names.length > MAX_LINES ? names.slice(0, MAX_LINES - 1) : names;
      var series = kept.map(function (k) { return { name: k, rows: groups.get(k) }; });
      if (names.length > kept.length) {
        series.push({ name: ctx.t('chart.other'), rows: names.slice(kept.length).reduce(function (acc, k) { return acc.concat(groups.get(k)); }, []) });
      }
      var chart = startChart(ctx, 320);
      if (!chart) return;
      var c = ctx.theme.color;
      var option = baseOption(ctx);
      if (series.length === 1) option.color = [ctx.theme.single || ctx.theme.series[0]];
      var axis = function (fmt, name) {
        return {
          type: 'value',
          scale: true,
          name: name,
          nameTextStyle: { color: c.muted, fontSize: 12 },
          axisLabel: { formatter: axisFormat(ctx, fmt), color: c.muted, hideOverlap: true },
          axisLine: { lineStyle: { color: c.line } },
          splitLine: { lineStyle: { color: c.line } },
        };
      };
      option.xAxis = axis(xFormat, ctx.attr('x-label') || x);
      option.xAxis.nameLocation = 'middle';
      option.xAxis.nameGap = 28;
      option.yAxis = axis(format, ctx.attr('y-label') || y);
      option.yAxis.nameGap = 10;
      option.grid.bottom = 28;
      option.grid.right = 32;
      // The legend first, the axis name under it.
      option.grid.top = series.length > 1 ? 60 : 32;
      option.series = series.map(function (s) {
        return {
          name: chartText(s.name || y),
          type: 'scatter',
          data: s.rows.map(function (r) { return { value: [ctx.toNumber(r[x]), ctx.toNumber(r[y])], row: r }; }),
          symbolSize: function (_, p) {
            if (!sizeCol || !maxSize) return 9;
            var v = Math.abs(ctx.toNumber(p.data.row[sizeCol]) || 0);
            return 6 + Math.sqrt(v / maxSize) * 30;
          },
          itemStyle: { opacity: 0.78, borderColor: c.surface, borderWidth: 1 },
          emphasis: { focus: 'series' },
        };
      });
      if (series.length > 1) option.legend = legend(ctx);
      option.tooltip.trigger = 'item';
      option.tooltip.formatter = function (p) {
        var r = p.data.row;
        var lines = [];
        if (labelCol) lines.push('<strong>' + esc(nameOf(r[labelCol])) + '</strong>');
        if (split) lines.push(esc(nameOf(r[split])));
        lines.push(esc((ctx.attr('x-label') || x) + ': ' + ctx.format(r[x], xFormat, r)));
        lines.push(esc((ctx.attr('y-label') || y) + ': ' + ctx.format(r[y], format, r)));
        if (sizeCol) lines.push(esc((ctx.attr('size-label') || sizeCol) + ': ' + ctx.format(r[sizeCol], ctx.attr('size-format'), r)));
        return lines.join('<br>');
      };
      chart.setOption(option);
      var title = ctx.attr('title');
      said(chart, ctx.t('chart.scatter') + (title ? ': ' + title : '') + '. ' + ctx.t('scatter.aria', {
        n: ctx.format(rows.length, 'int'),
        x: ctx.attr('x-label') || x,
        y: ctx.attr('y-label') || y,
      }) + '.');
      truncatedNote(ctx, table);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-histogram ----------------------------------------------------------

  platform.defineComponent('pt-histogram', {
    render: function (ctx) {
      var table = ctx.data();
      var col = ctx.attr('value');
      var format = ctx.attr('format');
      addTitle(ctx);
      var values = [];
      table.rows.forEach(function (r) {
        var v = ctx.toNumber(r[col]);
        if (v !== null) values.push(v);
      });
      if (!values.length) return empty(ctx);
      var min = Math.min.apply(null, values);
      var max = Math.max.apply(null, values);
      // As many ranges as asked; else by the number of values (Sturges), from 5 to 30.
      var wanted = ctx.number('bins', 0) || Math.min(30, Math.max(5, Math.ceil(Math.log2(values.length) + 1)));
      var width = max > min ? niceStep((max - min) / wanted) : 1;
      var start = max > min ? Math.floor(min / width) * width : min;
      var count = max > min ? Math.max(1, Math.ceil((max - start) / width + 1e-9)) : 1;
      var counts = new Array(count).fill(0);
      values.forEach(function (v) {
        var i = max > min ? Math.min(count - 1, Math.floor((v - start) / width + 1e-9)) : 0;
        counts[i]++;
      });
      var edges = counts.map(function (_, i) { return [start + i * width, start + (i + 1) * width]; });
      var labels = edges.map(function (e) { return max > min ? ctx.t('histogram.range', { from: ctx.format(e[0], format), to: ctx.format(e[1], format) }) : ctx.format(min, format); });
      var chart = startChart(ctx);
      if (!chart) return;
      var c = ctx.theme.color;
      var option = baseOption(ctx);
      option.color = [ctx.theme.single || ctx.theme.series[0]];
      option.xAxis = {
        type: 'category',
        data: labels.map(chartText),
        axisLine: { lineStyle: { color: c.line } },
        axisTick: { show: false },
        axisLabel: { color: c.muted, hideOverlap: true },
        name: ctx.attr('label') || col,
        nameLocation: 'middle',
        nameGap: 28,
        nameTextStyle: { color: c.muted, fontSize: 12 },
      };
      option.yAxis = {
        type: 'value',
        minInterval: 1,
        axisLabel: { formatter: function (v) { return ctx.format(v, 'int'); }, color: c.muted },
        splitLine: { lineStyle: { color: c.line } },
      };
      option.grid.bottom = 28;
      option.series = [{ type: 'bar', name: chartText(ctx.t('histogram.rows', { n: '' }).trim()), data: counts, barCategoryGap: '6%', itemStyle: { borderRadius: [2, 2, 0, 0] } }];
      option.tooltip.trigger = 'axis';
      option.tooltip.axisPointer = { type: 'shadow', shadowStyle: { color: c.line, opacity: 0.35 } };
      option.tooltip.formatter = function (ps) {
        var p = ps[0];
        return esc(labels[p.dataIndex]) + '<br>' + esc(ctx.t('histogram.rows', { n: ctx.format(p.value, 'int') })) + ' · ' + esc(ctx.format(p.value / values.length, 'ratio'));
      };
      chart.setOption(option);
      var top = 0;
      counts.forEach(function (n, i) { if (n > counts[top]) top = i; });
      var title = ctx.attr('title');
      said(chart, ctx.t('chart.histogram') + (title ? ': ' + title : '') + '. ' + ctx.t('histogram.aria', {
        n: ctx.format(values.length, 'int'),
        bins: ctx.format(count, 'int'),
        from: ctx.format(min, format),
        to: ctx.format(max, format),
        top: labels[top],
        count: ctx.format(counts[top], 'int'),
      }) + '.');
      truncatedNote(ctx, table, true);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-heatmap ------------------------------------------------------------

  var HEAT_X = 60;
  var HEAT_Y = 40;
  /** Up to this many cells say their value in the cell; more would be unreadable. */
  var HEAT_LABELS = 160;

  platform.defineComponent('pt-heatmap', {
    render: function (ctx) {
      var table = ctx.data();
      var x = ctx.attr('x');
      var y = ctx.attr('y');
      var valueCol = ctx.attr('value');
      var agg = ctx.attr('aggregate') || 'sum';
      var format = ctx.attr('format');
      addTitle(ctx);
      if (!table.rows.length) return empty(ctx);
      format = fixFormat(ctx, format, table.rows);
      if (format === null) return mixedCurrencies(ctx);
      var keysOf = function (col) {
        var out = [];
        var seen = new Set();
        inOrder(ctx, col, table.rows).forEach(function (r) {
          var k = nameOf(r[col]);
          if (!seen.has(k)) {
            seen.add(k);
            out.push(k);
          }
        });
        return out;
      };
      var xsAll = keysOf(x);
      var ysAll = keysOf(y);
      var xs = xsAll.slice(0, ctx.number('max-x', HEAT_X));
      var ys = ysAll.slice(0, ctx.number('max-y', HEAT_Y));
      var xi = new Map(xs.map(function (k, i) { return [k, i]; }));
      var yi = new Map(ys.map(function (k, i) { return [k, i]; }));
      var cells = new Map();
      table.rows.forEach(function (r) {
        var a = xi.get(nameOf(r[x]));
        var b = yi.get(nameOf(r[y]));
        if (a === undefined || b === undefined) return;
        var key = a + ',' + b;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(r);
      });
      var data = [];
      var low = Infinity;
      var high = -Infinity;
      cells.forEach(function (rows, key) {
        var v = ctx.toNumber(ctx.aggregate(rows.map(function (r) { return r[valueCol]; }), agg));
        if (v === null) return;
        var at = key.split(',');
        data.push({ value: [Number(at[0]), Number(at[1]), v], rows: rows });
        if (v < low) low = v;
        if (v > high) high = v;
      });
      if (!data.length) return empty(ctx);
      var c = ctx.theme.color;
      var withLabels = data.length <= HEAT_LABELS;
      data.forEach(function (d) {
        // Numbers on dark cells are light.
        d.label = { color: shareOf(d.value[2], low, high) > 0.55 ? '#ffffff' : c.ink };
      });
      var xLabel = dateLabels(ctx, x, xs);
      var yLabel = dateLabels(ctx, y, ys);
      var showX = function (k) { return xLabel && k !== '–' ? xLabel(k) : k; };
      var showY = function (k) { return yLabel && k !== '–' ? yLabel(k) : k; };
      var n = ctx.number('height', 0);
      var chart = startChart(ctx);
      if (!chart) return;
      // Without a height, rows of about 26 pixels.
      if (!n) chart.getDom().style.height = Math.max(200, ys.length * 26 + 90) + 'px';
      chart.resize();
      var category = function (list, show) {
        return {
          type: 'category',
          data: list.map(function (k) { return chartText(show(k)); }),
          splitArea: { show: false },
          axisLine: { lineStyle: { color: c.line } },
          axisTick: { show: false },
          axisLabel: { color: c.muted, hideOverlap: true },
        };
      };
      var option = baseOption(ctx);
      option.xAxis = category(xs, showX);
      option.yAxis = category(ys, showY);
      option.yAxis.inverse = true;
      option.grid.bottom = 44;
      option.visualMap = shadeScale(ctx, low, high, format);
      option.series = [
        {
          type: 'heatmap',
          data: data,
          label: { show: withLabels, fontSize: 11, formatter: function (p) { return ctx.format(p.value[2], format); } },
          itemStyle: { borderColor: c.surface, borderWidth: 2, borderRadius: 2 },
          emphasis: { itemStyle: { borderColor: c.ink, borderWidth: 1 } },
        },
      ];
      option.tooltip.trigger = 'item';
      option.tooltip.formatter = function (p) {
        return esc(showY(ys[p.value[1]])) + ' · ' + esc(showX(xs[p.value[0]])) + '<br><strong>' + esc(ctx.format(p.value[2], format, p.data.rows)) + '</strong>';
      };
      chart.setOption(option);
      var top = data.reduce(function (a, b) { return b.value[2] > a.value[2] ? b : a; });
      var title = ctx.attr('title');
      said(chart, ctx.t('chart.heatmap') + (title ? ': ' + title : '') + '. ' + ctx.t('heatmap.aria', {
        x: ctx.format(xs.length, 'int'),
        y: ctx.format(ys.length, 'int'),
        low: ctx.format(low, format),
        high: ctx.format(high, format),
        at: showY(ys[top.value[1]]) + ' · ' + showX(xs[top.value[0]]),
      }) + '.');
      if (xs.length < xsAll.length || ys.length < ysAll.length) {
        note(ctx, ctx.t('heatmap.limited', { x: ctx.format(xs.length, 'int'), xs: ctx.format(xsAll.length, 'int'), y: ctx.format(ys.length, 'int'), ys: ctx.format(ysAll.length, 'int') }));
      }
      truncatedNote(ctx, table, true);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-calendar -----------------------------------------------------------

  var DAY_MS = 86400000;
  /** A calendar shows at most a year: its last 371 days (53 weeks). */
  var CALENDAR_DAYS = 371;

  platform.defineComponent('pt-calendar', {
    render: function (ctx) {
      var table = ctx.data();
      var dateCol = ctx.attr('date');
      var valueCol = ctx.attr('value');
      var agg = ctx.attr('aggregate') || 'sum';
      var format = ctx.attr('format');
      addTitle(ctx);
      var byDay = new Map();
      table.rows.forEach(function (r) {
        var d = parseDate(r[dateCol]);
        if (!d) return;
        var key = d.toISOString().slice(0, 10);
        if (!byDay.has(key)) byDay.set(key, []);
        byDay.get(key).push(r);
      });
      if (!byDay.size) return empty(ctx);
      format = fixFormat(ctx, format, table.rows);
      if (format === null) return mixedCurrencies(ctx);
      var days = Array.from(byDay.keys()).sort();
      var first = days[0];
      var last = days[days.length - 1];
      var from = first;
      var cut = (Date.parse(last) - Date.parse(first)) / DAY_MS >= CALENDAR_DAYS;
      if (cut) from = new Date(Date.parse(last) - (CALENDAR_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
      var data = [];
      var low = Infinity;
      var high = -Infinity;
      days.forEach(function (day) {
        if (day < from) return;
        var rows = byDay.get(day);
        var v = ctx.toNumber(ctx.aggregate(rows.map(function (r) { return r[valueCol]; }), agg));
        if (v === null) return;
        data.push({ value: [day, v], rows: rows });
        if (v < low) low = v;
        if (v > high) high = v;
      });
      if (!data.length) return empty(ctx);
      var c = ctx.theme.color;
      var weekday = new Intl.DateTimeFormat(ctx.locale, { weekday: 'narrow', timeZone: 'UTC' });
      var month = new Intl.DateTimeFormat(ctx.locale, { month: 'short', timeZone: 'UTC' });
      var full = new Intl.DateTimeFormat(ctx.locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
      // 7 January 2024 was a Sunday: the names start there, as ECharts reads them.
      var dayNames = [0, 1, 2, 3, 4, 5, 6].map(function (i) { return weekday.format(new Date(Date.UTC(2024, 0, 7 + i))); });
      var monthNames = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(function (i) { return month.format(new Date(Date.UTC(2024, i, 1))); });
      var chart = startChart(ctx);
      if (!chart) return;
      if (!ctx.attr('height')) {
        chart.getDom().style.height = '210px';
        chart.resize();
      }
      var option = baseOption(ctx);
      option.calendar = {
        range: [from, last],
        top: 28,
        left: 30,
        right: 8,
        bottom: 44,
        cellSize: ['auto', 'auto'],
        orient: 'horizontal',
        splitLine: { show: false },
        yearLabel: { show: false },
        dayLabel: { firstDay: 1, nameMap: dayNames, color: c.muted, fontSize: 11 },
        monthLabel: { nameMap: monthNames, color: c.muted, fontSize: 11 },
        itemStyle: { color: c.sunken, borderColor: c.surface, borderWidth: 2 },
      };
      option.visualMap = shadeScale(ctx, low, high, format);
      option.series = [{ type: 'heatmap', coordinateSystem: 'calendar', data: data }];
      option.tooltip.trigger = 'item';
      option.tooltip.formatter = function (p) {
        return esc(full.format(new Date(p.value[0] + 'T00:00:00Z'))) + '<br><strong>' + esc(ctx.format(p.value[1], format, p.data.rows)) + '</strong>';
      };
      chart.setOption(option);
      var top = data.reduce(function (a, b) { return b.value[1] > a.value[1] ? b : a; });
      var title = ctx.attr('title');
      said(chart, ctx.t('chart.calendar') + (title ? ': ' + title : '') + '. ' + ctx.t('calendar.aria', {
        n: ctx.format(data.length, 'int'),
        from: full.format(new Date(from + 'T00:00:00Z')),
        to: full.format(new Date(last + 'T00:00:00Z')),
        top: full.format(new Date(top.value[0] + 'T00:00:00Z')),
        value: ctx.format(top.value[1], format),
      }) + '.');
      if (cut) note(ctx, ctx.t('calendar.limited'));
      truncatedNote(ctx, table, true);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-timeline -----------------------------------------------------------

  var TIMELINE_PEOPLE = 40;

  platform.defineComponent('pt-timeline', {
    render: function (ctx) {
      var table = ctx.data();
      var personCol = ctx.attr('person');
      var startCol = ctx.attr('start');
      var endCol = ctx.attr('end');
      var labelCol = ctx.attr('label');
      var statusCol = ctx.attr('status');
      addTitle(ctx);
      var items = [];
      table.rows.forEach(function (r) {
        var s = parseDate(r[startCol]);
        if (!s) return;
        var e = endCol ? parseDate(r[endCol]) : null;
        items.push({ row: r, person: nameOf(r[personCol]), start: s.getTime(), end: Math.max(s.getTime(), e ? e.getTime() : s.getTime()) });
      });
      if (!items.length) return empty(ctx);
      var peopleAll = [];
      var seen = new Set();
      items.forEach(function (it) {
        if (!seen.has(it.person)) {
          seen.add(it.person);
          peopleAll.push(it.person);
        }
      });
      var people = peopleAll.slice(0, ctx.number('max-people', TIMELINE_PEOPLE));
      var lane = new Map(people.map(function (p, i) { return [p, i]; }));
      items = items.filter(function (it) { return lane.has(it.person); });
      // One colour per status (a legend says which), the largest eight; the rest together.
      var groups = new Map();
      items.forEach(function (it) {
        var k = statusCol ? nameOf(it.row[statusCol]) : '';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(it);
      });
      var names = Array.from(groups.keys()).sort(function (a, b) { return groups.get(b).length - groups.get(a).length; });
      var kept = names.length > MAX_LINES ? names.slice(0, MAX_LINES - 1) : names;
      var series = kept.map(function (k) { return { name: k, items: groups.get(k) }; });
      if (names.length > kept.length) {
        series.push({ name: ctx.t('chart.other'), items: names.slice(kept.length).reduce(function (acc, k) { return acc.concat(groups.get(k)); }, []) });
      }
      var withTime = ctx.kind(startCol) === 'datetime' && items.some(function (it) { return it.start % DAY_MS !== 0 || it.end % DAY_MS !== 0; });
      var when = new Intl.DateTimeFormat(ctx.locale, withTime ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' } : { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      // All in one day: the axis says the hours, the tooltip the day too.
      var oneDay = withTime && items.every(function (it) { return Math.floor(it.start / DAY_MS) === Math.floor(items[0].start / DAY_MS) && it.end - Math.floor(it.start / DAY_MS) * DAY_MS <= DAY_MS; });
      var axisWhen = oneDay ? new Intl.DateTimeFormat(ctx.locale, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) : when;
      var echarts = ctx.libs.echarts;
      var chart = startChart(ctx);
      if (!chart) return;
      if (!ctx.attr('height')) {
        chart.getDom().style.height = Math.max(160, people.length * 32 + (series.length > 1 ? 96 : 64)) + 'px';
        chart.resize();
      }
      var c = ctx.theme.color;
      var colors = seriesColors(ctx, series.length, series.length === 1);
      var option = baseOption(ctx);
      option.xAxis = {
        type: 'time',
        axisLine: { lineStyle: { color: c.line } },
        splitLine: { show: true, lineStyle: { color: c.line } },
        axisLabel: { color: c.muted, hideOverlap: true, formatter: function (v) { return axisWhen.format(new Date(v)); } },
      };
      option.grid.right = 40;
      option.yAxis = {
        type: 'category',
        data: people.map(chartText),
        inverse: true,
        axisTick: { show: false },
        axisLine: { lineStyle: { color: c.line } },
        axisLabel: { color: c.ink, width: 140, overflow: 'truncate' },
      };
      option.grid.top = series.length > 1 ? 36 : 12;
      var bar = function (params, api) {
        var y = api.value(0);
        var a = api.coord([api.value(1), y]);
        var b = api.coord([api.value(2), y]);
        var height = api.size([0, 1])[1] * 0.56;
        var shape = { x: a[0], y: a[1] - height / 2, width: Math.max(b[0] - a[0], 3), height: height };
        var area = params.coordSys;
        var clipped = echarts && echarts.graphic && echarts.graphic.clipRectByRect ? echarts.graphic.clipRectByRect(shape, { x: area.x, y: area.y, width: area.width, height: area.height }) : shape;
        if (!clipped) return null;
        clipped.r = 2;
        return { type: 'rect', transition: ['shape'], shape: clipped, style: api.style() };
      };
      option.series = series.map(function (s, i) {
        return {
          name: chartText(s.name || ctx.attr('title') || personCol),
          type: 'custom',
          renderItem: bar,
          itemStyle: { color: colors[i] },
          encode: { x: [1, 2], y: 0 },
          data: s.items.map(function (it) { return { value: [lane.get(it.person), it.start, it.end], item: it }; }),
        };
      });
      if (series.length > 1) option.legend = legend(ctx);
      option.tooltip.trigger = 'item';
      option.tooltip.formatter = function (p) {
        var it = p.data.item;
        var head = esc(it.person) + (labelCol ? ' · ' + esc(nameOf(it.row[labelCol])) : '');
        var span = esc(when.format(new Date(it.start))) + (it.end > it.start ? ' – ' + esc(when.format(new Date(it.end))) : '');
        return '<strong>' + head + '</strong><br>' + span + (statusCol ? '<br>' + esc(nameOf(it.row[statusCol])) : '');
      };
      chart.setOption(option);
      var title = ctx.attr('title');
      var min = Math.min.apply(null, items.map(function (it) { return it.start; }));
      var max = Math.max.apply(null, items.map(function (it) { return it.end; }));
      said(chart, ctx.t('chart.timeline') + (title ? ': ' + title : '') + '. ' + ctx.t('timeline.aria', {
        n: ctx.format(items.length, 'int'),
        people: ctx.format(people.length, 'int'),
        from: when.format(new Date(min)),
        to: when.format(new Date(max)),
      }) + '.');
      if (people.length < peopleAll.length) note(ctx, ctx.t('timeline.limited', { n: ctx.format(people.length, 'int'), total: ctx.format(peopleAll.length, 'int') }));
      truncatedNote(ctx, table);
      return function () { chart.dispose(); };
    },
  });

  // ---- pt-profile ------------------------------------------------------------

  var PROFILE_LIMIT = 12;

  /** Up to two initials of a name, for the round mark of a profile. */
  function initialsOf(name) {
    var words = String(name).trim().split(/\s+/).filter(Boolean);
    var first = words[0] ? Array.from(words[0])[0] : '';
    var second = words.length > 1 ? Array.from(words[words.length - 1])[0] : '';
    return (first + second).toUpperCase() || '·';
  }

  platform.defineComponent('pt-profile', {
    render: function (ctx) {
      var table = ctx.data();
      var nameCol = ctx.attr('name');
      var subCol = ctx.attr('subtitle');
      var fields = ctx.list('fields');
      var headers = ctx.list('headers');
      var known = columnSet(table);
      var formats = Object.create(null);
      // As in tables, a format for a column the data does not have formats nothing.
      pairs(ctx.list('formats')).forEach(function (p) {
        checkFormat(ctx, known, 'formats', p[1]);
        formats[p[0]] = p[1];
      });
      addTitle(ctx);
      if (!table.rows.length) return empty(ctx);
      var limit = ctx.number('limit', PROFILE_LIMIT);
      var shown = table.rows.slice(0, limit);
      var grid = document.createElement('div');
      grid.className = 'pt-profiles';
      shown.forEach(function (r) {
        var name = nameOf(r[nameCol]);
        var card = document.createElement('article');
        card.className = 'pt-profile';
        var head = document.createElement('div');
        head.className = 'pt-profile-head';
        var mark = document.createElement('span');
        mark.className = 'pt-avatar';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = initialsOf(name);
        var who = document.createElement('div');
        who.className = 'pt-profile-who';
        var title = document.createElement('div');
        title.className = 'pt-profile-name';
        title.textContent = name;
        who.appendChild(title);
        if (subCol && r[subCol] !== null && r[subCol] !== undefined && r[subCol] !== '') {
          var sub = document.createElement('div');
          sub.className = 'pt-profile-sub';
          sub.textContent = String(r[subCol]);
          who.appendChild(sub);
        }
        head.appendChild(mark);
        head.appendChild(who);
        card.appendChild(head);
        if (fields.length) {
          var list = document.createElement('dl');
          list.className = 'pt-profile-fields';
          fields.forEach(function (col, i) {
            var item = document.createElement('div');
            var dt = document.createElement('dt');
            dt.textContent = headers[i] || col;
            var dd = document.createElement('dd');
            dd.textContent = ctx.format(r[col], formats[col], r);
            if (ctx.kind(col) === 'number' || formats[col]) dd.className = 'num';
            if (ctx.mark) ctx.mark(dd, { label: name + ' · ' + (headers[i] || col), column: col, row: r });
            item.appendChild(dt);
            item.appendChild(dd);
            list.appendChild(item);
          });
          card.appendChild(list);
        }
        if (ctx.mark) ctx.mark(card, { label: name, row: r });
        grid.appendChild(card);
      });
      ctx.el.appendChild(grid);
      if (table.rows.length > shown.length) note(ctx, ctx.t('profile.limited', { n: ctx.format(shown.length, 'int'), total: ctx.format(table.rows.length, 'int') }));
      truncatedNote(ctx, table);
    },
  });
})();
