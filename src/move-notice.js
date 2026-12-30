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
const reasons = {
  '上次调仓记录发生变化，需核对上次补调': 'The previous warehouse move changed. Check its adjustment.',
  '组件有其他调整或处理中记录，请核对两仓流水':
    'Another adjustment affects these components. Check both warehouses.',
  '提交前组件库存发生变化，请重新核对两仓余额':
    'Component stock changed before submission. Check both balances.',
  '发现关联的人工调整，已停止自动补调':
    'A manual adjustment is linked to this order. Automatic adjustment stopped.',
  调仓超过一小时或时间异常: 'The move is over an hour old or its timestamp is invalid.',
  '负库存调仓功能启用前的记录，请核对原流水':
    'This move predates support for negative stock. Check the original entries.',
  '核对期间订单或调仓流水有更新，请检查最后一次改仓':
    'The order or stock history changed during verification. Check the latest move.',
  'Shopify 拒绝补调，库存未确认': 'Shopify rejected the adjustment. Check the current balance.',
  '补调结果未确认，先查调整单和两仓流水': 'The adjustment is unconfirmed. Check both warehouses first.',
  '无法完成核对，未执行自动补调': 'Verification stopped before Stock Track submitted an adjustment.',
  '任务中断，需检查实际流水，请勿重复扣减':
    'Processing was interrupted. Check the stock history before taking action.',
  '等待 Shopify 流水超时，请先核实调整单':
    'Shopify history is still incomplete. Check the adjustment before taking action.',
  '调整单与 Shopify 流水不一致，请核对两仓':
    'The adjustment and Shopify history do not match. Check both warehouses.',
  '原订单行编号重复、缺失或数量无效': 'Order line IDs are missing or repeated, or the quantity is invalid.',
  '重复商品的选项、SKU 或套装配方不一致': 'Repeated items have different variants, SKUs or kit contents.',
  重复商品合计数量无效: 'The total quantity of repeated items is invalid.',
  '调仓仓库不完整或不属于 UK 与 CN': 'This move does not identify a UK and CN warehouse pair.',
  '未能核对 Shopify 订单': 'The Shopify order could not be verified.',
  请核对订单编号: 'Check the order number.',
  无法读取下单时套装明细: 'The original kit contents could not be read.',
  '重复商品行合并功能启用前的调仓，请核对原记录': 'This move predates support for repeated items.',
  订单行重复或两仓占用流水不完整: 'Order lines overlap or allocation entries are incomplete.',
  套装组件或用量不明确: 'Kit components or quantities are unclear.',
  下单时与当前套装清单缺失或不一致: 'The original or current kit contents are missing or differ.',
  '共用组件的 SKU 或条码不一致': 'Shared component SKUs or barcodes differ.',
  '订单内存在嵌套套装，需检查组件层级': 'Check the components of the nested kits.',
  '组件在多处出现，需核对分摊': 'Check the allocation of shared components.',
  调仓流水与订单商品不匹配: 'The warehouse move does not match the order items.',
  订单时间线与调仓流水不唯一或不一致: 'The order timeline and stock entries do not identify a unique move.',
  原套装不在当前订单中: 'The original kit is missing from the current order.',
  '有套装扣减，缺少原订单组件表': 'The original component list is missing for a kit deduction.',
  订单含有无法核对的库存项: 'The order includes items with unverified stock tracking.',
  '订单已取消，请核对取消及库存退回流水': 'The order was cancelled. Check the restocking entries.',
  '订单已发货，请核对履约流水': 'This order has been fulfilled. Check its fulfilment history.',
  '订单已部分发货，请核对剩余未发数量': 'Partially fulfilled. Check the remaining quantities.',
  '订单履约状态异常，需核对未发数量': 'Check the fulfilment status and remaining quantities.',
  '订单商品或数量已修改，请核对原始扣减': 'The order was edited. Check the original deductions.',
  本单还有其他库存操作: 'Other stock changes are linked to the order.',
  '追加商品已有人工调整，请检查是否重复扣减':
    'Shopify moved the added items. Check the linked manual adjustment for a possible duplicate deduction.',
  '未核实另售组件的 Shopify 原始占用': 'The original allocation of the separate item is unconfirmed.',
  套装原始订单占用不匹配: 'The original kit allocation does not match.',
  发现清单以外的套装组件流水: 'There are extra kit component entries.',
  '未确认 Bundles.app 在原发货仓的组件扣减': 'The original Bundles.app deduction is unconfirmed.',
  '另售商品与套装组件的库存编号或 SKU 不一致': 'The separate item and kit component IDs or SKUs differ.',
  '不同选项关联同一库存编号，请核对': 'Different variants share an inventory ID.',
  '双向功能启用前的调仓，仅核对原记录': 'This move predates support for both directions.',
  '本次处理完成前已再次改仓，请核对最终仓库和组件流水':
    'The warehouse changed again during processing. Check the final location.',
  '调仓时间线或历次记录不完整，请核对两仓流水': 'Move history is incomplete. Check both warehouses.',
  本次调仓数量超出该套装在原仓的占用数量:
    'The quantity exceeds the kit allocation at the original warehouse.',
  '组件编号、库存跟踪或嵌套关系异常': 'Check the component ID, tracking status and nested kits.',
  '另售组件的两仓余额或更新时间与 Shopify 调仓流水不一致':
    'The separate item balance or timestamp differs from the Shopify move.',
  '共用组件的调仓流水发生变化，请核对两仓':
    'Shared component history changed during verification. Check both warehouses.',
  '共用组件的调仓流水未能及时核实，请核对两仓':
    'Shared component verification timed out. Check both warehouses.',
  '共用组件存在未核实或其他库存调整，请核对两仓':
    'A shared component has an unverified or unrelated adjustment. Check both warehouses.',
  '组件仓位未启用、库存已变动或两端数据不一致':
    'The warehouse is inactive or the stock records have changed.',
  组件变动重复或数量超过单次限制: 'Duplicate component changes or too many adjustments in one request.',
};
function reasonText(text) {
  const previous = /^历史调仓 #(\d+)/.exec(text);
  return previous
    ? 'Previous move #' + previous[1] + ' is unconfirmed.'
    : reasons[text] || 'Check the full adjustment record for details.';
}
const sourceNames = {
  本次未调仓: 'Not moved',
  待核对: 'Needs review',
  'Shopify 自动处理': 'Handled by Shopify',
  'Stock Track 自动补调': 'Components adjusted by Stock Track',
  '仅调仓流水 · 待核对': 'Stock history only',
};
function englishNotes(r) {
  const notes = [];
  if (r.addedSkus?.length)
    notes.push('Added items verified against both warehouses · ' + r.addedSkus.join(', '));
  if (r.separateOnly) notes.push('Only the added items moved. No kit components needed adjustment.');
  for (const line of r.lines) {
    const label = line.sku || 'line ' + line.no;
    if (line.rows)
      notes.push(
        'Repeated item ' +
          label +
          ' · Lines ' +
          line.rows.map((x) => x.no).join(', ') +
          ' · Moved ' +
          (line.moved ?? '?') +
          ' of ' +
          line.qty,
      );
    if (line.terms?.length > 1) {
      const terms = line.terms.map(
        (t) =>
          (t.sku || 'Line ' + t.parent) +
          ' ' +
          (r.lines.find((x) => x.no === t.parent)?.moved ?? '?') +
          ' × ' +
          t.per,
      );
      notes.push(
        'Shared component ' + label + ' · ' + terms.join(' + ') + ' = ' + (line.moved ?? '?') + ' units',
      );
    }
    if (line.direct)
      notes.push(
        'Separate item ' +
          label +
          ' · Shopify order line ' +
          (r.lines.find((x) => x.no === line.direct)?.moved ?? '?') +
          ' · In kits ' +
          (line.moved ?? '?'),
      );
  }
  for (const note of r.notes || []) {
    if (note.startsWith('部分发货')) notes.push('Partially fulfilled. Check the remaining order lines.');
    if (note.startsWith('关联人工调整'))
      notes.push(
        'Manual adjustments · ' +
          (note.match(/A\d+(?:-\d+)?/g) || []).join(', ') +
          ' · Only separate items moved.',
      );
  }
  return notes;
}

function lineText(line, outcome) {
  const label = line.part ? (line.moves.length ? 'Adjusted ' : 'Component quantity ') : 'Moved ';
  const qty = label + (line.moved ?? '?') + '/' + line.qty;
  const noMoves =
    line.moved === 0
      ? 'Not moved'
      : line.part && outcome === 'stopped'
        ? 'No adjustment submitted'
        : line.part && outcome === 'rejected'
          ? 'Adjustment rejected'
          : 'Change unconfirmed';
  const movements = line.moves.map((m) => {
    const color = m.delta > 0 ? 'green' : 'red';
    return "<font color='" + color + "'>" + md(movementText(m)) + '</font>';
  });
  return [
    '**' + md(line.no) + '. ' + md(line.title) + '**  ·  ' + qty,
    'SKU ' + md(line.sku) + '  ·  Barcode ' + md(line.barcode),
    ...(line.rows
      ? [
          'Order ' +
            line.rows.map((x) => 'Line ' + md(x.no) + ' × ' + md(x.qty)).join(', ') +
            (line.selected?.length ? ' · Moved lines ' + line.selected.map(md).join(', ') : ''),
        ]
      : []),
    movements.join('   |   ') || noMoves,
    ...(line.problems || []).map((problem) => 'Check · ' + md(reasonText(problem))),
  ].join('\n');
}

export function moveNotice(record, { test = false, shop, handle = 'stock-track-cgp' } = {}) {
  const { orderName, eventId, actor, at, route, lines, issues, adjustments = [] } = record;
  const attention = issues.length > 0 || record.outcome === 'verifying';
  const correction = Boolean(record.verification?.previous && record.outcome === 'applied' && !attention);
  const summaries = englishNotes(record);
  const rows = lines.filter((x) => !x.part);
  const parts = lines.length - rows.length;
  const rowCount = rows.reduce((n, x) => n + (x.rows?.length || 1), 0);
  const total = rows.reduce((n, x) => n + x.qty, 0);
  const moved = rows.some((x) => x.moved == null) ? '?' : rows.reduce((n, x) => n + x.moved, 0);
  const status = attention ? 'Needs review' : 'Completed';
  const prefix = test ? '[Test] Stock Track · ' : correction ? 'Correction · ' : '';
  const elements = [
    ...(test ? [block('**Preview only · No stock changes**')] : []),
    ...(correction
      ? [
          block(
            '**Verified complete. No manual adjustment needed.**\nThis replaces the earlier review alert. Shopify recorded the stock changes once.',
          ),
        ]
      : []),
    block(
      '**' +
        md(route === '仓库待核对' ? 'Warehouse to verify' : route) +
        (record.sequence > 1 ? ' · Move ' + record.sequence : '') +
        '**\n' +
        md(actor) +
        ' · ' +
        time(at) +
        ' UK\nOrder lines ' +
        rowCount +
        ' · Units ' +
        total +
        ' · Moved ' +
        moved +
        (parts ? ' · Component lines ' + parts : '') +
        (record.verification?.source === 'shopifyql'
          ? '\nVerified against Shopify history · ' + time(record.verification.occurredAt) + ' UK'
          : ''),
    ),
    ...(attention
      ? [
          block(
            '**' +
              (record.outcome === 'stopped'
                ? 'Stock Track did not submit an adjustment'
                : record.outcome === 'rejected'
                  ? 'Shopify rejected the adjustment'
                  : 'Adjustment unconfirmed') +
              ' · Check stock history before making any changes.**\n' +
              issues
                .map((reason) => {
                  const affected = lines.filter((x) => x.problems?.includes(reason));
                  const skus = affected
                    .slice(0, 3)
                    .map((x) => md([...(x.sku || 'line ' + x.no)].slice(0, 40).join('')));
                  return (
                    (skus.length
                      ? skus.join(', ') +
                        (affected.length > 3 ? ' and ' + (affected.length - 3) + ' more' : '') +
                        ' · '
                      : '') + md(reasonText(reason))
                  );
                })
                .join('\n'),
          ),
        ]
      : []),
  ];
  // Keep every applicable category above the item list on large orders.
  if (summaries.length) {
    const groups = new Map();
    for (const note of summaries) {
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
          (entries.length > 1 ? ' (+' + (entries.length - 1) + ' more)' : ''),
      );
    }
    const all = summaries.map(md).join('\n');
    elements.push(
      block(
        '**Move details**\n' +
          (Buffer.byteLength(all) <= 4800
            ? all
            : notes.map(md).join('\n') + '\nOpen the full record for further details.'),
      ),
    );
  }
  const details = [];
  for (const label of new Set(lines.map((x) => x.source))) {
    const entries = lines.filter((x) => x.source === label);
    details.push(
      { tag: 'hr' },
      block('**' + md(sourceNames[label] || 'Check the full record') + ' (' + entries.length + ')**'),
    );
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
      '**Record**  ·  #' +
        md(eventId) +
        (record.previousAdjustment ? ' · Previous adjustment ' + md(record.previousAdjustment) : '') +
        '\n' +
        (adjustments.length
          ? (record.outcome === 'stopped' ? 'Manual adjustments · ' : 'Stock Track · ') +
            adjustments.slice(0, 12).map(md).join(', ') +
            (adjustments.length > 12 ? ' (see full record)' : '')
          : attention
            ? record.outcome === 'stopped'
              ? 'Stock Track did not submit an adjustment'
              : 'Adjustment unconfirmed'
            : 'No Stock Track adjustment required'),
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
      title: { tag: 'plain_text', content: prefix + 'Warehouse move · ' + orderName + ' · ' + status },
    },
    elements,
  };
  for (const detail of details) {
    if (
      elements.length >= 44 ||
      Buffer.byteLength(JSON.stringify([...elements, detail, ...footer])) > 24000
    ) {
      elements.push(block('Open the full record to see all items.'));
      break;
    }
    elements.push(detail);
  }
  elements.push(...footer);
  return { msg_type: 'interactive', card };
}
