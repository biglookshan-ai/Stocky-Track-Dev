// No delivery side effects. The private preview and the scheduler use the same card.
const md = (s) =>
  String(s ?? '—')
    .replace(/[\x00-\x1f]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\*`_\[\]~])/g, '\\$1');
const block = (content) => ({ tag: 'div', text: { tag: 'lark_md', content } });
const time = (at) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(at));

export function movementText(m) {
  const delta = m.delta > 0 ? '+' + m.delta : String(m.delta);
  return (
    m.location + '  ' + (m.after == null ? '—' : m.after - m.delta + ' → ' + m.after) + ' (' + delta + ')'
  );
}
function lineText(line, outcome) {
  const label = line.part ? (line.moves.length ? '组件补调 ' : '组件涉及 ') : '调仓 ';
  const qty = label + (line.moved ?? '?') + '/' + line.qty;
  const noMoves =
    line.moved === 0
      ? '本次未调仓'
      : line.part && outcome === 'stopped'
        ? '未提交补调'
        : line.part && outcome === 'rejected'
          ? '补调被拒绝'
          : '未确认变动，请核对';
  const movements = line.moves.map((m) => {
    const color = m.delta > 0 ? 'green' : 'red';
    return "<font color='" + color + "'>" + md(movementText(m)) + '</font>';
  });
  return [
    '**' + md(line.no) + '. ' + md(line.title) + '**  ·  ' + qty,
    'SKU ' + md(line.sku) + '  ·  Barcode ' + md(line.barcode),
    ...(line.rows
      ? [
          '原订单 ' +
            line.rows.map((x) => '第 ' + md(x.no) + ' 行 × ' + md(x.qty)).join('、') +
            (line.selected?.length ? ' · 调动第 ' + line.selected.map(md).join('、') + ' 行' : ''),
        ]
      : []),
    movements.join('   |   ') || noMoves,
    ...(line.problems || []).map((problem) => '需核对 · ' + md(problem)),
  ].join('\n');
}

export function moveNotice(record, { test = false, shop, handle = 'stock-track-cgp' } = {}) {
  const { orderName, eventId, actor, at, route, lines, issues, adjustments = [] } = record;
  const attention = issues.length > 0;
  const rows = lines.filter((x) => !x.part);
  const parts = lines.length - rows.length;
  const rowCount = rows.reduce((n, x) => n + (x.rows?.length || 1), 0);
  const total = rows.reduce((n, x) => n + x.qty, 0);
  const moved = rows.some((x) => x.moved == null) ? '?' : rows.reduce((n, x) => n + x.moved, 0);
  const status = attention ? '待核对' : '已完成';
  const prefix = test ? '【测试】Stock Track · ' : '';
  const elements = [
    ...(test ? [block('**仅供预览 · 未修改库存**')] : []),
    block(
      '**' +
        md(route) +
        (record.sequence > 1 ? ' · 第 ' + record.sequence + ' 次调仓' : '') +
        '**\n' +
        md(actor) +
        ' · ' +
        time(at) +
        ' UK\n订单 ' +
        rowCount +
        ' 行 · 共 ' +
        total +
        ' 件 · 本次调仓 ' +
        moved +
        ' 件' +
        (parts ? ' · 另列 ' + parts + ' 行组件' : '') +
        (record.outcome === 'applied'
          ? '\nShopify 已处理订单行 · Stock Track 已补调 ' +
            lines.filter((x) => x.part && x.moved).length +
            ' 种组件'
          : ''),
    ),
    ...(attention
      ? [
          block(
            '**' +
              (record.outcome === 'stopped'
                ? 'Stock Track 未提交补调'
                : record.outcome === 'rejected'
                  ? 'Shopify 已拒绝补调'
                  : '补调结果待确认') +
              ' · 请先查流水，避免重复调整**\n' +
              issues
                .map((reason) => {
                  const affected = lines.filter((x) => x.problems?.includes(reason));
                  const skus = affected
                    .slice(0, 3)
                    .map((x) => md([...(x.sku || '第 ' + x.no + ' 行')].slice(0, 40).join('')));
                  return (
                    (skus.length
                      ? skus.join('、') +
                        (affected.length > 3 ? ' 等 ' + affected.length + ' 项' : '') +
                        ' · '
                      : '') + md(reason)
                  );
                })
                .join('\n'),
          ),
        ]
      : []),
  ];
  // Keep every applicable category above the item list on large orders.
  if (record.notes?.length) {
    const groups = new Map();
    for (const note of record.notes) {
      const kind = note.split(' ')[0];
      if (!groups.has(kind)) groups.set(kind, []);
      groups.get(kind).push(note);
    }
    const notes = [];
    for (const [kind, entries] of groups) {
      const first = entries[0];
      notes.push(
        [...first].slice(0, 220).join('') +
          ([...first].length > 220 ? '…' : '') +
          (entries.length > 1 ? '（另有 ' + (entries.length - 1) + ' 项）' : ''),
      );
    }
    const all = record.notes.map(md).join('\n');
    elements.push(
      block(
        '**本次调仓说明**\n' +
          (Buffer.byteLength(all) <= 4800 ? all : notes.map(md).join('\n') + '\n更多明细见完整记录。'),
      ),
    );
  }
  const details = [];
  for (const label of new Set(lines.map((x) => x.source))) {
    const entries = lines.filter((x) => x.source === label);
    details.push({ tag: 'hr' }, block('**' + md(label) + '（' + entries.length + '）**'));
    for (const line of entries) details.push(block(lineText(line, record.outcome)));
  }
  const path =
    'https://admin.shopify.com/store/' +
    encodeURIComponent(shop.replace(/\.myshopify\.com$/, '')) +
    '/apps/' +
    encodeURIComponent(handle) +
    '/history/' +
    encodeURIComponent(eventId);
  const footer = [
    block(
      '**追踪记录**  ·  #' +
        md(eventId) +
        (record.previousAdjustment ? ' · 上次补调 ' + md(record.previousAdjustment) : '') +
        '\n' +
        (adjustments.length
          ? (record.outcome === 'stopped' ? '关联人工调整 · ' : 'Stock Track · ') +
            adjustments.slice(0, 12).map(md).join('、') +
            (adjustments.length > 12 ? '（更多见完整记录）' : '')
          : attention
            ? record.outcome === 'stopped'
              ? 'Stock Track 未提交补调'
              : '未确认补调结果'
            : 'Stock Track 无需补调'),
    ),
    {
      tag: 'action',
      actions: [
        {
          tag: 'button',
          type: 'primary',
          text: { tag: 'plain_text', content: 'View full record' },
          url: path,
        },
      ],
    },
  ];
  // Keep a single receipt even for large orders. All rows are in the linked history.
  const card = {
    config: { wide_screen_mode: true },
    header: {
      template: attention ? 'orange' : 'green',
      title: { tag: 'plain_text', content: prefix + '调仓操作 · ' + orderName + ' · ' + status },
    },
    elements,
  };
  for (const detail of details) {
    if (
      elements.length >= 44 ||
      Buffer.byteLength(JSON.stringify([...elements, detail, ...footer])) > 24000
    ) {
      elements.push(block('订单较长，请打开完整记录查看所有商品。'));
      break;
    }
    elements.push(detail);
  }
  elements.push(...footer);
  return { msg_type: 'interactive', card };
}
