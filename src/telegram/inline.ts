/**
 * src/telegram/inline.ts — текст и inline-клавиатуры для уведомлений (F2-3).
 *
 * payload — тот же JSON, что и в notifications.payload (F2-2:
 * 'scraped_item' / 'source_silent'). callback_data кодирует действие:
 *   'scraped:<item_id>:(import|ignore)' -> src/telegram/handlers.ts
 * (ImportService.confirm — те же решения, что POST /v1/scraped/:id).
 */
export type InlineKeyboard = Array<Array<{ text: string; callback_data: string }>>;

/** Inline-клавиатура для payload; null — сообщение без кнопок. */
export function inlineForPayload(payload: Record<string, unknown>): InlineKeyboard | null {
  if (payload.type === "scraped_item" && typeof payload.item_id === "string") {
    const id = payload.item_id;
    return [
      [
        { text: "✅ Импорт", callback_data: `scraped:${id}:import` },
        { text: "❌ Игнор", callback_data: `scraped:${id}:ignore` },
      ],
    ];
  }
  return null;
}

/** Человекочитаемый текст уведомления по payload. */
export function textForPayload(payload: Record<string, unknown>): string {
  if (payload.type === "scraped_item") {
    const title = typeof payload.title === "string" ? payload.title : "(без названия)";
    const source = typeof payload.source_title === "string" ? payload.source_title : "";
    const kind = typeof payload.item_kind === "string" ? payload.item_kind : "";
    const conf = typeof payload.confidence === "number" ? payload.confidence.toFixed(2) : "?";
    return `📥 Новый элемент: ${title}\nИсточник: ${source}\nТип: ${kind}, уверенность ${conf}`;
  }
  if (payload.type === "source_silent") {
    const title = typeof payload.title === "string" ? payload.title : "(без названия)";
    return `⚠️ Источник молчит: ${title}\nПоследний успешный обход: ${String(payload.last_checked_at ?? "неизвестно")}`;
  }
  return `🔔 ${JSON.stringify(payload)}`;
}
