import { DatabaseOutlined } from '@ant-design/icons';
import type { MenuItem } from '@asset-management/app-shell/plugin';

const menuItems: MenuItem[] = [
  {
    path: '/catalog',
    label: 'Каталог данных',
    icon: <DatabaseOutlined />,
    children: [
      { path: '/', label: 'Обзор' },
      { path: '/objects', label: 'Каталог', activePaths: ['/lineage'] },
      { path: '/storage', label: 'Хранение' },
      { path: '/changes', label: 'Изменения' },
    ],
  },
];

export default menuItems;
