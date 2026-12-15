import { useOptionalThemeMode } from '@asset-management/app-shell/theme';
import { createAppTheme } from '@asset-management/ui-kit/theme';
import { ConfigProvider, theme } from 'antd';
import type { CSSProperties, ReactNode } from 'react';

const LIGHT_THEME = createAppTheme('light');
const DARK_THEME = createAppTheme('dark');

/**
 * Scope of the steel presentation. Inside the portal it also
 * cancels the shell padding.
 */
const LineageFrame = ({ children, portal = false, followTheme = false }: { children: ReactNode; portal?: boolean; followTheme?: boolean }) => {
  const mode = useOptionalThemeMode();
  const dark = followTheme && mode?.resolvedMode === 'dark';
  // The shell pads its content area; the frame grows back over that padding.
  const { token } = theme.useToken();
  const style = portal ? ({ '--lineage-shell-pad': `${token.paddingLG}px` } as CSSProperties) : undefined;
  return (
    <ConfigProvider theme={dark ? DARK_THEME : LIGHT_THEME}>
      <div id="lineage-root" data-lineage-theme={dark ? 'dark' : undefined} className={portal ? 'lineage-frame--portal' : undefined} style={style}>
        {children}
      </div>
    </ConfigProvider>
  );
};

export default LineageFrame;
