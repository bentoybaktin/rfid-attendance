// Monthly attendance line chart: X axis = student number (1-30),
// Y axis = day of the month. One line per attendance status.
// Built with DOM APIs so student names never need HTML escaping.
(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const MAX_STUDENTS = 30;
  const CHART_WIDTH = 1120;
  const CHART_HEIGHT = 648;
  const PAD_LEFT = 54;
  const PAD_RIGHT = 26;
  const PAD_TOP = 26;
  const PAD_BOTTOM = 70;
  const PLOT_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
  const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

  const SERIES = [
    { key: 'present', label: 'On time', className: 'on-time', dotRadius: 2.6 },
    { key: 'late', label: 'Late', className: 'late', dotRadius: 4 },
    { key: 'half_day', label: 'Half day', className: 'half-day', dotRadius: 4, dashed: true },
    { key: 'absent', label: 'Absent', className: 'absent', dotRadius: 4 },
  ];

  function svgNode(name, attrs) {
    const node = document.createElementNS(SVG_NS, name);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        if (attrs[key] === undefined || attrs[key] === null) continue;
        node.setAttribute(key, String(attrs[key]));
      }
    }
    return node;
  }

  function svgText(x, y, content, className, anchor) {
    const node = svgNode('text', { x, y, class: className, 'text-anchor': anchor || 'middle' });
    node.textContent = content;
    return node;
  }

  function studentX(studentNumber) {
    return PAD_LEFT + ((studentNumber - 1) / (MAX_STUDENTS - 1)) * PLOT_WIDTH;
  }

  function dayY(day, daysInMonth) {
    if (daysInMonth <= 1) return PAD_TOP + PLOT_HEIGHT / 2;
    return PAD_TOP + PLOT_HEIGHT - ((day - 1) / (daysInMonth - 1)) * PLOT_HEIGHT;
  }

  function buildGrid(daysInMonth) {
    const grid = svgNode('g', { class: 'as-grid' });
    for (let day = 1; day <= daysInMonth; day += 1) {
      const y = dayY(day, daysInMonth);
      grid.appendChild(svgNode('line', {
        class: 'as-gridline',
        x1: PAD_LEFT,
        y1: y,
        x2: PAD_LEFT + PLOT_WIDTH,
        y2: y,
      }));
      grid.appendChild(svgText(PAD_LEFT - 10, y + 3.5, String(day), 'as-day-label', 'end'));
    }
    for (let student = 1; student <= MAX_STUDENTS; student += 1) {
      const x = studentX(student);
      grid.appendChild(svgNode('line', {
        class: 'as-gridline as-gridline-vertical',
        x1: x,
        y1: PAD_TOP,
        x2: x,
        y2: PAD_TOP + PLOT_HEIGHT,
      }));
      grid.appendChild(svgText(
        x,
        PAD_TOP + PLOT_HEIGHT + 20,
        String(student),
        'as-student-label',
        'middle'
      ));
    }
    return grid;
  }

  function pointsFor(student, key, daysInMonth) {
    return (student.days || [])
      .filter((entry) => entry.status === key)
      .map((entry) => ({
        x: studentX(student.index),
        y: dayY(entry.day, daysInMonth),
        day: entry.day,
      }));
  }

  function buildSeries(series, students, daysInMonth) {
    const group = svgNode('g', {
      class: `as-series ${series.className}`,
      'aria-label': series.label,
    });
    const pathParts = [];
    for (const student of students) {
      const points = pointsFor(student, series.key, daysInMonth);
      points.forEach((point, index) => {
        pathParts.push(`${index === 0 ? 'M' : 'L'} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`);
      });
      for (const point of points) {
        const dot = svgNode('circle', {
          class: `as-dot ${series.className}`,
          cx: point.x.toFixed(1),
          cy: point.y.toFixed(1),
          r: series.dotRadius,
        });
        const title = svgNode('title');
        title.textContent =
          `Student ${student.index} - ${student.display_name} (Grade ${student.grade}-${student.section}): ` +
          `day ${point.day} - ${series.label.toLowerCase()}`;
        dot.appendChild(title);
        group.appendChild(dot);
      }
    }
    if (pathParts.length > 1) {
      const path = svgNode('path', {
        class: `as-line ${series.className}`,
        d: pathParts.join(' '),
        fill: 'none',
      });
      if (series.dashed) path.setAttribute('stroke-dasharray', '6 5');
      group.insertBefore(path, group.firstChild);
    }
    return group;
  }

  function buildAxisTitles(daysInMonth) {
    const group = svgNode('g', { class: 'as-axis-titles' });
    group.appendChild(svgText(
      PAD_LEFT + PLOT_WIDTH / 2,
      CHART_HEIGHT - 24,
      'Student number (1-30)',
      'as-axis-label',
      'middle'
    ));
    const yTitle = svgText(0, 0, 'Day of the month', 'as-axis-label', 'middle');
    yTitle.setAttribute('transform', `translate(16, ${PAD_TOP + PLOT_HEIGHT / 2}) rotate(-90)`);
    group.appendChild(yTitle);
    return group;
  }

  function buildLegend() {
    const legend = document.createElement('ul');
    legend.className = 'as-legend';
    for (const series of SERIES) {
      const item = document.createElement('li');
      const swatch = document.createElement('span');
      swatch.className = `as-legend-swatch ${series.className}${series.dashed ? ' dashed' : ''}`;
      const label = document.createElement('span');
      label.textContent = series.label;
      item.append(swatch, label);
      legend.appendChild(item);
    }
    return legend;
  }

  function describe(monthLabel, students, totals, daysInMonth) {
    const parts = students.map((student) =>
      `student ${student.index} (${student.display_name}): ${student.present} on time, ` +
      `${student.late} late, ${student.half_day} half day, ${student.absent} absent`
    );
    return `Attendance line chart for ${monthLabel}, ${daysInMonth} days. ` +
      `Month totals: ${totals.present} on time, ${totals.late} late, ${totals.half_day} half day, ` +
      `${totals.absent} absent. ${parts.join('; ')}`;
  }

  function renderHeader(monthLabel, totalSchoolDays) {
    const header = document.createElement('div');
    header.className = 'as-chart-head';
    const title = document.createElement('strong');
    title.textContent = monthLabel;
    const note = document.createElement('span');
    note.className = 'muted';
    note.textContent = totalSchoolDays === 1
      ? '1 school day recorded this month'
      : `${totalSchoolDays} school days recorded this month`;
    header.append(title, note);
    return header;
  }

  function renderAttendanceLineChart(container, model) {
    const { monthLabel, daysInMonth, totalSchoolDays, totals, students } = model;
    container.replaceChildren();
    container.appendChild(renderHeader(monthLabel, totalSchoolDays));

    const svg = svgNode('svg', {
      class: 'as-svg',
      viewBox: `0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`,
      role: 'img',
      'aria-label': describe(monthLabel, students, totals, daysInMonth),
    });
    svg.appendChild(buildGrid(daysInMonth));
    for (const series of SERIES) {
      if (series.key === 'present') continue;
      svg.appendChild(buildSeries(series, students, daysInMonth));
    }
    svg.appendChild(buildSeries(SERIES[0], students, daysInMonth));
    svg.appendChild(buildAxisTitles(daysInMonth));

    const scroll = document.createElement('div');
    scroll.className = 'as-scroll';
    scroll.appendChild(svg);
    container.appendChild(scroll);
    container.appendChild(buildLegend());
  }

  window.renderAttendanceLineChart = renderAttendanceLineChart;
})();
