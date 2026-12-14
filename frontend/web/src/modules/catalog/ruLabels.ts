/** Russian display names for catalog vocabulary shown on the lineage screens. */

const ASSET_LABELS: Record<string, string> = {
  SCHEMA: 'Схема',
  TABLE: 'Таблица',
  VIEW: 'Представление',
  MATERIALIZED_VIEW: 'Материализованное представление',
  MAT_VIEW: 'Материализованное представление',
  DATA_SOURCE: 'Источник данных',
  SOURCE: 'Источник данных',
  EXTRACTION_SOURCE: 'Источник загрузки',
  EXTRACT: 'Загрузка',
  STORAGE_LOCATION: 'Хранилище',
  STORAGE: 'Хранилище',
  PROCESS: 'Обработка',
};

const COLLECTOR_LABELS: Record<string, string> = {
  catalog: 'Каталог',
  changes: 'Изменения',
  extraction_registry: 'Источники загрузки',
  postgres_sql: 'Связи таблиц и представлений',
  python_modules: 'Обработка данных',
  storage: 'Хранение',
};

const STATUS_LABELS: Record<string, string> = {
  SUCCESS: 'Обновлено',
  PARTIAL: 'Обновлено частично',
  FAILED: 'Ошибка обновления',
  STALE: 'Требует обновления',
};

export const ruAssetLabel = (type: string): string => ASSET_LABELS[type] || 'Объект данных';
export const ruCollector = (name: string): string => COLLECTOR_LABELS[name] || 'Сведения о каталоге';
export const ruStatus = (status: string): string => STATUS_LABELS[status] || 'Нет сведений';

/** Short type names used on the object-relations cards. */
const CARD_TYPE_LABELS: Record<string, string> = {
  TABLE: 'Таблица',
  VIEW: 'Представление',
  MATERIALIZED_VIEW: 'Материализованное представление',
  SCHEMA: 'Схема',
  PROCESS: 'Процесс',
  DATA_SOURCE: 'Источник',
  EXTRACTION_SOURCE: 'Источник загрузки',
  STORAGE_LOCATION: 'Хранилище',
};
export const ruCardType = (type: string): string => CARD_TYPE_LABELS[type] || type;
