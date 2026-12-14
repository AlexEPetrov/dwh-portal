import { createAppTheme } from '@asset-management/ui-kit/theme';
import { ConfigProvider, theme } from 'antd';
import type { CSSProperties, ReactNode } from 'react';

const LIGHT_THEME = createAppTheme('light');

/**
 * Scope of the steel presentation, which is light only. Inside the portal it also
 * cancels the shell padding.
 */
const LineageFrame = ({ children, portal = false }: { children: ReactNode; portal?: boolean }) => {
  // The shell pads its content area; the frame grows back over that padding.
  const { token } = theme.useToken();
  const style = portal ? ({ '--lineage-shell-pad': `${token.paddingLG}px` } as CSSProperties) : undefined;
  return (
    <ConfigProvider theme={LIGHT_THEME}>
      <div id="lineage-root" className={portal ? 'lineage-frame--portal' : undefined} style={style}>
        {children}
      </div>
    </ConfigProvider>
  );
};

export default LineageFrame;
