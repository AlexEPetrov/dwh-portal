import type { LineageExportPayload } from './lineageSnapshot';

/** Placeholder in the viewer template. Replaced with the snapshot JSON at download time. */
export const LINEAGE_EXPORT_TOKEN = '__LINEAGE_EXPORT_PAYLOAD__';

const quotedToken = `"${LINEAGE_EXPORT_TOKEN}"`;

export const lineageExportFileName = (title: string) => {
  const safe = title
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${safe || 'lineage'}.html`;
};

/** Insert the snapshot into the self-contained viewer. The token is a quoted string. */
export const renderLineageExportHtml = (template: string, payload: LineageExportPayload) => {
  if (!template.includes(quotedToken)) {
    throw new Error('Шаблон HTML-графа недоступен');
  }
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  return template.split(quotedToken).join(json);
};

export const lineageExportTemplateUrl = () => {
  const base = import.meta.env.BASE_URL || '/';
  return `${base}${base.endsWith('/') ? '' : '/'}lineage-export.html`;
};
