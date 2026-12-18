export function escapeRichMessageHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getDefaultButtonStyle(button) {
  const callbackData = String(button.callback_data ?? '').toLowerCase();
  if (
    callbackData === 'admin:clearactive' ||
    /(?:cancel|delete|remove|clear)(?:_|:|$)/.test(callbackData)
  ) {
    return 'danger';
  }
  if (/(?:confirm|send_broadcast)(?:_|:|$)/.test(callbackData)) {
    return 'success';
  }
  if (callbackData === 'admin:panel' || callbackData.startsWith('u:p:')) {
    return 'link';
  }
  return 'primary';
}

function toRichMessageButton(button) {
  if (!button || typeof button.text !== 'string') {
    throw new TypeError('RichMessage buttons require text.');
  }

  const richButton = { text: button.text };
  if (typeof button.callback_data === 'string') {
    richButton.callback_data = button.callback_data;
  } else if (typeof button.url === 'string') {
    richButton.url = button.url;
  } else {
    throw new TypeError('Only callback and URL buttons are supported by this adapter.');
  }

  const style = button.style ?? getDefaultButtonStyle(button);
  if (!['danger', 'success', 'primary', 'link'].includes(style)) {
    throw new TypeError(`Unsupported RichMessage button style: ${style}`);
  }
  richButton.style = style;

  return richButton;
}

function getButtonRows(replyMarkup) {
  const rows = replyMarkup?.inline_keyboard;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new TypeError('Expected a non-empty inline keyboard.');
  }

  return rows.map((row) => {
    if (!Array.isArray(row) || row.length < 1 || row.length > 8) {
      throw new TypeError('RichMessage button rows must contain 1 to 8 buttons.');
    }
    return row.map(toRichMessageButton);
  });
}

function buttonRowsHtml(rows) {
  return rows.map((row) => {
    const buttons = row.map((button) => {
      const [type, valueName, value] = button.callback_data != null
        ? ['callback_data', 'data', button.callback_data]
        : ['url', 'url', button.url];
      const style = button.style ? ` style="${escapeRichMessageHtml(button.style)}"` : '';
      return `<tg-button type="${type}" ${valueName}="${escapeRichMessageHtml(value)}"${style}>${escapeRichMessageHtml(button.text)}</tg-button>`;
    }).join('');
    return `<tg-button-row>${buttons}</tg-button-row>`;
  }).join('\n');
}

export function createRichMessageWithButtons(richMessage, replyMarkup) {
  if (!richMessage || typeof richMessage !== 'object') {
    throw new TypeError('RichMessage content must be an object.');
  }

  const rows = getButtonRows(replyMarkup);
  const buttonBlocks = rows.map((buttons) => ({ type: 'buttons', buttons }));
  if (Array.isArray(richMessage.blocks)) {
    return { ...richMessage, blocks: [...richMessage.blocks, ...buttonBlocks] };
  }

  const buttonsHtml = buttonRowsHtml(rows);
  if (typeof richMessage.markdown === 'string') {
    return { ...richMessage, markdown: `${richMessage.markdown}\n\n${buttonsHtml}` };
  }
  if (typeof richMessage.html === 'string') {
    return { ...richMessage, html: `${richMessage.html}\n${buttonsHtml}` };
  }

  throw new TypeError('RichMessage content must use markdown, html, or blocks.');
}

export function withRichMessageButtons(params) {
  const rows = params.reply_markup?.inline_keyboard;
  if (!Array.isArray(rows) || rows.length === 0) return params;

  let richMessage = params.rich_message;
  if (richMessage) {
    richMessage = createRichMessageWithButtons(richMessage, params.reply_markup);
  } else {
    if (params.entities?.length) {
      throw new TypeError('Message entities cannot be combined with RichMessage buttons.');
    }

    if (params.parse_mode === 'Markdown') {
      richMessage = createRichMessageWithButtons(
        { markdown: params.text ?? '' },
        params.reply_markup,
      );
    } else if (params.parse_mode === 'HTML') {
      richMessage = createRichMessageWithButtons(
        { html: params.text ?? '' },
        params.reply_markup,
      );
    } else if (params.text != null) {
      if (params.parse_mode != null) {
        throw new TypeError(`Unsupported parse mode for RichMessage buttons: ${params.parse_mode}`);
      }
      const text = escapeRichMessageHtml(params.text).replace(/\r\n|\r|\n/g, '<br/>');
      richMessage = createRichMessageWithButtons(
        { html: `<p>${text}</p>` },
        params.reply_markup,
      );
    } else {
      throw new TypeError('A message with RichMessage buttons requires text or rich_message content.');
    }
  }

  const {
    text,
    parse_mode,
    entities,
    reply_markup,
    disable_web_page_preview,
    link_preview_options,
    ...otherParams
  } = params;
  if (link_preview_options != null) {
    throw new TypeError('RichMessage buttons cannot preserve link_preview_options.');
  }
  return { ...otherParams, rich_message: richMessage };
}
