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
function lineText(line) {
  const qty = (line.part ? '组件调仓 ' : '调仓 ') + (line.moved ?? '?') + '/' + line.qty;
  const movements = line.moves.map((m) => {
    const color = m.delta > 0 ? 'green' : 'red';
    return "<font color='" + color + "'>" + md(movementText(m)) + '</font>';
  });
  return [
    '**' + md(line.no) + '. ' + md(line.title) + '**  ·  ' + qty,
    'SKU ' + md(line.sku) + '  ·  Barcode ' + md(line.barcode),
    movements.join('   |   ') || (line.moved === 0 ? '本次未调仓' : '未确认变动，请核对'),
  ].join('\n');
}

export function moveNotice(record, { test = false, shop, handle = 'stock-track-cgp' } = {}) {
  const { orderName, eventId, actor, at, route, lines, issues, adjustments = [] } = record;
  const attention = issues.length > 0;
  const rows = lines.filter((x) => !x.part);
  const parts = lines.length - rows.length;
  const total = rows.reduce((n, x) => n + x.qty, 0);
  const moved = rows.some((x) => x.moved == null) ? '?' : rows.reduce((n, x) => n + x.moved, 0);
  const status = attention ? '待核对' : '已完成';
  const prefix = test ? '【测试】Stock Track · ' : '';
  const elements = [
    ...(test
      ? [block('**仅供预览 · 模拟自动补调，未修改库存**\n原单组件已由员工通过 A0053、A0054 处理。')]
      : []),
    block(
      '**' +
        md(route) +
        (record.sequence > 1 ? ' · 第 ' + record.sequence + ' 次调仓' : '') +
        '**\n' +
        md(actor) +
        ' · ' +
        time(at) +
        ' UK\n订单 ' +
        rows.length +
        ' 行 · 共 ' +
        total +
        ' 件 · 本次调仓 ' +
        moved +
        ' 件' +
        (parts ? ' · 另列 ' + parts + ' 行组件' : ''),
    ),
    ...(attention ? [block('**请先核对流水，避免重复调整**\n' + issues.map(md).join('\n'))] : []),
  ];
  const details = [];
  for (const label of new Set(lines.map((x) => x.source))) {
    const entries = lines.filter((x) => x.source === label);
    details.push({ tag: 'hr' }, block('**' + md(label) + '（' + entries.length + '）**'));
    for (const line of entries) details.push(block(lineText(line)));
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
          ? 'Stock Track · ' + adjustments.map(md).join('、')
          : attention
            ? '未确认补调结果'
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
