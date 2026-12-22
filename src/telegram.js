import { httpRequest as defaultHttpRequest } from './http.js';

export class TelegramError extends Error {
  constructor(message, { status = 0, description = '', retryAfterMs = null } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.status = status;
    this.description = description;
    this.retryAfterMs = retryAfterMs;
  }
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function buildValidMessage({ code, link, campaign, source, checkedAt } = {}) {
  const lines = [
    '✅ <b>Referral Claude valid!</b>',
    '',
    `🔑 Kode: <code>${escapeHtml(code)}</code>`,
    `🔗 Link: <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`,
  ];
  if (campaign) lines.push(`🏷️ Campaign: <code>${escapeHtml(campaign)}</code>`);
  lines.push(`📥 Sumber: ${source && source !== 'manual' ? escapeHtml(source) : 'input manual'}`);
  lines.push(`🕒 Dicek: ${escapeHtml(checkedAt ?? new Date().toISOString())}`);
  return lines.join('\n');
}

export class TelegramClient {
  constructor({
    token,
    chatIds = [],
    httpRequest = defaultHttpRequest,
    curlBin = 'curl',
    apiBase = 'https://api.telegram.org',
    timeoutMs = 20000,
  } = {}) {
    if (!token) throw new Error('Token bot Telegram belum diisi.');
    if (typeof httpRequest !== 'function') throw new TypeError('TelegramClient membutuhkan httpRequest.');

    this.token = token;
    this.chatIds = chatIds.map(String);
    this.apiBase = String(apiBase).replace(/\/+$/, '');
    this.curlBin = curlBin;
    this.timeoutMs = timeoutMs;
    this.httpRequest = httpRequest;
  }

  async call(method, payload, { timeoutMs = this.timeoutMs } = {}) {
    let response;
    try {
      response = await this.httpRequest({
        url: `${this.apiBase}/bot${this.token}/${method}`,
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
        timeoutMs,
        maxBytes: 2 * 1024 * 1024,
        curlBin: this.curlBin,
      });
    } catch (error) {
      throw new TelegramError(`Request Telegram ${method} gagal: ${error.message}`);
    }

    let data = null;
    try {
      data = JSON.parse(response.body);
    } catch {
      // Ditangani di bawah sebagai respons tidak valid.
    }

    if (!response.ok || !data || data.ok !== true) {
      const description = data?.description ?? `HTTP ${response.status}`;
      const retryAfter = Number(data?.parameters?.retry_after);
      throw new TelegramError(`Telegram ${method} gagal: ${description}`, {
        status: response.status,
        description,
        retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : null,
      });
    }

    return data.result;
  }

  async sendMessage(chatId, text, { parseMode = 'HTML' } = {}) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: parseMode,
      link_preview_options: { is_disabled: true },
    });
  }

  /** Kirim notifikasi kode valid ke semua TELEGRAM_CHAT_ID. */
  async sendValid(valid) {
    const text = buildValidMessage(valid);
    let sent = 0;
    for (const chatId of this.chatIds) {
      await this.sendMessage(chatId, text);
      sent++;
    }
    return sent;
  }

  async getUpdates({ offset = 0, timeoutSec = 25, limit = 20 } = {}) {
    return this.call(
      'getUpdates',
      { offset, timeout: timeoutSec, limit, allowed_updates: ['message'] },
      { timeoutMs: Math.max(this.timeoutMs, (timeoutSec + 15) * 1000) },
    );
  }
}
