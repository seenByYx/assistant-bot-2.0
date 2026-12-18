export const DONATION_MESSAGE = [
  'Support this bot.',
  '',
  '• UPI: `yxseen.email@oksbi`',
  '• Razorpay: https://razorpay.me/@yxseen',
  '',
  'Thank you.',
].join('\n');

export const DONATION_MESSAGE_OPTIONS = {
  parse_mode: 'Markdown',
  disable_web_page_preview: true,
};

export const DONATION_WIDGET_HTML = `<!doctype html>
<html>
<head>
  <style>
    .card {
      padding: 14px;
      border: 1px solid var(--tg-theme-section-separator-color);
      border-radius: 14px;
      background: var(--tg-theme-secondary-bg-color);
      color: var(--tg-theme-text-color);
    }
    h3 {
      margin-top: 0;
      color: var(--tg-theme-accent-text-color);
    }
    .upi {
      padding: 10px;
      border-radius: 8px;
      background: var(--tg-theme-bg-color);
    }
    .upi-label {
      color: var(--tg-theme-subtitle-text-color);
    }
    code {
      color: var(--tg-theme-link-color);
    }
    button {
      width: 100%;
      padding: 12px;
      border: 0;
      border-radius: 10px;
      background: var(--tg-theme-button-color);
      color: var(--tg-theme-button-text-color);
      font: inherit;
    }
    .thanks {
      color: var(--tg-theme-hint-color);
    }
  </style>
</head>
<body>
  <div class="card">
    <h3>Support EchoPortal</h3>
    <p>Pick a way to support this bot.</p>
    <div class="upi">
      <strong class="upi-label">UPI ID</strong><br>
      <code>yxseen.email@oksbi</code>
    </div>
    <p><button onclick="TelegramWidget.openLink('https://razorpay.me/@yxseen')">Donate with Razorpay</button></p>
    <p class="thanks">Thank you.</p>
  </div>
</body>
</html>`;
