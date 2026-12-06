/* gauge: a figure on a half-circle dial (platform contract 1). An example of a plugin of the gallery. */
(function () {
  var SVG = 'http://www.w3.org/2000/svg';

  function el(name, attrs) {
    var node = document.createElementNS(SVG, name);
    Object.keys(attrs).forEach(function (k) { node.setAttribute(k, String(attrs[k])); });
    return node;
  }

  /** A point of the dial, from its share (0 at the left end, 1 at the right). */
  function point(share, radius) {
    var angle = Math.PI * (1 - share);
    return { x: 100 + radius * Math.cos(angle), y: 100 - radius * Math.sin(angle) };
  }

  /** The arc of the dial from 0 to a share, as an SVG path. */
  function arc(share, radius) {
    var start = point(0, radius);
    var end = point(share, radius);
    return 'M ' + start.x.toFixed(2) + ' ' + start.y.toFixed(2) + ' A ' + radius + ' ' + radius + ' 0 0 1 ' + end.x.toFixed(2) + ' ' + end.y.toFixed(2);
  }

  window.platform.defineComponent('pt-gauge', {
    render: function (ctx) {
      var table = ctx.data();
      var column = ctx.attr('value');
      var format = ctx.attr('format') || 'num';
      if (!table.columns.some(function (c) { return c.name === column; })) return ctx.showError('value: "' + column + '" is not a column of the data.');
      if (!ctx.isFormat(format)) return ctx.showError('format: "' + format + '" is not a format.');
      if (!table.rows.length) {
        var empty = document.createElement('p');
        empty.className = 'muted small';
        empty.textContent = ctx.t('data.empty');
        ctx.el.appendChild(empty);
        return;
      }
      var value = ctx.toNumber(ctx.aggregate(table.rows.map(function (r) { return r[column]; }), 'sum')) || 0;
      var max = ctx.number('max', 100);
      var target = ctx.attr('target') ? ctx.number('target', 0) : null;
      var share = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
      var label = ctx.attr('label') || column;
      var text = ctx.format(value, format, table.rows);

      var box = document.createElement('div');
      box.className = 'kpi';
      box.style.cssText = 'display: flex; flex-direction: column; align-items: center; gap: 2px';
      var title = document.createElement('span');
      title.className = 'kpi-label';
      title.textContent = label;

      var svg = el('svg', { viewBox: '0 0 200 112', width: '100%', role: 'img', 'aria-label': label + ': ' + text + ' / ' + ctx.format(max, format) });
      svg.style.maxWidth = '260px';
      svg.appendChild(el('path', { d: arc(1, 80), fill: 'none', stroke: ctx.theme.color.sunken, 'stroke-width': 16, 'stroke-linecap': 'butt' }));
      if (share > 0) svg.appendChild(el('path', { d: arc(share, 80), fill: 'none', stroke: ctx.theme.single, 'stroke-width': 16, 'stroke-linecap': 'butt' }));
      if (target !== null && max > 0) {
        var t = Math.max(0, Math.min(1, target / max));
        var inner = point(t, 68);
        var outer = point(t, 94);
        svg.appendChild(el('line', { x1: inner.x, y1: inner.y, x2: outer.x, y2: outer.y, stroke: ctx.theme.color.ink, 'stroke-width': 2.5 }));
      }
      var figure = el('text', { x: 100, y: 92, 'text-anchor': 'middle', 'font-size': 26, 'font-weight': 600, fill: ctx.theme.color.ink });
      figure.textContent = text;
      svg.appendChild(figure);
      [[0, 0], [1, max]].forEach(function (end) {
        var p = point(end[0], 80);
        var tick = el('text', { x: p.x, y: 110, 'text-anchor': 'middle', 'font-size': 10, fill: ctx.theme.color.muted });
        tick.textContent = ctx.format(end[1], format);
        svg.appendChild(tick);
      });
      box.append(title, svg);
      if (target !== null) {
        var note = document.createElement('span');
        note.className = 'muted small';
        note.textContent = (value >= target ? '✓ ' : '') + ctx.t('gauge.target', { value: ctx.format(target, format) }, 'Target: {value}');
        box.appendChild(note);
      }
      ctx.el.appendChild(box);
      // A person can select the figure and ask about it.
      ctx.mark(svg, { label: label, column: column });
    },
  });
})();
