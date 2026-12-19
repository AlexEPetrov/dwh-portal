import { DashboardOutlined } from '@ant-design/icons';
import type { ModuleRegistration } from '@asset-management/app-shell/plugin';
import { RouteSuspense } from '@asset-management/app-shell/routing';
import { lazy } from 'react';

const DbtMonitoringPage = lazy(() => import('./DbtMonitoringPage'));

export default {
    id: 'monitoring',
    enabled: true,
    order: 35,
    menu: [{
        path: '/monitoring',
        label: 'Мониторинг',
        icon: <DashboardOutlined />,
        children: [{ path: '/monitoring/dbt', label: 'dbt' }],
    }],
    routes: () => [
        { path: '/monitoring/dbt', element: <RouteSuspense><DbtMonitoringPage /></RouteSuspense> },
    ],
} satisfies ModuleRegistration;
