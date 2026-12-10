import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'vite';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const alias = [
  { find: '@', replacement: path.resolve(webRoot, './src') },
  { find: '@app', replacement: path.resolve(webRoot, './src/app') },
  { find: '@modules', replacement: path.resolve(webRoot, './src/modules') },
  { find: '@shared', replacement: path.resolve(webRoot, './src/shared') },
  { find: '@mocks', replacement: path.resolve(webRoot, './src/mocks') },
  { find: '@common', replacement: path.resolve(webRoot, '../../common') },
  { find: 'plotly.js/dist/plotly', replacement: 'plotly.js-dist' },
];

const quotedToken = '"__LINEAGE_EXPORT_PAYLOAD__"';

type BuiltAsset = { type: 'asset'; fileName: string; source: string | Uint8Array };
type BuiltChunk = { type: 'chunk'; fileName: string; isEntry: boolean; code: string };

const outputFiles = (result: Awaited<ReturnType<typeof build>>): Array<BuiltAsset | BuiltChunk> => {
  const bundles = Array.isArray(result) ? result : [result];
  return bundles.flatMap((item) => ('output' in item ? [...item.output] : [])) as Array<BuiltAsset | BuiltChunk>;
};

/** Bundle the lineage viewer into one HTML file with a quoted snapshot placeholder. */
export const buildLineageExportTemplate = async () => {
  const result = await build({
    configFile: false,
    root: webRoot,
    base: './',
    mode: 'production',
    publicDir: false,
    logLevel: 'warn',
    plugins: [react()],
    resolve: {
      dedupe: ['react', 'react-dom', 'antd', 'ag-grid-community', 'ag-grid-react', '@rjsf/utils'],
      alias,
    },
    build: {
      outDir: path.join(os.tmpdir(), 'dwh-lineage-export'),
      write: false,
      emptyOutDir: false,
      cssCodeSplit: false,
      assetsInlineLimit: 100_000_000,
      modulePreload: false,
      minify: true,
      rollupOptions: {
        input: path.resolve(webRoot, 'lineage-export.html'),
        output: {
          inlineDynamicImports: true,
          format: 'es',
        },
      },
    },
  });
  const files = outputFiles(result);
  const htmlAsset = files.find((item) => item.type === 'asset' && item.fileName.endsWith('.html'));
  const css = files
    .filter((item): item is BuiltAsset => item.type === 'asset' && item.fileName.endsWith('.css'))
    .map((item) => String(item.source))
    .join('\n')
    .replace(/<\/style/gi, '<\\/style');
  const entries = files.filter((item): item is BuiltChunk => item.type === 'chunk');
  const entry = entries.find((item) => item.isEntry) ?? entries[0];
  if (!htmlAsset || htmlAsset.type !== 'asset' || !entry) {
    throw new Error('Сборка HTML-графа не вернула шаблон');
  }
  if (entries.length > 1) {
    throw new Error('Сборка HTML-графа разбилась на несколько скриптов');
  }
  let html = String(htmlAsset.source);
  if (css) {
    html = html.replace('</head>', `<style>${css}</style></head>`);
  }
  html = html.replace(/<link\b[^>]*rel="(?:stylesheet|modulepreload)"[^>]*>/g, '');
  const script = `<script type="module">${entry.code.replace(/<\/script/gi, '<\\/script')}</script>`;
  const replaced = html.replace(/<script\b[^>]*\bsrc="[^"]+"[^>]*>\s*<\/script>/, () => script);
  if (replaced === html || /(?:src|href)="(?:\.\/|\/)?assets\//.test(replaced)) {
    throw new Error('Шаблон HTML-графа ссылается на внешний скрипт');
  }
  if (!replaced.includes(quotedToken)) {
    throw new Error('Шаблон HTML-графа потерял место для данных');
  }
  return replaced;
};

/** Serves and emits the standalone viewer without putting it in the portal bundle. */
export const lineageExportPlugin = (): Plugin => {
  let outDir = path.resolve(webRoot, 'dist');
  let pending: Promise<string> | null = null;

  const template = () => {
    if (!pending) {
      const run = buildLineageExportTemplate();
      pending = run;
      run.catch(() => {
        if (pending === run) pending = null;
      });
    }
    return pending;
  };

  return {
    name: 'lineage-export-template',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    configureServer(server) {
      const invalidate = (file: string) => {
        if (file.includes(`${path.sep}src${path.sep}`) || file.includes(`${path.sep}lineage-export.html`)) {
          pending = null;
        }
      };
      server.watcher.on('change', invalidate);
      void template().catch((error: unknown) => {
        server.config.logger.error(
          error instanceof Error ? error.message : 'Не удалось собрать HTML-граф',
        );
      });
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split('?')[0];
        if (url !== '/lineage-export.html') {
          next();
          return;
        }
        void template()
          .then((html) => {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
          })
          .catch((error: unknown) => {
            res.statusCode = 500;
            res.end(error instanceof Error ? error.message : 'Не удалось собрать HTML-граф');
          });
      });
    },
    async closeBundle() {
      const html = await template();
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'lineage-export.html'), html);
    },
  };
};
